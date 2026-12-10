import { CandleRepository } from "@vie-mavi/persistence";
import { loadConfig } from "./config.js";
import { JsonLogger } from "./runtime-support.js";
import { createDatabase } from "./services.js";
import { computeAndStoreBaseline } from "./research-service.js";

/**
 * Scheduled VIE-001 V2 baseline pass over the scanner's closed 5m candle mirror.
 * The engine role is used; the least-privilege product role never receives vie schema access.
 */
async function main(): Promise<number> {
  const config = loadConfig(process.env);
  if (config.database === null) throw new Error("baseline engine requires DATABASE_URL");
  const logger = new JsonLogger(config.logLevel, { component: "spatium-baseline-engine" });
  const db = createDatabase(config, logger);
  const repo = new CandleRepository(db);
  const now = Date.now();
  let evaluated = 0;
  let ready = 0;
  let notReady = 0;
  let skipped = 0;
  const failures: { series: string; error: string }[] = [];
  try {
    const series = (await repo.listSeries()).filter(s =>
      s.key.timeframe === "5m" && s.sourceKind === "exchange_rest" &&
      s.purpose === "private_forward_research" && s.collectionEnabled && s.entitlementId !== null
    );
    for (const s of series) {
      try {
        const entitlement = (await db.query<{ entitlement_id: string | null }>(
          "SELECT vie.scan_entitlement($1,$2,'private_forward_research') AS entitlement_id",
          [s.key.venue, s.key.productType]
        )).rows[0]?.entitlement_id ?? null;
        if (entitlement === null) { skipped++; continue; }
        const latest = await repo.latestOpenTime(s.seriesId);
        if (latest === null || latest + 300_000 > now) { skipped++; continue; }
        const observation = await computeAndStoreBaseline(db, s, latest, undefined, true, "spatium-baseline-engine");
        evaluated++;
        if (observation.status === "ready") ready++;
        else notReady++;
      } catch (error) {
        failures.push({ series: s.key.venue + "/" + s.key.productType + "/" + s.key.symbol, error: (error instanceof Error ? error.message : String(error)).slice(0, 250) });
      }
    }
    process.stdout.write(JSON.stringify({
      event: "baseline_engine_result", series: series.length, evaluated, ready, notReady, skipped,
      failed: failures.length, failures: failures.slice(0, 10), completedAt: new Date().toISOString()
    }) + "\n");
    return failures.length === 0 ? 0 : 1;
  } finally {
    await db.close();
  }
}

main().then(code => { process.exitCode = code; }, error => {
  process.stderr.write(JSON.stringify({ event: "baseline_engine_crashed", error: error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400) }) + "\n");
  process.exitCode = 1;
});
