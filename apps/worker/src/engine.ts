/**
 * Retired SPATIUM daily S05 forward-shadow engine.
 *
 * This executable used to run the legacy S05 strategy over daily candles and
 * publish shadow signals when the daily scanner fingerprint changed. S05 has
 * been retired and daily/higher-timeframe inputs are prohibited for trade
 * decisions. Until a compliant intraday strategy is independently approved
 * and deployed, this worker must remain a no-op.
 *
 * Historical S05 replay remains available through the separate explicit
 * legacy-research path. This process performs no database reads/writes,
 * evaluations, publication or notifications.
 */
export interface EngineSummary {
  readonly status: "completed" | "not_ready" | "locked" | "failed";
  readonly runId: string | null;
  readonly series: number;
  readonly evaluated: number;
  readonly waiting: number;
  readonly decisionCandles: number;
  readonly outsideWindowCandles: number;
  readonly newEvaluations: number;
  readonly blocked: number;
  readonly failed: number;
  readonly signals: number;
  readonly newEvents: number;
  readonly publication: { readonly status: "published" | "unchanged" | "refused" | "failed" | "skipped"; readonly reason?: string; readonly signals?: number; readonly withheldSeries?: number };
  readonly reason?: string;
}

const summary: EngineSummary = {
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
};

process.stdout.write(JSON.stringify({ event: "engine_result", ...summary }) + "\\n");
