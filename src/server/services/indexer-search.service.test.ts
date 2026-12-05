import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMockDb, createMockLogger, inject, mockDbChain, createMockSettingsService } from '../__tests__/helpers.js';
import { createMockDbIndexer } from '../__tests__/factories.js';
import { IndexerService } from './indexer.service.js';
import { IndexerSearchService } from './indexer-search.service.js';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '@db/index.js';
import type { SearchResult } from '@core/index.js';
import type { SettingsService } from './settings.service.js';
import { initializeKey, _resetKey } from '../utils/secret-codec.js';
import { SearchSessionManager } from './search-session.js';

const TEST_KEY = Buffer.from('a'.repeat(64), 'hex');
const mockIndexer = createMockDbIndexer();

function searchResponse(results: Partial<SearchResult>[]): {
  results: SearchResult[];
  parseStats: { itemsObserved: number; kept: number; dropped: { emptyTitle: number; noUrl: number; other: number } };
  debugTrace: never[];
} {
  return {
    results: results as SearchResult[],
    parseStats: { itemsObserved: results.length, kept: results.length, dropped: { emptyTitle: 0, noUrl: 0, other: 0 } },
    debugTrace: [],
  };
}

describe('IndexerSearchService', () => {
  let db: ReturnType<typeof createMockDb>;
  let service: IndexerService;
  let searchService: IndexerSearchService;

  beforeEach(() => {
    initializeKey(TEST_KEY);
    db = createMockDb();
    service = new IndexerService(inject<Db>(db), inject<FastifyBaseLogger>(createMockLogger()));
    searchService = new IndexerSearchService(inject<Db>(db), inject<FastifyBaseLogger>(createMockLogger()), service);
  });

  afterEach(() => {
    _resetKey();
  });

  describe('getRssCapableIndexers', () => {
    it('returns only newznab and torznab enabled indexers', async () => {
      const newznab = createMockDbIndexer({ id: 1, name: 'Newznab', type: 'newznab', enabled: true });
      const torznab = createMockDbIndexer({ id: 2, name: 'Torznab', type: 'torznab', enabled: true });
      const abb = createMockDbIndexer({ id: 3, name: 'ABB', type: 'abb', enabled: true });
      db.select.mockReturnValue(mockDbChain([newznab, torznab, abb]));

      const result = await searchService.getRssCapableIndexers();
      expect(result).toHaveLength(2);
      expect(result.map((i: { name: string }) => i.name)).toEqual(['Newznab', 'Torznab']);
    });

    // #2322 AC5: the unsatisfied guard is unreachable from runRssJob because no MAM row can be an
    // RSS source. Pin the exclusion rather than write an RSS test that could only pass vacuously.
    it('excludes a myanonamouse row, so no RSS candidate can come from MAM', async () => {
      const mam = createMockDbIndexer({ id: 4, name: 'MAM', type: 'myanonamouse', enabled: true });
      const torznab = createMockDbIndexer({ id: 5, name: 'Torznab', type: 'torznab', enabled: true });
      db.select.mockReturnValue(mockDbChain([mam, torznab]));

      const result = await searchService.getRssCapableIndexers();

      expect(result.map((i: { name: string }) => i.name)).toEqual(['Torznab']);
    });

    it('returns empty array when no RSS-capable indexers are enabled', async () => {
      const abb = createMockDbIndexer({ id: 1, name: 'ABB', type: 'abb', enabled: true });
      db.select.mockReturnValue(mockDbChain([abb]));

      const result = await searchService.getRssCapableIndexers();
      expect(result).toEqual([]);
    });
  });

  describe('pollRss', () => {
    it('calls adapter.search with empty query and parses release names', async () => {
      const torznabIndexer = createMockDbIndexer({ id: 1, name: 'Torznab', type: 'torznab', settings: { apiUrl: 'https://tracker.test', apiKey: 'key' } });
      const mockAdapter = {
        type: 'torznab',
        name: 'Torznab',
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Brandon Sanderson - The Way of Kings', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const { results } = await searchService.pollRss(torznabIndexer);

      expect(mockAdapter.search).toHaveBeenCalledWith('');
      expect(results).toHaveLength(1);
      expect(results[0]!.author).toBe('Brandon Sanderson');
      expect(results[0]!.title).toBe('The Way of Kings');
    });

    it('returns empty array when feed has no items', async () => {
      const newznabIndexer = createMockDbIndexer({ id: 1, name: 'Newznab', type: 'newznab', settings: { apiUrl: 'https://nzb.test', apiKey: 'key' } });
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const { results } = await searchService.pollRss(newznabIndexer);
      expect(results).toEqual([]);
    });

    it('populates indexerId from indexer row on all returned results', async () => {
      const torznabIndexer = createMockDbIndexer({ id: 7, name: 'Torznab', type: 'torznab', settings: { apiUrl: 'https://tracker.test', apiKey: 'key' } });
      const mockAdapter = {
        type: 'torznab',
        name: 'Torznab',
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Brandon Sanderson - The Way of Kings', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const { results } = await searchService.pollRss(torznabIndexer);

      expect(results).toHaveLength(1);
      expect(results[0]!.indexerId).toBe(7);
    });

    it('populates indexerId on multiple results (all stamped, not just first)', async () => {
      const torznabIndexer = createMockDbIndexer({ id: 3, name: 'Torznab', type: 'torznab', settings: { apiUrl: 'https://tracker.test', apiKey: 'key' } });
      const mockAdapter = {
        type: 'torznab',
        name: 'Torznab',
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Author A - Book One', indexer: 'Torznab', protocol: 'torrent' },
          { title: 'Author B - Book Two', indexer: 'Torznab', protocol: 'torrent' },
          { title: 'Author C - Book Three', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const { results } = await searchService.pollRss(torznabIndexer);

      expect(results).toHaveLength(3);
      for (const result of results) {
        expect(result.indexerId).toBe(3);
      }
    });

    it('emits the canonical "Indexer search complete" summary from pollRss', async () => {
      const log = createMockLogger();
      const svc = new IndexerService(inject<Db>(db), inject<FastifyBaseLogger>(log));
      const searchSvc = new IndexerSearchService(inject<Db>(db), inject<FastifyBaseLogger>(log), svc);
      const torznabIndexer = createMockDbIndexer({
        id: 1,
        name: 'Torznab',
        type: 'torznab',
        settings: { apiUrl: 'https://tracker.test', apiKey: 'key' },
      });
      const mockResult = { title: 'Book', indexer: 'Torznab', protocol: 'torrent' as const, downloadUrl: 'magnet:?xt=urn:btih:abc' };
      const mockAdapter = {
        type: 'torznab',
        name: 'Torznab',
        search: vi.fn().mockResolvedValue(searchResponse([mockResult])),
        test: vi.fn(),
      };
      vi.spyOn(svc, 'getAdapter').mockResolvedValue(mockAdapter as never);

      await searchSvc.pollRss(torznabIndexer);

      const summaryCalls = (log.debug as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([, msg]) => msg === 'Indexer search complete',
      );
      expect(summaryCalls).toHaveLength(1);
      expect(summaryCalls[0]?.[0]).toEqual(
        expect.objectContaining({ indexer: 'Torznab', type: 'torznab', itemsObserved: 1, kept: 1 }),
      );
    });
  });

  describe('searchAll', () => {
    it('searches enabled indexers and aggregates results', async () => {
      const mockResult = {
        title: 'The Way of Kings',
        indexer: 'AudioBookBay',
        protocol: 'torrent' as const,
        downloadUrl: 'magnet:?xt=urn:btih:abc123',
      };

      db.select.mockReturnValue(mockDbChain([mockIndexer]));

      const mockAdapter = {
        type: 'abb',
        name: 'AudioBookBay',
        search: vi.fn().mockResolvedValue(searchResponse([mockResult])),
        test: vi.fn(),
      };

      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('sanderson');
      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('The Way of Kings');
    });

    it('populates indexerId on results from the indexer row id', async () => {
      const mockResult = {
        title: 'The Way of Kings',
        indexer: 'AudioBookBay',
        protocol: 'torrent' as const,
        downloadUrl: 'magnet:?xt=urn:btih:abc123',
      };
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        type: 'abb',
        name: 'AudioBookBay',
        search: vi.fn().mockResolvedValue(searchResponse([mockResult])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('sanderson');
      expect(results[0]!.indexerId).toBe(mockIndexer.id);
    });

    it('continues searching when one indexer errors', async () => {
      const indexer2 = { ...mockIndexer, id: 2, name: 'Indexer2' };
      db.select.mockReturnValue(mockDbChain([mockIndexer, indexer2]));

      const errorAdapter = {
        search: vi.fn().mockRejectedValue(new Error('Connection failed')),
        test: vi.fn(),
      };
      const goodAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book', indexer: 'Indexer2' }])),
        test: vi.fn(),
      };

      vi.spyOn(service, 'getAdapter')
        .mockResolvedValueOnce(errorAdapter as never)
        .mockResolvedValueOnce(goodAdapter as never);

      const results = await searchService.searchAll('test');
      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('Book');
    });

    it('returns empty array when all indexers fail', async () => {
      const indexer2 = { ...mockIndexer, id: 2, name: 'Indexer2' };
      db.select.mockReturnValue(mockDbChain([mockIndexer, indexer2]));

      const errorAdapter1 = {
        search: vi.fn().mockRejectedValue(new Error('Timeout')),
        test: vi.fn(),
      };
      const errorAdapter2 = {
        search: vi.fn().mockRejectedValue(new Error('DNS failure')),
        test: vi.fn(),
      };

      vi.spyOn(service, 'getAdapter')
        .mockResolvedValueOnce(errorAdapter1 as never)
        .mockResolvedValueOnce(errorAdapter2 as never);

      const results = await searchService.searchAll('test');
      expect(results).toEqual([]);
    });

    it('returns empty array when no enabled indexers', async () => {
      db.select.mockReturnValue(mockDbChain([]));

      const results = await searchService.searchAll('test');
      expect(results).toEqual([]);
    });

    it('returns partial results when one succeeds and one fails', async () => {
      const indexer2 = { ...mockIndexer, id: 2, name: 'Indexer2' };
      db.select.mockReturnValue(mockDbChain([mockIndexer, indexer2]));

      const goodAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Book A', indexer: 'ABB' },
          { title: 'Book B', indexer: 'ABB' },
        ])),
        test: vi.fn(),
      };
      const errorAdapter = {
        search: vi.fn().mockRejectedValue(new Error('Network error')),
        test: vi.fn(),
      };

      vi.spyOn(service, 'getAdapter')
        .mockResolvedValueOnce(goodAdapter as never)
        .mockResolvedValueOnce(errorAdapter as never);

      const results = await searchService.searchAll('test');
      expect(results).toHaveLength(2);
      expect(results[0]!.title).toBe('Book A');
      expect(results[1]!.title).toBe('Book B');
    });
  });

  describe('release name parsing integration', () => {
    it('populates author and title from parsed release name on torznab results', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Brandon Sanderson - The Way of Kings', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('sanderson');
      expect(results[0]!.author).toBe('Brandon Sanderson');
      expect(results[0]!.title).toBe('The Way of Kings');
    });

    it('sets rawTitle to original indexer title before parsing', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Brandon Sanderson - The Way of Kings', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('sanderson');
      expect(results[0]!.rawTitle).toBe('Brandon Sanderson - The Way of Kings');
    });

    it('does not overwrite author when adapter already set it (ABB case)', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'The Way of Kings', author: 'Brandon Sanderson', indexer: 'ABB', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('sanderson');
      expect(results[0]!.author).toBe('Brandon Sanderson');
      expect(results[0]!.rawTitle).toBeUndefined();
    });

    it('uses cleaned title even when parsing extracts no author', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Some Random Title', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('random');
      expect(results[0]!.title).toBe('Some Random Title');
      expect(results[0]!.author).toBeUndefined();
      expect(results[0]!.rawTitle).toBeUndefined();
    });

    it('sets rawTitle and cleans title when parser strips noise without extracting author', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Some Random Title [MP3] [ENG]', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('random');
      expect(results[0]!.title).toBe('Some Random Title');
      expect(results[0]!.rawTitle).toBe('Some Random Title [MP3] [ENG]');
      expect(results[0]!.author).toBeUndefined();
    });

    it('logs unparsed non-hash release names at debug level', async () => {
      const log = createMockLogger();
      const svc = new IndexerService(inject<Db>(db), inject<FastifyBaseLogger>(log));
      const searchSvc = new IndexerSearchService(inject<Db>(db), inject<FastifyBaseLogger>(log), svc);
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Some Random Title', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(svc, 'getAdapter').mockResolvedValue(mockAdapter as never);

      await searchSvc.searchAll('random');
      expect(log.debug).toHaveBeenCalledWith(
        expect.objectContaining({ rawTitle: 'Some Random Title' }),
        'Unparsed release name',
      );
    });
  });

  describe('fuzzy scoring', () => {
    it('sets matchScore on results when title context is provided', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Brandon Sanderson - The Way of Kings', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('sanderson', { title: 'The Way of Kings', author: 'Brandon Sanderson' });
      expect(results[0]!.matchScore).toBeDefined();
      expect(results[0]!.matchScore).toBeGreaterThan(0.5);
    });

    it('sorts results by matchScore descending when context is provided', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Completely Wrong Book', indexer: 'Torznab', protocol: 'torrent' },
          { title: 'Brandon Sanderson - The Way of Kings', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('sanderson', { title: 'The Way of Kings' });
      expect(results[0]!.title).toBe('The Way of Kings');
    });

    it('does not score or sort when no context is provided', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Book B', indexer: 'Torznab', protocol: 'torrent' },
          { title: 'Book A', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('books');
      expect(results[0]!.matchScore).toBeUndefined();
      expect(results[0]!.title).toBe('Book B');
    });
  });

  describe('FlareSolverr proxy support — search-side', () => {
    it('searchAll catches thrown proxy errors and continues to next indexer', async () => {
      const indexer2 = { ...mockIndexer, id: 2, name: 'Indexer2' };
      db.select.mockReturnValue(mockDbChain([mockIndexer, indexer2]));

      const proxyErrorAdapter = {
        search: vi.fn().mockRejectedValue(new Error('FlareSolverr proxy unreachable at http://proxy:8191')),
        test: vi.fn(),
      };
      const goodAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Found Book', indexer: 'Indexer2', protocol: 'torrent' }])),
        test: vi.fn(),
      };

      vi.spyOn(service, 'getAdapter')
        .mockResolvedValueOnce(proxyErrorAdapter as never)
        .mockResolvedValueOnce(goodAdapter as never);

      const results = await searchService.searchAll('test');
      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('Found Book');
    });
  });

  describe('proxy integration — search-side', () => {
    let proxyDb: ReturnType<typeof createMockDb>;
    let proxyService: IndexerService;
    let proxySearchService: IndexerSearchService;
    let mockSettingsService: ReturnType<typeof createMockSettingsService>;

    beforeEach(() => {
      proxyDb = createMockDb();
      mockSettingsService = createMockSettingsService({ network: { proxyUrl: 'socks5://proxy:1080' } });
      proxyService = new IndexerService(
        inject<Db>(proxyDb),
        inject<FastifyBaseLogger>(createMockLogger()),
        inject<SettingsService>(mockSettingsService),
      );
      proxySearchService = new IndexerSearchService(
        inject<Db>(proxyDb),
        inject<FastifyBaseLogger>(createMockLogger()),
        proxyService,
        inject<SettingsService>(mockSettingsService),
      );
    });

    it('searchAll uses proxy for proxy-enabled indexers', async () => {
      const proxyIndexer = createMockDbIndexer({
        settings: { hostname: 'audiobookbay.lu', pageLimit: 2, useProxy: true },
      });
      proxyDb.select.mockReturnValue(mockDbChain([proxyIndexer]));

      const mockAdapter = {
        type: 'abb',
        name: 'AudioBookBay',
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Proxied Book', indexer: 'ABB', protocol: 'torrent' }])),
        test: vi.fn(),
      };
      const createSpy = // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.spyOn(proxyService as any, 'createAdapter').mockReturnValue(mockAdapter as never);

      const results = await proxySearchService.searchAll('test');
      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('Proxied Book');
      expect(mockSettingsService.get).toHaveBeenCalledWith('network');
      expect(createSpy).toHaveBeenCalledWith(proxyIndexer, 'socks5://proxy:1080', expect.objectContaining({ onMamIdRotated: expect.any(Function) }));
    });

    it('searchAll catches ProxyError and continues with other indexers', async () => {
      const { ProxyError } = await import('@core/indexers/errors.js');
      const indexer1 = createMockDbIndexer({
        id: 1,
        settings: { hostname: 'audiobookbay.lu', pageLimit: 2, useProxy: true },
      });
      const indexer2 = createMockDbIndexer({ id: 2, name: 'Indexer2' });
      proxyDb.select.mockReturnValue(mockDbChain([indexer1, indexer2]));

      const proxyErrorAdapter = {
        search: vi.fn().mockRejectedValue(new ProxyError('SOCKS5 proxy connection refused')),
        test: vi.fn(),
      };
      const goodAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Good Book', indexer: 'Indexer2', protocol: 'torrent' }])),
        test: vi.fn(),
      };

      vi.spyOn(proxyService, 'getAdapter')
        .mockResolvedValueOnce(proxyErrorAdapter as never)
        .mockResolvedValueOnce(goodAdapter as never);

      const results = await proxySearchService.searchAll('test');
      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('Good Book');
    });
  });

  describe('logging improvements (#229)', () => {
    it('per-indexer search emits the canonical "Indexer search complete" summary with parse stats', async () => {
      const log = createMockLogger();
      const svc = new IndexerService(inject<Db>(db), inject<FastifyBaseLogger>(log));
      const searchSvc = new IndexerSearchService(inject<Db>(db), inject<FastifyBaseLogger>(log), svc);
      const mockResult = { title: 'Book', indexer: 'AudioBookBay', protocol: 'torrent' as const, downloadUrl: 'magnet:?xt=urn:btih:abc' };
      const mockAdapter = { type: 'abb', name: 'AudioBookBay', search: vi.fn().mockResolvedValue(searchResponse([mockResult])), test: vi.fn() };
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      vi.spyOn(svc, 'getAdapter').mockResolvedValue(mockAdapter as never);

      await searchSvc.searchAll('test');

      expect(log.debug).toHaveBeenCalledWith(
        expect.objectContaining({ indexer: 'AudioBookBay', type: 'abb', itemsObserved: 1, kept: 1 }),
        'Indexer search complete',
      );
      expect(log.debug).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'test', indexerCount: 1, perIndexerCounts: { AudioBookBay: 1 } }),
        'Search aggregated across indexers',
      );
    });

    it('per-indexer search that throws does not emit elapsed time log', async () => {
      const log = createMockLogger();
      const svc = new IndexerService(inject<Db>(db), inject<FastifyBaseLogger>(log));
      const searchSvc = new IndexerSearchService(inject<Db>(db), inject<FastifyBaseLogger>(log), svc);
      const mockAdapter = { type: 'abb', name: 'AudioBookBay', search: vi.fn().mockRejectedValue(new Error('timeout')), test: vi.fn() };
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      vi.spyOn(svc, 'getAdapter').mockResolvedValue(mockAdapter as never);

      await searchSvc.searchAll('test');

      expect(log.debug).not.toHaveBeenCalledWith(
        expect.objectContaining({ indexer: 'AudioBookBay', elapsedMs: expect.any(Number) }),
        'Indexer search completed',
      );
    });

    it('parseReleaseNames debug log includes indexerName field', async () => {
      const log = createMockLogger();
      const svc = new IndexerService(inject<Db>(db), inject<FastifyBaseLogger>(log));
      const searchSvc = new IndexerSearchService(inject<Db>(db), inject<FastifyBaseLogger>(log), svc);
      const unparseable = { title: 'Some Random Title Without Author Delimiter', indexer: 'AudioBookBay', protocol: 'torrent' as const, downloadUrl: 'magnet:?xt=urn:btih:abc' };
      const mockAdapter = { type: 'abb', name: 'AudioBookBay', search: vi.fn().mockResolvedValue(searchResponse([unparseable])), test: vi.fn() };
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      vi.spyOn(svc, 'getAdapter').mockResolvedValue(mockAdapter as never);

      await searchSvc.searchAll('test');

      expect(log.debug).toHaveBeenCalledWith(
        expect.objectContaining({ indexerName: 'AudioBookBay' }),
        'Unparsed release name',
      );
    });

    it('parseReleaseNames called from pollRss passes indexer name', async () => {
      const log = createMockLogger();
      const svc = new IndexerService(inject<Db>(db), inject<FastifyBaseLogger>(log));
      const searchSvc = new IndexerSearchService(inject<Db>(db), inject<FastifyBaseLogger>(log), svc);
      const torznabIndexer = createMockDbIndexer({ id: 1, name: 'Torznab', type: 'torznab', settings: { apiUrl: 'https://tracker.test', apiKey: 'key' } });
      const unparseable = { title: 'UnparseableTitle', indexer: 'Torznab', protocol: 'torrent' as const, downloadUrl: 'magnet:?xt=urn:btih:abc' };
      const mockAdapter = { type: 'torznab', name: 'Torznab', search: vi.fn().mockResolvedValue(searchResponse([unparseable])), test: vi.fn() };
      vi.spyOn(svc, 'getAdapter').mockResolvedValue(mockAdapter as never);

      await searchSvc.pollRss(torznabIndexer);

      expect(log.debug).toHaveBeenCalledWith(
        expect.objectContaining({ indexerName: 'Torznab' }),
        'Unparsed release name',
      );
    });
  });

  describe('searchAll — concurrent execution', () => {
    it('invokes second adapter before first resolves (proves concurrent fan-out)', async () => {
      const indexer2 = { ...mockIndexer, id: 2, name: 'Indexer2' };
      db.select.mockReturnValue(mockDbChain([mockIndexer, indexer2]));

      // Adapter1 blocks on a deferred promise; adapter2.search must run before adapter1 resolves.
      let resolveAdapter1!: (value: unknown) => void;
      const adapter1Promise = new Promise<unknown>((resolve) => { resolveAdapter1 = resolve; });

      const adapter1 = {
        search: vi.fn().mockReturnValue(adapter1Promise),
        test: vi.fn(),
      };
      const adapter2 = {
        search: vi.fn().mockImplementation(async () => {
          expect(adapter1.search).toHaveBeenCalledTimes(1);
          return searchResponse([{ title: 'Book2', indexer: 'Indexer2' }]);
        }),
        test: vi.fn(),
      };

      vi.spyOn(service, 'getAdapter')
        .mockResolvedValueOnce(adapter1 as never)
        .mockResolvedValueOnce(adapter2 as never);

      const searchPromise = searchService.searchAll('test');

      // Wait a tick so both adapter.search calls start before adapter1 resolves.
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(adapter2.search).toHaveBeenCalledTimes(1);

      resolveAdapter1(searchResponse([{ title: 'Book1', indexer: 'ABB' }]));
      const results = await searchPromise;
      expect(results).toHaveLength(2);
    });

    it('collects results from fulfilled indexers when one rejects', async () => {
      const indexer2 = { ...mockIndexer, id: 2, name: 'Indexer2' };
      db.select.mockReturnValue(mockDbChain([mockIndexer, indexer2]));

      const errorAdapter = {
        search: vi.fn().mockRejectedValue(new Error('Connection failed')),
        test: vi.fn(),
      };
      const goodAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book', indexer: 'Indexer2' }])),
        test: vi.fn(),
      };

      vi.spyOn(service, 'getAdapter')
        .mockResolvedValueOnce(errorAdapter as never)
        .mockResolvedValueOnce(goodAdapter as never);

      const results = await searchService.searchAll('test');
      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('Book');
    });

    it('returns empty array when all indexers reject', async () => {
      const indexer2 = { ...mockIndexer, id: 2, name: 'Indexer2' };
      db.select.mockReturnValue(mockDbChain([mockIndexer, indexer2]));

      const err1 = { search: vi.fn().mockRejectedValue(new Error('Timeout')), test: vi.fn() };
      const err2 = { search: vi.fn().mockRejectedValue(new Error('DNS')), test: vi.fn() };

      vi.spyOn(service, 'getAdapter')
        .mockResolvedValueOnce(err1 as never)
        .mockResolvedValueOnce(err2 as never);

      const results = await searchService.searchAll('test');
      expect(results).toEqual([]);
    });

    it('logs warning with err key for rejected indexers (Pino serialization)', async () => {
      const indexer2 = { ...mockIndexer, id: 2, name: 'Indexer2' };
      db.select.mockReturnValue(mockDbChain([mockIndexer, indexer2]));

      const failError = new Error('Connection refused');
      const errorAdapter = { search: vi.fn().mockRejectedValue(failError), test: vi.fn() };
      const goodAdapter = { search: vi.fn().mockResolvedValue(searchResponse([])), test: vi.fn() };

      const log = inject<FastifyBaseLogger>(createMockLogger());
      const svc = new IndexerService(inject<Db>(db), log);
      const searchSvc = new IndexerSearchService(inject<Db>(db), log, svc);
      vi.spyOn(svc, 'getAdapter')
        .mockResolvedValueOnce(errorAdapter as never)
        .mockResolvedValueOnce(goodAdapter as never);

      await searchSvc.searchAll('test');

      const errorCall = vi.mocked(log.warn).mock.calls.find(
        ([, msg]) => typeof msg === 'string' && msg.includes('Error searching indexer'),
      );
      expect(errorCall).toBeDefined();
      const [payload] = errorCall as [Record<string, unknown>, string];
      expect(payload.indexer).toBe(mockIndexer.name);
      // Must be the serialized object; lint cannot detect the original Error instance here.
      expect(payload.error).not.toBe(failError);
      expect(payload.error).not.toBeInstanceOf(Error);
      expect(payload.error).toEqual(
        expect.objectContaining({
          message: failError.message,
          type: 'Error',
          stack: expect.any(String),
        }),
      );
    });

    it('applies match scoring and sorting after concurrent collection', async () => {
      const indexer2 = { ...mockIndexer, id: 2, name: 'Indexer2' };
      db.select.mockReturnValue(mockDbChain([mockIndexer, indexer2]));

      const adapter1 = {
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Wrong Book', indexer: 'ABB' }])),
        test: vi.fn(),
      };
      const adapter2 = {
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'The Way of Kings', indexer: 'Indexer2', author: 'Sanderson' }])),
        test: vi.fn(),
      };

      vi.spyOn(service, 'getAdapter')
        .mockResolvedValueOnce(adapter1 as never)
        .mockResolvedValueOnce(adapter2 as never);

      const results = await searchService.searchAll('sanderson', { title: 'The Way of Kings', author: 'Sanderson' });
      expect(results[0]!.title).toBe('The Way of Kings');
    });

    it('works correctly with a single enabled indexer', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));

      const adapter = {
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book', indexer: 'ABB' }])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(adapter as never);

      const results = await searchService.searchAll('test');
      expect(results).toHaveLength(1);
      expect(results[0]!.title).toBe('Book');
    });
  });

  describe('searchAllStreaming', () => {
    const mockIndexer2 = createMockDbIndexer({ id: 2, name: 'MAM', type: 'myanonamouse' });

    it('calls onComplete for each successful indexer', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer, mockIndexer2]));

      const adapter1 = { search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book1', indexer: 'ABB' }])), test: vi.fn() };
      const adapter2 = { search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book2', indexer: 'MAM' }])), test: vi.fn() };
      let callCount = 0;
      vi.spyOn(service, 'getAdapter').mockImplementation(async () => {
        callCount++;
        return (callCount === 1 ? adapter1 : adapter2) as never;
      });

      const controllers = new Map<number, AbortController>();
      controllers.set(mockIndexer.id, new AbortController());
      controllers.set(2, new AbortController());

      const onComplete = vi.fn();
      const onError = vi.fn();

      const results = await searchService.searchAllStreaming('test', undefined, controllers, { onComplete, onError });

      expect(onComplete).toHaveBeenCalledTimes(2);
      expect(onComplete).toHaveBeenCalledWith(mockIndexer.id, mockIndexer.name, 1, expect.any(Number));
      expect(onComplete).toHaveBeenCalledWith(2, 'MAM', 1, expect.any(Number));
      expect(onError).not.toHaveBeenCalled();
      expect(results).toHaveLength(2);
    });

    it('calls onError for failed indexer and continues', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer, mockIndexer2]));

      const adapter1 = { search: vi.fn().mockRejectedValue(new Error('Timeout')), test: vi.fn() };
      const adapter2 = { search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book2', indexer: 'MAM' }])), test: vi.fn() };
      let callCount = 0;
      vi.spyOn(service, 'getAdapter').mockImplementation(async () => {
        callCount++;
        return (callCount === 1 ? adapter1 : adapter2) as never;
      });

      const controllers = new Map<number, AbortController>();
      controllers.set(mockIndexer.id, new AbortController());
      controllers.set(2, new AbortController());

      const onComplete = vi.fn();
      const onError = vi.fn();

      const results = await searchService.searchAllStreaming('test', undefined, controllers, { onComplete, onError });

      expect(onError).toHaveBeenCalledWith(mockIndexer.id, mockIndexer.name, 'Timeout', expect.any(Number));
      expect(onComplete).toHaveBeenCalledWith(2, 'MAM', 1, expect.any(Number));
      expect(results).toHaveLength(1);
    });

    it('excludes cancelled indexer results and calls onCancelled', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));

      // In-flight cancellation reaches the adapter; pre-aborted requests below must not.
      const controller = new AbortController();
      const adapter = {
        search: vi.fn().mockImplementation(() => {
          controller.abort();
          return Promise.reject(new DOMException('aborted', 'AbortError'));
        }),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(adapter as never);

      const controllers = new Map<number, AbortController>();
      controllers.set(mockIndexer.id, controller);

      const onComplete = vi.fn();
      const onError = vi.fn();
      const onCancelled = vi.fn();

      const results = await searchService.searchAllStreaming('test', undefined, controllers, { onComplete, onError, onCancelled });

      expect(onComplete).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onCancelled).toHaveBeenCalledWith(mockIndexer.id, mockIndexer.name);
      expect(results).toHaveLength(0);
    });

    // The query ladder reuses controllers; a pre-aborted indexer must skip the adapter and duplicate frames.
    it('skips an already-cancelled indexer before the adapter, emitting no frame (AC27)', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));

      const controller = new AbortController();
      controller.abort();
      const adapter = { search: vi.fn(), test: vi.fn() };
      const getAdapter = vi.spyOn(service, 'getAdapter').mockResolvedValue(adapter as never);

      const controllers = new Map<number, AbortController>();
      controllers.set(mockIndexer.id, controller);

      const onComplete = vi.fn();
      const onError = vi.fn();
      const onCancelled = vi.fn();

      const results = await searchService.searchAllStreaming('test', undefined, controllers, { onComplete, onError, onCancelled });

      // Without the pre-adapter guard this records a call and emits a duplicate cancellation frame.
      expect(getAdapter).not.toHaveBeenCalled();
      expect(adapter.search).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onCancelled).not.toHaveBeenCalled();
      expect(results).toHaveLength(0);
    });

    it('scores results when title provided', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));

      const adapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'The Way of Kings', author: 'Brandon Sanderson', indexer: 'ABB' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(adapter as never);

      const controllers = new Map<number, AbortController>();
      controllers.set(mockIndexer.id, new AbortController());

      const results = await searchService.searchAllStreaming(
        'way of kings',
        { title: 'The Way of Kings', author: 'Brandon Sanderson' },
        controllers,
        { onComplete: vi.fn(), onError: vi.fn() },
      );

      expect(results[0]!.matchScore).toBeDefined();
      expect(results[0]!.matchScore).toBeGreaterThan(0);
    });
  });

  // #2310 AC8/AC9/AC14: the outer search deadline is COMPOSED into each leg, never substituted for
  // the per-indexer controller, and its abort must not degrade into an empty result set.
  describe('outer deadline signal (#2310)', () => {
    const mockIndexer2 = createMockDbIndexer({ id: 2, name: 'MAM', type: 'myanonamouse' });

    function adapterCapturingSignal(results: Partial<SearchResult>[] = [{ title: 'Book1', indexer: 'ABB' }]) {
      const seen: Array<AbortSignal | undefined> = [];
      return {
        seen,
        adapter: {
          search: vi.fn().mockImplementation((_q: string, options?: { signal?: AbortSignal }) => {
            seen.push(options?.signal);
            return Promise.resolve(searchResponse(results));
          }),
          test: vi.fn(),
        },
      };
    }

    describe('searchAllStreaming', () => {
      it('composes the outer signal with the per-indexer controller in both directions', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const { seen, adapter } = adapterCapturingSignal();
        vi.spyOn(service, 'getAdapter').mockResolvedValue(adapter as never);

        const perIndexer = new AbortController();
        const outer = new AbortController();
        const controllers = new Map([[mockIndexer.id, perIndexer]]);

        await searchService.searchAllStreaming('test', undefined, controllers, { onComplete: vi.fn(), onError: vi.fn() }, outer.signal);

        const composed = seen[0]!;
        expect(composed).toBeInstanceOf(AbortSignal);
        expect(composed).not.toBe(outer.signal);
        expect(composed).not.toBe(perIndexer.signal);

        outer.abort();
        expect(composed.aborted).toBe(true);
        // The outer deadline must not read as a per-indexer cancellation.
        expect(perIndexer.signal.aborted).toBe(false);
      });

      it('does not abort the outer signal when one indexer is cancelled', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const { adapter } = adapterCapturingSignal();
        vi.spyOn(service, 'getAdapter').mockResolvedValue(adapter as never);

        const perIndexer = new AbortController();
        const outer = new AbortController();
        await searchService.searchAllStreaming('test', undefined, new Map([[mockIndexer.id, perIndexer]]), { onComplete: vi.fn(), onError: vi.fn() }, outer.signal);

        perIndexer.abort();
        expect(outer.signal.aborted).toBe(false);
      });

      it('passes a valid, never-aborted signal through when there is no per-indexer controller', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const { seen, adapter } = adapterCapturingSignal();
        vi.spyOn(service, 'getAdapter').mockResolvedValue(adapter as never);

        const outer = new AbortController();
        await searchService.searchAllStreaming('test', undefined, new Map(), { onComplete: vi.fn(), onError: vi.fn() }, outer.signal);

        expect(seen[0]).toBe(outer.signal);
        expect(seen[0]!.aborted).toBe(false);
      });

      it('propagates an outer-deadline abort instead of degrading to an empty result set', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer, mockIndexer2]));
        const outer = new AbortController();
        const boom = new DOMException('aborted', 'AbortError');
        const adapter = {
          search: vi.fn().mockImplementation(() => { outer.abort(); return Promise.reject(boom); }),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(adapter as never);

        const onCancelled = vi.fn();
        await expect(searchService.searchAllStreaming(
          'test', undefined,
          new Map([[mockIndexer.id, new AbortController()], [2, new AbortController()]]),
          { onComplete: vi.fn(), onError: vi.fn(), onCancelled },
          outer.signal,
        )).rejects.toBe(boom);
        expect(onCancelled).not.toHaveBeenCalled();
      });

      it('still routes a per-indexer cancellation to onCancelled while the others complete', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer, mockIndexer2]));
        const cancelled = new AbortController();
        const outer = new AbortController();
        let call = 0;
        vi.spyOn(service, 'getAdapter').mockImplementation(async () => {
          call++;
          if (call === 1) {
            return { search: vi.fn().mockImplementation(() => { cancelled.abort(); return Promise.reject(new DOMException('aborted', 'AbortError')); }), test: vi.fn() } as never;
          }
          return { search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book2', indexer: 'MAM' }])), test: vi.fn() } as never;
        });

        const onComplete = vi.fn();
        const onCancelled = vi.fn();
        const results = await searchService.searchAllStreaming(
          'test', undefined,
          new Map([[mockIndexer.id, cancelled], [2, new AbortController()]]),
          { onComplete, onError: vi.fn(), onCancelled },
          outer.signal,
        );

        expect(onCancelled).toHaveBeenCalledWith(mockIndexer.id, mockIndexer.name);
        expect(onComplete).toHaveBeenCalledWith(2, 'MAM', 1, expect.any(Number));
        expect(results).toHaveLength(1);
      });

      // F2: the verdict must be the signal's, not the settlements' shape. An adapter that ignores
      // the signal (or wins the race with it) fulfils, leaving every settlement fulfilled.
      it('propagates the abort even when every adapter FULFILS after the signal flips', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer, mockIndexer2]));
        const outer = new AbortController();
        vi.spyOn(service, 'getAdapter').mockResolvedValue({
          search: vi.fn().mockImplementation(() => {
            outer.abort();
            return Promise.resolve(searchResponse([{ title: 'Late Book', indexer: 'ABB' }]));
          }),
          test: vi.fn(),
        } as never);

        const onComplete = vi.fn();
        await expect(searchService.searchAllStreaming(
          'test', undefined,
          new Map([[mockIndexer.id, new AbortController()], [2, new AbortController()]]),
          { onComplete, onError: vi.fn(), onCancelled: vi.fn() },
          outer.signal,
        )).rejects.toMatchObject({ name: 'AbortError' });
      });

      it('still reports a genuine failure through onError under a live outer signal', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        vi.spyOn(service, 'getAdapter').mockResolvedValue({ search: vi.fn().mockRejectedValue(new Error('Timeout')), test: vi.fn() } as never);

        const onError = vi.fn();
        const results = await searchService.searchAllStreaming(
          'test', undefined, new Map([[mockIndexer.id, new AbortController()]]),
          { onComplete: vi.fn(), onError }, new AbortController().signal,
        );

        expect(onError).toHaveBeenCalledWith(mockIndexer.id, mockIndexer.name, 'Timeout', expect.any(Number));
        expect(results).toEqual([]);
      });
    });

    // #2310 AC14 — driven through the REAL SearchSessionManager, because the wiring under test is
    // between ITS controllers and the composed outer signal; a hand-built Map cannot see a
    // regression in how the manager creates, cancels, or cleans them up.
    describe('SearchSessionManager interaction', () => {
      it('cancels one indexer without touching the outer deadline, and the others still complete', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer, mockIndexer2]));
        const manager = new SearchSessionManager();
        const session = manager.create([
          { id: mockIndexer.id, name: mockIndexer.name },
          { id: 2, name: 'MAM' },
        ]);
        const outer = new AbortController();

        let call = 0;
        vi.spyOn(service, 'getAdapter').mockImplementation(async () => {
          call++;
          if (call === 1) {
            return {
              search: vi.fn().mockImplementation(() => {
                // The operator cancels this one indexer mid-search, through the manager.
                manager.cancel(session.sessionId, mockIndexer.id);
                return Promise.reject(new DOMException('aborted', 'AbortError'));
              }),
              test: vi.fn(),
            } as never;
          }
          return { search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book2', indexer: 'MAM' }])), test: vi.fn() } as never;
        });

        const onComplete = vi.fn();
        const onCancelled = vi.fn();
        const results = await searchService.searchAllStreaming(
          'test', undefined, session.controllers,
          { onComplete, onError: vi.fn(), onCancelled },
          outer.signal,
        );

        expect(onCancelled).toHaveBeenCalledWith(mockIndexer.id, mockIndexer.name);
        expect(onComplete).toHaveBeenCalledWith(2, 'MAM', 1, expect.any(Number));
        expect(results.map((r) => r.title)).toEqual(['Book2']);
        // The deadline is untouched: a per-indexer cancel must never look like an expiry.
        expect(outer.signal.aborted).toBe(false);
      });

      it('treats a cleanup that aborts every controller as cancellation, not as a deadline expiry', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer, mockIndexer2]));
        const manager = new SearchSessionManager();
        const session = manager.create([
          { id: mockIndexer.id, name: mockIndexer.name },
          { id: 2, name: 'MAM' },
        ]);
        const outer = new AbortController();

        vi.spyOn(service, 'getAdapter').mockResolvedValue({
          search: vi.fn().mockImplementation(() => {
            manager.cleanup(session.sessionId);
            return Promise.reject(new DOMException('aborted', 'AbortError'));
          }),
          test: vi.fn(),
        } as never);

        const onCancelled = vi.fn();
        const onError = vi.fn();
        // The whole-search verdict is a normal empty return — NOT the rejection an expiry produces.
        const results = await searchService.searchAllStreaming(
          'test', undefined, session.controllers,
          { onComplete: vi.fn(), onError, onCancelled },
          outer.signal,
        );

        expect(results).toEqual([]);
        expect(onCancelled).toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
        expect(outer.signal.aborted).toBe(false);
        expect([...session.controllers.values()].every((c) => c.signal.aborted)).toBe(true);
      });
    });

    describe('searchAllWithStatus', () => {
      it('forwards the signal into the options the adapter sees', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const { seen, adapter } = adapterCapturingSignal();
        vi.spyOn(service, 'getAdapter').mockResolvedValue(adapter as never);

        const outer = new AbortController();
        await searchService.searchAllWithStatus('test', { title: 'test', signal: outer.signal });

        expect(seen[0]).toBe(outer.signal);
      });

      it('rejects instead of reporting an outage when the signal is aborted', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const outer = new AbortController();
        const boom = new DOMException('aborted', 'AbortError');
        vi.spyOn(service, 'getAdapter').mockResolvedValue({
          search: vi.fn().mockImplementation(() => { outer.abort(); return Promise.reject(boom); }),
          test: vi.fn(),
        } as never);

        await expect(searchService.searchAllWithStatus('test', { title: 'test', signal: outer.signal }))
          .rejects.toBe(boom);
      });

      /**
       * #2539's downstream half. Now that a proxied adapter rethrows the caller's abort reason
       * verbatim instead of dressing it as a ProxyError, the service must still read it as a
       * cancellation — and it does, because the verdict is keyed on `signal.aborted`, never on the
       * error. A stub adapter is honest here for exactly that reason: nothing in this half depends
       * on the transport. The real-adapter, real-tunnel half lives in the SOCKS5 contract suite.
       */
      it('reports a rethrown abort reason as cancelled and records no indexer failure', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const outer = new AbortController();
        const reason = new Error('search deadline reached');
        vi.spyOn(service, 'getAdapter').mockResolvedValue({
          search: vi.fn().mockImplementation(() => { outer.abort(reason); return Promise.reject(reason); }),
          test: vi.fn(),
        } as never);
        const recordFailure = vi.spyOn(service, 'recordSearchFailure');
        const onOutcome = vi.fn();

        await expect(searchService.searchAllWithStatus('test', { title: 'test', signal: outer.signal }, { onOutcome }))
          .rejects.toBe(reason);

        expect(onOutcome).toHaveBeenCalledWith(mockIndexer.id, mockIndexer.name, { kind: 'cancelled' });
        expect(recordFailure).not.toHaveBeenCalled();
      });

      // Control: without it, a "treat everything as cancelled" regression is invisible — the
      // cancelled arm's assertions above pass just as well when nothing is ever a failure.
      it('control: a leg failing under a LIVE signal still records the failure and advances the breaker', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const outer = new AbortController();
        const boom = new Error('socket hang up');
        vi.spyOn(service, 'getAdapter').mockResolvedValue({
          search: vi.fn().mockRejectedValue(boom),
          test: vi.fn(),
        } as never);
        const recordFailure = vi.spyOn(service, 'recordSearchFailure');
        const onOutcome = vi.fn();

        await searchService.searchAllWithStatus('test', { title: 'test', signal: outer.signal }, { onOutcome });

        expect(outer.signal.aborted).toBe(false);
        expect(onOutcome).toHaveBeenCalledWith(mockIndexer.id, mockIndexer.name, expect.objectContaining({ kind: 'failed' }));
        expect(recordFailure).toHaveBeenCalledWith(mockIndexer.id, boom, expect.any(Number));
      });

      // F1: the aggregate twin of the streaming case above — no rejected settlement exists to find.
      it('rejects even when every adapter FULFILS after the signal flips', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const outer = new AbortController();
        vi.spyOn(service, 'getAdapter').mockResolvedValue({
          search: vi.fn().mockImplementation(() => {
            outer.abort();
            return Promise.resolve(searchResponse([{ title: 'Late Book', indexer: 'ABB' }]));
          }),
          test: vi.fn(),
        } as never);

        // Observation point: NOT "it settled" — a fulfilled-shaped answer here is exactly the bug.
        await expect(searchService.searchAllWithStatus('test', { title: 'test', signal: outer.signal }))
          .rejects.toMatchObject({ name: 'AbortError' });
      });

      it('still counts a genuine failure under a live signal', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        vi.spyOn(service, 'getAdapter').mockResolvedValue({
          search: vi.fn().mockRejectedValue(new Error('Timeout')), test: vi.fn(),
        } as never);

        const outcome = await searchService.searchAllWithStatus('test', { title: 'test', signal: new AbortController().signal });

        expect(outcome).toEqual({ results: [], succeeded: 0, failed: 1, skipped: [] });
      });

      it('forwards the signal to the pre-search refresh hook', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const refreshStatus = vi.fn().mockResolvedValue(null);
        vi.spyOn(service, 'getAdapter').mockResolvedValue({
          search: vi.fn().mockResolvedValue(searchResponse([])), test: vi.fn(), refreshStatus,
        } as never);

        const outer = new AbortController();
        await searchService.searchAllWithStatus('test', { title: 'test', signal: outer.signal });

        expect(refreshStatus).toHaveBeenCalledWith(outer.signal);
      });
    });
  });

  // Settlement counts distinguish answered zero from outage; [] alone would burn the ladder budget and cooldown.
  describe('searchAllWithStatus (#2104 D16)', () => {
    const secondIndexer = createMockDbIndexer({ id: 2, name: 'MAM', type: 'myanonamouse' });

    it('reports one succeeded and one failed when a single indexer rejects', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer, secondIndexer]));
      vi.spyOn(service, 'getAdapter').mockImplementation(async (indexer: { id: number }) =>
        (indexer.id === mockIndexer.id
          ? { search: vi.fn().mockRejectedValue(new Error('boom')), test: vi.fn() }
          : { search: vi.fn().mockResolvedValue(searchResponse([{ title: 'A', indexer: 'MAM' }])), test: vi.fn() }) as never,
      );

      const { results, succeeded, failed } = await searchService.searchAllWithStatus('test');

      expect(succeeded).toBe(1);
      expect(failed).toBe(1);
      expect(results).toHaveLength(1);
    });

    it('reports succeeded > 0 with an empty aggregate for a genuine, answered zero', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      vi.spyOn(service, 'getAdapter').mockResolvedValue({ search: vi.fn().mockResolvedValue(searchResponse([])), test: vi.fn() } as never);

      expect(await searchService.searchAllWithStatus('test')).toEqual({ results: [], succeeded: 1, failed: 0, skipped: [] });
    });

    it('reports succeeded 0 when every indexer rejects — indistinguishable from a zero without it', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer, secondIndexer]));
      vi.spyOn(service, 'getAdapter').mockResolvedValue({ search: vi.fn().mockRejectedValue(new Error('boom')), test: vi.fn() } as never);

      expect(await searchService.searchAllWithStatus('test')).toEqual({ results: [], succeeded: 0, failed: 2, skipped: [] });
    });

    it('reports succeeded 0 when the query normalizes away, preserving the short-circuit', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      expect(await searchService.searchAllWithStatus('...')).toEqual({ results: [], succeeded: 0, failed: 0, skipped: [] });
    });

    it('leaves searchAll returning the bare array so pre-#2104 callers are untouched', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      vi.spyOn(service, 'getAdapter').mockResolvedValue({
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'A', indexer: 'AudioBookBay' }])),
        test: vi.fn(),
      } as never);

      const results = await searchService.searchAll('test');
      expect(Array.isArray(results)).toBe(true);
      expect(results).toHaveLength(1);
    });
  });

  // An author-dropping transport rung must retain the canonical author for ranking.
  describe('rankingAuthor (#2104 D8)', () => {
    const rank = async (options: Parameters<typeof searchService.searchAll>[1]) => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      vi.spyOn(service, 'getAdapter').mockResolvedValue({
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'The Way of Kings', author: 'Someone Else', indexer: 'ABB' },
          { title: 'The Way of Kings', author: 'Brandon Sanderson', indexer: 'ABB' },
        ])),
        test: vi.fn(),
      } as never);
      return (await searchService.searchAll('way of kings', options)).map((r) => r.author);
    };

    it('ranks an author-OFF transport rung exactly as rung 1 ranks it', async () => {
      const rungOne = await rank({ title: 'The Way of Kings', author: 'Brandon Sanderson' });
      const authorOff = await rank({ title: 'The Way of Kings', author: undefined, rankingAuthor: 'Brandon Sanderson' });

      expect(rungOne).toEqual(['Brandon Sanderson', 'Someone Else']);
      // Dropping rankingAuthor makes these tie and restores adapter order.
      expect(authorOff).toEqual(rungOne);
    });

    it('falls back to the transport author when rankingAuthor is absent', async () => {
      expect(await rank({ title: 'The Way of Kings', author: 'Brandon Sanderson' }))
        .toEqual(['Brandon Sanderson', 'Someone Else']);
    });
  });

  describe('#372 — pre-search refresh (searchAll)', () => {
    const mamIndexer = createMockDbIndexer({
      id: 10, name: 'MAM', type: 'myanonamouse',
      settings: { mamId: 'test', searchLanguages: [1], searchType: 'active', isVip: true, classname: 'VIP' },
    });

    it('calls refreshStatus() before search() for MAM adapter', async () => {
      db.select.mockReturnValue(mockDbChain([mamIndexer]));
      const callOrder: string[] = [];
      const mockAdapter = {
        type: 'myanonamouse',
        name: 'MAM',
        refreshStatus: vi.fn().mockImplementation(() => { callOrder.push('refresh'); return Promise.resolve({ isVip: true, classname: 'VIP' }); }),
        search: vi.fn().mockImplementation(() => { callOrder.push('search'); return Promise.resolve([]); }),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);
      await searchService.searchAll('test');
      expect(callOrder).toEqual(['refresh', 'search']);
    });

    it('skips search when refreshStatus() returns Mouse class', async () => {
      db.select.mockReturnValue(mockDbChain([mamIndexer]));
      const mockAdapter = {
        type: 'myanonamouse', name: 'MAM',
        refreshStatus: vi.fn().mockResolvedValue({ isVip: false, classname: 'Mouse' }),
        search: vi.fn().mockResolvedValue(searchResponse([])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);
      db.update.mockReturnValue(mockDbChain([mamIndexer]));
      db.select.mockReturnValue(mockDbChain([mamIndexer]));
      const results = await searchService.searchAll('test');
      expect(mockAdapter.search).not.toHaveBeenCalled();
      expect(results).toEqual([]);
    });

    it('proceeds with search when refreshStatus() throws (network error)', async () => {
      db.select.mockReturnValue(mockDbChain([mamIndexer]));
      const mockAdapter = {
        type: 'myanonamouse', name: 'MAM',
        refreshStatus: vi.fn().mockRejectedValue(new Error('Network error')),
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book', indexer: 'MAM', protocol: 'torrent' as const }])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);
      const results = await searchService.searchAll('test');
      expect(mockAdapter.search).toHaveBeenCalled();
      expect(results).toHaveLength(1);
    });

    it('proceeds with search when refreshStatus() returns null', async () => {
      db.select.mockReturnValue(mockDbChain([mamIndexer]));
      const mockAdapter = {
        type: 'myanonamouse', name: 'MAM',
        refreshStatus: vi.fn().mockResolvedValue(null),
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book', indexer: 'MAM', protocol: 'torrent' as const }])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);
      const results = await searchService.searchAll('test');
      expect(mockAdapter.search).toHaveBeenCalled();
      expect(results).toHaveLength(1);
    });

    it('calls search() directly for non-MAM adapter (no refreshStatus method)', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        type: 'abb', name: 'ABB',
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book', indexer: 'ABB', protocol: 'torrent' as const }])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);
      const results = await searchService.searchAll('test');
      expect(mockAdapter.search).toHaveBeenCalled();
      expect(results).toHaveLength(1);
    });

    it('persists updated isVip/classname when class changes (VIP → Power User)', async () => {
      db.select.mockReturnValue(mockDbChain([mamIndexer]));
      const mockAdapter = {
        type: 'myanonamouse', name: 'MAM',
        refreshStatus: vi.fn().mockResolvedValue({ isVip: false, classname: 'Power User' }),
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book', indexer: 'MAM', protocol: 'torrent' as const }])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);
      const persistSpy = vi.spyOn(service, 'persistObservedSettings').mockResolvedValue(mamIndexer as never);
      const clearingSpy = vi.spyOn(service, 'update');
      const results = await searchService.searchAll('test');
      expect(persistSpy).toHaveBeenCalledWith(10, expect.objectContaining({ isVip: false, classname: 'Power User' }));
      // #2376 AC17: this write lands mid-leg, after the gate was reserved — routing it through
      // the clearing mutator would bump the generation and discard this leg's own outcome.
      expect(clearingSpy).not.toHaveBeenCalled();
      expect(mockAdapter.search).toHaveBeenCalled();
      expect(results).toHaveLength(1);
    });

    it('does not write to DB when refreshStatus() returns same class as stored', async () => {
      db.select.mockReturnValue(mockDbChain([mamIndexer]));
      const mockAdapter = {
        type: 'myanonamouse', name: 'MAM',
        refreshStatus: vi.fn().mockResolvedValue({ isVip: true, classname: 'VIP' }),
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book', indexer: 'MAM', protocol: 'torrent' as const }])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);
      const updateSpy = vi.spyOn(service, 'persistObservedSettings').mockResolvedValue(mamIndexer as never);
      const results = await searchService.searchAll('test');
      expect(updateSpy).not.toHaveBeenCalled();
      expect(mockAdapter.search).toHaveBeenCalled();
      expect(results).toHaveLength(1);
    });

    it('other indexers still return results when Mouse indexer is skipped', async () => {
      const abbIndexer = createMockDbIndexer({ id: 2, name: 'ABB', type: 'abb' });
      db.select.mockReturnValue(mockDbChain([mamIndexer, abbIndexer]));
      const mouseAdapter = {
        type: 'myanonamouse', name: 'MAM',
        refreshStatus: vi.fn().mockResolvedValue({ isVip: false, classname: 'Mouse' }),
        search: vi.fn(),
        test: vi.fn(),
      };
      const abbAdapter = {
        type: 'abb', name: 'ABB',
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book', indexer: 'ABB', protocol: 'torrent' as const }])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter')
        .mockResolvedValueOnce(mouseAdapter as never)
        .mockResolvedValueOnce(abbAdapter as never);
      db.update.mockReturnValue(mockDbChain([mamIndexer]));
      const results = await searchService.searchAll('test');
      expect(mouseAdapter.search).not.toHaveBeenCalled();
      expect(abbAdapter.search).toHaveBeenCalled();
      expect(results).toHaveLength(1);
    });
  });

  describe('#372 — searchAllStreaming Mouse error', () => {
    const mamIndexer = createMockDbIndexer({
      id: 10, name: 'MAM', type: 'myanonamouse',
      settings: { mamId: 'test', searchLanguages: [1], searchType: 'active', isVip: true, classname: 'VIP' },
    });

    it('fires onError callback with "Searches disabled — Mouse class" message', async () => {
      db.select.mockReturnValue(mockDbChain([mamIndexer]));
      const mouseAdapter = {
        type: 'myanonamouse', name: 'MAM',
        refreshStatus: vi.fn().mockResolvedValue({ isVip: false, classname: 'Mouse' }),
        search: vi.fn(),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mouseAdapter as never);
      db.update.mockReturnValue(mockDbChain([mamIndexer]));

      const onError = vi.fn();
      const onComplete = vi.fn();
      const controllers = new Map([[10, new AbortController()]]);
      await searchService.searchAllStreaming('test', undefined, controllers, { onComplete, onError });
      expect(onError).toHaveBeenCalledWith(10, 'MAM', 'Searches disabled — Mouse class', expect.any(Number));
      expect(mouseAdapter.search).not.toHaveBeenCalled();
    });

    it('other indexers in same streaming search still complete normally', async () => {
      const abbIndexer = createMockDbIndexer({ id: 2, name: 'ABB', type: 'abb' });
      db.select.mockReturnValue(mockDbChain([mamIndexer, abbIndexer]));
      const mouseAdapter = {
        type: 'myanonamouse', name: 'MAM',
        refreshStatus: vi.fn().mockResolvedValue({ isVip: false, classname: 'Mouse' }),
        search: vi.fn(),
        test: vi.fn(),
      };
      const abbAdapter = {
        type: 'abb', name: 'ABB',
        search: vi.fn().mockResolvedValue(searchResponse([{ title: 'Book', indexer: 'ABB', protocol: 'torrent' as const }])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter')
        .mockResolvedValueOnce(mouseAdapter as never)
        .mockResolvedValueOnce(abbAdapter as never);
      db.update.mockReturnValue(mockDbChain([mamIndexer]));

      const onError = vi.fn();
      const onComplete = vi.fn();
      const controllers = new Map([[10, new AbortController()], [2, new AbortController()]]);
      const results = await searchService.searchAllStreaming('test', undefined, controllers, { onComplete, onError });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(results).toHaveLength(1);
    });
  });

  describe('searchAll() language injection', () => {
    let settingsService: ReturnType<typeof createMockSettingsService>;
    let langService: IndexerService;
    let langSearchService: IndexerSearchService;

    beforeEach(() => {
      settingsService = createMockSettingsService({ metadata: { audibleRegion: 'us', languages: ['english', 'french'] } });
      langService = new IndexerService(
        inject<Db>(db),
        inject<FastifyBaseLogger>(createMockLogger()),
        inject<SettingsService>(settingsService),
      );
      langSearchService = new IndexerSearchService(
        inject<Db>(db),
        inject<FastifyBaseLogger>(createMockLogger()),
        langService,
        inject<SettingsService>(settingsService),
      );
    });

    it('reads metadata.languages from settingsService when options.languages absent', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        type: 'abb',
        name: 'AudioBookBay',
        search: vi.fn().mockResolvedValue(searchResponse([])),
        test: vi.fn(),
      };
      vi.spyOn(langService, 'getAdapter').mockResolvedValue(mockAdapter as never);

      await langSearchService.searchAll('sanderson');

      expect(settingsService.get).toHaveBeenCalledWith('metadata');
      expect(mockAdapter.search).toHaveBeenCalledWith(
        'sanderson',
        expect.objectContaining({ languages: ['english', 'french'] }),
      );
    });

    it('preserves explicit caller-supplied options.languages', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        type: 'abb',
        name: 'AudioBookBay',
        search: vi.fn().mockResolvedValue(searchResponse([])),
        test: vi.fn(),
      };
      vi.spyOn(langService, 'getAdapter').mockResolvedValue(mockAdapter as never);

      await langSearchService.searchAll('sanderson', { languages: ['german'] });

      expect(mockAdapter.search).toHaveBeenCalledWith(
        'sanderson',
        expect.objectContaining({ languages: ['german'] }),
      );
    });
  });

  describe('searchAllStreaming() language injection', () => {
    let settingsService: ReturnType<typeof createMockSettingsService>;
    let langService: IndexerService;
    let langSearchService: IndexerSearchService;

    beforeEach(() => {
      settingsService = createMockSettingsService({ metadata: { audibleRegion: 'us', languages: ['english', 'french'] } });
      langService = new IndexerService(
        inject<Db>(db),
        inject<FastifyBaseLogger>(createMockLogger()),
        inject<SettingsService>(settingsService),
      );
      langSearchService = new IndexerSearchService(
        inject<Db>(db),
        inject<FastifyBaseLogger>(createMockLogger()),
        langService,
        inject<SettingsService>(settingsService),
      );
    });

    it('injects metadata.languages into adapter options', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        type: 'abb',
        name: 'AudioBookBay',
        search: vi.fn().mockResolvedValue(searchResponse([])),
        test: vi.fn(),
      };
      vi.spyOn(langService, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const controllers = new Map([[mockIndexer.id, new AbortController()]]);
      const onComplete = vi.fn();
      const onError = vi.fn();

      await langSearchService.searchAllStreaming('sanderson', undefined, controllers, { onComplete, onError });

      expect(settingsService.get).toHaveBeenCalledWith('metadata');
      expect(mockAdapter.search).toHaveBeenCalledWith(
        'sanderson',
        expect.objectContaining({ languages: ['english', 'french'] }),
      );
    });

    it('preserves per-indexer abort signal alongside injected languages', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        type: 'abb',
        name: 'AudioBookBay',
        search: vi.fn().mockResolvedValue(searchResponse([])),
        test: vi.fn(),
      };
      vi.spyOn(langService, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const controller = new AbortController();
      const controllers = new Map([[mockIndexer.id, controller]]);
      const onComplete = vi.fn();
      const onError = vi.fn();

      await langSearchService.searchAllStreaming('sanderson', undefined, controllers, { onComplete, onError });

      const searchCall = mockAdapter.search.mock.calls[0]![1];
      expect(searchCall.languages).toEqual(['english', 'french']);
      expect(searchCall.signal).toBe(controller.signal);
    });
  });

  describe('indexerPriority mapping (#394)', () => {
    it('searchAll attaches indexerPriority from the indexer record to each mapped result', async () => {
      const highPriorityIndexer = createMockDbIndexer({ id: 5, priority: 10 });
      db.select.mockReturnValue(mockDbChain([highPriorityIndexer]));
      const mockAdapter = {
        type: 'abb',
        name: 'AudioBookBay',
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Book One', indexer: 'AudioBookBay', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('test');
      expect(results[0]!.indexerPriority).toBe(10);
    });

    it('searchAllStreaming attaches indexerPriority from the indexer record to each mapped result', async () => {
      const streamIndexer = createMockDbIndexer({ id: 3, priority: 25 });
      db.select.mockReturnValue(mockDbChain([streamIndexer]));
      const mockAdapter = {
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Book One', indexer: 'ABB', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const controllers = new Map<number, AbortController>();
      controllers.set(3, new AbortController());
      const onComplete = vi.fn();
      const onError = vi.fn();

      const results = await searchService.searchAllStreaming('test', undefined, controllers, { onComplete, onError });
      expect(results[0]!.indexerPriority).toBe(25);
    });

    it('pollRss attaches indexerPriority from the indexer record to each mapped result', async () => {
      const rssIndexer = createMockDbIndexer({ id: 7, priority: 75, name: 'Torznab', type: 'torznab', settings: { apiUrl: 'https://tracker.test', apiKey: 'key' } });
      const mockAdapter = {
        type: 'torznab',
        name: 'Torznab',
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Author A - Book One', indexer: 'Torznab', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const { results } = await searchService.pollRss(rssIndexer);
      expect(results[0]!.indexerPriority).toBe(75);
    });

    it('indexer with default priority (50) produces results with indexerPriority: 50', async () => {
      db.select.mockReturnValue(mockDbChain([mockIndexer]));
      const mockAdapter = {
        type: 'abb',
        name: 'AudioBookBay',
        search: vi.fn().mockResolvedValue(searchResponse([
          { title: 'Book One', indexer: 'AudioBookBay', protocol: 'torrent' },
        ])),
        test: vi.fn(),
      };
      vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

      const results = await searchService.searchAll('test');
      expect(results[0]!.indexerPriority).toBe(50);
    });
  });

  describe('#1015 — centralized indexer-query cleaning', () => {
    describe('searchAll — transport cleaning', () => {
      it('passes a cleaned transportQuery to adapter.search for parens/colon input', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        await searchService.searchAll('Blood Ties (World of Warcraft: Midnight)');

        expect(mockAdapter.search).toHaveBeenCalledWith(
          'Blood Ties World of Warcraft Midnight',
          { queryWithApostrophes: 'Blood Ties World of Warcraft Midnight' },
        );
      });

      it('#1904 strips a trailing "?" from the transportQuery (MAM specimen)', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        await searchService.searchAll('Is She Really Going Out with Him? Sophie Cousens');

        expect(mockAdapter.search).toHaveBeenCalledWith(
          'Is She Really Going Out with Him Sophie Cousens',
          { queryWithApostrophes: 'Is She Really Going Out with Him Sophie Cousens' },
        );
      });

      // #2422 — the transport query still has its apostrophes deleted; the option carries the
      // form ABB needs, derived from this call's own raw query when no caller supplied one.
      it('derives queryWithApostrophes from the raw query, keeping the apostrophe the transport query lost', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        await searchService.searchAll("A Dragon Rider’s Guide (Unabridged) Julia Huni");

        const [transportQuery, passedOptions] = mockAdapter.search.mock.calls[0]!;
        expect(transportQuery).toBe('A Dragon Riders Guide Unabridged Julia Huni');
        expect(passedOptions.queryWithApostrophes).toBe("A Dragon Rider's Guide Unabridged Julia Huni");
      });

      it('prefers a caller-supplied queryWithApostrophes over the derived one', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        await searchService.searchAll('a dragon riders guide', {
          title: 'A Dragon Rider’s Guide',
          queryWithApostrophes: "a dragon rider's guide",
        });

        const passedOptions = mockAdapter.search.mock.calls[0]![1];
        expect(passedOptions.queryWithApostrophes).toBe("a dragon rider's guide");
      });

      it('#1904 drops apostrophes in options.author without splitting the token', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        await searchService.searchAll('Trouble', {
          title: 'Trouble',
          author: "Fintan O'Toole",
        });

        const passedOptions = mockAdapter.search.mock.calls[0]![1];
        expect(passedOptions.author).toBe('Fintan OToole');
      });

      it('cleans options.author dotted initials before passing to adapter.search', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        await searchService.searchAll('The Big Door Prize', {
          title: 'The Big Door Prize',
          author: 'M. O. Walsh',
        });

        expect(mockAdapter.search).toHaveBeenCalledWith(
          'The Big Door Prize',
          expect.objectContaining({
            title: 'The Big Door Prize',
            author: 'M O Walsh',
          }),
        );
      });

      it('cleans options.title before passing to adapter.search (forward-compat)', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        await searchService.searchAll('Dune Messiah', { title: 'Dune: Messiah' });

        const passedOptions = mockAdapter.search.mock.calls[0]![1];
        expect(passedOptions.title).toBe('Dune Messiah');
      });

      it('preserves limit and languages on cleaned options', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        await searchService.searchAll('test', {
          title: 'Dune: Messiah',
          limit: 25,
          languages: ['english'],
        });

        const passedOptions = mockAdapter.search.mock.calls[0]![1];
        expect(passedOptions.title).toBe('Dune Messiah');
        expect(passedOptions.limit).toBe(25);
        expect(passedOptions.languages).toEqual(['english']);
      });
    });

    describe('searchAllStreaming — transport cleaning', () => {
      it('passes a cleaned transportQuery to adapter.search', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        const controllers = new Map([[mockIndexer.id, new AbortController()]]);
        await searchService.searchAllStreaming(
          'Blood Ties (World of Warcraft: Midnight)',
          undefined,
          controllers,
          { onComplete: vi.fn(), onError: vi.fn() },
        );

        expect(mockAdapter.search.mock.calls[0]![0]).toBe(
          'Blood Ties World of Warcraft Midnight',
        );
      });

      it('preserves per-indexer signal alongside cleaned options', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        const controller = new AbortController();
        const controllers = new Map([[mockIndexer.id, controller]]);

        await searchService.searchAllStreaming(
          'test',
          { title: 'Dune: Messiah', author: 'M. O. Walsh' },
          controllers,
          { onComplete: vi.fn(), onError: vi.fn() },
        );

        const passedOptions = mockAdapter.search.mock.calls[0]![1];
        expect(passedOptions.title).toBe('Dune Messiah');
        expect(passedOptions.author).toBe('M O Walsh');
        expect(passedOptions.signal).toBe(controller.signal);
      });
    });

    describe('ranking context stays raw', () => {
      it('searchAll: matchScore is 1.0 for exact-match raw context with dots (NOT cleaned)', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([
            { title: '11.22.63', indexer: 'ABB', protocol: 'torrent' },
          ])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        const results = await searchService.searchAll('11.22.63', { title: '11.22.63' });

        expect(results[0]!.matchScore).toBe(1);
      });

      it('searchAll: matchScore is 1.0 for exact-match raw author context with dotted initials', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([
            { title: 'The Big Door Prize', author: 'M. O. Walsh', indexer: 'ABB', protocol: 'torrent' },
          ])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        const results = await searchService.searchAll('The Big Door Prize', {
          title: 'The Big Door Prize',
          author: 'M. O. Walsh',
        });

        expect(results[0]!.matchScore).toBe(1);
      });

      it('#1904 searchAll: matchScore is 1.0 for exact-match raw context with a "?" (NOT cleaned)', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([
            { title: 'Is She Really Going Out with Him?', indexer: 'ABB', protocol: 'torrent' },
          ])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        const results = await searchService.searchAll(
          'Is She Really Going Out with Him Sophie Cousens',
          { title: 'Is She Really Going Out with Him?' },
        );

        // Transport is cleaned; ranking retains raw punctuation context.
        expect(mockAdapter.search.mock.calls[0]![0]).toBe(
          'Is She Really Going Out with Him Sophie Cousens',
        );
        expect(results[0]!.matchScore).toBe(1);
      });

      it('searchAllStreaming: matchScore is 1.0 for exact-match raw context with dots', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn().mockResolvedValue(searchResponse([
            { title: '11.22.63', indexer: 'ABB', protocol: 'torrent' },
          ])),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        const controllers = new Map([[mockIndexer.id, new AbortController()]]);
        const results = await searchService.searchAllStreaming(
          '11.22.63',
          { title: '11.22.63' },
          controllers,
          { onComplete: vi.fn(), onError: vi.fn() },
        );

        expect(results[0]!.matchScore).toBe(1);
      });
    });

    describe('empty-query short-circuit', () => {
      it('searchAll returns [] without calling adapter when query cleans to empty', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn(),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        const results = await searchService.searchAll('()');

        expect(results).toEqual([]);
        expect(mockAdapter.search).not.toHaveBeenCalled();
      });

      it('#1904 searchAll short-circuits when a "?!"-only query cleans to empty (no adapter call)', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn(),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        const results = await searchService.searchAll('?!');

        expect(results).toEqual([]);
        expect(mockAdapter.search).not.toHaveBeenCalled();
      });

      it('searchAllStreaming returns [] and fires no callbacks when query cleans to empty', async () => {
        db.select.mockReturnValue(mockDbChain([mockIndexer]));
        const mockAdapter = {
          type: 'abb', name: 'AudioBookBay',
          search: vi.fn(),
          test: vi.fn(),
        };
        vi.spyOn(service, 'getAdapter').mockResolvedValue(mockAdapter as never);

        const onComplete = vi.fn();
        const onError = vi.fn();
        const onCancelled = vi.fn();
        const controllers = new Map([[mockIndexer.id, new AbortController()]]);

        const results = await searchService.searchAllStreaming(
          '...',
          undefined,
          controllers,
          { onComplete, onError, onCancelled },
        );

        expect(results).toEqual([]);
        expect(mockAdapter.search).not.toHaveBeenCalled();
        expect(onComplete).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
        expect(onCancelled).not.toHaveBeenCalled();
      });

      it('searchAll empty-query short-circuit logs the unified canonical message with context: "searchAll"', async () => {
        const log = createMockLogger();
        const svc = new IndexerService(inject<Db>(db), inject<FastifyBaseLogger>(log));
        const searchSvc = new IndexerSearchService(inject<Db>(db), inject<FastifyBaseLogger>(log), svc);
        db.select.mockReturnValue(mockDbChain([mockIndexer]));

        await searchSvc.searchAll('()');

        expect(log.debug).toHaveBeenCalledWith(
          { originalQuery: '()', context: 'searchAll' },
          'Search skipped — query empty after normalization',
        );
      });

      it('searchAllStreaming empty-query short-circuit logs the unified canonical message with context: "searchAllStreaming"', async () => {
        const log = createMockLogger();
        const svc = new IndexerService(inject<Db>(db), inject<FastifyBaseLogger>(log));
        const searchSvc = new IndexerSearchService(inject<Db>(db), inject<FastifyBaseLogger>(log), svc);
        db.select.mockReturnValue(mockDbChain([mockIndexer]));

        await searchSvc.searchAllStreaming(
          '...',
          undefined,
          new Map([[mockIndexer.id, new AbortController()]]),
          { onComplete: vi.fn(), onError: vi.fn(), onCancelled: vi.fn() },
        );

        expect(log.debug).toHaveBeenCalledWith(
          { originalQuery: '...', context: 'searchAllStreaming' },
          'Search skipped — query empty after normalization',
        );
      });
    });
  });
});
