/**
 * Strategy-neutral decision intent for the existing long-only signal lifecycle.
 * Decisions are made from one completed source candle; they are not orders or fills.
 * The replay engine owns next-bar execution, stop precedence, costs, gaps and lifecycle events.
 */
export type ReplayDecision =
  | { readonly action: "not_ready"; readonly reason: string }
  | { readonly action: "blocked"; readonly reason: string }
  | { readonly action: "no_entry"; readonly reason: string }
  | { readonly action: "enter"; readonly direction: "long"; readonly entryReferencePrice: string; readonly initialStopPrice: string; readonly reason: string }
  | { readonly action: "hold"; readonly nextStopPrice: string | null; readonly reason: string }
  | { readonly action: "partial_exit"; readonly fractionOfOriginal: string; readonly level: string; readonly nextStopPrice: string | null; readonly reason: string }
  | { readonly action: "exit"; readonly reason: string };

export interface ReplayPositionContext {
  readonly currentStop: string;
  readonly holdingCandles: number;
  readonly partialLevelsTaken: number;
}

const POSITIVE_DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u;

function positiveDecimal(value: string, field: string): void {
  if (typeof value !== "string" || !POSITIVE_DECIMAL.test(value) || !/[1-9]/u.test(value)) {
    throw new TypeError(field + " must be a positive canonical decimal string.");
  }
}

function compareDecimal(left: string, right: string): number {
  const [lw = "0", lf = ""] = left.split(".");
  const [rw = "0", rf = ""] = right.split(".");
  const scale = Math.max(lf.length, rf.length);
  const a = BigInt(lw + lf.padEnd(scale, "0"));
  const b = BigInt(rw + rf.padEnd(scale, "0"));
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Validate lifecycle-compatible decision shape; does not choose fills. */
export function validateReplayDecision(decision: ReplayDecision): ReplayDecision {
  if (decision === null || typeof decision !== "object" || typeof decision.action !== "string") {
    throw new TypeError("Replay decision must be a discriminated object.");
  }
  if (typeof decision.reason !== "string" || decision.reason.trim() === "") {
    throw new TypeError("Replay decision reason is required.");
  }
  if (decision.action === "enter") {
    if (decision.direction !== "long") throw new RangeError("Only long replay decisions are supported by the current lifecycle.");
    positiveDecimal(decision.entryReferencePrice, "entryReferencePrice");
    positiveDecimal(decision.initialStopPrice, "initialStopPrice");
    if (compareDecimal(decision.initialStopPrice, decision.entryReferencePrice) >= 0) {
      throw new RangeError("A long entry initial stop must be below its reference price.");
    }
  } else if (decision.action === "hold") {
    if (decision.nextStopPrice !== null) positiveDecimal(decision.nextStopPrice, "nextStopPrice");
  } else if (decision.action === "partial_exit") {
    positiveDecimal(decision.fractionOfOriginal, "fractionOfOriginal");
    if (compareDecimal(decision.fractionOfOriginal, "1") >= 0) throw new RangeError("A partial exit must leave a positive quantity.");
    positiveDecimal(decision.level, "level");
    if (decision.nextStopPrice !== null) positiveDecimal(decision.nextStopPrice, "nextStopPrice");
  } else if (!["not_ready", "blocked", "no_entry", "exit"].includes(decision.action)) {
    throw new TypeError("Unsupported replay decision action.");
  }
  return decision;
}
