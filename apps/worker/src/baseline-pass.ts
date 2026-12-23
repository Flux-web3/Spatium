import { BaselinePolicyRepository, CandleRepository, type Database, type DueBaseline } from "@vie-mavi/persistence";
import { computeBaselineV2, indexObservations, observationsFromCandles, proposedBaselinePolicy, type BaselinePolicyDocument, type BaselineV2Observation } from "@vie-mavi/research";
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

/** Series handled by one pair of queries; bounds the size of a single statement. */
const CHUNK = 100;

/**
 * One scheduled VIE-001 V2 baseline pass over the scanner's closed 5m candles.
 *
 * The pass is incremental. One query finds the series whose newest closed candle has no observation yet; a series
 * that has not advanced costs nothing more. For those, only the candles the policy reads are fetched: the current one
 * and the same slot on the seven days before it, at most 8 rows instead of the 2,300 of eight days. The observation
 * and its hashes are the same as from the full history (test/integration/baseline-incremental.integration.mjs).
 *
 * An observation is a point-in-time record: its input hash includes how old the current candle was when it was
 * evaluated, so an open time that has one is never evaluated again (history is never rewritten).
 */
export async function runBaselinePass(db: Database, nowMs: number, policy: BaselinePolicyDocument = proposedBaselinePolicy(),
  registeredBy = "spatium-baseline-engine"): Promise<BaselinePassResult> {
  const baselines = new BaselinePolicyRepository(db);
  const work = await baselines.dueWork(policy.version, nowMs);
  const failures: { series: string; error: string }[] = [];
  let ready = 0;
  let notReady = 0;
  const count = (o: BaselineV2Observation): void => { if (o.status === "ready") ready++; else notReady++; };
  const attempt = async (d: DueBaseline, fn: () => Promise<BaselineV2Observation>): Promise<void> => {
    try { count(await fn()); } catch (error) {
      failures.push({ series: d.key.venue + "/" + d.key.productType + "/" + d.key.symbol, error: (error instanceof Error ? error.message : String(error)).slice(0, 250) });
    }
  };
  if (work.due.length > 0) await baselines.registerPolicy(policy, registeredBy);

  if (policy.alignment !== "same_utc_slot") {
    // A control policy that reads every candle of the lookback has no smaller input.
    const candles = new CandleRepository(db);
    for (const d of work.due) await attempt(d, async () => computeAndStoreBaseline(db, await candles.getSeries(d.seriesId), d.latestOpenTimeMs, policy, true, registeredBy, nowMs));
  } else {
    for (let i = 0; i < work.due.length; i += CHUNK) {
      const chunk = work.due.slice(i, i + CHUNK);
      const candles = await baselines.loadSlotCandles(chunk);
      const computed: { due: DueBaseline; seriesId: string; observation: BaselineV2Observation }[] = [];
      for (const d of chunk) {
        try {
          computed.push({ due: d, seriesId: d.seriesId, observation: computeBaselineV2({
            series: d.key, observations: indexObservations(observationsFromCandles(candles.get(d.seriesId) ?? [], policy.volume.measure)),
            historyStartMs: d.historyStartMs, observationOpenTimeMs: d.latestOpenTimeMs, evaluatedAtMs: nowMs, policy }) });
        } catch (error) { await attempt(d, () => Promise.reject(error)); }
      }
      // One statement for the chunk. If it is refused, store one by one so a single bad row fails alone.
      const unsettled = await baselines.saveNewObservations(computed).catch(() => new Set(computed.map(c => c.seriesId)));
      for (const c of computed) {
        if (!unsettled.has(c.seriesId)) count(c.observation);
        else await attempt(c.due, async () => { await baselines.saveObservation(c.seriesId, c.observation); return c.observation; });
      }
    }
  }
  return { series: work.series, evaluated: ready + notReady, ready, notReady, skipped: work.skipped, alreadyEvaluated: work.alreadyEvaluated, failures };
}
