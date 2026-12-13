import assert from "node:assert/strict";
import { approvedEntitlement } from "./rights-fixtures.mjs";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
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

test("operator CLI: fixture series, CSV import; retired S05 runs stay refused", async () => {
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
  const raw = (...args) => spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), ...args], { env, encoding: "utf8" });

  // Engineering flow on SYNTHETIC fixture data (no rights needed; never publishable).
  const created = cli("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "BTCUSDT", "--timeframe", "1d", "--source", "fixture");
  const imported = cli("candles:import", "--series-id", created.seriesId, "--file", csv);
  assert.equal(imported.inserted, candles.length);
  const status = cli("candles:status", "--series-id", created.seriesId);
  assert.equal(status[0].status.missingCandles, 0);
  // S05 is retired: the CLI refuses new backtests and walk-forward runs, with or without costs, and stores nothing.
  const refuse = raw("research:s05", "--series-id", created.seriesId, "--from", "2025-01-15T00:00:00Z", "--to", "2025-06-01T00:00:00Z");
  assert.notEqual(refuse.status, 0);
  assert.match(refuse.stderr, /S05 is retired/);
  const withCosts = raw("research:s05", "--series-id", created.seriesId, "--from", new Date(T0 + 370 * DAY).toISOString(), "--to", new Date(candles.at(-1).closeTimeMs).toISOString(),
    "--fee-bps", "10", "--half-spread-bps", "1", "--slippage-bps", "2");
  assert.notEqual(withCosts.status, 0, "an S05 backtest with explicit costs is refused too");
  assert.match(withCosts.stderr, /S05 is retired/);
  const walkForward = raw("research:walk-forward", "--series-id", created.seriesId);
  assert.notEqual(walkForward.status, 0);
  assert.match(walkForward.stderr, /S05 is retired/);
  const forward = raw("forward:run");
  assert.notEqual(forward.status, 0);
  assert.match(forward.stderr, /retired/);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.research_runs")).rows[0].n, 0, "refused S05 commands store no run");
  const missing = cli("research:report", "--run-key", "s05-never-run");
  assert.equal(missing.run, null, "stored reports stay readable; an unknown run reads as empty");
  const blocked = raw("candles:collect", "--series-id", created.seriesId, "--mode", "historical");
  assert.equal(blocked.status, 3);
  assert.equal(JSON.parse(blocked.stdout).status, "refused_rights", "fixture data never triggers exchange collection");
  assert.equal(JSON.parse(blocked.stdout).plan.refusal, "series_not_exchange_rest");

  // Rights register v2: recorded as current (non-approved) states only.
  cli("rights:operating-profile", "--territory", "ZZ", "--location-label", "ci", "--location-kind", "ci");
  const synced = cli("rights:sync-register", "--file", path.join(ROOT, "config/market-data-rights-register.v2.json"), "--territory", "ZZ");
  assert.ok(synced.recorded >= 10);
  assert.ok(synced.rows.every(r => !r.status.startsWith("approved")), "register sync never approves");
  assert.ok(synced.skipped.some(s => s.startsWith("B9-binance-usdm-leverage-bracket")), "signed leverageBracket is never registered for use");
  assert.equal(cli("rights:sync-register", "--file", path.join(ROOT, "config/market-data-rights-register.v2.json"), "--territory", "ZZ").recorded, 0, "idempotent");
  const listed = cli("rights:list");
  assert.ok(listed.entitlements.every(e => !String(e.permission_state).startsWith("approved")));
  const bybit = listed.entitlements.filter(e => e.provider === "bybit");
  assert.ok(bybit.filter(e => e.territory_code === "ZZ").every(e => e.permission_state === "pending_written_clarification"));
  assert.ok(bybit.filter(e => e.territory_code === "NG" && ["private_forward_research", "third_party_display"].includes(e.purpose))
    .every(e => e.permission_state === "owner_risk_accepted_pending_provider_review"));
  assert.ok(bybit.filter(e => e.territory_code === "NG" && e.dataset === "ticker_24h" && e.purpose === "internal_derivation")
    .every(e => e.permission_state === "owner_risk_accepted_pending_provider_review"));
  assert.ok(bybit.every(e => !String(e.permission_state).startsWith("approved")), "owner risk is never presented as provider approval");

  // Bybit API benchmarking / connectivity probes are refused without written permission (API Terms 6.6).
  for (const command of ["qualify:benchmark", "qualify:connectivity"]) {
    const run = raw(command, "--venue", "bybit", "--product", "linear_perpetual");
    assert.equal(run.status, 3, run.stderr);
    assert.equal(JSON.parse(run.stdout).refusal, "bybit_api_terms_6_6_written_permission_required");
  }
  assert.equal(JSON.parse(raw("qualify:connectivity", "--venue", "binance", "--product", "spot").stdout).refusal, "service_monitoring_not_permitted_in_register");

  // Archive import needs its own approved archive entitlement; Vision data is historical-only and never publishable.
  const archive = cli("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "ETHUSDT", "--timeframe", "1d", "--source", "local_import");
  const ethCsv = path.join(dir, "ETHUSDT-1d.csv");
  writeFileSync(ethCsv, readFileSync(csv, "utf8"));
  const noRights = raw("candles:import", "--series-id", archive.seriesId, "--file", ethCsv);
  assert.notEqual(noRights.status, 0);
  assert.match(noRights.stderr, /no_entitlement/);
  const forwardArchive = raw("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "ETHUSDT", "--timeframe", "1d", "--source", "local_import", "--purpose", "forward");
  assert.notEqual(forwardArchive.status, 0, "archives are never forward series");
  const vision = await approvedEntitlement(db, { provider: "binance-vision", dataset: "klines", channel: "archive_download", purpose: "private_historical_research", terms: "vision-test" });
  cli("candles:entitle-import", "--series-id", archive.seriesId, "--entitlement-id", vision);
  const eth = cli("candles:import", "--series-id", archive.seriesId, "--file", ethCsv);
  assert.equal(eth.inserted, candles.length);
  assert.equal(cli("rights:check", "--series-id", archive.seriesId).publicationRefusal, "archive_import_never_publishable");

  // Coverage report: deterministic, stored once per content.
  const cov1 = cli("qualify:coverage", "--series-id", archive.seriesId);
  const cov2 = cli("snapshot:create", "--series-id", archive.seriesId);
  assert.equal(cov1.reportHash, cov2.reportHash);
  assert.equal(cov2.status, "existing");
  assert.equal(cov1.report.integrity.status, "pass");
  assert.equal(cov1.report.dataClass, "local_import");

  // Real-data S05 is retired: the read-only readiness view still works, but no run starts with or without a protocol.
  const noProtocol = raw("research:s05", "--series-id", archive.seriesId, "--from", new Date(T0 + 370 * DAY).toISOString(), "--to", new Date(candles.at(-1).closeTimeMs).toISOString(),
    "--fee-bps", "10", "--half-spread-bps", "1", "--slippage-bps", "2");
  assert.notEqual(noProtocol.status, 0);
  assert.match(noProtocol.stderr, /S05 is retired/);
  const protocolPath = path.join(ROOT, "config/s05-real-data-protocol.v1.json");
  const readiness = cli("s05:readiness", "--series-id", archive.seriesId, "--protocol", protocolPath);
  assert.equal(readiness.eligible, false);
  assert.ok(readiness.reasons.some(r => r.startsWith("insufficient_")));
  const gated = raw("research:s05", "--series-id", archive.seriesId, "--protocol", protocolPath, "--from", "2020-01-01T00:00:00Z", "--to", "2023-12-31T00:00:00Z",
    "--fee-bps", "10", "--half-spread-bps", "1", "--slippage-bps", "2");
  assert.notEqual(gated.status, 0);
  assert.match(gated.stderr, /S05 is retired/);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.research_runs")).rows[0].n, 0, "no S05 run was stored");
});
