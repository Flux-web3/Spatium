import { runBaselinePass } from "./baseline-pass.js";
import { loadConfig } from "./config.js";
import { JsonLogger } from "./runtime-support.js";
import { createDatabase } from "./services.js";

/**
 * Scheduled VIE-001 V2 baseline pass over the scanner's closed 5m candle mirror (see baseline-pass.ts).
 * The engine role is used; the least-privilege product role never receives vie schema access.
 */
async function main(): Promise<number> {
  const config = loadConfig(process.env);
  if (config.database === null) throw new Error("baseline engine requires DATABASE_URL");
  const logger = new JsonLogger(config.logLevel, { component: "spatium-baseline-engine" });
  const db = createDatabase(config, logger);
  try {
    const r = await runBaselinePass(db, Date.now());
    process.stdout.write(JSON.stringify({
      event: "baseline_engine_result", series: r.series, evaluated: r.evaluated, ready: r.ready, notReady: r.notReady, skipped: r.skipped,
      alreadyEvaluated: r.alreadyEvaluated, failed: r.failures.length, failures: r.failures.slice(0, 10), completedAt: new Date().toISOString()
    }) + "\n");
    return r.failures.length === 0 ? 0 : 1;
  } finally {
    await db.close();
  }
}

main().then(code => { process.exitCode = code; }, error => {
  process.stderr.write(JSON.stringify({ event: "baseline_engine_crashed", error: error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400) }) + "\n");
  process.exitCode = 1;
});
