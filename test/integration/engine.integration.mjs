/**
 * Forward-shadow engine end to end on PostgreSQL: the scanner's own path registers the universe and stores
 * closed daily candles (vie.scan_apply_tickers, vie.scan_ingest_klines), then apps/worker/dist/engine.js runs as a
 * child process under a vie_engine login, exactly as the web service starts it in production.
 * Candles are generated test values (test/helpers/candles.mjs) in a disposable schema; nothing here is market data.
 */
import { approvedEntitlement } from "./rights-fixtures.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Database, applyMigrations, ensureEngineLoginRole, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { DAY, choppyDeclineCloses } from "../helpers/candles.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

const ENGINE_ROLE = "spatium_engine_it";
const ENGINE_PASSWORD = "integration-only-" + "x".repeat(24);

function runEngine() {
  const u = new URL(url);
  u.username = ENGINE_ROLE;
  u.password = ENGINE_PASSWORD;
  const r = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/engine.js")], {
    env: { PATH: process.env.PATH, DATABASE_URL: u.href, VIE_DATABASE_SSL_MODE: "disable", VIE_MODE: "safe", VIE_LOG_LEVEL: "error" }, encoding: "utf8", timeout: 120_000
  });
  const line = r.stdout.split("\n").find(l => l.includes("\"engine_result\""));
  return { code: r.status, result: line === undefined ? null : JSON.parse(line), stderr: r.stderr };
}

const binanceKlines = (startMs, closes) => closes.map((c, i) => {
  const o = startMs + i * DAY, prev = i === 0 ? c : closes[i - 1];
  return [o, String(prev), String(Math.max(prev, c) + 1), String(Math.min(prev, c) - 1), String(c), "1000", o + DAY - 1, String(c * 1000), 500];
});

test("engine: S05 runs forward-only on the scanner's daily candles under the engine login; publication stays behind the rights gate", async () => {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(path.join(ROOT, "db/migrations")));
  await approvedEntitlement(db, { purpose: "private_forward_research" });
  await approvedEntitlement(db, { dataset: "ticker_24h", purpose: "internal_derivation" });
  await approvedEntitlement(db, { purpose: "internal_display" });
  await ensureEngineLoginRole(db, ENGINE_ROLE, ENGINE_PASSWORD);

  await db.query("UPDATE vie.scan_settings SET universe_size = 1");
  const applied = (await db.query(`SELECT vie.scan_apply_tickers('binance', 'spot', '[{"symbol":"BTCUSDT","quoteVolume":"900000000","lastPrice":"100"}]'::jsonb) AS r`)).rows[0].r;
  assert.equal(applied.active, 1);
  const market = (await db.query("SELECT market_id, series_1d_id FROM vie.scan_markets WHERE symbol = 'BTCUSDT'")).rows[0];

  const closes = choppyDeclineCloses();
  const today = Math.floor(Date.now() / DAY) * DAY;
  const start = today - closes.length * DAY;
  // Recorded under the endpoint the scanner records for real Binance spot klines, so the publication's data-class
  // check takes the production path. The values are generated (choppyDeclineCloses) and stay in this test schema.
  const stored = (await db.query("SELECT vie.scan_ingest_klines($1, '1d', $2::jsonb, now(), $3, $4, 'https://api.binance.com/api/v3/klines') AS r",
    [market.market_id, JSON.stringify(binanceKlines(start, closes)), start, today - DAY])).rows[0].r;
  assert.equal(stored.inserted, closes.length, JSON.stringify(stored));

  // Without a forward start the engine has nothing to do and changes nothing.
  assert.equal((await db.query("SELECT due FROM vie_app.v_engine_status")).rows[0].due, false);
  const idle = runEngine();
  assert.equal(idle.code, 0, idle.stderr);
  assert.equal(idle.result.status, "not_ready");

  // Forward start inside the series: only candles after it can issue signals (no back-dated signals).
  const forwardStart = start + 380 * DAY;
  await db.query("UPDATE vie.scan_settings SET forward_start_at = $1", [new Date(forwardStart)]);
  assert.equal((await db.query("SELECT due FROM vie_app.v_engine_status")).rows[0].due, true);
  // A run cut off earlier (restart) is closed by the next engine start.
  await db.query("INSERT INTO vie.scan_engine_runs (status, started_at) VALUES ('running', now() - interval '2 hours')");

  const first = runEngine();
  assert.equal(first.code, 0, first.stderr + JSON.stringify(first.result));
  assert.equal(first.result.status, "completed");
  assert.equal(first.result.series, 1);
  assert.equal(first.result.evaluated, 1, JSON.stringify(first.result));
  assert.equal(first.result.failed, 0);
  // Only internal display is approved: production publication is refused, never bypassed.
  assert.equal(first.result.publication.status, "refused", JSON.stringify(first.result.publication));
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie_pub.published_signals")).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.scan_engine_runs WHERE status = 'failed' AND summary ->> 'error' LIKE 'abandoned%'")).rows[0].n, 1);

  const sig = (await db.query(
    `SELECT count(*)::int AS n, min(s.issued_at) AS first FROM vie.signals s WHERE s.candle_series_id = $1 AND s.record_class = 'forward_shadow'`, [market.series_1d_id])).rows[0];
  assert.equal(sig.n, first.result.signals);
  if (sig.n > 0) assert.ok(sig.first.getTime() >= forwardStart, "no signal is issued before the forward start");
  assert.ok((await db.query("SELECT count(*)::int AS n FROM vie.strategy_evaluations")).rows[0].n > 0, "evaluations recorded");

  // Fingerprint evaluated: not due; a second pass is idempotent (no new events).
  const status = (await db.query("SELECT due, last_run_status FROM vie_app.v_engine_status")).rows[0];
  assert.deepEqual([status.due, status.last_run_status], [false, "completed"]);
  const second = runEngine();
  assert.equal(second.result.status, "completed");
  assert.equal(second.result.newEvents, 0);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.signals")).rows[0].n, sig.n);

  // Signal events become owner-audience alerts (internal display only), labelled SHADOW / SIMULATED.
  if (sig.n > 0) {
    await db.query("SELECT vie.scan_signal_alerts(now())");
    const alerts = (await db.query("SELECT audience, payload ->> 'label' AS label FROM vie_app.market_alerts WHERE kind = 'shadow_signal'")).rows;
    assert.ok(alerts.length > 0);
    for (const a of alerts) assert.deepEqual([a.audience, a.label], ["owner", "SHADOW / SIMULATED"]);
  }

  // With third-party display approved, the engine publishes the series for every user; the scanner then queues no
  // owner-only duplicates (public delivery is the publication's signal fan-out).
  await approvedEntitlement(db, { purpose: "third_party_display" });
  await db.query("DELETE FROM vie_app.market_alerts");
  const third = runEngine();
  assert.equal(third.result.status, "completed");
  assert.equal(third.result.publication.status, "published", JSON.stringify(third.result.publication));
  assert.equal(third.result.publication.withheldSeries, 0);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie_pub.v_signals")).rows[0].n, sig.n);
  await db.query("SELECT vie.scan_signal_alerts(now())");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie_app.market_alerts")).rows[0].n, 0);
});
