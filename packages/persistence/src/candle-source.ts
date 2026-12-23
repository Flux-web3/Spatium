import type { Queryable } from "./database.js";

/**
 * Relation that candle readers query. Migration 046 adds vie.market_candles_resolved, which
 * serves stored vie.market_candles rows plus scanner 5m bars derived from vie.scan_bars, so the
 * 5m baseline series no longer needs a stored copy. Before 046 is applied the base table is read,
 * which is what the 031 mirror trigger kept filled; code can therefore ship before or after the
 * migration. Writers always use vie.market_candles.
 */
export const RESOLVED_CANDLES = "vie.market_candles_resolved";
export const STORED_CANDLES = "vie.market_candles";

const cache = new WeakMap<object, Promise<string>>();

export function candleReadRelation(q: Queryable): Promise<string> {
  let hit = cache.get(q);
  if (hit === undefined) {
    hit = q.query<{ present: boolean }>("SELECT to_regclass('vie.market_candles_resolved') IS NOT NULL AS present")
      .then(r => (r.rows[0]?.present === true ? RESOLVED_CANDLES : STORED_CANDLES));
    // A failed probe must not be cached: the next call retries.
    hit.catch(() => cache.delete(q));
    cache.set(q, hit);
  }
  return hit;
}

/** Test hook: forget cached probes (a migration was applied or rolled back in-process). */
export function resetCandleReadRelation(q: Queryable): void {
  cache.delete(q);
}
