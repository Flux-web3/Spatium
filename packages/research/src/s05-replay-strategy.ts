import { decideS05, type S05Config, type S05Evaluation } from "./s05.js";
import { s05ResearchStrategy } from "./s05-strategy.js";
import { adaptS05Decision } from "./s05-decision-adapter.js";
import { defineReplayStrategyRuntime } from "./replay-strategy.js";

/** S05 replay adapter; the legacy evaluator and policy remain unchanged. */
export const s05ReplayStrategy = defineReplayStrategyRuntime(
  s05ResearchStrategy,
  (evaluation: S05Evaluation, position: Parameters<typeof decideS05>[2], config: S05Config) =>
    adaptS05Decision(decideS05(evaluation, config, position), position),
  { mode: "legacy_research" }
);
