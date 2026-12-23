import { S05_PRODUCTION_DISABLED_REASON } from "@vie-mavi/research";
import type { EngineSummary } from "./engine-types.js";

/**
 * The forward engine entry point. S05 is disabled in production (docs/DECISIONS/0017-s05-research-baseline-policy.md):
 * S05-v1 is an immutable research baseline and S05 successors are research candidates. This build contains no
 * production strategy runner, so the engine evaluates nothing and publishes nothing.
 */
const SUMMARY: EngineSummary = {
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
  reason: "S05 production engine disabled: " + S05_PRODUCTION_DISABLED_REASON + " No compliant intraday strategy is approved or deployed."
};

export function s05ProductionDisabledSummary(): EngineSummary {
  return SUMMARY;
}
