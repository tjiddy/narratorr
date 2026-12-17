import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { asc, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { createDb, runMigrations, type Db } from '@db/index.js';
import { authors, bookAuthors, books, series, seriesMembers } from '@db/schema.js';
import { generatePublicId } from '../utils/public-id.js';
import { createMockLogger, inject } from '../__tests__/helpers.js';
import type { SettingsService } from './settings.service.js';
import type { HardcoverSeriesData } from '@core/metadata/hardcover.js';
import { SeriesCardService } from './series-card.service.js';
import { upsertHardcoverSeries } from './hardcover-series-upsert.js';
import { collapseSeriesKey, findSeriesRowByKey } from './series-identity.js';

// Real migrated database: row preference is an ORDER BY and the collapse relies on the
// series_members cascade, both invisible to a mocked db.

const ORIGINAL_FETCH = globalThis.fetch;

describe('series identity (one key, one row)', () => {
  let dir: string;
  let db: Db;
  let log: FastifyBaseLogger;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'series-identity-'));
    const dbFile = join(dir, 'narratorr.db');
    await runMigrations(dbFile);
    db = createDb(dbFile);
    log = inject<FastifyBaseLogger>(createMockLogger());
  });

  afterEach(() => {
    db.$client.close();
    globalThis.fetch = ORIGINAL_FETCH;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // libsql can retain Windows handles; cleanup is best-effort.
    }
  });

  async function seedSeries(opts: { name: string; key: string; hardcoverSeriesId?: number; lastFetchedAt?: Date }): Promise<number> {
    const [row] = await db.insert(series).values({
      publicId: generatePublicId('sr'),
      name: opts.name,
      normalizedName: opts.key,
      hardcoverSeriesId: opts.hardcoverSeriesId ?? null,
      lastFetchedAt: opts.lastFetchedAt ?? null,
    }).returning();
    return row!.id;
  }

  async function seedMember(seriesId: number, title: string): Promise<void> {
    await db.insert(seriesMembers).values({ seriesId, title, normalizedTitle: title.toLowerCase(), source: 'local' });
  }

  async function seriesIds(): Promise<number[]> {
    return (await db.select({ id: series.id }).from(series).orderBy(asc(series.id))).map((r) => r.id);
  }

  describe('findSeriesRowByKey', () => {
    it('prefers the Hardcover-backed row over a placeholder, whatever the id order', async () => {
      await seedSeries({ name: 'Never After', key: 'never after' });
      const canonical = await seedSeries({ name: 'Never After', key: 'never after', hardcoverSeriesId: 17074 });

      expect((await findSeriesRowByKey(db, 'never after'))?.id).toBe(canonical);
    });

    it('prefers the most recently fetched among Hardcover-backed rows', async () => {
      await seedSeries({ name: 'Bloodsworn', key: 'bloodsworn', hardcoverSeriesId: 1, lastFetchedAt: new Date('2026-01-01') });
      const fresher = await seedSeries({ name: 'Bloodsworn', key: 'bloodsworn', hardcoverSeriesId: 2, lastFetchedAt: new Date('2026-06-01') });
      await seedSeries({ name: 'Bloodsworn', key: 'bloodsworn', hardcoverSeriesId: 3 });

      expect((await findSeriesRowByKey(db, 'bloodsworn'))?.id).toBe(fresher);
    });

    it('falls back to the oldest row among placeholders', async () => {
      const oldest = await seedSeries({ name: 'Made', key: 'made' });
      await seedSeries({ name: 'Made', key: 'made' });

      expect((await findSeriesRowByKey(db, 'made'))?.id).toBe(oldest);
    });

    it('returns null for an unknown key', async () => {
      await seedSeries({ name: 'Made', key: 'made' });

      expect(await findSeriesRowByKey(db, 'unmade')).toBeNull();
    });
  });

  describe('collapseSeriesKey', () => {
    it('deletes every other row on the key with its members, and nothing else', async () => {
      const keep = await seedSeries({ name: 'Never After', key: 'never after', hardcoverSeriesId: 17074 });
      const dup = await seedSeries({ name: 'Never After', key: 'never after' });
      const other = await seedSeries({ name: 'Firefly', key: 'firefly' });
      await seedMember(keep, 'Hooked');
      await seedMember(dup, 'Scarred');
      await seedMember(other, 'Big Damn Hero');

      await collapseSeriesKey(db, 'never after', keep);

      expect(await seriesIds()).toEqual([keep, other]);
      const members = await db.select({ seriesId: seriesMembers.seriesId, title: seriesMembers.title }).from(seriesMembers).orderBy(asc(seriesMembers.id));
      expect(members).toEqual([{ seriesId: keep, title: 'Hooked' }, { seriesId: other, title: 'Big Damn Hero' }]);
    });

    it('never collapses the empty key, whose rows are distinct non-Latin series', async () => {
      const first = await seedSeries({ name: '三体', key: '' });
      const second = await seedSeries({ name: 'Дозоры', key: '' });

      await collapseSeriesKey(db, '', first);

      expect(await seriesIds()).toEqual([first, second]);
    });
  });

  describe('upsertHardcoverSeries', () => {
    const resolved = (id: number, name: string): HardcoverSeriesData => ({ id, name, slug: null, authorName: 'Emily McIntire', members: [] });

    it('collapses the occupant when a re-key by Hardcover id lands on a taken key', async () => {
      const canonical = await seedSeries({ name: 'Never After', key: 'hooked spelling', hardcoverSeriesId: 17074 });
      const occupant = await seedSeries({ name: 'Never After', key: 'never after' });
      await seedMember(occupant, 'Scarred');

      const row = await upsertHardcoverSeries(db, resolved(17074, 'Never After'), 'never after');

      expect(row.id).toBe(canonical);
      expect(row.normalizedName).toBe('never after');
      expect(await seriesIds()).toEqual([canonical]);
      expect(await db.select().from(seriesMembers)).toEqual([]);
    });

    it('adopts the preferred row by key and collapses legacy duplicates', async () => {
      const first = await seedSeries({ name: 'Made', key: 'made' });
      await seedSeries({ name: 'Made', key: 'made' });

      const row = await upsertHardcoverSeries(db, resolved(3548, 'Made'), 'made');

      expect(row.id).toBe(first);
      expect(row.hardcoverSeriesId).toBe(3548);
      expect(await seriesIds()).toEqual([first]);
    });
  });

  describe('series card across provider spellings (the Never After split)', () => {
    async function seedBook(title: string, seriesName: string, seriesPosition: number): Promise<number> {
      const [book] = await db.insert(books).values({ publicId: generatePublicId('bk'), title, seriesName, seriesPosition }).returning();
      const existing = await db.select().from(authors).where(eq(authors.slug, 'emily-mcintire')).limit(1);
      const authorId = existing[0]?.id
        ?? (await db.insert(authors).values({ publicId: generatePublicId('au'), name: 'Emily McIntire', slug: 'emily-mcintire' }).returning())[0]!.id;
      await db.insert(bookAuthors).values({ bookId: book!.id, authorId, position: 0 });
      return book!.id;
    }

    function mockHardcover(): ReturnType<typeof vi.fn> {
      const payload = {
        data: {
          series: [{
            id: 17074,
            name: 'Never After',
            slug: 'never-after',
            author: { name: 'Emily McIntire' },
            book_series: [
              { position: 1, book: { id: 1, slug: 'hooked', title: 'Hooked', image: null, users_count: 9 } },
              { position: 2, book: { id: 2, slug: 'scarred', title: 'Scarred', image: null, users_count: 8 } },
              { position: 3, book: { id: 3, slug: 'wretched', title: 'Wretched', image: null, users_count: 7 } },
            ],
          }],
        },
      };
      const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(
        new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      ));
      globalThis.fetch = fetchMock as typeof globalThis.fetch;
      return fetchMock;
    }

    const settings = inject<SettingsService>({ get: vi.fn().mockResolvedValue({ hardcoverApiKey: 'KEY' }) });

    it('marks every owned book In Library from either spelling, resolving Hardcover once', async () => {
      const hooked = await seedBook('Hooked', 'The Never After Series', 1);
      const scarred = await seedBook('Scarred', 'Never After', 2);
      const wretched = await seedBook('Wretched', 'Never After Saga', 3);
      const fetchMock = mockHardcover();
      const svc = new SeriesCardService(db, log, settings);

      const fromHooked = await svc.getSeriesForBook(hooked);
      const fromScarred = await svc.getSeriesForBook(scarred);
      const hookedAgain = await svc.getSeriesForBook(hooked);

      for (const card of [fromHooked, fromScarred, hookedAgain]) {
        expect(card!.members.map((m) => [m.title, m.libraryBookId])).toEqual([
          ['Hooked', hooked], ['Scarred', scarred], ['Wretched', wretched],
        ]);
      }
      // Pre-fix, each spelling re-keyed the row to itself, so every alternating view re-resolved.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const rows = await db.select().from(series);
      expect(rows.map((r) => [r.hardcoverSeriesId, r.normalizedName])).toEqual([[17074, 'never after']]);
    });
  });
});
