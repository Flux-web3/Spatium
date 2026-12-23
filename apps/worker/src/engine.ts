/**
 * SPATIUM forward-shadow engine entry point.
 *
 * S05 is disabled in production (ADR 0017: S05-v1 is an immutable research
 * baseline; successors are research candidates). This is a process-compatible
 * no-op so the product scheduler can discover that, without evaluating,
 * publishing or notifying any signal.
 */
import { s05ProductionDisabledSummary } from "./s05-production-disabled.js";
export type { EngineSummary } from "./engine-types.js";

process.stdout.write(JSON.stringify({ event: "engine_result", ...s05ProductionDisabledSummary() }) + "\n");
