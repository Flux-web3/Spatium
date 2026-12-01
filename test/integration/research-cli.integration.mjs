import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CandleRepository, Database, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { defaultS05Config } from "../../packages/research/dist/index.js";
import { runPersistedBacktest, runPersistedWalkForward } from "../../apps/worker/dist/research-service.js";
import { COSTS, DAY, FILL, T0, candlesFromCloses, choppyDeclineCloses, series, trendCloses } from "../helpers/candles.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

const closes = [...trendCloses(380, 60, 60), ...choppyDeclineCloses().slice(380)];
const candles = candlesFromCloses(closes);

async function fresh() {
  await db.query("DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(path.join(ROOT, "db/migrations")));
}

test("persisted chronological split and walk-forward runs keep segments separate", async () => {
  await fresh();
  const repo = new CandleRepository(db);
  const record = await repo.ensureSeries(series(), "fixture", "fixture", null);
  await repo.insertCandles(record, candles, "fixture", candles.at(-1).closeTimeMs);
  const end = candles.at(-1).closeTimeMs;
  const reports = await runPersistedBacktest(db, { series: record, config: defaultS05Config("1d"), costs: COSTS, fill: FILL,
    fromMs: T0 + 370 * DAY, toMs: end, split: { trainFraction: 0.5, validationFraction: 0.25 }, runKeyPrefix: "it-split" });
  assert.deepEqual(reports.map(r => r.window.label), ["train", "validation", "out_of_sample"]);
  const runs = (await db.query("SELECT window_label, window_start, window_end FROM vie.research_runs ORDER BY window_start")).rows;
  for (let i = 1; i < runs.length; i += 1) assert.ok(runs[i - 1].window_end.getTime() <= runs[i].window_start.getTime(), "segments do not overlap");
  assert.ok(reports.every(r => r.summary.sampleAdequacy === "statistically_insufficient"));
  const again = await runPersistedBacktest(db, { series: record, config: defaultS05Config("1d"), costs: COSTS, fill: FILL,
    fromMs: T0 + 370 * DAY, toMs: end, split: { trainFraction: 0.5, validationFraction: 0.25 }, runKeyPrefix: "it-split" });
  assert.ok(again.every(r => r.status === "already_persisted"));

  const wf = await runPersistedWalkForward(db, { series: record, grid: [defaultS05Config("1d"), { ...defaultS05Config("1d"), entryScoreThreshold: "0.7", exitScoreThreshold: "0.2" }],
    costs: COSTS, fill: FILL, fromMs: T0 + 370 * DAY, toMs: end, trainMs: 80 * DAY, testMs: 40 * DAY, minimumTrainingTrades: 1, runKeyPrefix: "it-wf" });
  assert.ok(wf.folds.length >= 1);
  const kinds = (await db.query("SELECT DISTINCT run_kind FROM vie.research_runs ORDER BY 1")).rows.map(r => r.run_kind);
  assert.ok(kinds.includes("backtest"));
  assert.ok(wf.folds.every(f => f.persisted === null || f.persisted === "created"));
});

test("operator CLI: fixture series, CSV import, S05 research run and report", async () => {
  await fresh();
  const dir = mkdtempSync(path.join(tmpdir(), "vie-cli-"));
  const csv = path.join(dir, "BTCUSDT-1d.csv");
  writeFileSync(csv, candles.map(c => [c.openTimeMs, c.open, c.high, c.low, c.close, c.baseVolume, c.closeTimeMs - 1, c.quoteVolume, c.tradeCount, "0", "0", "0"].join(",")).join("\n"));
  const env = { ...process.env, DATABASE_URL: url, VIE_DATABASE_SSL_MODE: "disable", VIE_LOG_LEVEL: "error" };
  const cli = (...args) => {
    const run = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), ...args], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    return JSON.parse(run.stdout);
  };
  const created = cli("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "BTCUSDT", "--timeframe", "1d", "--source", "local_import");
  const imported = cli("candles:import", "--series-id", created.seriesId, "--file", csv);
  assert.equal(imported.inserted, candles.length);
  const status = cli("candles:status", "--series-id", created.seriesId);
  assert.equal(status[0].status.missingCandles, 0);
  const refuse = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), "research:s05", "--series-id", created.seriesId, "--from", "2025-01-15T00:00:00Z", "--to", "2025-06-01T00:00:00Z"], { env, encoding: "utf8" });
  assert.notEqual(refuse.status, 0, "a research run without explicit costs (or --no-costs) is refused");
  const reports = cli("research:s05", "--series-id", created.seriesId, "--from", new Date(T0 + 370 * DAY).toISOString(), "--to", new Date(candles.at(-1).closeTimeMs).toISOString(),
    "--fee-bps", "10", "--half-spread-bps", "1", "--slippage-bps", "2");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].summary.basis, "net");
  const report = cli("research:report", "--run-key", reports[0].runKey);
  assert.equal(report.ledgerTotals.closed, reports[0].summary.completed);
  assert.match(report.label, /SIMULATED, NOT VALIDATED/);
  const blocked = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), "candles:collect", "--series-id", created.seriesId], { env, encoding: "utf8" });
  assert.equal(JSON.parse(blocked.stdout).status, "refused_not_enabled", "imported data never triggers exchange collection");
});
