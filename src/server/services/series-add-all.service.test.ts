import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

vi.mock('./search-pipeline.js', () => ({
  searchAndGrabForBook: vi.fn().mockResolvedValue(undefined),
  buildNarratorPriority: vi.fn().mockReturnValue([]),
  buildSearchFilterOptions: vi.fn().mockReturnValue({}),
}));

import { SeriesAddAllService, type SeriesAddAllDeps } from './series-add-all.service.js';
import { searchAndGrabForBook } from './search-pipeline.js';
import { OwnedRecordingError } from './book-dedup.js';
import { RateLimitError, TransientError } from '@core/index.js';
import type { BookMetadata } from '@core/metadata/types.js';
import type { BookSeriesCardData, BookSeriesMemberCard } from './series-card.service.js';
import type { BookDetail } from './book.service.js';

function member(overrides: Partial<BookSeriesMemberCard> & { title: string }): BookSeriesMemberCard {
  return {
    hardcoverBookId: null, slug: null, position: 1, imageUrl: null,
    inLibrary: false, libraryBookId: null, libraryBucket: null, ...overrides,
  };
}

function card(overrides: Partial<BookSeriesCardData> = {}): BookSeriesCardData {
  return {
    id: 500,
    name: 'The Expanse',
    hardcoverSeriesId: 900,
    seriesAuthor: 'James S. A. Corey',
    lastFetchedAt: null,
    members: [member({ title: 'Leviathan Wakes', position: 1 })],
    ...overrides,
  };
}

function makeLog(): FastifyBaseLogger {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as FastifyBaseLogger;
}

let nextBookId = 1;
function createdBook(title: string): BookDetail {
  return { id: nextBookId++, title, status: 'wanted', authors: [], narrators: [] } as unknown as BookDetail;
}

function makeDeps(overrides: Partial<SeriesAddAllDeps> = {}): SeriesAddAllDeps {
  return {
    bookService: {
      findDuplicate: vi.fn().mockResolvedValue({ verdict: 'different-recording', book: null, hasIncumbent: false }),
      create: vi.fn().mockImplementation((input: { title: string }) => Promise.resolve(createdBook(input.title))),
      // Widened with the pipeline (#2246): the owned-race arm hydrates the incumbent through it. The
      // double is a cast, so typecheck cannot see its absence — an unstubbed method would only
      // surface as `hydrateRaceIncumbent` swallowing a TypeError.
      getById: vi.fn().mockResolvedValue(null),
    },
    eventHistory: { create: vi.fn().mockResolvedValue({ id: 1 }) },
    seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(card()) },
    // The deliberate default: the provider has nothing for this member, so selection, disposition
    // and guard cases keep exercising the member's own identity. Resolution cases opt in with a
    // match — see `resolvingDeps`.
    metadataService: { resolveBook: vi.fn().mockResolvedValue(null) },
    search: {
      indexerSearchService: {} as never,
      indexerService: {} as never,
      downloadOrchestrator: {} as never,
      settingsService: { get: vi.fn().mockResolvedValue({}) } as never,
      blacklistService: {} as never,
      eventHistory: { create: vi.fn().mockResolvedValue({ id: 1 }) } as never,
      eventBroadcaster: {} as never,
    },
    ...overrides,
  } as SeriesAddAllDeps;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function run(deps: SeriesAddAllDeps, bookId = 1, searchImmediately = false) {
  const result = await new SeriesAddAllService(deps).addAll(bookId, { searchImmediately }, makeLog());
  if (result.outcome !== 'ok') throw new Error(`expected ok, got ${result.outcome}`);
  return result.response;
}

beforeEach(() => {
  vi.clearAllMocks();
  nextBookId = 1;
});

describe('SeriesAddAllService — selection', () => {
  it('creates a row only for unowned major members, carrying series name, position and author', async () => {
    const deps = makeDeps({
      seriesCardService: {
        getSeriesForBook: vi.fn().mockResolvedValue(card({
          members: [
            member({ title: 'Leviathan Wakes', position: 1 }),
            member({ title: 'Gods of Risk', position: 0.1 }),
            member({ title: "Caliban's War", position: 2 }),
            member({ title: 'Abaddons Gate', position: 3, inLibrary: true, libraryBookId: 88 }),
            member({ title: '   ', position: 4 }),
            member({ title: 'Unplaced', position: null }),
            member({ title: 'Prequel', position: 0 }),
            member({ title: 'Negative', position: -1 }),
          ],
        })),
      },
    });

    const response = await run(deps);

    expect(vi.mocked(deps.bookService.create).mock.calls.map(([input]) => input)).toEqual([
      { title: 'Leviathan Wakes', authors: [{ name: 'James S. A. Corey' }], seriesName: 'The Expanse', seriesPosition: 1, status: 'wanted', enrichmentStatus: 'failed' },
      { title: "Caliban's War", authors: [{ name: 'James S. A. Corey' }], seriesName: 'The Expanse', seriesPosition: 2, status: 'wanted', enrichmentStatus: 'failed' },
    ]);
    expect(response.requested).toBe(2);
    expect(response.members.map((m) => m.title)).toEqual(['Leviathan Wakes', "Caliban's War"]);
  });

  it('creates the trimmed title for a padded member', async () => {
    const deps = makeDeps({
      seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(card({ members: [member({ title: '  Padded  ' })] })) },
    });

    const response = await run(deps);

    expect(vi.mocked(deps.bookService.create).mock.calls[0]?.[0]).toMatchObject({ title: 'Padded' });
    expect(response.members[0]?.title).toBe('Padded');
  });

  it('creates rows with no authors when the series has no author', async () => {
    const deps = makeDeps({
      seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(card({ seriesAuthor: null })) },
    });

    await run(deps);

    expect(vi.mocked(deps.bookService.create).mock.calls[0]?.[0]).toMatchObject({ authors: [] });
  });

  /**
   * Rewritten for #2231: a member the provider cannot resolve is now a genuine miss, and import-list
   * parity makes that `failed` — retried by the cron under its attempt cap rather than forever.
   */
  it('marks a genuinely unresolved row failed and gives it no ASIN', async () => {
    const deps = makeDeps();
    await run(deps);

    const input = vi.mocked(deps.bookService.create).mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(input.asin).toBeUndefined();
    expect(input.enrichmentStatus).toBe('failed');
  });

  it('returns a zeroed batch and writes nothing when the book has no series card', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(null) } });

    const response = await run(deps);

    expect(response).toEqual({ requested: 0, created: 0, owned: 0, held: 0, failed: 0, members: [] });
    expect(deps.bookService.create).not.toHaveBeenCalled();
  });

  it('returns a zeroed batch for a library-only card, which has no series id to key a guard on', async () => {
    const deps = makeDeps({
      seriesCardService: {
        getSeriesForBook: vi.fn().mockResolvedValue(card({
          id: null,
          hardcoverSeriesId: null,
          members: [member({ title: 'Owned One', position: 1, inLibrary: true, libraryBookId: 4 })],
        })),
      },
    });

    const response = await run(deps);

    expect(response).toEqual({ requested: 0, created: 0, owned: 0, held: 0, failed: 0, members: [] });
    expect(deps.bookService.create).not.toHaveBeenCalled();
  });
});

describe('SeriesAddAllService — dispositions', () => {
  const twoMembers = card({
    members: [member({ title: 'One', position: 1 }), member({ title: 'Two', position: 2 })],
  });

  it('reports same-recording as owned, with the incumbent id and no row', async () => {
    const deps = makeDeps();
    vi.mocked(deps.bookService.findDuplicate).mockResolvedValue({
      verdict: 'same-recording', book: { id: 77 } as BookDetail, hasIncumbent: true,
    });

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 1, created: 0, owned: 1, held: 0, failed: 0 });
    expect(response.members[0]).toEqual({ title: 'Leviathan Wakes', position: 1, disposition: 'owned', bookId: 77 });
    expect(deps.bookService.create).not.toHaveBeenCalled();
  });

  it('reports a create-time ASIN race as owned and continues the batch', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(twoMembers) } });
    vi.mocked(deps.bookService.create)
      .mockRejectedValueOnce(new OwnedRecordingError({ existingBookId: 31, title: 'One', reason: 'asin-owned' }))
      .mockImplementationOnce((input: { title: string }) => Promise.resolve(createdBook(input.title)));

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 2, created: 1, owned: 1, failed: 0 });
    expect(response.members[0]).toMatchObject({ title: 'One', disposition: 'owned', bookId: 31 });
    expect(response.members[1]).toMatchObject({ title: 'Two', disposition: 'created' });
  });

  // AC12: the pipeline hydrates the race incumbent for the 409 surfaces' benefit; the batch reads
  // only the id, so neither an empty nor a rejecting read may cost the member its `owned` verdict.
  it.each([
    ['a null incumbent read', () => Promise.resolve(null)],
    ['a rejecting incumbent read', () => Promise.reject(new Error('db handle closed'))],
  ])('still reports the ASIN race as owned under %s', async (_label, incumbentRead) => {
    const deps = makeDeps();
    // Only the incumbent (31) read is under test; the initiator (1) read is the series-name pin.
    vi.mocked(deps.bookService.getById).mockImplementation((id: number) => (id === 31 ? incumbentRead() : Promise.resolve(null)));
    vi.mocked(deps.bookService.create).mockRejectedValue(
      new OwnedRecordingError({ existingBookId: 31, title: 'Leviathan Wakes', reason: 'asin-owned' }),
    );

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 1, created: 0, owned: 1, held: 0, failed: 0 });
    expect(response.members[0]).toEqual({ title: 'Leviathan Wakes', position: 1, disposition: 'owned', bookId: 31 });
  });

  it('writes a recording_review_skipped event against the incumbent for a review verdict', async () => {
    const deps = makeDeps();
    vi.mocked(deps.bookService.findDuplicate).mockResolvedValue({
      verdict: 'review', book: { id: 55 } as BookDetail, hasIncumbent: true, recordingReviewReason: 'narrator-no-signal',
    });

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 1, created: 0, owned: 0, held: 1, failed: 0 });
    expect(response.members[0]).toEqual({ title: 'Leviathan Wakes', position: 1, disposition: 'held', bookId: 55 });
    expect(deps.eventHistory.create).toHaveBeenCalledWith({
      bookId: 55,
      bookTitle: 'Leviathan Wakes',
      authorName: 'James S. A. Corey',
      eventType: 'recording_review_skipped',
      source: 'manual',
      reason: { seriesName: 'The Expanse', existingBookId: 55, recordingReviewReason: 'narrator-no-signal' },
    });
    expect(deps.bookService.create).not.toHaveBeenCalled();
  });

  // The batch shares the add ladder, so the single-add review override must not leak into it (#2199).
  it('never sets the review override, so a held member cannot silently become created', async () => {
    const deps = makeDeps();
    vi.mocked(deps.bookService.findDuplicate).mockResolvedValue({
      verdict: 'review', book: { id: 55 } as BookDetail, hasIncumbent: true, recordingReviewReason: 'narrator-no-signal',
    });

    const response = await run(deps);

    // Setting the override on the batch's ladder input would turn this member into `created`.
    expect(response).toMatchObject({ created: 0, held: 1 });
    expect(response.members[0]).toMatchObject({ disposition: 'held' });
    expect(deps.bookService.create).not.toHaveBeenCalled();
  });

  it('reports held only after the review event settles, never on mere issuance', async () => {
    const deps = makeDeps();
    vi.mocked(deps.bookService.findDuplicate).mockResolvedValue({
      verdict: 'review', book: { id: 55 } as BookDetail, hasIncumbent: true,
    });
    const eventWrite = deferred<{ id: number }>();
    vi.mocked(deps.eventHistory.create).mockReturnValue(eventWrite.promise as never);

    let settled = false;
    const pending = run(deps).then((r) => { settled = true; return r; });

    await vi.waitFor(() => expect(deps.eventHistory.create).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(settled).toBe(false);

    eventWrite.resolve({ id: 1 });
    expect((await pending).held).toBe(1);
  });

  it('reports failed — not held — when the review event write rejects, and continues the batch', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(twoMembers) } });
    vi.mocked(deps.bookService.findDuplicate)
      .mockResolvedValueOnce({ verdict: 'review', book: { id: 55 } as BookDetail, hasIncumbent: true })
      .mockResolvedValue({ verdict: 'different-recording', book: null, hasIncumbent: false });
    vi.mocked(deps.eventHistory.create).mockRejectedValueOnce(new Error('events table locked'));

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 2, created: 1, owned: 0, held: 0, failed: 1 });
    expect(response.members[0]).toEqual({ title: 'One', position: 1, disposition: 'failed', bookId: null });
    expect(response.members[1]).toMatchObject({ title: 'Two', disposition: 'created' });
  });

  it('keeps a member created when its book_added write rejects after the row committed', async () => {
    const deps = makeDeps();
    vi.mocked(deps.eventHistory.create).mockRejectedValue(new Error('events table locked'));

    const response = await run(deps, 1, true);

    expect(response).toMatchObject({ requested: 1, created: 1, failed: 0 });
    expect(response.members[0]).toMatchObject({ disposition: 'created', bookId: 1 });
    // Still enqueued for its immediate search despite the rejected bookkeeping write.
    await vi.waitFor(() => expect(searchAndGrabForBook).toHaveBeenCalledTimes(1));
  });

  it('isolates a pre-create failure as failed with no row and no durable account', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(twoMembers) } });
    vi.mocked(deps.bookService.findDuplicate)
      .mockRejectedValueOnce(new Error('dedup exploded'))
      .mockResolvedValue({ verdict: 'different-recording', book: null, hasIncumbent: false });

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 2, created: 1, failed: 1 });
    expect(response.members[0]).toEqual({ title: 'One', position: 1, disposition: 'failed', bookId: null });
    expect(vi.mocked(deps.bookService.create).mock.calls.map(([i]) => (i as { title: string }).title)).toEqual(['Two']);
  });

  it('accounts for every selected member exactly once on a mixed run', async () => {
    const deps = makeDeps({
      seriesCardService: {
        getSeriesForBook: vi.fn().mockResolvedValue(card({
          members: [1, 2, 3, 4].map((position) => member({ title: `Book ${position}`, position })),
        })),
      },
    });
    vi.mocked(deps.bookService.findDuplicate)
      .mockResolvedValueOnce({ verdict: 'different-recording', book: null, hasIncumbent: false })
      .mockResolvedValueOnce({ verdict: 'same-recording', book: { id: 21 } as BookDetail, hasIncumbent: true })
      .mockResolvedValueOnce({ verdict: 'review', book: { id: 22 } as BookDetail, hasIncumbent: true })
      .mockRejectedValueOnce(new Error('boom'));

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 4, created: 1, owned: 1, held: 1, failed: 1 });
    expect(response.created + response.owned + response.held + response.failed).toBe(response.requested);
    expect(response.members).toHaveLength(response.requested);
    expect(response.members.map((m) => m.disposition)).toEqual(['created', 'owned', 'held', 'failed']);
  });

  it('creates rows one at a time so overlapping transactions cannot contend', async () => {
    const deps = makeDeps({
      seriesCardService: {
        getSeriesForBook: vi.fn().mockResolvedValue(card({
          members: [1, 2, 3].map((position) => member({ title: `Book ${position}`, position })),
        })),
      },
    });
    let concurrent = 0;
    let peak = 0;
    vi.mocked(deps.bookService.create).mockImplementation(async (input: { title: string }) => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await new Promise((r) => setTimeout(r, 1));
      concurrent -= 1;
      return createdBook(input.title);
    });

    await run(deps);

    expect(peak).toBe(1);
  });
});

describe('SeriesAddAllService — series name pin', () => {
  function initiatorSpelledAs(seriesName: string | null): SeriesAddAllDeps {
    const deps = makeDeps();
    vi.mocked(deps.bookService.getById).mockImplementation((id: number) =>
      Promise.resolve(id === 1 ? ({ id: 1, seriesName } as BookDetail) : null));
    return deps;
  }

  // The card pools on the initiator's spelling; its display name is the Hardcover row's, which can
  // fold apart from it, and a row created under that name lands on a different card.
  it('pins the initiating book\'s series spelling, not the card\'s display name', async () => {
    const deps = initiatorSpelledAs('Expanse Series, The');

    await run(deps);

    expect(deps.bookService.getById).toHaveBeenCalledWith(1);
    expect(vi.mocked(deps.bookService.create).mock.calls[0]?.[0]).toMatchObject({ seriesName: 'Expanse Series, The', seriesPosition: 1 });
  });

  it('records the pinned spelling on a held member\'s event', async () => {
    const deps = initiatorSpelledAs('Expanse Series, The');
    vi.mocked(deps.bookService.findDuplicate).mockResolvedValue({
      verdict: 'review', book: { id: 55 } as BookDetail, hasIncumbent: true, recordingReviewReason: 'narrator-no-signal',
    });

    await run(deps);

    expect(deps.eventHistory.create).toHaveBeenCalledWith(expect.objectContaining({
      reason: { seriesName: 'Expanse Series, The', existingBookId: 55, recordingReviewReason: 'narrator-no-signal' },
    }));
  });

  it.each([
    ['vanished', null],
    ['lost its series name', { id: 1, seriesName: null }],
  ])('falls back to the card name when the initiator %s', async (_label, initiator) => {
    const deps = makeDeps();
    vi.mocked(deps.bookService.getById).mockResolvedValue(initiator as BookDetail | null);

    await run(deps);

    expect(vi.mocked(deps.bookService.create).mock.calls[0]?.[0]).toMatchObject({ seriesName: 'The Expanse' });
  });

  it('creates nothing and rejects when the initiator read fails', async () => {
    const deps = makeDeps();
    vi.mocked(deps.bookService.getById).mockRejectedValue(new Error('db handle closed'));

    await expect(new SeriesAddAllService(deps).addAll(1, { searchImmediately: false }, makeLog())).rejects.toThrow('db handle closed');
    expect(deps.bookService.create).not.toHaveBeenCalled();
  });
});

describe('SeriesAddAllService — member resolution', () => {
  /**
   * The resolved recording for `Leviathan Wakes`, disagreeing with the card on every identity field
   * so one fixture proves both the enrichment carry-through and the pin.
   */
  const MATCH: BookMetadata = {
    asin: 'B_LEVIATHAN',
    title: 'Leviathan Wakes: The Expanse, Book 1',
    authors: [{ name: 'Corey, James S. A.' }],
    narrators: ['Jefferson Mays'],
    // books.duration is MINUTES — 1290 is 21h30m; a seconds-shaped literal here is 60x wrong.
    duration: 1290,
    coverUrl: 'https://example.test/leviathan.jpg',
    description: 'The resolved description',
    subtitle: 'The Expanse, Book 1',
    publisher: 'Orbit',
    genres: ['Science Fiction'],
    publishedDate: '2011-06-15',
    seriesPrimary: { name: 'Expanse (Provider Edition)', position: 9 },
    formatType: 'unabridged',
  };

  function resolvingDeps(match: BookMetadata | null = MATCH, overrides: Partial<SeriesAddAllDeps> = {}): SeriesAddAllDeps {
    return makeDeps({ metadataService: { resolveBook: vi.fn().mockResolvedValue(match) }, ...overrides });
  }

  /** The incumbent is only provable by its narrators: without them the resolver abstains. */
  function onlyNarratorsProveIt(deps: SeriesAddAllDeps): void {
    vi.mocked(deps.bookService.findDuplicate).mockImplementation((candidate: { narrators?: string[] | undefined }) =>
      Promise.resolve(candidate.narrators?.includes('Jefferson Mays')
        ? { verdict: 'same-recording', book: { id: 77 } as BookDetail, hasIncumbent: true }
        : { verdict: 'review', book: { id: 77 } as BookDetail, hasIncumbent: true, recordingReviewReason: 'narrator-no-signal' }));
  }

  const createInput = (deps: SeriesAddAllDeps) =>
    vi.mocked(deps.bookService.create).mock.calls[0]?.[0] as unknown as Record<string, unknown>;

  /**
   * The headline regression. Before #2231 the batch handed `findDuplicate` a title and an author
   * only, so an owned member Hardcover failed to link had no evidence to prove itself with and was
   * reported `held` forever. Counterfactual: with the resolve step deleted the duplicate check
   * receives no narrators and this test reds while the rest of the suite stays green.
   */
  it('reports a member the provider resolves onto an owned recording as owned, not held', async () => {
    const deps = resolvingDeps();
    onlyNarratorsProveIt(deps);

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 1, created: 0, owned: 1, held: 0 });
    expect(response.members[0]).toEqual({ title: 'Leviathan Wakes', position: 1, disposition: 'owned', bookId: 77 });
    expect(deps.bookService.findDuplicate).toHaveBeenCalledWith(expect.objectContaining({
      asin: 'B_LEVIATHAN', narrators: ['Jefferson Mays'], duration: 1290, productionType: 'unabridged',
    }));
  });

  /** The boundary companion: the fix is the resolved evidence, not the mere presence of a resolve. */
  it('still holds the member when the resolved match carries no narrators', async () => {
    const { narrators: _narrators, duration: _duration, ...noSignal } = MATCH;
    const deps = resolvingDeps(noSignal);
    onlyNarratorsProveIt(deps);

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 1, created: 0, owned: 0, held: 1 });
  });

  it('creates the row with the resolved cover, duration and narrators', async () => {
    const deps = resolvingDeps();

    await run(deps);

    expect(createInput(deps)).toMatchObject({
      coverUrl: 'https://example.test/leviathan.jpg',
      duration: 1290,
      narrators: ['Jefferson Mays'],
      asin: 'B_LEVIATHAN',
      subtitle: 'The Expanse, Book 1',
      description: 'The resolved description',
      publisher: 'Orbit',
      genres: ['Science Fiction'],
      publishedDate: '2011-06-15',
      productionType: 'unabridged',
    });
    // Resolved rows stay pending so the cron still runs them, exactly as an import-list row does.
    expect(createInput(deps).enrichmentStatus).toBeUndefined();
  });

  it('pins the card\'s title, author, series name and position over the resolved match', async () => {
    const deps = resolvingDeps();

    await run(deps);

    expect(createInput(deps)).toMatchObject({
      title: 'Leviathan Wakes',
      authors: [{ name: 'James S. A. Corey' }],
      seriesName: 'The Expanse',
      seriesPosition: 1,
    });
  });

  it('resolves an authorless card member with author undefined, never null or empty', async () => {
    const deps = resolvingDeps(null, {
      seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(card({ seriesAuthor: null })) },
    });

    const response = await run(deps);

    expect(deps.metadataService.resolveBook).toHaveBeenCalledWith({ asin: undefined, title: 'Leviathan Wakes', author: undefined });
    expect(response).toMatchObject({ created: 1, failed: 0 });
    expect(createInput(deps)).toMatchObject({ authors: [] });
  });

  it('resolves each member before creating it, one at a time', async () => {
    const deps = resolvingDeps(null, {
      seriesCardService: {
        getSeriesForBook: vi.fn().mockResolvedValue(card({
          members: [1, 2].map((position) => member({ title: `Book ${position}`, position })),
        })),
      },
    });
    const order: string[] = [];
    vi.mocked(deps.metadataService.resolveBook).mockImplementation((input: { title: string }) => {
      order.push(`resolve:${input.title}`);
      return Promise.resolve(null);
    });
    vi.mocked(deps.bookService.create).mockImplementation((input: { title: string }) => {
      order.push(`create:${input.title}`);
      return Promise.resolve(createdBook(input.title));
    });

    await run(deps);

    expect(order).toEqual(['resolve:Book 1', 'create:Book 1', 'resolve:Book 2', 'create:Book 2']);
  });

  it.each([
    ['a rate limit', new RateLimitError(30_000, 'Audible.com')],
    ['a transient provider error', new TransientError('Audible.com', 'HTTP 503')],
  ])('creates the remaining members from their own identity after %s mid-batch', async (_label, error) => {
    const deps = resolvingDeps(null, {
      seriesCardService: {
        getSeriesForBook: vi.fn().mockResolvedValue(card({
          members: [1, 2, 3].map((position) => member({ title: `Book ${position}`, position })),
        })),
      },
    });
    vi.mocked(deps.metadataService.resolveBook)
      .mockResolvedValueOnce(MATCH)
      .mockRejectedValue(error);

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 3, created: 3, failed: 0 });
    const inputs = vi.mocked(deps.bookService.create).mock.calls.map(([i]) => i as unknown as Record<string, unknown>);
    expect(inputs.map((i) => i.title)).toEqual(['Book 1', 'Book 2', 'Book 3']);
    // A provider failure is not evidence of a missing book: the later rows stay pending for the cron.
    expect(inputs[1]!.enrichmentStatus).toBeUndefined();
    expect(inputs[2]!.enrichmentStatus).toBeUndefined();
    expect(inputs[1]!.asin).toBeUndefined();
  });

  it('creates a member from its own identity, marked failed, when the resolver holds an ambiguous window', async () => {
    // #2202/#2219: a held window and a genuine miss both surface as null, and both mean "no
    // evidence reached the row" — the retry window, not an indefinite pending, is the answer.
    const deps = resolvingDeps(null);

    const response = await run(deps);

    expect(response).toMatchObject({ requested: 1, created: 1, failed: 0 });
    expect(createInput(deps)).toMatchObject({
      title: 'Leviathan Wakes',
      seriesName: 'The Expanse',
      seriesPosition: 1,
      enrichmentStatus: 'failed',
    });
  });
});

describe('SeriesAddAllService — immediate search fan-out', () => {
  const threeMembers = card({
    members: [1, 2, 3].map((position) => member({ title: `Book ${position}`, position })),
  });

  it('searches every created book and no owned, held or failed member', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(threeMembers) } });
    vi.mocked(deps.bookService.findDuplicate)
      .mockResolvedValueOnce({ verdict: 'different-recording', book: null, hasIncumbent: false })
      .mockResolvedValueOnce({ verdict: 'same-recording', book: { id: 21 } as BookDetail, hasIncumbent: true })
      .mockResolvedValueOnce({ verdict: 'review', book: { id: 22 } as BookDetail, hasIncumbent: true });

    await run(deps, 1, true);

    await vi.waitFor(() => expect(searchAndGrabForBook).toHaveBeenCalledTimes(1));
    expect(vi.mocked(searchAndGrabForBook).mock.calls.map(([book]) => (book as { title: string }).title)).toEqual(['Book 1']);
  });

  it('searches nothing when searchImmediately is false', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(threeMembers) } });

    await run(deps, 1, false);
    await new Promise((r) => setTimeout(r, 20));

    expect(searchAndGrabForBook).not.toHaveBeenCalled();
  });

  it('lets each search settle before starting the next', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(threeMembers) } });
    const gates = [deferred(), deferred(), deferred()];
    const settled: string[] = [];
    vi.mocked(searchAndGrabForBook).mockImplementation(async (book: unknown) => {
      const title = (book as { title: string }).title;
      const index = Number(title.split(' ')[1]) - 1;
      await gates[index]!.promise;
      settled.push(title);
      return undefined as never;
    });

    await run(deps, 1, true);

    await vi.waitFor(() => expect(searchAndGrabForBook).toHaveBeenCalledTimes(1));
    // The second search must not have been issued while the first is unsettled.
    expect(searchAndGrabForBook).toHaveBeenCalledTimes(1);
    gates[0]!.resolve();
    await vi.waitFor(() => expect(searchAndGrabForBook).toHaveBeenCalledTimes(2));
    gates[1]!.resolve();
    await vi.waitFor(() => expect(searchAndGrabForBook).toHaveBeenCalledTimes(3));
    gates[2]!.resolve();
    await vi.waitFor(() => expect(settled).toEqual(['Book 1', 'Book 2', 'Book 3']));
  });

  it('continues the chain after one book\'s search rejects', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(threeMembers) } });
    vi.mocked(searchAndGrabForBook)
      .mockRejectedValueOnce(new Error('indexer down'))
      .mockResolvedValue(undefined as never);

    await run(deps, 1, true);

    await vi.waitFor(() => expect(searchAndGrabForBook).toHaveBeenCalledTimes(3));
  });

  it('returns the response without waiting for the searches', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(threeMembers) } });
    const gate = deferred();
    vi.mocked(searchAndGrabForBook).mockImplementation(() => gate.promise as never);

    const response = await run(deps, 1, true);

    expect(response.created).toBe(3);
    await vi.waitFor(() => expect(searchAndGrabForBook).toHaveBeenCalledTimes(1));
    gate.resolve();
  });
});

describe('SeriesAddAllService — admission guard', () => {
  const twoMembers = card({
    members: [member({ title: 'One', position: 1 }), member({ title: 'Two', position: 2 })],
  });

  it('refuses a second batch for the same series while one is in flight', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(twoMembers) } });
    const gate = deferred<BookDetail>();
    vi.mocked(deps.bookService.create).mockReturnValueOnce(gate.promise as never);
    const service = new SeriesAddAllService(deps);

    const first = service.addAll(1, { searchImmediately: false }, makeLog());
    await vi.waitFor(() => expect(deps.bookService.create).toHaveBeenCalledTimes(1));

    const second = await service.addAll(1, { searchImmediately: false }, makeLog());

    expect(second).toEqual({ outcome: 'in-flight' });
    expect(deps.bookService.create).toHaveBeenCalledTimes(1);

    gate.resolve(createdBook('One'));
    await first;
  });

  it('contends on the series id, so a sibling book of the same series is refused too', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(twoMembers) } });
    const gate = deferred<BookDetail>();
    vi.mocked(deps.bookService.create).mockReturnValueOnce(gate.promise as never);
    const service = new SeriesAddAllService(deps);

    const first = service.addAll(1, { searchImmediately: false }, makeLog());
    await vi.waitFor(() => expect(deps.bookService.create).toHaveBeenCalledTimes(1));

    // A different book id whose card resolves to the same series row.
    expect(await service.addAll(2, { searchImmediately: false }, makeLog())).toEqual({ outcome: 'in-flight' });

    gate.resolve(createdBook('One'));
    await first;
  });

  it('does not make two different series contend', async () => {
    const other = card({ id: 501, name: 'Mistborn', members: [member({ title: 'The Final Empire', position: 1 })] });
    const getSeriesForBook = vi.fn().mockImplementation((id: number) => Promise.resolve(id === 1 ? twoMembers : other));
    const deps = makeDeps({ seriesCardService: { getSeriesForBook } });
    const gate = deferred<BookDetail>();
    vi.mocked(deps.bookService.create).mockReturnValueOnce(gate.promise as never);
    const service = new SeriesAddAllService(deps);

    const first = service.addAll(1, { searchImmediately: false }, makeLog());
    await vi.waitFor(() => expect(deps.bookService.create).toHaveBeenCalledTimes(1));

    const second = await service.addAll(2, { searchImmediately: false }, makeLog());

    expect(second).toMatchObject({ outcome: 'ok', response: { created: 1 } });

    gate.resolve(createdBook('One'));
    await first;
  });

  it('releases the guard when the batch throws, so the series is not permanently refused', async () => {
    const deps = makeDeps({ seriesCardService: { getSeriesForBook: vi.fn().mockResolvedValue(twoMembers) } });
    const service = new SeriesAddAllService(deps);
    vi.mocked(deps.seriesCardService.getSeriesForBook)
      .mockResolvedValueOnce(twoMembers)
      .mockRejectedValueOnce(new Error('card read exploded'));

    await expect(service.addAll(1, { searchImmediately: false }, makeLog())).rejects.toThrow('card read exploded');

    vi.mocked(deps.seriesCardService.getSeriesForBook).mockResolvedValue(twoMembers);
    const retry = await service.addAll(1, { searchImmediately: false }, makeLog());
    expect(retry).toMatchObject({ outcome: 'ok', response: { created: 2 } });
  });

  it('reads the authoritative member selection inside the guard', async () => {
    const stale = card({ members: [member({ title: 'One', position: 1 }), member({ title: 'Two', position: 2 })] });
    const fresh = card({
      members: [member({ title: 'One', position: 1, inLibrary: true, libraryBookId: 9 }), member({ title: 'Two', position: 2 })],
    });
    const getSeriesForBook = vi.fn().mockResolvedValueOnce(stale).mockResolvedValue(fresh);
    const deps = makeDeps({ seriesCardService: { getSeriesForBook } });

    const response = await run(deps);

    expect(getSeriesForBook).toHaveBeenCalledTimes(2);
    expect(response.requested).toBe(1);
    expect(response.members.map((m) => m.title)).toEqual(['Two']);
  });
});
