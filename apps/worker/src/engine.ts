/**
 * SPATIUM forward-shadow engine: one pass, then exit. Started by the web service (apps/product) as a child
 * process under its own database login (a member of vie_engine), never the product role, whenever the scanner's
 * daily-candle fingerprint changed (vie_app.v_engine_status.due).
 *
 * 1. Run S05 forward-only on every scanner daily series that is enabled for forward evaluation. Only closed
 *    candles stored by the scanner are read; the replay window starts at vie.scan_settings.forward_start_at, so
 *    no signal is ever issued for the past. Results are SHADOW / SIMULATED: nothing is executed.
 * 2. Rebuild the production publication. It is refused unless every series behind it has an approved
 *    third-party-display (or commercial) entitlement; a refusal is recorded, never bypassed.
 * 3. Record the run in vie.scan_engine_runs. Signal events reach Telegram through the scanner
 *    (vie.scan_signal_alerts), audience-gated the same way.
 *
 * Exit codes: 0 completed (including "nothing to do"), 1 failed, 3 another run holds the lock.
 */
import { HealthRegistry } from "@vie-mavi/ingestion";
import { CandleRepository, redactConnectionSecrets, type CandleSeriesRecord } from "@vie-mavi/persistence";
import { PublicationError } from "@vie-mavi/performance";
import { loadConfig } from "./config.js";
import { buildPublication } from "./performance-service.js";
import { ForwardS05Runner, seriesLabel } from "./research-service.js";
import { JsonLogger } from "./runtime-support.js";
import { costModelFrom, createDatabase, fillModelFrom, resolveS05Config } from "./services.js";

const LOCK_KEY = "spatium-forward-engine";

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

async function main(): Promise<number> {
  const config = loadConfig(process.env);
  const logger = new JsonLogger(config.logLevel, { component: "spatium-engine" });
  const db = createDatabase(config, logger);
  const health = new HealthRegistry(Date.now());
  const lockClient = await db.pool.connect();
  let summary: EngineSummary;
  try {
    const got = (await lockClient.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [LOCK_KEY])).rows[0]!.ok;
    if (!got) {
      summary = empty("locked", null, "another engine run is in progress");
    } else {
      summary = await runPass(config, db, health, logger);
      await lockClient.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_KEY]);
    }
  } finally {
    lockClient.release();
  }
  await db.close();
  process.stdout.write(JSON.stringify({ event: "engine_result", ...summary }) + "\n");
  return summary.status === "failed" ? 1 : summary.status === "locked" ? 3 : 0;
}

function empty(status: EngineSummary["status"], runId: string | null, reason?: string): EngineSummary {
  return { status, runId, series: 0, evaluated: 0, waiting: 0, decisionCandles: 0, outsideWindowCandles: 0, newEvaluations: 0,
    blocked: 0, failed: 0, signals: 0, newEvents: 0, publication: { status: "skipped" }, ...(reason === undefined ? {} : { reason }) };
}

async function runPass(config: ReturnType<typeof loadConfig>, db: ReturnType<typeof createDatabase>, health: HealthRegistry, logger: JsonLogger): Promise<EngineSummary> {
  const settings = (await db.query<{ forward_start_at: Date | null; latest_open: Date | null; series_at_latest: number | null }>(
    `SELECT s.forward_start_at, f.latest_open, f.series_at_latest FROM vie.scan_settings s CROSS JOIN vie.scan_daily_fingerprint() f`)).rows[0];
  if (settings === undefined || settings.forward_start_at === null) return empty("not_ready", null, "vie.scan_settings.forward_start_at is not set");
  const forwardStartMs = settings.forward_start_at.getTime();
  // We hold the engine lock, so a run still marked running was cut off (restart, sleep, timeout): close it.
  await db.query(`UPDATE vie.scan_engine_runs SET status = 'failed', finished_at = now(),
      summary = summary || '{"error":"abandoned: the process ended before the run finished"}'::jsonb WHERE status = 'running'`);
  const runId = (await db.query<{ run_id: string }>("INSERT INTO vie.scan_engine_runs (status) VALUES ('running') RETURNING run_id::text")).rows[0]!.run_id;
  try {
    const ids = new Set((await db.query<{ series_id: string }>(
      `SELECT DISTINCT sm.series_1d_id::text AS series_id FROM vie.scan_markets sm
         JOIN vie.candle_series cs ON cs.series_id = sm.series_1d_id
        WHERE sm.active AND cs.forward_evaluation_enabled AND cs.timeframe = '1d'`)).rows.map(r => r.series_id));
    const series: CandleSeriesRecord[] = (await new CandleRepository(db).listSeries()).filter(s => ids.has(s.seriesId));
    const runner = new ForwardS05Runner(db, {
      config: resolveS05Config(config.research.s05ConfigPath, "1d"),
      costs: costModelFrom(config.research.costs),
      fill: fillModelFrom(config),
      forwardStartMs,
      freshnessGraceMs: config.research.freshnessGraceMs,
      now: Date.now,
      health,
      logger
    });
    let evaluated = 0, waiting = 0, decisionCandles = 0, outsideWindowCandles = 0, newEvaluations = 0;
    let blocked = 0, failed = 0, newEvents = 0, signals = 0;
    for (const s of series) {
      const outcome = await runner.runOnce(s);
      if (outcome.status === "evaluated") {
        evaluated++; decisionCandles += outcome.evaluatedCandles; outsideWindowCandles += outcome.outsideWindowCandles;
        newEvaluations += outcome.newEvaluations; newEvents += outcome.newEvents; signals += outcome.signals;
      } else if (outcome.status === "waiting") {
        waiting++; outsideWindowCandles += outcome.outsideWindowCandles;
      } else if (outcome.status === "blocked") blocked++;
      else if (outcome.status === "failed") { failed++; logger.log("warn", "engine_series_failed", { series: seriesLabel(s), error: outcome.error }); }
    }
    let publication: EngineSummary["publication"];
    try {
      const p = await buildPublication({
        db, costs: costModelFrom(config.research.costs), fillModelVersion: fillModelFrom(config).version,
        policy: { mode: "official", policyId: process.env.VIE_BENCHMARK_POLICY_ID ?? "vie-benchmark" }
      }, "production", Date.now(), "spatium-engine", { onlyPermittedSeries: true });
      publication = { status: p.status === "created" ? "published" : "unchanged", signals: p.signalCount, withheldSeries: p.withheldSeries };
    } catch (error) {
      const reason = redactConnectionSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400);
      publication = error instanceof PublicationError ? { status: "refused", reason } : { status: "failed", reason };
    }
    const summary: EngineSummary = {
      status: "completed", runId, series: series.length, evaluated, waiting, decisionCandles, outsideWindowCandles,
      newEvaluations, blocked, failed, signals, newEvents, publication
    };
    await db.query(
      `UPDATE vie.scan_engine_runs SET status = 'completed', finished_at = now(), daily_latest_open = $2, daily_series_at_latest = $3, summary = $4::jsonb WHERE run_id = $1::bigint`,
      [runId, settings.latest_open, settings.series_at_latest, JSON.stringify(summary)]);
    return summary;
  } catch (error) {
    const reason = redactConnectionSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400);
    await db.query(`UPDATE vie.scan_engine_runs SET status = 'failed', finished_at = now(), summary = $2::jsonb WHERE run_id = $1::bigint`,
      [runId, JSON.stringify({ error: reason })]).catch(() => undefined);
    return empty("failed", runId, reason);
  }
}

main().then(code => { process.exitCode = code; }, error => {
  process.stderr.write(JSON.stringify({ event: "engine_crashed", error: redactConnectionSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400) }) + "\n");
  process.exitCode = 1;
});
