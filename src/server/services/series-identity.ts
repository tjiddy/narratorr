import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';
import type { DbOrTx } from '@db/index.js';
import { series } from '@db/schema.js';
import type { SeriesRow } from './types.js';

/**
 * One `normalized_name` names one `series` row. The index is not unique (a unique index cannot be
 * built before the boot backfill folds legacy keys), so every key lookup goes through here and
 * every write that can move a row onto an occupied key collapses it.
 */

/**
 * Hardcover-backed, then most recently fetched, then oldest. A bare `limit(1)` returned an
 * arbitrary row, so a key with a canonical row and a local placeholder rendered either card.
 */
export async function findSeriesRowByKey(executor: DbOrTx, key: string): Promise<SeriesRow | null> {
  const rows = await executor
    .select()
    .from(series)
    .where(eq(series.normalizedName, key))
    .orderBy(sql`${series.hardcoverSeriesId} IS NULL`, desc(series.lastFetchedAt), asc(series.id))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Deletes every other row on `key`; their members cascade. Safe because a non-kept row is cache:
 * Hardcover rows rebuild on the next resolve, and local rows are claim markers the card's
 * reconciliation re-seeds for any owned book left unclaimed. Moving local rows onto a Hardcover
 * row instead would duplicate its canonical matches (see `replaceSeriesLink`).
 *
 * The empty key is skipped: names that fold to nothing (all punctuation) are distinct series that
 * only the exact-name arm of pool matching can tell apart.
 */
export async function collapseSeriesKey(executor: DbOrTx, key: string, keepId: number): Promise<void> {
  if (key === '') return;
  await executor
    .delete(series)
    .where(and(eq(series.normalizedName, key), ne(series.id, keepId)));
}
