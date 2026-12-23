// C1 and M1 (040-044) on PostgreSQL 17, from a copy of the production state: level 039, the seven drifted checksums,
// Supabase's apply log. Every test has its own database. Production is never contacted.
//
// VIE_WRITE_SCHEMA_FINGERPRINT=1 rewrites release/schema-fingerprint.json from a clean build.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Database, applyMigrations, ensureEngineLoginRole, ensureProductLoginRole, loadMigrationFiles, migrationsThrough, validateSchema } from "../../packages/persistence/dist/index.js";
import { applyC1, c1Rows, c1State } from "../../scripts/release/c1.mjs";
import { readOnly } from "../../scripts/release/lib/database.mjs";
import { FINGERPRINT_FILE, changesBetween, expectedAt, fingerprintProblems, loadReference, readFingerprint } from "../../scripts/release/lib/schema-fingerprint.mjs";
import { PLATFORM_SQL, applyRoles, migrationJobs, platformPlan, rolesState } from "../../scripts/release/roles.mjs";
import { STAGE, stageState } from "../../scripts/release/stage-preflight.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FILES = await loadMigrationFiles(path.join(ROOT, "db/migrations"));
const v = n => FILES.find(f => f.version.startsWith(n)).version;
const through = n => migrationsThrough(FILES, v(n));
const M1 = through("044");
const RUN = randomBytes(4).toString("hex"), TEMPLATE = "c1m1_template_" + RUN;
const PRODUCT = "c1m1_app_" + RUN, ENGINE = "c1m1_engine_" + RUN, PASSWORD = "t-" + randomBytes(12).toString("hex");
const admin = new Database({ connectionString: url, sslMode: "disable", maxConnections: 2 });
const at = (name, user, password) => { const u = new URL(url); u.pathname = "/" + name; if (user) { u.username = user; u.password = password; } return u.toString(); };
const open = (name, options = {}) => new Database({ connectionString: at(name), sslMode: "disable", maxConnections: 6, ...options });
const created = [];
const API_ROLES = ["anon", "authenticated", "service_role"], madeRoles = [];

test.before(async () => {
  for (const r of API_ROLES) if ((await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [r])).rowCount === 0) { await admin.query(`CREATE ROLE ${r} NOLOGIN`); madeRoles.push(r); }
  await admin.query("CREATE DATABASE " + TEMPLATE);
  const db = open(TEMPLATE);
  try {
    await applyMigrations(db, through("039"));
    await ensureProductLoginRole(db, PRODUCT, PASSWORD);
    await ensureEngineLoginRole(db, ENGINE, PASSWORD);
    // Supabase's log of the SQL production executed (equal to the files), and the values production recorded.
    await db.query("CREATE SCHEMA supabase_migrations");
    await db.query("CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text)");
    for (const r of c1Rows()) {
      await db.query("INSERT INTO supabase_migrations.schema_migrations VALUES ($1, ARRAY[$2::text], $3)", [r.version.slice(0, 3), FILES.find(f => f.version === r.version).sql, r.version]);
      await db.query("UPDATE vie.schema_migrations SET checksum = $2 WHERE version = $1", [r.version, r.recorded]);
    }
  } finally { await db.close(); }
});
test.after(async () => {
  for (const name of [...created, TEMPLATE]) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  for (const r of [PRODUCT, ENGINE, ...madeRoles]) await admin.query(`DROP ROLE IF EXISTS ${r}`);
  await admin.close();
});

async function database(source = TEMPLATE) {
  const name = `c1m1_${created.length}_${RUN}`;
  created.push(name);
  await admin.query(`CREATE DATABASE ${name}` + (source ? ` TEMPLATE ${source}` : ""));
  return name;
}
async function withDb(fn, { c1 = false, source = TEMPLATE } = {}) {
  const name = await database(source), db = open(name);
  try {
    if (c1) assert.equal((await applyC1(db)).ok, true);
    return await fn(db, name);
  } finally { await db.close(); }
}
const ledger = async db => (await db.query("SELECT version, checksum, applied_at::text FROM vie.schema_migrations ORDER BY version")).rows;
const before = db => readOnly(db, c => stageState(c, "before")).then(s => s.problems);
const after = db => readOnly(db, c => stageState(c, "after")).then(s => s.problems);
const fingerprint = db => readOnly(db, readFingerprint);
const complete = rows => rows.every(r => r.checksum === FILES.find(f => f.version === r.version)?.checksum);
const waitFor = async (db, sql, values) => { for (let i = 0; i < 200; i++) { const r = await db.query(sql, values); if (r.rowCount > 0) return r.rows[0]; await new Promise(x => setTimeout(x, 50)); } throw new Error("condition not reached"); };
const c1Events = async db => (await db.query("SELECT count(*)::int AS n FROM vie.audit_events WHERE event_type LIKE 'schema_migration.%'")).rows[0].n;

// ---------------------------------------------------------------------------------------------- schema reference
test("[CM1] the reference schema equals a clean build of every level from 039 to 044; the down files lead back to 039", async () => {
  await withDb(async db => {
    const base = await fingerprint(db), levels = [];
    let previous = base;
    const changes = {};
    for (const n of ["040", "041", "042", "043", "044"]) {
      await applyMigrations(db, through(n), { shipped: FILES });
      const now = await fingerprint(db);
      changes[v(n)] = changesBetween(previous, now);
      levels.push([n, now]);
      previous = now;
    }
    if (process.env.VIE_WRITE_SCHEMA_FINGERPRINT === "1") {
      writeFileSync(FINGERPRINT_FILE, JSON.stringify({
        policy: "Generated from a clean PostgreSQL 17 build: VIE_WRITE_SCHEMA_FINGERPRINT=1 with test/integration/release-c1-m1.integration.mjs. One hash per object (scripts/release/lib/schema-fingerprint.mjs). Never edit by hand or copy from production.",
        base: v("039"), objects: base, changes
      }, null, 1) + "\n");
    }
    const reference = loadReference();
    assert.deepEqual(fingerprintProblems(expectedAt(reference, v("039")), base), []);
    for (const [n, objects] of levels) assert.deepEqual(fingerprintProblems(expectedAt(reference, v(n)), objects), [], "level " + n);
    assert.equal(expectedAt(reference, v("045")), null, "later levels are not covered");
    // Rollback path: 044 to 039 with the shipped down files leaves exactly the 039 schema and ledger.
    for (const n of ["044", "043", "042", "041", "040"]) await db.query(readFileSync(path.join(ROOT, "db/migrations", v(n) + ".down.sql"), "utf8"));
    assert.deepEqual(fingerprintProblems(base, await fingerprint(db)), []);
    assert.equal((await ledger(db)).at(-1).version, v("039"));
  }, { c1: true });
});

test("[CM2] fresh installation through 052 in one run and in stages: every checksum recorded, a second run applies nothing", async () => {
  await withDb(async db => {
    const all = await applyMigrations(db, FILES);
    assert.equal(all.applied.length, FILES.length);
    assert.ok(complete(await ledger(db)));
    assert.equal((await validateSchema(db, FILES)).status, "ok");
    assert.deepEqual((await applyMigrations(db, FILES)).applied, []);
  }, { source: null });
  await withDb(async db => {
    // 001 alone predates the checksum column: its row is completed once the column exists.
    const first = migrationsThrough(FILES, FILES[0].version);
    await applyMigrations(db, first, { shipped: FILES });
    for (const n of ["020", "039", "044", "051", "052"]) {
      await applyMigrations(db, through(n), { shipped: FILES });
      assert.ok(complete(await ledger(db)), "checksums at " + n);
      assert.equal((await validateSchema(db, FILES, { allowPending: true })).status, "ok");
    }
  }, { source: null });
});

// ------------------------------------------------------------------------------------------------------------ C1
test("[CM3] C1 from the production state: ready, applied once, verified; a duplicate run changes nothing", async () => {
  await withDb(async db => {
    const original = await ledger(db);
    assert.deepEqual(await c1State(db), { state: "ready", reasons: [] });
    await assert.rejects(applyMigrations(db, M1, { shipped: FILES }), /Checksum mismatch for applied migration 019/u);
    const r = await applyC1(db);
    assert.deepEqual([r.ok, r.state, r.error], [true, "reconciled", null]);
    const now = await ledger(db);
    assert.ok(complete(now));
    assert.deepEqual(now.filter((x, i) => x.checksum !== original[i].checksum).map(x => x.version.slice(0, 3)), ["019", "020", "021", "022", "023", "024", "025"]);
    assert.deepEqual(now.map(x => x.applied_at), original.map(x => x.applied_at));
    assert.equal(await c1Events(db), 7);
    const again = await applyC1(db);
    assert.equal(again.ok, false);
    assert.match(again.error, /already complete/u);
    assert.deepEqual(await ledger(db), now);
    assert.equal(await c1Events(db), 7);
  });
});

test("[CM4] C1 refuses partial, tampered, unexplained and unproven states, and writes nothing", async () => {
  const [a, b] = c1Rows();
  const cases = [
    ["one of seven already changed", db => db.query("UPDATE vie.schema_migrations SET checksum = $2 WHERE version = $1", [a.version, a.repository]), "partial", /1 of 7/u],
    ["a value nobody reviewed", db => db.query("UPDATE vie.schema_migrations SET checksum = repeat('a', 64) WHERE version = $1", [b.version]), "unexpected", /neither the reviewed nor the target/u],
    ["all seven changed by hand, no audit trail", async db => { for (const r of c1Rows()) await db.query("UPDATE vie.schema_migrations SET checksum = $2 WHERE version = $1", [r.version, r.repository]); }, "unexpected", /without a complete audit trail/u],
    ["another row differs", db => db.query("UPDATE vie.schema_migrations SET checksum = repeat('b', 64) WHERE version LIKE '030%'"), "unexpected", /030.* not part of C1/u],
    ["an unknown version", db => db.query("INSERT INTO vie.schema_migrations (version, checksum) VALUES ('038_something_else', repeat('c', 64))"), "unexpected", /unknown to this repository/u],
    ["a missing version", db => db.query("DELETE FROM vie.schema_migrations WHERE version LIKE '031%'"), "unexpected", /031.* is not applied/u],
    ["a later version already applied", db => db.query("INSERT INTO vie.schema_migrations (version, checksum) VALUES ($1, $2)", [v("040"), FILES.find(f => f.version === v("040")).checksum]), "unexpected", /ends at 040/u],
    ["the apply log shows other SQL", db => db.query("UPDATE supabase_migrations.schema_migrations SET statements = ARRAY['SELECT 1'] WHERE name = $1", [a.version]), "unexpected", /not proven equal/u],
    ["no apply log", db => db.query("DROP SCHEMA supabase_migrations CASCADE"), "unexpected", /not proven equal/u]
  ];
  for (const [name, change, state, reason] of cases) {
    await withDb(async db => {
      await change(db);
      const was = await ledger(db);
      const r = await applyC1(db);
      assert.deepEqual([r.ok, r.state], [false, state], name);
      assert.match(r.reasons.join("; "), reason, name);
      assert.deepEqual(await ledger(db), was, name);
      assert.equal(await c1Events(db), 0, name);
      assert.ok((await before(db)).some(p => p.startsWith("C1 is not complete")), name + ": M1 stays blocked");
    });
  }
});

test("[CM5] a C1 that fails or loses its connection part-way leaves the original ledger and may run again", async () => {
  await withDb(async db => {
    const original = await ledger(db);
    // Fail after the audit events were written and before the ledger update.
    await db.query("CREATE FUNCTION public.boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$");
    await db.query("CREATE TRIGGER boom BEFORE UPDATE ON vie.schema_migrations FOR EACH STATEMENT EXECUTE FUNCTION public.boom()");
    const failed = await applyC1(db);
    assert.deepEqual([failed.ok, failed.state], [false, "ready"]);
    assert.match(failed.error, /injected failure/u);
    await db.query("DROP TRIGGER boom ON vie.schema_migrations");
    assert.deepEqual(await ledger(db), original);
    assert.equal(await c1Events(db), 0);

    // The server ends the session while C1 waits for its table lock.
    const holder = await db.pool.connect();
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE vie.schema_migrations IN ROW EXCLUSIVE MODE");
    const run = applyC1(db);
    const { pid } = await waitFor(db, "SELECT pid FROM pg_locks WHERE NOT granted AND relation = 'vie.schema_migrations'::regclass");
    await db.query("SELECT pg_terminate_backend($1)", [pid]);
    const lost = await run;
    await holder.query("ROLLBACK"); holder.release();
    assert.deepEqual([lost.ok, lost.state], [false, "ready"]);
    assert.deepEqual(await ledger(db), original);

    // A migration run holds the advisory lock: C1 does not wait for it.
    const migrating = await db.pool.connect();
    await migrating.query("SELECT pg_advisory_lock(4216001003)");
    assert.match((await applyC1(db)).error, /a migration is running/u);
    await migrating.query("SELECT pg_advisory_unlock(4216001003)"); migrating.release();
    assert.equal((await applyC1(db)).ok, true);
  });
});

test("[CM6] C1 rollback restores the original ledger byte for byte, blocks M1 again, and C1 may be repeated", async () => {
  await withDb(async db => {
    const original = await ledger(db);
    const rollback = readFileSync(path.join(ROOT, "docs/release/sql/c1-rollback-019-025.sql"), "utf8");
    assert.equal((await applyC1(db)).ok, true);
    assert.deepEqual(await before(db), []);
    await db.query(rollback);
    assert.deepEqual(await ledger(db), original);
    assert.equal((await c1State(db)).state, "ready");
    assert.ok((await before(db)).some(p => p.startsWith("C1 is not complete (state ready)")));
    assert.equal((await applyC1(db)).ok, true);
    assert.equal(await c1Events(db), 21);
    assert.deepEqual(await before(db), []);
  });
});

// ------------------------------------------------------------------------------------------------------------ M1
test("[CM7] upgrade 039 to 044 after C1: preflight clean, stage applied, postcheck clean, C1 still evidenced", async () => {
  await withDb(async db => {
    const rows = await ledger(db);
    assert.deepEqual(await before(db), []);
    assert.ok((await after(db)).some(p => /ends at 039/u.test(p)));
    const report = await applyMigrations(db, M1, { shipped: FILES, lockTimeoutMs: 5000 });
    assert.deepEqual(report.applied.map(x => x.slice(0, 3)), ["040", "041", "042", "043", "044"]);
    assert.deepEqual(await after(db), []);
    assert.deepEqual((await ledger(db)).slice(0, 39), rows, "earlier rows are untouched");
    assert.ok((await before(db)).some(p => p.includes("already applied")), "the stage cannot be started twice");
    assert.equal((await c1State(db)).state, "reconciled");
  }, { c1: true });
});

test("[CM8] a stage stopped by a lock timeout, or by a lost connection, is complete up to that point and resumes", async () => {
  for (const how of ["lock timeout", "lost connection"]) {
    await withDb(async db => {
      const holder = await db.pool.connect(); // the scanner, mid-write
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE vie.scan_markets IN ROW EXCLUSIVE MODE");
      const run = applyMigrations(db, M1, { shipped: FILES, lockTimeoutMs: how === "lock timeout" ? 500 : 60_000 });
      const settled = run.then(() => null, e => e);
      if (how === "lost connection") {
        const { pid } = await waitFor(db, "SELECT pid FROM pg_locks WHERE NOT granted AND relation = 'vie.scan_markets'::regclass");
        await db.query("SELECT pg_terminate_backend($1)", [pid]);
      }
      const error = await settled;
      assert.match(error?.message ?? "", /^Migration 043_\w+ failed and was rolled back: /u, how);
      const rows = await ledger(db);
      assert.equal(rows.at(-1).version, v("042"), how);
      assert.ok(complete(rows), "no NULL checksum is left behind");
      assert.equal((await validateSchema(db, FILES, { allowPending: true })).status, "ok", "the workflow's own gate lets the stage resume");
      assert.deepEqual(fingerprintProblems(expectedAt(loadReference(), v("042")), await fingerprint(db)), [], "nothing of 043 remains");
      await holder.query("ROLLBACK"); holder.release();
      assert.deepEqual(await before(db), []);
      assert.deepEqual((await applyMigrations(db, M1, { shipped: FILES, lockTimeoutMs: 5000 })).applied.map(x => x.slice(0, 3)), ["043", "044"]);
      assert.deepEqual(await after(db), []);
    }, { c1: true });
  }
});

test("[CM9] the runner refuses an unexpected ledger before applying anything, and does not wait behind another run", async () => {
  const cases = [
    ["unknown version", "INSERT INTO vie.schema_migrations (version, checksum) VALUES ('040_from_another_branch', repeat('d', 64))", /unknown_applied_migration:040_from_another_branch/u],
    ["gap", "DELETE FROM vie.schema_migrations WHERE version LIKE '037%'", /migration_gap:037/u],
    ["missing checksum", "UPDATE vie.schema_migrations SET checksum = NULL WHERE version LIKE '038%'", /checksum_not_recorded:038/u],
    ["changed checksum", "UPDATE vie.schema_migrations SET checksum = repeat('e', 64) WHERE version LIKE '012%'", /Checksum mismatch for applied migration 012/u]
  ];
  for (const [name, sql, message] of cases) {
    await withDb(async db => {
      await db.query(sql);
      const was = await ledger(db);
      await assert.rejects(applyMigrations(db, M1, { shipped: FILES }), message, name);
      assert.deepEqual(await ledger(db), was, name);
    }, { c1: true });
  }
  await withDb(async db => {
    const other = await db.pool.connect();
    await other.query("SELECT pg_advisory_lock(4216001003)");
    const started = Date.now();
    await assert.rejects(applyMigrations(db, M1, { shipped: FILES, lockTimeoutMs: 300 }), /lock timeout/u);
    assert.ok(Date.now() - started < 5_000);
    await other.query("SELECT pg_advisory_unlock(4216001003)"); other.release();
    assert.equal((await ledger(db)).length, 39);

    // Two operators at once: the stage is applied exactly once.
    const both = await Promise.all([applyMigrations(db, M1, { shipped: FILES }), applyMigrations(db, M1, { shipped: FILES })]);
    assert.deepEqual(both.map(r => r.applied.length).sort(), [0, 5]);
    assert.deepEqual((await db.query("SHOW lock_timeout")).rows, [{ lock_timeout: "0" }], "session settings do not leak into the pool");
  }, { c1: true });
});

test("[CM10] a migration that rewrites or adds other ledger rows is refused and rolled back", async () => {
  await withDb(async db => {
    for (const [sql, message] of [
      ["UPDATE vie.schema_migrations SET checksum = repeat('f', 64) WHERE version LIKE '001%';", /Migration 041_\w+ failed and was rolled back: the migration changed the checksum of 001/u],
      ["INSERT INTO vie.schema_migrations (version) VALUES ('044_fundamental_forecast_research');", /Migration 041_\w+ failed and was rolled back: the migration changed other ledger rows/u],
      ["DELETE FROM vie.schema_migrations WHERE version LIKE '010%';", /Migration 041_\w+ failed and was rolled back: the migration changed other ledger rows/u]
    ]) {
      const files = M1.map(f => (f.version === v("041") ? { ...f, sql: f.sql + "\n" + sql } : f));
      await assert.rejects(applyMigrations(db, files, { shipped: FILES }), message);
      const rows = await ledger(db);
      assert.equal(rows.at(-1).version, v("040"));
      assert.ok(complete(rows));
    }
  }, { c1: true });
});

test("[CM11] the preflight refuses schema drift, a held table and a role that cannot migrate", async () => {
  await withDb(async db => {
    await db.query("ALTER TABLE vie.scan_settings ADD COLUMN by_hand INTEGER");
    await db.query("CREATE TABLE vie.fi_events (x INTEGER)");
    await db.query("CREATE FUNCTION vie.by_hand() RETURNS INTEGER LANGUAGE sql AS 'SELECT 1'");
    const problems = await before(db);
    for (const p of ["schema differs: table vie.scan_settings", "schema unexpected: table vie.fi_events", "schema unexpected: function vie.by_hand()"]) assert.ok(problems.includes(p), p);
  }, { c1: true });
  await withDb(async db => {
    const holder = await db.pool.connect();
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE vie.volume_surge_events IN ACCESS SHARE MODE");
    await holder.query("SELECT pg_sleep(1.2)");
    const problems = (await readOnly(db, c => stageState(c, "before", { maxHoldSeconds: 1 }))).problems;
    assert.match(problems.join("; "), /^vie\.volume_surge_events is held \(AccessShareLock, idle in transaction\) by a transaction open for \d+ s$/u);
    assert.deepEqual(await before(db), [], "ordinary short transactions do not block the stage");
    await holder.query("ROLLBACK"); holder.release();
  }, { c1: true });
  await withDb(async (db, name) => {
    const engine = new Database({ connectionString: at(name, ENGINE, PASSWORD), sslMode: "disable", maxConnections: 1 });
    try { await assert.rejects(applyMigrations(engine, M1, { shipped: FILES }), /permission denied|must be owner/u); } finally { await engine.close(); }
    assert.equal((await ledger(db)).length, 39);
    await db.query("ALTER TABLE vie.scan_markets OWNER TO " + ENGINE);
    const notOwner = "c1m1_ops_" + RUN;
    await admin.query(`CREATE ROLE ${notOwner} LOGIN PASSWORD '${PASSWORD}'`);
    try {
      await db.query(`GRANT USAGE ON SCHEMA vie, vie_app, vie_pub, supabase_migrations TO ${notOwner}`);
      await db.query(`GRANT SELECT ON ALL TABLES IN SCHEMA vie, vie_app, vie_pub, supabase_migrations TO ${notOwner}`);
      const ops = new Database({ connectionString: at(name, notOwner, PASSWORD), sslMode: "disable", maxConnections: 1 });
      try {
        const problems = await before(ops);
        assert.ok(problems.includes("this role cannot change table vie.scan_markets"));
        assert.ok(problems.includes("this role cannot change schema vie"));
      } finally { await ops.close(); }
    } finally { await db.query(`DROP OWNED BY ${notOwner}`); await admin.query(`DROP ROLE ${notOwner}`); }
  }, { c1: true });
});

test("[CM12] the postcheck refuses an exposed table, a missing product grant and an enabled source", async () => {
  await withDb(async db => {
    await applyMigrations(db, M1, { shipped: FILES });
    assert.deepEqual(await after(db), []);
    await db.query("GRANT SELECT ON vie.fi_events TO anon");
    await db.query("GRANT SELECT ON vie.fi_event_versions TO PUBLIC");
    await db.query("REVOKE SELECT ON vie_app.v_fi_events FROM vie_product_app");
    await db.query("ALTER TABLE vie.fi_content_sources DISABLE TRIGGER USER");
    await db.query("UPDATE vie.fi_content_sources SET enabled = true WHERE source_id = (SELECT min(source_id) FROM vie.fi_content_sources)");
    await db.query("ALTER TABLE vie.fi_content_sources ENABLE TRIGGER USER");
    const problems = await after(db);
    for (const p of ["anon has SELECT on vie.fi_events", "authenticated has SELECT on vie.fi_event_versions", "vie_product_app cannot read vie_app.v_fi_events", "1 fundamental source(s) are enabled"]) assert.ok(problems.includes(p), p + " in " + problems.join("; "));
  }, { c1: true });
});

test("[CM13] the whole path works for an owner that is not a superuser, as on Supabase", async () => {
  const owner = "c1m1_owner_" + RUN, name = "c1m1_owned_" + RUN;
  await admin.query(`CREATE ROLE ${owner} LOGIN CREATEROLE PASSWORD '${PASSWORD}'`);
  await admin.query(`GRANT pg_read_all_stats TO ${owner}`);
  created.push(name);
  await admin.query(`CREATE DATABASE ${name} OWNER ${owner}`);
  const db = new Database({ connectionString: at(name, owner, PASSWORD), sslMode: "disable", maxConnections: 3 });
  try {
    await applyMigrations(db, through("039"), { shipped: FILES });
    await db.query("CREATE SCHEMA supabase_migrations");
    await db.query("CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text)");
    for (const r of c1Rows()) {
      await db.query("INSERT INTO supabase_migrations.schema_migrations VALUES ($1, ARRAY[$2::text], $3)", [r.version.slice(0, 3), FILES.find(f => f.version === r.version).sql, r.version]);
      await db.query("UPDATE vie.schema_migrations SET checksum = $2 WHERE version = $1", [r.version, r.recorded]);
    }
    assert.equal((await applyC1(db)).ok, true);
    assert.deepEqual(await before(db), []);
    await applyMigrations(db, M1, { shipped: FILES, lockTimeoutMs: 5000 });
    assert.deepEqual(await after(db), []);
  } finally {
    await db.close();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`DROP OWNED BY ${owner}`);
    await admin.query(`DROP ROLE ${owner}`);
  }
});

test("[CM14] a connection lost during COMMIT is reported as unknown, never as rolled back; the ledger decides", async () => {
  await withDb(async db => {
    // A deferred trigger runs inside COMMIT and ends the session there.
    await db.query("CREATE FUNCTION public.cut() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); RETURN NULL; END $$");
    await db.query("CREATE CONSTRAINT TRIGGER cut AFTER INSERT ON vie.schema_migrations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.cut()");
    await assert.rejects(applyMigrations(db, M1, { shipped: FILES }), /^Error: Migration 040_\w+: the connection was lost during COMMIT, so its outcome is unknown\. Read the ledger/u);
    await db.query("DROP TRIGGER cut ON vie.schema_migrations");
    assert.equal((await ledger(db)).at(-1).version, v("039"));
    assert.deepEqual(await before(db), []);
    assert.equal((await applyMigrations(db, M1, { shipped: FILES })).applied.length, 5, "the advisory lock went with the lost session");
  }, { c1: true });
});

// A pooler stands between the runner and the server in production, and the network can fail on either side of it.
// `onQuery(sql, { client, server })` may return true to take over: the statement has then reached the server.
async function pooler(target, onQuery) {
  const { hostname, port } = new URL(target);
  const listener = net.createServer(client => {
    const server = net.connect(Number(port), hostname);
    let started = false, taken = false;
    for (const x of [client, server]) x.on("error", () => undefined);
    server.on("data", d => { if (!taken) client.write(d); });
    server.on("close", () => { if (!taken) client.destroy(); });
    client.on("close", () => { if (!taken) server.destroy(); });
    client.on("data", d => {
      server.write(d);
      if (!started) { started = true; return; }
      if (!taken && d[0] === 0x51) taken = onQuery(d.toString("utf8", 5, d.length - 1), { client, server }) === true;
    });
  });
  await new Promise(r => listener.listen(0, "127.0.0.1", r));
  const u = new URL(target);
  u.hostname = "127.0.0.1"; u.port = String(listener.address().port);
  return { url: u.toString(), close: () => new Promise(r => listener.close(r)) };
}
/** What Supavisor sends when it loses the database session: its own FATAL with SQLSTATE XX000, then it closes. */
const poolerFatal = () => { const b = Buffer.from("SFATAL\0VFATAL\0CXX000\0M(EDBHANDLEREXITED) connection to database closed\0\0"); const h = Buffer.alloc(5); h[0] = 0x45; h.writeInt32BE(b.length + 4, 1); return Buffer.concat([h, b]); };

test("[CM15] C1 cut off from the server while it still runs there: the reported state is the final one", async () => {
  await withDb(async (db, name) => {
    const holder = await db.pool.connect();
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE vie.schema_migrations IN ROW EXCLUSIVE MODE");
    // The client loses its connection while C1 waits for the table lock; the server does not notice and goes on.
    const p = await pooler(at(name), (sql, { client }) => { if (!sql.includes("C1 aborted")) return false; setTimeout(() => client.destroy(), 200); return true; });
    const cut = new Database({ connectionString: p.url, sslMode: "disable", maxConnections: 1 });
    try {
      const run = applyC1(cut);
      setTimeout(() => holder.query("ROLLBACK"), 1500);
      const r = await run;
      await new Promise(x => setTimeout(x, 1000));
      assert.deepEqual([r.state, (await c1State(db)).state], ["reconciled", "reconciled"]);
      assert.equal(r.ok, false, "the lost connection is still reported");
      assert.equal(await c1Events(db), 7);
      assert.match((await applyC1(db)).error, /already complete/u);
    } finally { holder.release(); await cut.close(); await p.close(); }
  });
  // If the abandoned session does not end in time, no outcome is claimed, and a second attempt cannot start beside it.
  await withDb(async (db, name) => {
    const holder = await db.pool.connect();
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE vie.schema_migrations IN ROW EXCLUSIVE MODE");
    const p = await pooler(at(name), (sql, { client }) => { if (!sql.includes("C1 aborted")) return false; setTimeout(() => client.destroy(), 200); return true; });
    const cut = new Database({ connectionString: p.url, sslMode: "disable", maxConnections: 1 });
    try {
      assert.equal((await applyC1(cut, { settleMs: 300 })).state, "unknown");
      assert.match((await applyC1(db)).error, /a migration is running/u);
      await holder.query("ROLLBACK");
      await waitFor(db, "SELECT 1 FROM vie.audit_events WHERE event_type = 'schema_migration.checksum_reconciled'");
      assert.equal((await c1State(db)).state, "reconciled");
      assert.equal(await c1Events(db), 7);
    } finally { holder.release(); await cut.close(); await p.close(); }
  });
});

test("[CM16] a pooler error in answer to COMMIT is not reported as a rollback when the migration was committed", async () => {
  await withDb(async (db, name) => {
    let armed = false;
    const p = await pooler(at(name), (sql, { client, server }) => {
      if (sql.includes("040_strategy_neutral_evaluations") || sql.includes("strategy_evaluations_payload")) armed = true;
      if (!armed || sql !== "COMMIT") return false;
      server.once("data", () => { client.end(poolerFatal()); server.end(); });
      return true;
    });
    const cut = new Database({ connectionString: p.url, sslMode: "disable", maxConnections: 1 });
    try {
      await assert.rejects(applyMigrations(cut, M1, { shipped: FILES }), /outcome is unknown/u);
      assert.equal((await ledger(db)).at(-1).version, v("040"), "it had committed");
      assert.ok(complete(await ledger(db)));
    } finally { await cut.close(); await p.close(); }
    assert.equal((await applyMigrations(db, M1, { shipped: FILES })).applied.length, 4);
    assert.deepEqual(await after(db), []);
  }, { c1: true });
});

test("[CM17] a COMMIT refused by the server is a rollback; C1 cannot be rolled back once a later migration is applied", async () => {
  await withDb(async db => {
    await db.query("CREATE FUNCTION public.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused at commit'; END $$");
    await db.query("CREATE CONSTRAINT TRIGGER refuse AFTER INSERT ON vie.schema_migrations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.refuse()");
    await assert.rejects(applyMigrations(db, M1, { shipped: FILES }), /040_\w+ failed and was rolled back: refused at commit/u);
    await db.query("DROP TRIGGER refuse ON vie.schema_migrations");
    await applyMigrations(db, through("040"), { shipped: FILES });
    const was = await ledger(db), events = await c1Events(db);
    // Undoing C1 here would strand the database: C1 runs only at level 039 and the runner refuses the drift.
    await assert.rejects(db.query(readFileSync(path.join(ROOT, "docs/release/sql/c1-rollback-019-025.sql"), "utf8")), /rollback aborted: a later migration is applied/u);
    assert.deepEqual(await ledger(db), was);
    assert.equal(await c1Events(db), events);
  }, { c1: true });
});

// --- roles: login roles and scheduled jobs. Real pg_cron and the whole of platform.sql run in scripts/ops/rehearse-recovery.sh;
// here cron is a table with the same behaviour, and the two CREATE EXTENSION lines are left out.
const PLATFORM = readFileSync(PLATFORM_SQL, "utf8").replace(/^CREATE EXTENSION .*$/gmu, "");
const LOGINS = { product: { role: PRODUCT, password: "n-" + randomBytes(12).toString("hex") }, engine: { role: ENGINE, password: "e-" + randomBytes(12).toString("hex") } };
const CRON = `CREATE SCHEMA cron;
  CREATE TABLE cron.job (jobid bigserial PRIMARY KEY, schedule text, command text, database text DEFAULT current_database(), username text DEFAULT current_user, active boolean DEFAULT true, jobname text, UNIQUE (jobname, username));
  CREATE FUNCTION cron.schedule(text, text, text) RETURNS bigint LANGUAGE sql AS 'INSERT INTO cron.job (jobname, schedule, command) VALUES ($1, $2, $3) ON CONFLICT (jobname, username) DO UPDATE SET schedule = $2, command = $3 RETURNING jobid';
  SELECT cron.schedule('spatium-liquidity-qualification', '30 seconds', 'SELECT vie.scan_orderbook_tick()'), cron.schedule('someone-elses', '0 0 * * *', 'SELECT 1');`;
const rolesCheck = (db, logins = LOGINS, sql = PLATFORM) => readOnly(db, c => rolesState(c, logins, { sql }));
const jobRows = async db => (await db.query("SELECT jobname, schedule, command, active FROM cron.job ORDER BY jobid")).rows;
async function signsIn(name, { role, password }) {
  const db = new Database({ connectionString: at(name, role, password), sslMode: "disable", maxConnections: 1 });
  try { await db.query("SELECT 1"); return true; } catch (e) { assert.match(e.message, /password authentication failed/u); return false; } finally { await db.close(); }
}
const old = role => ({ role, password: PASSWORD });

test("[C1M1-R1] roles: the check changes nothing; the confirmed plan is applied whole, exactly once per reviewed state", async () => withDb(async (db, name) => {
  await db.query(CRON);
  const jobs = await jobRows(db), rows = await ledger(db), s = await rolesCheck(db);
  assert.deepEqual(s.problems, []);
  assert.deepEqual(s.plan.roles, { [PRODUCT]: "set password", [ENGINE]: "set password" });
  assert.equal(Object.keys(s.plan.jobs).length, 5, "the alert job waits for 052");
  assert.ok(Object.values(s.plan.jobs).every(v => v.startsWith("create")));
  assert.ok(!JSON.stringify(s).includes(LOGINS.product.password) && !JSON.stringify(s).includes(LOGINS.engine.password));
  assert.deepEqual([await jobRows(db), await signsIn(name, LOGINS.product), await signsIn(name, old(PRODUCT))], [jobs, false, true], "the check wrote nothing");

  const schema = await fingerprint(db);
  assert.deepEqual(await applyRoles(db, LOGINS, "roles " + s.code, { sql: PLATFORM }), { ok: true, problems: [] });
  assert.deepEqual([await signsIn(name, LOGINS.product), await signsIn(name, LOGINS.engine), await signsIn(name, old(PRODUCT))], [true, true, false]);
  const now = await jobRows(db);
  assert.deepEqual(now.slice(0, 2), jobs, "a migration's job and another owner's job are as before");
  assert.deepEqual(now.slice(2).map(j => j.jobname).sort(), platformPlan(PLATFORM).jobs.filter(j => j.needs === null).map(j => j.name).sort());
  assert.deepEqual([await fingerprint(db), await ledger(db)], [schema, rows], "schema and ledger are unchanged");
  const again = await rolesCheck(db);
  assert.ok(Object.values(again.plan.jobs).every(v => v === "unchanged"));
  assert.match((await applyRoles(db, LOGINS, "roles " + s.code, { sql: PLATFORM })).problems.join(), /not the one that was reviewed/u, "the old code does not run on the new state");
}, { c1: true }));

test("[C1M1-R2] roles: anything unexpected is refused, and nothing is left behind", async () => {
  for (const pw of [LOGINS.product, LOGINS.engine]) await (pw.role === PRODUCT ? ensureProductLoginRole : ensureEngineLoginRole)(admin, pw.role, PASSWORD);
  const attempt = (label, message, { prepare = "", logins = LOGINS, sql = PLATFORM, confirm, c1 = true, level = null } = {}) => withDb(async (db, name) => {
    await db.query(CRON);
    if (level !== null) await applyMigrations(db, through(level), { shipped: FILES });
    if (prepare !== "") await db.query(prepare);
    const jobs = await jobRows(db), own = open(name); // database settings apply to new connections
    let r;
    try { const s = await rolesCheck(own, logins, sql); r = await applyRoles(own, logins, confirm ?? "roles " + s.code, { sql }); } finally { await own.close(); }
    assert.equal(r.ok, false, label);
    assert.match(r.problems.join("\n"), message, label);
    assert.deepEqual(await jobRows(db), jobs, label + ": jobs");
    assert.deepEqual([await signsIn(name, old(PRODUCT)), await signsIn(name, old(ENGINE))], [true, true], label + ": passwords");
    assert.equal((await db.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [PRODUCT + "_x"])).rowCount, 0, label + ": roles");
  }, { c1 });
  const job = (name, extra = "") => `SELECT cron.schedule('${name}', '* * * * *', 'SELECT 1'); ${extra}`;
  await attempt("no confirmation", /not the one that was reviewed/u, { confirm: "" });
  await attempt("another code", /not the one that was reviewed/u, { confirm: "roles 000000000000" });
  await attempt("C1 is not complete", /C1 is not complete/u, { c1: false });
  await attempt("inside a stage", /inside a migration stage/u, { level: "042" });
  await attempt("no reference schema for this level", /no reference schema for level 046/u, { level: "046" });
  await attempt("schema drift", /schema .*sessions/u, { prepare: "ALTER TABLE vie_app.sessions ADD COLUMN x int" });
  await attempt("read-only database", /read-only/u, { prepare: `DO $$BEGIN EXECUTE format('ALTER DATABASE %I SET default_transaction_read_only = on', current_database()); END$$` });
  await attempt("no password", /PASSWORD is not set/u, { logins: { ...LOGINS, product: { role: PRODUCT, password: "" } } });
  await attempt("a short password", /shorter than 16/u, { logins: { ...LOGINS, engine: { role: ENGINE, password: "short" } } });
  await attempt("one password for both", /must not share a password/u, { logins: { product: LOGINS.product, engine: { role: ENGINE, password: LOGINS.product.password } } });
  await attempt("one role for both", /two different login role names/u, { logins: { product: LOGINS.product, engine: { role: PRODUCT, password: LOGINS.engine.password } } });
  await attempt("a misspelled role", /another login role of vie_product_app does/u, { logins: { ...LOGINS, product: { role: PRODUCT + "_x", password: LOGINS.product.password } } });
  await attempt("a privileged role", /not a plain login role/u, { logins: { ...LOGINS, product: { role: decodeURIComponent(new URL(url).username), password: LOGINS.product.password } } });
  await attempt("an unknown job of ours", /neither platform\.sql nor a migration/u, { prepare: job("spatium-unknown") });
  await attempt("a paused job", /is paused/u, { prepare: job("spatium-retention", "UPDATE cron.job SET active = false WHERE jobname = 'spatium-retention'") });
  await attempt("a job of another user", /belongs to another user/u, { prepare: job("spatium-retention", "UPDATE cron.job SET username = 'x' WHERE jobname = 'spatium-retention'") });
  await attempt("the last statement fails", /violates check constraint/u, { prepare: "ALTER TABLE cron.job ADD CHECK (jobname <> 'spatium-cron-history')" });
  await attempt("the job has another effect than planned", /not what platform\.sql describes/u, { prepare: "CREATE OR REPLACE FUNCTION cron.schedule(text, text, text) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint'" });
  await attempt("a job that is not ours changes", /does not own changed/u, { prepare: "CREATE FUNCTION cron.t() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN UPDATE cron.job SET active = false WHERE jobname = 'someone-elses'; RETURN NULL; END$$; CREATE TRIGGER t AFTER INSERT ON cron.job EXECUTE FUNCTION cron.t()" });
  await withDb(async (db, name) => {
    await db.query(CRON);
    const s = await rolesCheck(db);
    await db.query("SELECT cron.schedule('spatium-retention', '1 1 1 1 1', 'SELECT 1')");
    assert.match((await applyRoles(db, LOGINS, "roles " + s.code, { sql: PLATFORM })).problems.join(), /not the one that was reviewed/u, "the state changed after the check");
    assert.equal(await signsIn(name, old(PRODUCT)), true);
  }, { c1: true });
  await withDb(async db => {
    await db.query(CRON);
    const s = await rolesCheck(db), c = await db.pool.connect();
    try { await c.query("SELECT pg_advisory_lock(4216001003)"); assert.match((await applyRoles(db, LOGINS, "roles " + s.code, { sql: PLATFORM })).problems.join(), /a migration is running/u); } finally { c.release(true); }
  }, { c1: true });
});

test("[C1M1-R3] roles: platform.sql holds nothing but known statements, and migration jobs are recognised", () => {
  const sql = readFileSync(PLATFORM_SQL, "utf8");
  assert.deepEqual(platformPlan(sql).extensions, ["pg_net", "pg_cron"]);
  assert.equal(platformPlan(sql).jobs.length, 6);
  assert.deepEqual([...migrationJobs()].sort(), ["spatium-liquidity-qualification", "spatium-storage-sample"]);
  for (const extra of ["DROP TABLE vie.scan_bars;", "SELECT cron.unschedule('spatium-retention');", "CREATE EXTENSION dblink;", "SELECT cron.schedule('other', '* * * * *', $$SELECT 1$$);", "SELECT cron.schedule('spatium-retention', '* * * * *', $$SELECT 1$$);"]) assert.throws(() => platformPlan(sql + extra), /platform\.sql/u, extra);
});
