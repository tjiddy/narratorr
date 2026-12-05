import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { createDb, runMigrations, type Db } from '@db/index.js';
import { indexers } from '@db/schema.js';
import { createMockLogger, inject } from '../__tests__/helpers.js';
import { initializeKey, _resetKey, decrypt, encrypt, isEncrypted } from '../utils/secret-codec.js';
import { _resetMamThrottleForTesting } from '@core/indexers/mam-throttle.js';
import { IndexerService, MAM_ID_PERSIST_INTERVAL_MS } from './indexer.service.js';

const TEST_KEY = Buffer.from('b'.repeat(64), 'hex');

/** Real libSQL: the rotation write goes through encryptFields + a compare against the stored row. */
describe('IndexerService — MAM mam_id rotation persistence', () => {
  let dir: string;
  let db: Db;
  let service: IndexerService;
  let now: number;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let nextCookie: string | undefined;
  let sentCookies: string[];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mam-rotation-'));
    const file = join(dir, 'narratorr.db');
    await runMigrations(file);
    db = createDb(file);
  });

  afterAll(() => {
    db.$client.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      if (process.platform !== 'win32') throw error;
    }
  });

  beforeEach(async () => {
    initializeKey(TEST_KEY);
    _resetMamThrottleForTesting();
    await db.delete(indexers);
    now = 1_000_000;
    nextCookie = undefined;
    sentCookies = [];
    service = new IndexerService(inject<Db>(db), inject<FastifyBaseLogger>(createMockLogger()), undefined, () => now);
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      sentCookies.push(new Headers(init?.headers).get('cookie') ?? '');
      const headers = new Headers({ 'Content-Type': 'application/json' });
      if (nextCookie) headers.append('Set-Cookie', `mam_id=${nextCookie}; Max-Age=1296000; path=/`);
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers });
    });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    _resetKey();
  });

  async function insertMam(mamId: string) {
    const [row] = await db.insert(indexers).values({
      name: 'MAM', type: 'myanonamouse', enabled: true, priority: 10,
      settings: { mamId: encrypt(mamId, TEST_KEY), searchLanguages: [1], isVip: true, classname: 'VIP', useProxy: false },
    }).returning();
    return row!;
  }

  async function storedSettings(id: number) {
    const [row] = await db.select().from(indexers).where(eq(indexers.id, id));
    return row!.settings as Record<string, unknown>;
  }

  async function storedMamId(id: number) {
    const raw = (await storedSettings(id)).mamId as string;
    expect(isEncrypted(raw)).toBe(true);
    return decrypt(raw, TEST_KEY);
  }

  async function search(id: number) {
    const row = (await service.getById(id))!;
    const adapter = await service.getAdapter(row);
    await adapter.search('dune');
  }

  it('stores a rotated mam_id, encrypted, and keeps the other settings', async () => {
    const row = await insertMam('original');
    nextCookie = 'rotated-1';

    await search(row.id);

    await vi.waitFor(async () => expect(await storedMamId(row.id)).toBe('rotated-1'));
    expect(await storedSettings(row.id)).toMatchObject({ searchLanguages: [1], isVip: true, classname: 'VIP', useProxy: false });
  });

  it('writes at most once per interval, then stores the latest rotation', async () => {
    const row = await insertMam('original');
    nextCookie = 'rotated-1';
    await search(row.id);
    await vi.waitFor(async () => expect(await storedMamId(row.id)).toBe('rotated-1'));

    nextCookie = 'rotated-2';
    await search(row.id);
    now += MAM_ID_PERSIST_INTERVAL_MS - 1;
    nextCookie = 'rotated-3';
    await search(row.id);
    expect(await storedMamId(row.id)).toBe('rotated-1');

    now += 1;
    nextCookie = 'rotated-4';
    await search(row.id);
    await vi.waitFor(async () => expect(await storedMamId(row.id)).toBe('rotated-4'));
  });

  it('never overwrites a mam_id the operator replaced while a request was in flight', async () => {
    const row = await insertMam('original');
    const adapter = await service.getAdapter((await service.getById(row.id))!);
    await service.update(row.id, { settings: { ...(await service.getById(row.id))!.settings as Record<string, unknown>, mamId: 'pasted-by-operator' } });
    nextCookie = 'rotated-from-old-session';

    await adapter.search('dune');

    // The stale adapter's rotation must lose: give the fire-and-forget write a chance to land.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await storedMamId(row.id)).toBe('pasted-by-operator');
  });

  it('the stored rotation is what a fresh adapter sends after the cache is cleared (restart)', async () => {
    const row = await insertMam('original');
    nextCookie = 'rotated-1';
    await search(row.id);
    await vi.waitFor(async () => expect(await storedMamId(row.id)).toBe('rotated-1'));

    service.clearAdapterCache();
    nextCookie = undefined;
    sentCookies = [];
    await search(row.id);

    expect(sentCookies).toEqual(['mam_id=rotated-1']);
  });

  it('testConfig with unsaved settings never persists a rotation', async () => {
    const row = await insertMam('original');
    nextCookie = 'rotated-from-test';
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ username: 'u', classname: 'VIP' }), {
      status: 200, headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'mam_id=rotated-from-test; path=/' },
    }));

    const result = await service.testConfig({ type: 'myanonamouse', settings: { mamId: 'unsaved-value', searchLanguages: [1] }, id: row.id });

    expect(result.success).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await storedMamId(row.id)).toBe('original');
  });
});
