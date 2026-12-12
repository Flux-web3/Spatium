/**
 * Retired SPATIUM daily S05 forward-shadow engine.
 *
 * Kept as a process-compatible no-op so the product's old scheduler can
 * discover that the legacy daily strategy is retired without evaluating,
 * publishing or notifying any new signal.
 */
import { retiredS05EngineSummary } from "./retired-s05-engine.js";

process.stdout.write(JSON.stringify({ event: "engine_result", ...retiredS05EngineSummary() }) + "\n");
