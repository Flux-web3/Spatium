import type { S05Decision, S05PositionContext } from "./s05.js";
import { validateReplayDecision, type ReplayDecision } from "./replay-decision.js";

/** Lossless semantic adapter from S05 policy output to the shared long-only contract. */
export function adaptS05Decision(decision: S05Decision, position: S05PositionContext | null): ReplayDecision {
  let adapted: ReplayDecision;
  switch (decision.action) {
    case "not_ready": adapted = { action: "not_ready", reason: decision.reason }; break;
    case "blocked": adapted = { action: "blocked", reason: decision.reason }; break;
    case "no_signal": adapted = { action: "no_entry", reason: "s05_no_entry_qualification" }; break;
    case "enter": adapted = { action: "enter", direction: "long", entryReferencePrice: decision.referencePrice, initialStopPrice: decision.initialStop, reason: "s05_entry_qualification" }; break;
    case "hold": adapted = { action: "hold", nextStopPrice: decision.newStop, reason: position === null ? "s05_no_position_hold" : "s05_position_hold" }; break;
    case "partial_exit": adapted = { action: "partial_exit", fractionOfOriginal: decision.fraction, level: decision.level, nextStopPrice: decision.newStop, reason: "s05_ensemble_score_partial_exit" }; break;
    case "exit": adapted = { action: "exit", reason: decision.reason }; break;
  }
  return validateReplayDecision(adapted);
}
