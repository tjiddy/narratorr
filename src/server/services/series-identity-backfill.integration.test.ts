import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { asc, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { createDb, runMigrations, type Db } from '@db/index.js';
import { series, seriesMembers, settingsMigrations } from '@db/schema.js';
import { generatePublicId } from '../utils/public-id.js';
import { createMockLogger, inject } from '../__tests__/helpers.js';
import { SERIES_IDENTITY_FOLD_ID, backfillSeriesIdentityFold } from './series-identity-backfill.js';

// Real migrated database: the marker, the single transaction and the member cascade are the contract.

describe('backfillSeriesIdentityFold', () => {
  let dir: string;
  let db: Db;
  let log: ReturnType<typeof createMockLogger>;
  let logger: FastifyBaseLogger;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'series-fold-backfill-'));
    const dbFile = join(dir, 'narratorr.db');
    await runMigrations(dbFile);
    db = createDb(dbFile);
    log = createMockLogger();
    logger = inject<FastifyBaseLogger>(log);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.$client.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // libsql can retain Windows handles; cleanup is best-effort.
    }
  });

  async function seedSeries(name: string, key: string, hardcoverSeriesId: number | null = null): Promise<number> {
    const [row] = await db.insert(series).values({ publicId: generatePublicId('sr'), name, normalizedName: key, hardcoverSeriesId }).returning();
    return row!.id;
  }

  async function keys(): Promise<Array<[number, string]>> {
    return (await db.select({ id: series.id, key: series.normalizedName }).from(series).orderBy(asc(series.id))).map((r) => [r.id, r.key]);
  }

  async function markerSet(): Promise<boolean> {
    return (await db.select().from(settingsMigrations).where(eq(settingsMigrations.id, SERIES_IDENTITY_FOLD_ID))).length > 0;
  }

  it('re-keys legacy keys and collapses each new collision onto the Hardcover-backed row', async () => {
    const placeholder = await seedSeries('Never After', 'never after');
    const canonical = await seedSeries('Never After', 'the never after series', 17074);
    const firefly = await seedSeries('Firefly', 'firefly', 5199);
    await db.insert(seriesMembers).values({ seriesId: placeholder, bookId: null, title: 'Scarred', normalizedTitle: 'scarred', source: 'local' });

    await backfillSeriesIdentityFold(db, logger);

    expect(await keys()).toEqual([[canonical, 'never after'], [firefly, 'firefly']]);
    expect(await db.select().from(seriesMembers)).toEqual([]);
    expect(await markerSet()).toBe(true);
    expect(log.info).toHaveBeenCalledWith(
      { migration: SERIES_IDENTITY_FOLD_ID, rekeyed: 1, collapsed: 1 },
      expect.any(String),
    );
  });

  it('re-folds the stored key, not the display name', async () => {
    // The key is the spelling of the book that resolved here, which can differ from the Hardcover name.
    const row = await seedSeries('Worth the Candle', 'the through adversity saga', 236321);

    await backfillSeriesIdentityFold(db, logger);

    expect(await keys()).toEqual([[row, 'through adversity']]);
  });

  it('leaves empty-key rows apart: they are distinct non-Latin series', async () => {
    const first = await seedSeries('三体', '');
    const second = await seedSeries('Дозоры', '');

    await backfillSeriesIdentityFold(db, logger);

    expect(await keys()).toEqual([[first, ''], [second, '']]);
  });

  it('runs once: a marked database is untouched', async () => {
    await backfillSeriesIdentityFold(db, logger);
    const late = await seedSeries('The Band', 'the band');

    await backfillSeriesIdentityFold(db, logger);

    expect(await keys()).toEqual([[late, 'the band']]);
    expect(log.info).toHaveBeenCalledTimes(1);
  });

  it('logs, leaves the marker unset and changes nothing when the transaction fails, so the next boot retries', async () => {
    const row = await seedSeries('The Band', 'the band');
    vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('SQLITE_BUSY'));

    await backfillSeriesIdentityFold(db, logger);

    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ migration: SERIES_IDENTITY_FOLD_ID, error: expect.objectContaining({ message: 'SQLITE_BUSY' }) }),
      expect.any(String),
    );
    expect(await markerSet()).toBe(false);
    expect(await keys()).toEqual([[row, 'the band']]);

    await backfillSeriesIdentityFold(db, logger);

    expect(await keys()).toEqual([[row, 'band']]);
    expect(await markerSet()).toBe(true);
  });
});
