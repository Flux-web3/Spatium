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
