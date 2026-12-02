import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";

import { HealthRegistry } from "../../packages/ingestion/dist/index.js";
import { ConfigError, describeConfig, loadConfig } from "../../apps/worker/dist/config.js";
import { JsonLogger, startHealthServer } from "../../apps/worker/dist/runtime-support.js";

test("the worker defaults to safe mode with no database and official endpoints", () => {
  const config = loadConfig({});
  assert.equal(config.mode, "safe");
  assert.equal(config.database, null);
  assert.equal(config.health, null);
  assert.equal(config.streams.binanceUsdMWsBaseUrl, "wss://fstream.binance.com/market");
  assert.equal(config.rest.bybit, "https://api.bybit.com");
});

test("ingest mode requires a database and an explicit TLS mode", () => {
  assert.throws(() => loadConfig({ VIE_MODE: "ingest" }), ConfigError);
  assert.throws(() => loadConfig({ VIE_MODE: "ingest", DATABASE_URL: "postgres://u:p@h/db" }), /VIE_DATABASE_SSL_MODE/);
  const config = loadConfig({ VIE_MODE: "ingest", DATABASE_URL: "postgres://u:secret@h/db", VIE_DATABASE_SSL_MODE: "verify-full" });
  assert.equal(config.mode, "ingest");
  assert.ok(!JSON.stringify(describeConfig(config)).includes("secret"), "config summary never contains the URL credential");
  assert.throws(() => loadConfig({ VIE_MODE: "live" }), ConfigError);
  assert.throws(() => loadConfig({ VIE_FINALIZE_GRACE_MS: "-1" }), ConfigError);
});

test("non-official exchange hosts are rejected unless explicitly allowed outside production", () => {
  assert.throws(() => loadConfig({ VIE_BYBIT_REST_URL: "https://evil.example" }), /not an official/);
  assert.throws(() => loadConfig({ VIE_BINANCE_SPOT_WS_URL: "ws://stream.binance.com:9443" }), TypeError);
  assert.equal(loadConfig({ VIE_BYBIT_REST_URL: "https://mock.local", VIE_ALLOW_NON_OFFICIAL_ENDPOINTS: "true" }).rest.bybit, "https://mock.local");
  assert.throws(() => loadConfig({
    VIE_MODE: "ingest", DATABASE_URL: "postgres://h/db", VIE_DATABASE_SSL_MODE: "require",
    VIE_ENVIRONMENT: "production", VIE_ALLOW_NON_OFFICIAL_ENDPOINTS: "true"
  }), ConfigError);
});

test("structured logs carry correlation fields and redact secrets", () => {
  const lines = [];
  const logger = new JsonLogger("info", { service: "t" }, line => lines.push(JSON.parse(line)));
  logger.child({ connectionId: "binance_spot-g3" }).log("error", "db_failed", {
    error: "connect to postgres://vie:hunter2@db.internal/vie failed",
    password: "hunter2",
    nested: { apiKey: "abc", detail: 12n }
  });
  logger.log("debug", "suppressed");
  assert.equal(lines.length, 1);
  const line = lines[0];
  assert.equal(line.connectionId, "binance_spot-g3");
  assert.equal(line.level, "error");
  assert.ok(!JSON.stringify(line).includes("hunter2"));
  assert.equal(line.password, "[redacted]");
  assert.equal(line.nested.apiKey, "[redacted]");
  assert.equal(line.nested.detail, "12");
});

test("health endpoint is read-only and reports safe mode", async () => {
  const health = new HealthRegistry(Date.now());
  const server = startHealthServer("127.0.0.1", 0, health, Date.now, { log() {}, child() { return this; } });
  await new Promise(resolve => server.once("listening", resolve));
  const { port } = server.address();
  const call = (method, path) => new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
  assert.deepEqual(JSON.parse((await call("GET", "/healthz")).body), { status: "safe_mode" });
  assert.equal((await call("POST", "/healthz")).status, 405);
  assert.equal((await call("GET", "/status")).status, 200);
  assert.equal((await call("GET", "/nope")).status, 404);
  server.close();
});

test("component health escalates: failing components fail the worker, stale ones degrade it", () => {
  const health = new HealthRegistry(0);
  health.setComponent("candles:x", "ok", {}, 1);
  assert.equal(health.snapshot(2).status, "safe_mode");
  health.setComponent("strategy:x", "stale", { reason: "data_stale" }, 1);
  const degraded = health.snapshot(2);
  assert.equal(degraded.status, "degraded");
  assert.ok(degraded.problems.includes("stale:strategy:x"));
  health.setComponent("signals:x", "failing", { error: "ledger" }, 1);
  assert.equal(health.snapshot(2).status, "failing");
});

test("research configuration: costs are all-or-nothing and forward start must be ISO", () => {
  assert.equal(loadConfig({}).research.costs, null);
  assert.throws(() => loadConfig({ VIE_COST_FEE_BPS: "10" }), /set together/);
  const config = loadConfig({ VIE_COST_FEE_BPS: "10", VIE_COST_HALF_SPREAD_BPS: "1", VIE_COST_SLIPPAGE_BPS: "2", VIE_S05_FORWARD_START: "2027-01-01T00:00:00Z" });
  assert.equal(config.research.costs.feeBpsPerSide, "10");
  assert.equal(config.research.forwardStartMs, Date.UTC(2027, 0, 1));
  assert.throws(() => loadConfig({ VIE_S05_FORWARD_START: "soon" }), ConfigError);
  assert.throws(() => loadConfig({ VIE_MODE: "research" }), /requires DATABASE_URL/);
});
