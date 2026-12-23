import { BaselinePolicyRepository, CandleRepository, type Database } from "@vie-mavi/persistence";
import { proposedBaselinePolicy, type BaselinePolicyDocument } from "@vie-mavi/research";
import { computeAndStoreBaseline } from "./research-service.js";

export interface BaselinePassResult {
  readonly series: number;
  readonly evaluated: number;
  readonly ready: number;
  readonly notReady: number;
  readonly skipped: number;
  /** The latest closed candle already has its observation (the series has not advanced since the last pass). */
  readonly alreadyEvaluated: number;
  readonly failures: readonly { readonly series: string; readonly error: string }[];
}

/**
 * One scheduled VIE-001 V2 baseline pass over the scanner's closed 5m candle mirror.
 *
 * An observation is a point-in-time record: its input hash includes how old the current candle was when it was
 * evaluated, so recomputing the same open time later yields a different hash, and storing it is refused
 * (history is never rewritten). A series whose latest candle has not advanced since the last pass (collector lag,
 * a paused or delisted market) is therefore skipped once its observation exists, instead of failing every pass.
 */
export async function runBaselinePass(db: Database, nowMs: number, policy: BaselinePolicyDocument = proposedBaselinePolicy(),
  registeredBy = "spatium-baseline-engine"): Promise<BaselinePassResult> {
  const repo = new CandleRepository(db);
  const baselines = new BaselinePolicyRepository(db);
  let evaluated = 0;
  let ready = 0;
  let notReady = 0;
  let skipped = 0;
  let alreadyEvaluated = 0;
  const failures: { series: string; error: string }[] = [];
  const series = (await repo.listSeries()).filter(s =>
    s.key.timeframe === "5m" && s.sourceKind === "exchange_rest" &&
    s.purpose === "private_forward_research" && s.collectionEnabled && s.entitlementId !== null
  );
  for (const s of series) {
    try {
      const entitlement = (await db.query<{ entitlement_id: string | null }>(
        "SELECT vie.scan_entitlement($1,$2,'private_forward_research') AS entitlement_id",
        [s.key.venue, s.key.productType]
      )).rows[0]?.entitlement_id ?? null;
      if (entitlement === null) { skipped++; continue; }
      const latest = await repo.latestOpenTime(s.seriesId);
      if (latest === null || latest + 300_000 > nowMs) { skipped++; continue; }
      if (await baselines.hasObservation(s.seriesId, latest, policy.version)) { alreadyEvaluated++; continue; }
      const observation = await computeAndStoreBaseline(db, s, latest, policy, true, registeredBy);
      evaluated++;
      if (observation.status === "ready") ready++;
      else notReady++;
    } catch (error) {
      failures.push({ series: s.key.venue + "/" + s.key.productType + "/" + s.key.symbol, error: (error instanceof Error ? error.message : String(error)).slice(0, 250) });
    }
  }
  return { series: series.length, evaluated, ready, notReady, skipped, alreadyEvaluated, failures };
}
