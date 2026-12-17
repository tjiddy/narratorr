import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '@db/index.js';
import { series, settingsMigrations } from '@db/schema.js';
import { normalizeSeriesName } from '../utils/series-normalize.js';
import { serializeError } from '../utils/serialize-error.js';
import { collapseSeriesKey, findSeriesRowByKey } from './series-identity.js';

export const SERIES_IDENTITY_FOLD_ID = 'series-identity-fold-v1';

/**
 * Re-key every `series` row under the current identity fold, then collapse each key that now names
 * more than one row onto the row `findSeriesRowByKey` prefers. Without it, a legacy key such as
 * "the never after series" is unreachable by the new lookups, so its card re-resolves against
 * Hardcover on every view, and pairs like a canonical row and its local placeholder stay split.
 *
 * Re-folds the stored key, never `name`: the key is the folded spelling of the book that last
 * resolved to the row ("through adversity" on the "Worth the Candle" row), and the legacy fold is
 * the new fold's first step, so folding its output equals folding the original spelling.
 *
 * Marker-guarded, one transaction, failure logged and retried next boot — the
 * `backfillImportListAddLedger` contract. A re-run would also be harmless: the fold is idempotent.
 */
export async function backfillSeriesIdentityFold(db: Db, log: FastifyBaseLogger): Promise<void> {
  try {
    const outcome = await db.transaction(async (tx) => {
      const marker = await tx
        .select()
        .from(settingsMigrations)
        .where(eq(settingsMigrations.id, SERIES_IDENTITY_FOLD_ID))
        .limit(1);
      if (marker.length > 0) return null;

      const rows = await tx.select({ id: series.id, normalizedName: series.normalizedName }).from(series);
      const rowsPerKey = new Map<string, number>();
      let rekeyed = 0;
      for (const row of rows) {
        const key = normalizeSeriesName(row.normalizedName);
        if (key !== row.normalizedName) {
          await tx.update(series).set({ normalizedName: key }).where(eq(series.id, row.id));
          rekeyed++;
        }
        rowsPerKey.set(key, (rowsPerKey.get(key) ?? 0) + 1);
      }

      let collapsed = 0;
      for (const [key, count] of rowsPerKey) {
        if (count < 2 || key === '') continue;
        const keep = await findSeriesRowByKey(tx, key);
        if (!keep) continue;
        await collapseSeriesKey(tx, key, keep.id);
        collapsed += count - 1;
      }

      await tx.insert(settingsMigrations).values({ id: SERIES_IDENTITY_FOLD_ID }).onConflictDoNothing();
      return { rekeyed, collapsed };
    });
    if (outcome === null) return;

    log.info({ migration: SERIES_IDENTITY_FOLD_ID, ...outcome }, 'Re-keyed series rows under the identity fold and collapsed duplicates');
  } catch (error: unknown) {
    log.warn(
      { migration: SERIES_IDENTITY_FOLD_ID, error: serializeError(error) },
      'Series identity-fold backfill failed — will retry on next boot',
    );
  }
}
