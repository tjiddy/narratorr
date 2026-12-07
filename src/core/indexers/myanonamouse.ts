import type { z } from 'zod';
import {
  rawTitleBytesHex,
  type IndexerAdapter,
  type IndexerParseTrace,
  type IndexerSearchResponse,
  type ResolveDownloadContext,
  type ResolveDownloadResult,
  type SearchOptions,
  type SearchResult,
} from './types.js';
import { IndexerAuthError, IndexerError, ProxyError, httpStatusError } from './errors.js';
import { classifyProxiedFetchError, createProxyAgent, resolveProxyIp } from './proxy.js';
import { fetchWithOptionalDispatcher, type DispatcherFetchInit } from '../utils/network-service.js';
import { normalizeLanguage } from '../utils/language-codes.js';
import { readUnsatisfiedStatus, type UnsatisfiedStatus } from '../utils/mam-unsatisfied.js';
import { MAM_LANGUAGES } from '@shared/indexer-registry.js';
import { getUserAgent } from '@shared/user-agent.js';
import type { WedgeMode } from '@shared/schemas/indexer.js';
import { getErrorMessage } from '@shared/error-message.js';
import { normalizeBaseUrl } from '@shared/normalize-base-url.js';
import { parseDoubleEncodedNames, parseMamSize, isMamFreeleech, readRotatedMamId } from './mam-helpers.js';
import { normalizeFormat } from './normalize-format.js';
import {
  MAM_TORRENT_SENTINEL_PREFIX,
  parseTorrentIdFromContext,
} from './mam-wedge.js';
import { mamThrottle } from './mam-throttle.js';
import {
  mamSearchResponseSchema,
  mamUserStatusSchema,
  type MAMSearchResult,
} from './mam-schemas.js';

export interface MAMConfig {
  mamId: string;
  baseUrl?: string | undefined;
  proxyUrl?: string | undefined;
  searchLanguages: number[];
  searchType: string;
  isVip?: boolean | undefined;
  useFreeleechWedge?: WedgeMode | undefined;
  /**
   * Persist a rotated mam_id. `expected` is the value last confirmed stored, so the writer can
   * refuse to clobber a value the operator replaced meanwhile. Resolve true only if it was written.
   */
  onMamIdRotated?: ((expected: string, next: string) => Promise<boolean>) | undefined;
}

const DEFAULT_BASE_URL = 'https://www.myanonamouse.net';
import { INDEXER_TIMEOUT_MS } from '../utils/constants.js';

function orUndef<T>(value: T | null | undefined): T | undefined {
  return value ?? undefined;
}

export class MyAnonamouseIndexer implements IndexerAdapter {
  readonly type = 'myanonamouse';
  readonly name: string;
  private baseUrl: string;
  private mamId: string;
  private storedMamId: string;
  private onMamIdRotated: MAMConfig['onMamIdRotated'];
  private proxyUrl?: string;
  private searchLanguages: number[];
  private searchType: string;
  private isVip?: boolean;
  private useFreeleechWedge: WedgeMode;

  constructor(config: MAMConfig, name?: string) {
    this.mamId = config.mamId;
    this.storedMamId = config.mamId;
    this.onMamIdRotated = config.onMamIdRotated;
    this.baseUrl = normalizeBaseUrl(config.baseUrl || DEFAULT_BASE_URL);
    if (config.proxyUrl !== undefined) this.proxyUrl = config.proxyUrl;
    this.searchLanguages = config.searchLanguages;
    this.searchType = config.searchType;
    if (config.isVip !== undefined) this.isVip = config.isVip;
    this.useFreeleechWedge = config.useFreeleechWedge ?? 'never';
    this.name = name || 'MyAnonamouse';
  }

  async search(query: string, options?: SearchOptions): Promise<IndexerSearchResponse> {
    const url = this.buildSearchUrl(query, options);
    const fetched = await this.fetchWithCookieMeta(url, options?.signal);
    const response = this.parseSearchBody(fetched.body);

    // MAM reports empty searches as an error string beginning "Nothing returned".
    if (response.error && response.error.startsWith('Nothing returned')) {
      return {
        results: [],
        parseStats: { itemsObserved: 0, kept: 0, dropped: { emptyTitle: 0, noUrl: 0, other: 0 } },
        debugTrace: [],
        requestUrl: url,
        httpStatus: fetched.httpStatus,
      };
    }

    if (response.error) {
      throw new IndexerError(this.name, `MAM search error: ${response.error}`);
    }

    if (!response.data) {
      return {
        results: [],
        parseStats: { itemsObserved: 0, kept: 0, dropped: { emptyTitle: 0, noUrl: 0, other: 0 } },
        debugTrace: [],
        requestUrl: url,
        httpStatus: fetched.httpStatus,
      };
    }

    const built = this.buildResults(response.data);
    return {
      results: built.results,
      parseStats: built.parseStats,
      debugTrace: built.debugTrace,
      requestUrl: url,
      httpStatus: fetched.httpStatus,
    };
  }

  private buildSearchUrl(query: string, options?: SearchOptions): string {
    const params = new URLSearchParams({
      // MAM tokenizes a stored "Lion's" as `lion`+`s`, so the de-apostrophized query token `lions`
      // can never match it — the apostrophe-bearing twin is the only form MAM can find (observed
      // live 2026-08-19: every apostrophe-titled book returned 0 on every rung). Same twin ABB
      // consumes at abb.ts, opposite remedy: ABB drops the words, MAM needs them intact (#2422).
      'tor[text]': options?.queryWithApostrophes ?? query,
      'tor[srchIn][title]': 'true',
      'tor[srchIn][author]': 'true',
      'tor[main_cat][]': '13',
    });

    // Unknown VIP status falls back to the saved value for legacy rows.
    const effectiveSearchType = this.isVip === true ? 'all' : this.isVip === false ? 'nVIP' : this.searchType;
    params.set('tor[searchType]', effectiveSearchType);

    const langIds = this.mapLanguagesToMamIds(options?.languages);
    for (let i = 0; i < langIds.length; i++) {
      params.set(`tor[browse_lang][${i}]`, String(langIds[i]));
    }

    return `${this.baseUrl}/tor/js/loadSearchJSONbasic.php?${params.toString()}`;
  }

  private parseSearchBody(body: string): z.infer<typeof mamSearchResponseSchema> {
    if (body.includes('Error, you are not signed in')) {
      throw new IndexerAuthError(this.name, 'Authentication failed — check your MAM ID');
    }

    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch (err: unknown) {
      throw new IndexerError(this.name, 'MAM returned invalid JSON response', { cause: err instanceof Error ? err : undefined });
    }

    const parsed = mamSearchResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new IndexerError(
        this.name,
        `MAM returned unexpected search response: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
        { cause: parsed.error },
      );
    }
    return parsed.data;
  }

  private buildResults(data: MAMSearchResult[]): { results: SearchResult[]; parseStats: IndexerSearchResponse['parseStats']; debugTrace: IndexerParseTrace[] } {
    const results: SearchResult[] = [];
    const debugTrace: IndexerParseTrace[] = [];
    const dropped = { emptyTitle: 0, noUrl: 0, other: 0 };

    for (const item of data) {
      const guid = item.id != null ? String(item.id) : undefined;
      if (!item.title) {
        dropped.emptyTitle++;
        debugTrace.push({ source: 'row', reason: 'dropped:empty-title', ...(guid !== undefined && { guid }) });
        continue;
      }

      // Resolve the sentinel at grab time so the optional freeleech wedge runs first.
      const downloadUrl = item.id != null ? `${MAM_TORRENT_SENTINEL_PREFIX}${item.id}` : undefined;
      const rawBytes = rawTitleBytesHex(item.title);
      if (!downloadUrl) {
        dropped.noUrl++;
        debugTrace.push({ source: 'row', reason: 'dropped:no-url', rawTitle: item.title, ...(rawBytes !== undefined && { rawTitleBytes: rawBytes }), ...(guid !== undefined && { guid }) });
        continue;
      }
      results.push(this.mapItem(item, downloadUrl));
      debugTrace.push({ source: 'row', reason: 'kept', rawTitle: item.title, ...(rawBytes !== undefined && { rawTitleBytes: rawBytes }), ...(guid !== undefined && { guid }) });
    }

    return {
      results,
      parseStats: { itemsObserved: data.length, kept: results.length, dropped },
      debugTrace,
    };
  }

  private mapItem(item: MAMSearchResult, downloadUrl: string | undefined): SearchResult {
    const isFreeleech = isMamFreeleech(item, this.isVip);
    const isVipOnly = item.vip;

    const author = parseDoubleEncodedNames(orUndef(item.author_info));
    const narrator = parseDoubleEncodedNames(orUndef(item.narrator_info));
    const guid = item.id != null ? String(item.id) : undefined;
    const size = parseMamSize(orUndef(item.size));
    const rawSize = typeof item.size === 'string' ? item.size : undefined;
    const seeders = orUndef(item.seeders);
    const leechers = orUndef(item.leechers);
    const language = normalizeLanguage(orUndef(item.lang_code));
    const format = normalizeFormat(item.filetype);
    return {
      title: item.title!,
      ...(author !== undefined && { author }),
      ...(narrator !== undefined && { narrator }),
      protocol: 'torrent',
      ...(guid !== undefined && { guid }),
      ...(downloadUrl !== undefined && { downloadUrl }),
      ...(size !== undefined && { size }),
      ...(rawSize !== undefined && { rawSize }),
      ...(seeders !== undefined && { seeders }),
      ...(leechers !== undefined && { leechers }),
      ...(language !== undefined && { language }),
      indexer: this.name,
      ...(isFreeleech && { isFreeleech: true }),
      ...(isVipOnly && { isVipOnly: true }),
      ...(format !== undefined && { format }),
    };
  }

  async test(): Promise<{ success: boolean; message?: string; ip?: string; warning?: string; metadata?: Record<string, unknown> }> {
    try {
      const body = await this.fetchWithCookie(`${this.baseUrl}/jsonLoad.php?snatch_summary`);
      if (body.includes('Error, you are not signed in')) {
        return { success: false, message: 'Authentication failed — check your MAM ID' };
      }
      const data = this.parseUserStatusBody(body);
      if (!data.username) {
        return { success: false, message: 'Authentication failed — check your MAM ID' };
      }
      return await this.buildTestSuccess(data);
    } catch (error: unknown) {
      if (error instanceof IndexerAuthError || error instanceof IndexerError) {
        return { success: false, message: error.message };
      }
      return { success: false, message: getErrorMessage(error) };
    }
  }

  private parseUserStatusBody(body: string): z.infer<typeof mamUserStatusSchema> {
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch (err: unknown) {
      throw new IndexerError(this.name, 'MAM returned invalid JSON response', { cause: err instanceof Error ? err : undefined });
    }
    const parsed = mamUserStatusSchema.safeParse(raw);
    if (!parsed.success) {
      throw new IndexerError(
        this.name,
        `MAM returned unexpected user-status response: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
        { cause: parsed.error },
      );
    }
    return parsed.data;
  }

  private async buildTestSuccess(data: z.infer<typeof mamUserStatusSchema>) {
    const isVip = data.classname === 'VIP' || data.classname === 'Elite VIP';
    const wedges = typeof data.wedges === 'number' ? data.wedges : undefined;
    const result: { success: boolean; message: string; ip?: string; warning?: string; metadata: Record<string, unknown> } = {
      success: true,
      message: `Connected as ${data.username}`,
      metadata: { username: data.username, classname: data.classname, isVip, ...(wedges !== undefined && { wedges }) },
    };
    if (data.classname === 'Mouse') {
      result.warning = 'Account is ratio-locked (Mouse class) — cannot download';
    }
    if (this.proxyUrl) {
      result.ip = await resolveProxyIp(this.proxyUrl);
    }
    return result;
  }

  /** Class and unsatisfied are observed independently; a classname-less response still delivers the pair. */
  async refreshStatus(signal?: AbortSignal): Promise<{ isVip?: boolean; classname?: string; unsatisfied?: UnsatisfiedStatus } | null> {
    try {
      const body = await this.fetchWithCookie(`${this.baseUrl}/jsonLoad.php?snatch_summary`, signal);
      const data = this.parseUserStatusBody(body);
      const unsatisfied = readUnsatisfiedStatus(data.unsat);
      if (!data.classname) return unsatisfied ? { unsatisfied } : null;
      const isVip = data.classname === 'VIP' || data.classname === 'Elite VIP';
      this.isVip = isVip;
      return { isVip, classname: data.classname, ...(unsatisfied !== null && { unsatisfied }) };
    } catch (error: unknown) {
      // Degrading here would swallow cancellation, whose reason may be any shape the gate forwards.
      if (signal?.aborted) throw error;
      if (error instanceof IndexerError) {
        return null;
      }
      throw error;
    }
  }

  /** Fetch with MAM authentication; map HTTP 403 to IndexerAuthError. */
  private async fetchWithCookie(url: string, callerSignal?: AbortSignal): Promise<string> {
    const { body } = await this.fetchWithCookieMeta(url, callerSignal);
    return body;
  }

  private async fetchWithCookieMeta(url: string, callerSignal?: AbortSignal): Promise<{ body: string; httpStatus: number }> {
    // Before the timeout is armed: a queued request must not spend its own budget waiting in line,
    // and a wait that rejects leaves no timer to leak.
    await mamThrottle.acquire(this.baseUrl, callerSignal);
    // Factory before timer, matching fetchWithProxyAgent: createProxyAgent throws on a malformed
    // proxy URL or a SOCKS5+IPv6 target, and a throw after setTimeout leaks the timer (#2548).
    const dispatcher = createProxyAgent(this.proxyUrl, url);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), INDEXER_TIMEOUT_MS);
    const signal = callerSignal
      ? AbortSignal.any([controller.signal, callerSignal])
      : controller.signal;

    try {
      const fetchOptions: DispatcherFetchInit = {
        headers: {
          Cookie: `mam_id=${this.mamId}`,
          'User-Agent': getUserAgent(),
        },
        signal,
        dispatcher,
      };

      let response: Response;
      try {
        response = await fetchWithOptionalDispatcher(url, fetchOptions);
      } catch (error: unknown) {
        // No `mapDirectError`: MAM deliberately leaves direct-path network errors unmapped.
        throw classifyProxiedFetchError(error, { dispatcher, timeoutMs: INDEXER_TIMEOUT_MS, callerSignal });
      }

      if (response.status === 403) {
        const body = await response.text();
        const match = body.match(/<br \/>\s*(.+)/);
        const detail = match?.[1]?.trim();
        throw new IndexerAuthError(
          this.name,
          detail ? `Authentication failed — ${detail}` : 'Authentication failed — check your MAM ID',
        );
      }

      if (!response.ok) {
        throw httpStatusError(response.status, response.statusText);
      }
      this.adoptRotatedMamId(response.headers);

      const body = await response.text();
      return { body, httpStatus: response.status };
    } finally {
      clearTimeout(timeoutId);
      await dispatcher?.close().catch(() => { /* best-effort cleanup */ });
    }
  }

  /** Switch to MAM's rotated cookie at once; persisting it is best-effort and never fails the request. */
  private adoptRotatedMamId(headers: Headers): void {
    const next = readRotatedMamId(headers);
    if (!next || next === this.mamId) return;
    this.mamId = next;
    if (!this.onMamIdRotated) return;
    this.onMamIdRotated(this.storedMamId, next)
      .then((stored) => { if (stored) this.storedMamId = next; })
      .catch(() => { /* the writer logs its own failures; the next rotation retries */ });
  }

  /** Map canonical names to MAM IDs; undefined uses cached config and [] disables filtering. */
  private mapLanguagesToMamIds(languages?: readonly string[]): number[] {
    if (languages === undefined) {
      return this.searchLanguages;
    }
    if (languages.length === 0) {
      return [];
    }
    const nameToId = new Map(MAM_LANGUAGES.map((l) => [l.label.toLowerCase(), l.id]));
    return languages
      .map((name) => nameToId.get(name.toLowerCase()))
      .filter((id) => id !== undefined);
  }


  /** Resolve a MAM sentinel and optionally request the server-side freeleech wedge. */
  async resolveDownloadUrl(ctx: ResolveDownloadContext): Promise<ResolveDownloadResult> {
    const tid = parseTorrentIdFromContext(ctx);
    if (tid === undefined) {
      throw new IndexerError(this.name, `MAM resolveDownloadUrl: unable to derive torrent id from guid=${ctx.guid ?? 'undefined'} url=${ctx.downloadUrl}`);
    }

    const applyWedge = this.useFreeleechWedge === 'preferred' && !ctx.isFreeleech;
    return this.fetchTorrentForResolve(tid, applyWedge);
  }

  private async fetchTorrentForResolve(tid: number, applyWedge: boolean): Promise<ResolveDownloadResult> {
    let downloadUrl: string | undefined;
    try {
      downloadUrl = await this.fetchTorrentAsDataUri(tid, applyWedge);
    } catch (error: unknown) {
      throw new IndexerError(
        this.name,
        `MAM torrent fetch failed for tid=${tid}: ${getErrorMessage(error)}`,
        { cause: error instanceof Error ? error : undefined },
      );
    }
    if (!downloadUrl) {
      throw new IndexerError(this.name, `MAM torrent fetch returned no data for tid=${tid}`);
    }
    return { downloadUrl, wedgeRequested: applyWedge };
  }

  /** Fetch torrent bytes as a data URI; applyWedge adds MAM's bare server-side &fl flag. */
  private async fetchTorrentAsDataUri(torrentId: number, applyWedge = false, callerSignal?: AbortSignal): Promise<string | undefined> {
    const url = `${this.baseUrl}/tor/download.php?tid=${torrentId}${applyWedge ? '&fl' : ''}`;
    await mamThrottle.acquire(this.baseUrl, callerSignal);
    // Factory before timer, matching fetchWithProxyAgent: createProxyAgent throws on a malformed
    // proxy URL or a SOCKS5+IPv6 target, and a throw after setTimeout leaks the timer (#2548).
    const dispatcher = createProxyAgent(this.proxyUrl, url);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), INDEXER_TIMEOUT_MS);
    const signal = callerSignal
      ? AbortSignal.any([controller.signal, callerSignal])
      : controller.signal;

    try {
      const fetchOptions: DispatcherFetchInit = {
        headers: {
          Cookie: `mam_id=${this.mamId}`,
          'User-Agent': getUserAgent(),
        },
        signal,
        dispatcher,
      };

      let response: Response;
      try {
        response = await fetchWithOptionalDispatcher(url, fetchOptions);
      } catch (error: unknown) {
        throw classifyProxiedFetchError(error, { dispatcher, timeoutMs: INDEXER_TIMEOUT_MS, callerSignal });
      }

      if (!response.ok) {
        return undefined;
      }
      this.adoptRotatedMamId(response.headers);

      const buffer = Buffer.from(await response.arrayBuffer());
      return `data:application/x-bittorrent;base64,${buffer.toString('base64')}`;
    } catch (error: unknown) {
      // Degrading is a cancellation sink: without this the rethrow one frame up would come back
      // out as "returned no data" and a cancelled grab would read as an empty one.
      if (callerSignal?.aborted) throw error;
      // ProxyError must propagate; other grab failures return undefined.
      if (error instanceof ProxyError) {
        throw error;
      }
      return undefined;
    } finally {
      clearTimeout(timeoutId);
      await dispatcher?.close().catch(() => { /* best-effort cleanup */ });
    }
  }
}

