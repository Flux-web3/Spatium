import type { EngineSummary } from "./engine-types.js";

const SUMMARY: EngineSummary = Object.freeze({
  status: "not_ready",
  runId: null,
  series: 0,
  evaluated: 0,
  waiting: 0,
  decisionCandles: 0,
  outsideWindowCandles: 0,
  newEvaluations: 0,
  blocked: 0,
  failed: 0,
  signals: 0,
  newEvents: 0,
  publication: { status: "skipped" },
  reason: "Retired S05 daily-timeframe forward engine disabled; no compliant intraday strategy is approved or deployed."
});

export function retiredS05EngineSummary(): EngineSummary {
  return SUMMARY;
}
