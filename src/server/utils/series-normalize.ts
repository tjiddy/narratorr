/** Shared with the Hardcover resolver's query normalizer, so a spelling that resolves to a card is also in that card's pool. */
export const SERIES_NAME_SUFFIXES = [' series', ' trilogy', ' saga', ' novella'] as const;

/**
 * The series identity key: two spellings that fold equal are one series everywhere — card cache
 * lookup, library pool membership, the persisted `series.normalized_name`, discovery gaps.
 * Providers disagree on a leading "The" and a trailing "Series"/"Saga"/… ("The Never After Series"
 * vs "Never After"), and every layer that folded less than the resolver split one series in two.
 *
 * Strips to a fixed point, unlike the resolver's single pass, so the fold is idempotent: stored keys
 * are re-folded by the boot backfill, which must be a no-op on a key it already wrote.
 */
export function normalizeSeriesName(name: string): string {
  let folded = name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  for (;;) {
    if (folded.startsWith('the ')) {
      folded = folded.slice(4);
      continue;
    }
    const suffix = SERIES_NAME_SUFFIXES.find((candidate) => folded.endsWith(candidate));
    if (!suffix) return folded;
    folded = folded.slice(0, -suffix.length);
  }
}
