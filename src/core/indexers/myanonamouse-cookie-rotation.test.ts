import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type * as NetworkServiceModule from '../utils/network-service.js';

vi.mock('../utils/network-service.js', async (importActual) => {
  const actual = await importActual<typeof NetworkServiceModule>();
  return {
    ...actual,
    fetchWithOptionalDispatcher: ((url, options) => globalThis.fetch(url, options as RequestInit)) as typeof actual.fetchWithOptionalDispatcher,
  };
});

import { MyAnonamouseIndexer } from './myanonamouse.js';
import { readRotatedMamId } from './mam-helpers.js';
import { _resetMamThrottleForTesting } from './mam-throttle.js';

const MAM_BASE = 'https://mam.test';

/** A plain fetch stub, not MSW: MSW's cookie jar replays Set-Cookie into later requests. */
type Reply = { status?: number; body?: string; contentType?: string; cookie?: string };

function toResponse(reply: Reply): Response {
  const headers = new Headers({ 'Content-Type': reply.contentType ?? 'application/json' });
  if (reply.cookie !== undefined) headers.append('Set-Cookie', `mam_id=${reply.cookie}; Max-Age=1296000; path=/; domain=.myanonamouse.net; secure; SameSite=Lax`);
  return new Response(reply.body ?? JSON.stringify({ data: [] }), { status: reply.status ?? 200, headers });
}

describe('readRotatedMamId', () => {
  it('returns the mam_id value from among several Set-Cookie headers', () => {
    const headers = new Headers();
    headers.append('Set-Cookie', 'uid=7; path=/');
    headers.append('Set-Cookie', 'mam_id=abc-123_x; Max-Age=1296000; path=/');

    expect(readRotatedMamId(headers)).toBe('abc-123_x');
  });

  it('returns undefined when no mam_id cookie is set', () => {
    expect(readRotatedMamId(new Headers({ 'Set-Cookie': 'uid=7; path=/' }))).toBeUndefined();
    expect(readRotatedMamId(new Headers())).toBeUndefined();
  });

  it('returns undefined for an empty or deleted mam_id', () => {
    expect(readRotatedMamId(new Headers({ 'Set-Cookie': 'mam_id=; Max-Age=0' }))).toBeUndefined();
    expect(readRotatedMamId(new Headers({ 'Set-Cookie': 'mam_id=deleted; Max-Age=0' }))).toBeUndefined();
  });
});

describe('MyAnonamouseIndexer — mam_id rotation', () => {
  let onMamIdRotated: ReturnType<typeof vi.fn<(expected: string, next: string) => Promise<boolean>>>;
  let indexer: MyAnonamouseIndexer;
  let sent: Array<{ path: string; cookie: string }>;
  let replies: Reply[];
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    _resetMamThrottleForTesting();
    sent = [];
    replies = [];
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      sent.push({ path: new URL(String(input)).pathname, cookie: new Headers(init?.headers).get('cookie') ?? '' });
      return toResponse(replies.shift() ?? {});
    });
    onMamIdRotated = vi.fn<(expected: string, next: string) => Promise<boolean>>().mockResolvedValue(true);
    indexer = new MyAnonamouseIndexer({
      mamId: 'original', baseUrl: MAM_BASE, searchLanguages: [1], searchType: 'all', onMamIdRotated,
    });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  const cookies = () => sent.map((s) => s.cookie);

  it('sends the rotated mam_id on the next request and reports the rotation', async () => {
    replies.push({ cookie: 'rotated-1' }, {});

    await indexer.search('dune');
    await indexer.search('dune');

    expect(cookies()).toEqual(['mam_id=original', 'mam_id=rotated-1']);
    expect(onMamIdRotated).toHaveBeenCalledTimes(1);
    expect(onMamIdRotated).toHaveBeenCalledWith('original', 'rotated-1');
  });

  it('reports each rotation against the last value the hook confirmed was stored', async () => {
    replies.push({ cookie: 'rotated-1' }, { cookie: 'rotated-2' });

    await indexer.search('dune');
    await vi.waitFor(() => expect(onMamIdRotated).toHaveBeenCalledTimes(1));
    await indexer.search('dune');

    expect(onMamIdRotated).toHaveBeenNthCalledWith(2, 'rotated-1', 'rotated-2');
  });

  it('keeps the old expected value when the hook declines to store a rotation', async () => {
    onMamIdRotated.mockResolvedValue(false);
    replies.push({ cookie: 'rotated-1' }, { cookie: 'rotated-2' });

    await indexer.search('dune');
    await vi.waitFor(() => expect(onMamIdRotated).toHaveBeenCalledTimes(1));
    await indexer.search('dune');

    expect(onMamIdRotated).toHaveBeenNthCalledWith(2, 'original', 'rotated-2');
    expect(cookies()[1]).toBe('mam_id=rotated-1');
  });

  it('does not report a response without Set-Cookie, or one that repeats the current value', async () => {
    replies.push({}, { cookie: 'original' }, {});

    await indexer.search('dune');
    await indexer.search('dune');
    await indexer.search('dune');

    expect(onMamIdRotated).not.toHaveBeenCalled();
    expect(cookies()).toEqual(['mam_id=original', 'mam_id=original', 'mam_id=original']);
  });

  it('ignores a cookie set on a rejected (403) response', async () => {
    replies.push({ status: 403, contentType: 'text/html', body: 'Error, you are not signed in <br />Other error', cookie: 'from-403' }, {});

    await expect(indexer.search('dune')).rejects.toThrow('Authentication failed — Other error');
    await indexer.search('dune');

    expect(onMamIdRotated).not.toHaveBeenCalled();
    expect(cookies()[1]).toBe('mam_id=original');
  });

  it('a failing hook does not fail the search', async () => {
    onMamIdRotated.mockRejectedValue(new Error('SQLITE_BUSY'));
    replies.push({ cookie: 'rotated-1' });

    await expect(indexer.search('dune')).resolves.toMatchObject({ results: [] });
    await vi.waitFor(() => expect(onMamIdRotated).toHaveBeenCalledTimes(1));
  });

  it('adopts a rotation from the status endpoint used by test()', async () => {
    replies.push({ body: JSON.stringify({ username: 'u', classname: 'VIP' }), cookie: 'rotated-status' }, {});

    await expect(indexer.test()).resolves.toMatchObject({ success: true });
    await indexer.search('dune');

    expect(sent[0]!.path).toBe('/jsonLoad.php');
    expect(onMamIdRotated).toHaveBeenCalledWith('original', 'rotated-status');
    expect(cookies()[1]).toBe('mam_id=rotated-status');
  });

  it('adopts a rotation from the torrent download response', async () => {
    replies.push({ body: 'torrent-bytes', contentType: 'application/x-bittorrent', cookie: 'rotated-dl' }, {});

    await indexer.resolveDownloadUrl({ downloadUrl: 'mam-torrent://42', guid: '42', protocol: 'torrent', isFreeleech: true });
    await indexer.search('dune');

    expect(sent[0]!.path).toBe('/tor/download.php');
    expect(onMamIdRotated).toHaveBeenCalledWith('original', 'rotated-dl');
    expect(cookies()[1]).toBe('mam_id=rotated-dl');
  });

  it('still adopts the rotation in memory when no hook is configured', async () => {
    const bare = new MyAnonamouseIndexer({ mamId: 'original', baseUrl: MAM_BASE, searchLanguages: [1], searchType: 'all' });
    replies.push({ cookie: 'rotated-1' }, {});

    await bare.search('dune');
    await bare.search('dune');

    expect(cookies()).toEqual(['mam_id=original', 'mam_id=rotated-1']);
  });
});
