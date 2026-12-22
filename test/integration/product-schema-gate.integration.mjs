// Product startup schema gate on PostgreSQL 17. Real databases and the real product login role
// (vie_product_app member, no USAGE on schema vie), real migrations and real ledger states. Each scenario uses its
// own database cloned from a migrated template, so drift, revoked grants and locks never leak between tests.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Database, PRODUCT_LEDGER_VIEW, applyMigrations, ensureProductLoginRole, loadMigrationFiles, validateSchema } from "../../packages/persistence/dist/index.js";
import { SchemaGate, productSchemaValidator, startRuntime } from "../../apps/product/dist/index.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS = path.join(ROOT, "db/migrations");
const FILES = await loadMigrationFiles(MIGRATIONS);
const LATEST = FILES.at(-1).version;
const RUN = randomBytes(4).toString("hex");
const ROLE = "spatium_gate_it_" + RUN;
const PASSWORD = "gate-" + randomBytes(12).toString("hex");
const admin = new Database({ connectionString: url, sslMode: "disable", maxConnections: 2 });
const created = [];
const dbUrl = (name, user = null, password = null) => {
  const u = new URL(url);
  u.pathname = "/" + name;
  if (user !== null) { u.username = user; u.password = password; }
  return u.toString();
};

async function createDb(name, template = null) {
  await admin.query(`CREATE DATABASE ${name}${template === null ? "" : " TEMPLATE " + template}`);
  created.push(name);
}
async function withDb(name, fn) {
  const d = new Database({ connectionString: dbUrl(name), sslMode: "disable", maxConnections: 2 });
  try { return await fn(d); } finally { await d.close(); }
}

const TPL_FULL = "gate_tpl_full_" + RUN;
const TPL_050 = "gate_tpl_050_" + RUN;
test.before(async () => {
  await createDb(TPL_FULL);
  await withDb(TPL_FULL, async d => {
    await applyMigrations(d, FILES);
    await ensureProductLoginRole(d, ROLE, PASSWORD);
  });
  await createDb(TPL_050);
  await withDb(TPL_050, d => applyMigrations(d, FILES.filter(f => f.version < "051")));
});
test.after(async () => {
  for (const name of created.reverse()) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`DROP ROLE IF EXISTS ${ROLE}`);
  await admin.close();
});

let n = 0;
async function scenario(template, prepare = async () => {}) {
  const name = `gate_${RUN}_${++n}`;
  await createDb(name, template);
  await withDb(name, prepare);
  return name;
}
function productDb(name, opts = {}) {
  return new Database({ connectionString: dbUrl(name, ROLE, PASSWORD), sslMode: "disable", maxConnections: 4, ...opts });
}
async function gateFor(name, options = {}) {
  const events = [];
  const db = productDb(name);
  const gate = new SchemaGate({ validate: productSchemaValidator(db, options.dir ?? MIGRATIONS), log: (e, d) => events.push([e, d]), timeoutMs: options.timeoutMs ?? 5000 });
  try { return { state: await gate.checkOnce(), events, ready: gate.ready() }; } finally { await db.close(); }
}
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on("error", reject); });
const CONFIG = Object.freeze({ environment: "test", botToken: null, botUsername: "spatium_fixture_bot", miniAppUrl: "https://miniapp.example.invalid/", freeActiveDelaySeconds: 0,
  publicationRights: true, termsUrl: "https://example.invalid/terms", supportContact: "@support_fixture", paySupportContact: "@paysupport_fixture" });
async function runtimeFor(name, port, gateTimings = { retryMs: 150, recheckMs: 150, timeoutMs: 2000 }, databaseUrl = dbUrl(name, ROLE, PASSWORD)) {
  const events = [];
  const cfg = { product: CONFIG, databaseUrl, sslMode: "disable", sslRootCertificate: undefined, host: "127.0.0.1", port, webhookSecret: null, webhookIntake: "edge", webhookUrl: null,
    staticDir: null, loops: { updates: true, delivery: false, fanOut: false, sweep: false }, trustProxy: false, proxyHops: 1, engine: null, strategyEngineEnabled: false, admin: null };
  const runtime = startRuntime(cfg, (e, d) => events.push([e, d]), () => undefined, { schemaGate: gateTimings });
  return { runtime, events };
}
const get = async (port, p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { status: r.status, body: await r.json().catch(() => null) }; };
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return false; await new Promise(r => setTimeout(r, 50)); }
}
const ledgerCount = name => withDb(name, async d => Number((await d.query("SELECT count(*)::int AS n FROM vie.schema_migrations")).rows[0].n));

test("[SG1] correct schema: the product role validates the ledger view and the service becomes ready and serves traffic", async () => {
  const name = await scenario(TPL_FULL);
  const g = await gateFor(name);
  assert.equal(g.ready, true);
  assert.deepEqual(g.state.problems, []);
  assert.ok(g.events.some(([e]) => e === "schema_gate_ready"));
  const port = await freePort();
  const { runtime, events } = await runtimeFor(name, port);
  try {
    assert.ok(await until(async () => (await get(port, "/api/app/v1/health")).status === 200), "health becomes 200 once the gate is ready");
    const health = await get(port, "/api/app/v1/health");
    assert.equal(health.body.status, "ok", "the existing health payload is unchanged");
    assert.ok(await until(() => events.some(([e]) => e === "singleton_acquired")), "background loops start only after readiness");
    assert.ok(events.findIndex(([e]) => e === "schema_gate_ready") < events.findIndex(([e]) => e === "singleton_acquired"));
    assert.equal((await get(port, "/livez")).status, 200);
    assert.ok(events.some(([e]) => e === "engine_disabled"), "no strategy engine is started by the gate");
    assert.ok(!events.some(([e]) => e === "engine_check"));
  } finally { await runtime.stop(); }
});

test("[SG2] missing required migration: a database without 051 (ledger view) is refused; so is a ledger missing an older version", async () => {
  const at050 = await scenario(TPL_050);
  const g = await gateFor(at050);
  assert.equal(g.ready, false);
  assert.equal(g.state.reason, "ledger_view_missing");
  const missingRow = await scenario(TPL_FULL, d => d.query("DELETE FROM vie.schema_migrations WHERE version = '040_strategy_neutral_evaluations'"));
  const h = await gateFor(missingRow);
  assert.equal(h.state.reason, "schema_incompatible");
  assert.deepEqual(h.state.problems, ["pending_migration:040_strategy_neutral_evaluations"]);
});

test("[SG3] pending migration: an image that ships a migration the database has not applied is refused", async () => {
  const name = await scenario(TPL_FULL);
  const dir = mkdtempSync(path.join(os.tmpdir(), "gate-mig-"));
  try {
    cpSync(MIGRATIONS, dir, { recursive: true });
    const next = String(FILES.length + 1).padStart(3, "0") + "_gate_fixture";
    writeFileSync(path.join(dir, next + ".up.sql"), "SELECT 1;\n");
    const g = await gateFor(name, { dir });
    assert.equal(g.state.reason, "schema_incompatible");
    assert.deepEqual(g.state.problems, ["pending_migration:" + next]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("[SG4] checksum drift is refused, and the worker's table read and the product's view read give identical verdicts", async () => {
  const name = await scenario(TPL_FULL, d => d.query("UPDATE vie.schema_migrations SET checksum = repeat('0', 64) WHERE version = '025_volume_surge_thread_history'"));
  const g = await gateFor(name);
  assert.equal(g.state.reason, "schema_incompatible");
  assert.deepEqual(g.state.problems, ["checksum_mismatch:025_volume_surge_thread_history"]);
  const worker = await withDb(name, d => validateSchema(d, FILES));
  const product = await withDb(name, d => validateSchema(d, FILES, { ledger: PRODUCT_LEDGER_VIEW }));
  assert.deepEqual(product, worker, "same rules, same result");
});

test("[SG5] database connection failure refuses readiness and logs no connection details", async () => {
  const port = await freePort(); // nothing listens here
  const secret = "pw-" + randomBytes(10).toString("hex");
  const events = [];
  const db = new Database({ connectionString: `postgres://${ROLE}:${secret}@127.0.0.1:${port}/nowhere`, sslMode: "disable", maxConnections: 1 });
  try {
    const gate = new SchemaGate({ validate: productSchemaValidator(db, MIGRATIONS), log: (e, d) => events.push([e, d]), timeoutMs: 5000 });
    const s = await gate.checkOnce();
    assert.equal(gate.ready(), false);
    assert.equal(s.reason, "database_unreachable");
    const text = JSON.stringify(events);
    for (const leak of [secret, ROLE, String(port), "nowhere", "postgres://", "127.0.0.1"]) assert.ok(!text.includes(leak), "log must not contain " + leak);
  } finally { await db.close(); }
});

test("[SG6] a failing validation query refuses readiness: revoked grant (42501) and an erroring ledger view (22012)", async () => {
  const revoked = await scenario(TPL_FULL, d => d.query("REVOKE SELECT ON vie_app.v_schema_migrations FROM vie_product_app"));
  const g = await gateFor(revoked);
  assert.equal(g.state.reason, "ledger_permission_denied");
  assert.equal(g.events.find(([e]) => e === "schema_gate_refused")[1].sqlstate, "42501");
  const broken = await scenario(TPL_FULL, d => d.query("CREATE OR REPLACE VIEW vie_app.v_schema_migrations AS SELECT version, checksum, false AS previous_release_compatible FROM vie.schema_migrations WHERE 1 / (SELECT 0) = 1"));
  const h = await gateFor(broken);
  assert.equal(h.state.reason, "validation_query_failed");
  const refused = h.events.find(([e]) => e === "schema_gate_refused")[1];
  assert.equal(refused.sqlstate, "22012");
  assert.ok(!JSON.stringify(h.events).includes("division"), "the PostgreSQL error text is not logged");
});

test("[SG7] a validation that exceeds its time limit refuses readiness (ledger locked by another session)", async () => {
  const name = await scenario(TPL_FULL);
  const locker = new Database({ connectionString: dbUrl(name), sslMode: "disable", maxConnections: 1 });
  const client = await locker.pool.connect();
  const db = productDb(name);
  try {
    await client.query("BEGIN; LOCK TABLE vie.schema_migrations IN ACCESS EXCLUSIVE MODE");
    const events = [];
    const gate = new SchemaGate({ validate: productSchemaValidator(db, MIGRATIONS), log: (e, d) => events.push([e, d]), timeoutMs: 400 });
    const started = Date.now();
    const s = await gate.checkOnce();
    assert.equal(s.reason, "validation_timeout");
    assert.equal(gate.ready(), false);
    assert.ok(Date.now() - started < 3000, "the gate does not wait for the lock");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await locker.close();
    await db.close();
  }
});

test("[SG8] incompatible at start: no traffic and no loops; after the drift is reconciled the same process becomes ready", async () => {
  const name = await scenario(TPL_FULL, d => d.query("UPDATE vie.schema_migrations SET checksum = repeat('f', 64) WHERE version = '019_crypto_only_market_universe'"));
  const original = FILES.find(f => f.version === "019_crypto_only_market_universe").checksum;
  const port = await freePort();
  const { runtime, events } = await runtimeFor(name, port);
  try {
    assert.ok(await until(() => events.some(([e]) => e === "schema_gate_refused")));
    const health = await get(port, "/api/app/v1/health");
    assert.equal(health.status, 503);
    assert.deepEqual(health.body, { status: "not_ready", gate: "refused", reason: "schema_incompatible" });
    for (const p of ["/api/app/v1/session/telegram", "/api/app/v1/market/overview", "/", "/admin", "/telegram/webhook"]) assert.equal((await get(port, p)).status, 503, p + " must be refused");
    assert.equal((await get(port, "/livez")).status, 200, "liveness stays observable");
    await new Promise(r => setTimeout(r, 500));
    assert.ok(!events.some(([e]) => e === "singleton_acquired"), "no background loop starts against an incompatible schema");
    await withDb(name, d => d.query("UPDATE vie.schema_migrations SET checksum = $1 WHERE version = '019_crypto_only_market_universe'", [original]));
    assert.ok(await until(async () => (await get(port, "/api/app/v1/health")).status === 200), "recovers without a restart");
    assert.ok(await until(() => events.some(([e]) => e === "singleton_acquired")));
    // And back: a schema change while running closes the gate again.
    await withDb(name, d => d.query("UPDATE vie.schema_migrations SET checksum = repeat('f', 64) WHERE version = '019_crypto_only_market_universe'"));
    assert.ok(await until(async () => (await get(port, "/api/app/v1/health")).status === 503), "re-check while ready closes the gate");
  } finally { await runtime.stop(); }
});

test("[SG9] the gate never migrates: a database at 050 stays at 050 after the product runs against it", async () => {
  const name = await scenario(TPL_050);
  const before = await ledgerCount(name);
  const port = await freePort();
  const { runtime, events } = await runtimeFor(name, port);
  try {
    assert.ok(await until(() => events.some(([e]) => e === "schema_gate_refused")));
    await new Promise(r => setTimeout(r, 400));
    assert.equal((await get(port, "/api/app/v1/health")).status, 503);
  } finally { await runtime.stop(); }
  assert.equal(await ledgerCount(name), before);
  assert.equal(await withDb(name, async d => (await d.query("SELECT to_regclass('vie_app.v_schema_migrations') IS NULL AS absent")).rows[0].absent), true);
  for (const f of ["apps/product/src/schema-gate.ts", "apps/product/src/runtime.ts", "apps/product/src/server.ts", "apps/product/src/main.ts"]) {
    assert.doesNotMatch(readFileSync(path.join(ROOT, f), "utf8"), /applyMigrations|migrationsThrough/u, f + " must not run migrations");
  }
});

test("[SG10] failure logs carry codes only: hostile ledger versions are withheld and no credential or error text appears", async () => {
  const name = await scenario(TPL_FULL, d => d.query("INSERT INTO vie.schema_migrations (version, checksum) VALUES ($1, repeat('a', 64))", ["999_x'); DROP TABLE t; -- password=hunter2"]));
  const g = await gateFor(name);
  assert.equal(g.state.reason, "schema_incompatible");
  assert.deepEqual(g.state.problems, ["unknown_applied_migration:<withheld>"]);
  const text = JSON.stringify(g.events);
  for (const leak of ["hunter2", "DROP TABLE", PASSWORD, ROLE]) assert.ok(!text.includes(leak), "log must not contain " + leak);
  const refused = g.events.find(([e]) => e === "schema_gate_refused")[1];
  assert.deepEqual(Object.keys(refused).sort(), ["action", "attempts", "problems", "reason", "retryMs"]);
});

test("[SG11] runtime against an unreachable database: process alive, readiness refused, nothing sensitive logged", async () => {
  const deadPort = await freePort();
  const secret = "pw-" + randomBytes(10).toString("hex");
  const port = await freePort();
  const { runtime, events } = await runtimeFor("unused", port, { retryMs: 150, recheckMs: 150, timeoutMs: 2000 }, `postgres://${ROLE}:${secret}@127.0.0.1:${deadPort}/nowhere`);
  try {
    assert.ok(await until(() => events.some(([e]) => e === "schema_gate_refused")));
    assert.equal((await get(port, "/livez")).status, 200);
    const h = await get(port, "/api/app/v1/health");
    assert.equal(h.status, 503);
    assert.equal(h.body.reason, "database_unreachable");
    assert.ok(!JSON.stringify(events).includes(secret));
  } finally { await runtime.stop(); }
});

test("[SG12] the release under test requires the latest shipped migration", () => {
  assert.equal(LATEST, "051_product_schema_status", "update docs/release when a migration is added");
});

// ---------------------------------------------------------------------------
// Hardening: connection loss after readiness, migrations applied while running, pool safety under locks
// ---------------------------------------------------------------------------
test("[SG13] connection loss after readiness: brief outages are tolerated, a sustained one closes the gate, recovery reopens it", async () => {
  const name = await scenario(TPL_FULL);
  const port = await freePort();
  const { runtime, events } = await runtimeFor(name, port, { retryMs: 150, recheckMs: 150, timeoutMs: 2000, transientFailuresTolerated: 2 });
  try {
    assert.ok(await until(async () => (await get(port, "/api/app/v1/health")).status === 200));
    await admin.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS false`);
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [name]);
    assert.ok(await until(() => events.some(([e]) => e === "schema_gate_recheck_failed")), "a failed re-check while ready is logged");
    const tolerated = events.filter(([e]) => e === "schema_gate_recheck_failed").map(([, d]) => d);
    assert.equal(tolerated[0].reason, "database_unreachable");
    assert.ok(await until(async () => (await get(port, "/api/app/v1/health")).status === 503), "a sustained outage closes the gate");
    assert.equal(events.filter(([e]) => e === "schema_gate_recheck_failed").length, 2, "exactly the tolerated number of failures before closing");
    assert.equal((await get(port, "/api/app/v1/health")).body.reason, "database_unreachable");
    assert.equal((await get(port, "/livez")).status, 200);
    await admin.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS true`);
    assert.ok(await until(async () => (await get(port, "/api/app/v1/health")).status === 200), "reopens after the outage without a restart");
  } finally {
    await admin.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS true`).catch(() => {});
    await runtime.stop();
  }
});

test("[SG14] a migration applied while the release runs: undeclared closes the gate; one declared previous-release compatible keeps serving", async () => {
  const name = await scenario(TPL_FULL);
  const port = await freePort();
  const { runtime, events } = await runtimeFor(name, port);
  try {
    assert.ok(await until(async () => (await get(port, "/api/app/v1/health")).status === 200));
    // Expand migration that declares compatibility in its own transaction: the running release keeps serving.
    await withDb(name, d => d.withTransaction(async c => {
      await c.query("INSERT INTO vie.schema_migrations (version, checksum) VALUES ('052_it_expand', repeat('a', 64))");
      await c.query("INSERT INTO vie.schema_migration_compatibility (version, previous_release_compatible) VALUES ('052_it_expand', true)");
    }));
    await new Promise(r => setTimeout(r, 600));
    assert.equal((await get(port, "/api/app/v1/health")).status, 200, "a declared expand migration does not interrupt traffic");
    assert.ok(!events.some(([e]) => e === "schema_gate_refused"));
    // Contract migration (no declaration): the running release stops taking traffic until the matching deploy.
    await withDb(name, d => d.query("INSERT INTO vie.schema_migrations (version, checksum) VALUES ('053_it_contract', repeat('b', 64))"));
    assert.ok(await until(async () => (await get(port, "/api/app/v1/health")).status === 503));
    const refused = events.find(([e]) => e === "schema_gate_refused")[1];
    assert.deepEqual(refused.problems, ["unknown_applied_migration:053_it_contract"]);
  } finally { await runtime.stop(); }
  // The worker's rule is the same function: identical verdicts on the same ledger.
  const worker = await withDb(name, d => validateSchema(d, FILES));
  assert.deepEqual(worker, { status: "invalid", problems: ["unknown_applied_migration:053_it_contract"] });
});

test("[SG15] a declared-compatible version at or below the image's latest is still refused (different history)", async () => {
  const name = await scenario(TPL_FULL, async d => {
    await d.query("INSERT INTO vie.schema_migrations (version, checksum) VALUES ('045_it_fork', repeat('c', 64))");
    await d.query("INSERT INTO vie.schema_migration_compatibility (version, previous_release_compatible) VALUES ('045_it_fork', true)");
  });
  const g = await gateFor(name);
  assert.deepEqual(g.state.problems, ["unknown_applied_migration:045_it_fork"]);
});

test("[SG16] a locked ledger never starves the pool: one validation at a time, cancelled by the database, traffic stays up", async () => {
  const name = await scenario(TPL_FULL);
  const port = await freePort();
  const { runtime, events } = await runtimeFor(name, port, { retryMs: 100, recheckMs: 100, timeoutMs: 500, transientFailuresTolerated: 1000 });
  const locker = new Database({ connectionString: dbUrl(name), sslMode: "disable", maxConnections: 1 });
  const client = await locker.pool.connect();
  try {
    assert.ok(await until(async () => (await get(port, "/api/app/v1/health")).status === 200));
    await client.query("BEGIN; LOCK TABLE vie.schema_migrations IN ACCESS EXCLUSIVE MODE");
    let maxWaiting = 0;
    const end = Date.now() + 2500;
    while (Date.now() < end) {
      const n = Number((await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND usename = $2 AND wait_event_type = 'Lock'", [name, ROLE])).rows[0].n);
      maxWaiting = Math.max(maxWaiting, n);
      await new Promise(r => setTimeout(r, 40));
    }
    assert.ok(maxWaiting <= 1, "at most one ledger read waits on the lock (saw " + maxWaiting + ")");
    assert.ok(events.filter(([e]) => e === "schema_gate_recheck_failed").length >= 2, "timeouts were observed while ready");
    assert.ok(events.some(([, d]) => d?.sqlstate === "55P03" || d?.sqlstate === "57014" || d?.reason === "validation_timeout"));
    assert.equal((await get(port, "/api/app/v1/health")).status, 200, "transient timeouts while ready do not take traffic down");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await locker.close();
    await runtime.stop();
  }
  assert.equal(Number((await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND usename = $2 AND wait_event_type = 'Lock'", [name, ROLE])).rows[0].n), 0);
});
