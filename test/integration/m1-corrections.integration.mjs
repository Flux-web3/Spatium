// M1 on PostgreSQL 17: migration 043 against the running scanner, an abandoned runner, and a database that went through a
// real pg_dump and pg_restore. Every test has its own database. Production is never contacted.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Database, applyMigrations, loadMigrationFiles, migrationsThrough, validateSchema } from "../../packages/persistence/dist/index.js";
import { readOnly } from "../../scripts/release/lib/database.mjs";
import { expectedAt, fingerprintProblems, loadReference, readFingerprint } from "../../scripts/release/lib/schema-fingerprint.mjs";
import { applyC1, c1Rows, c1State } from "../../scripts/release/c1.mjs";
import { stageState } from "../../scripts/release/stage-preflight.mjs";

const url = process.env.VIE_TEST_DATABASE_URL, container = process.env.VIE_TEST_PG_CONTAINER;
if (!url || !container) throw new Error("VIE_TEST_DATABASE_URL and VIE_TEST_PG_CONTAINER are required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."), MIGRATIONS = path.join(ROOT, "db/migrations");
const FILES = await loadMigrationFiles(MIGRATIONS);
const v = n => FILES.find(f => f.version.startsWith(n)).version, through = n => migrationsThrough(FILES, v(n));
const RUN = randomBytes(4).toString("hex"), T039 = "m1fix_t039_" + RUN, T042 = "m1fix_t042_" + RUN;
const admin = new Database({ connectionString: url, sslMode: "disable", maxConnections: 2 });
const at = name => { const u = new URL(url); u.pathname = "/" + name; return u.toString(); };
const open = (name, options = {}) => new Database({ connectionString: at(name), sslMode: "disable", maxConnections: 6, ...options });
const created = [], sleep = ms => new Promise(r => setTimeout(r, ms));

test.before(async () => {
  await admin.query("CREATE DATABASE " + T039);
  let db = open(T039);
  try {
    await applyMigrations(db, through("039"), { shipped: FILES });
    await db.query("CREATE SCHEMA supabase_migrations");
    await db.query("CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text)");
    for (const r of c1Rows()) {
      await db.query("INSERT INTO supabase_migrations.schema_migrations VALUES ($1, ARRAY[$2::text], $3)", [r.version.slice(0, 3), FILES.find(f => f.version === r.version).sql, r.version]);
      await db.query("UPDATE vie.schema_migrations SET checksum = $2 WHERE version = $1", [r.version, r.recorded]);
    }
  } finally { await db.close(); }
  await admin.query(`CREATE DATABASE ${T042} TEMPLATE ${T039}`);
  db = open(T042);
  try { assert.equal((await applyC1(db)).ok, true); await applyMigrations(db, through("042"), { shipped: FILES }); } finally { await db.close(); }
});
test.after(async () => {
  for (const name of [...created, T042, T039]) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.close();
});

async function database(source) {
  const name = `m1fix_${created.length}_${RUN}`;
  created.push(name);
  await admin.query(`CREATE DATABASE ${name}` + (source ? ` TEMPLATE ${source}` : ""));
  return name;
}
/** A failed assertion can leave a connection checked out, and closing the pool would wait for it forever. End the sessions instead. */
async function withDb(source, fn) {
  const name = await database(source), db = open(name);
  db.pool.on("connect", c => c.on("error", () => undefined));
  let result;
  try { result = await fn(db, name); } catch (error) {
    db.close().catch(() => undefined);
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [name]);
    throw error;
  }
  await db.close();
  return result;
}
const level = async db => (await db.query("SELECT max(version) AS v FROM vie.schema_migrations")).rows[0].v.slice(0, 3);
const outcome = p => p.then(() => "ok", e => (e.cause?.code ?? e.code ?? "") + " " + e.message);
const M1 = through("044");
const differences = async (db, n) => fingerprintProblems(expectedAt(loadReference(), v(n)), await readOnly(db, readFingerprint));

/**
 * The locks of a scan that finds a surge before it updates a market: vie.scan_tick takes its advisory lock, vie.scan_detect
 * inserts the event and then updates the market. Migration 043 needs the same two tables in the other order.
 */
async function scan(db) {
  const c = await db.pool.connect();
  await c.query("BEGIN");
  const got = (await c.query("SELECT pg_try_advisory_xact_lock(hashtext('vie.scan_tick')) AS ok")).rows[0].ok;
  assert.equal(got, true, "no other scan is running");
  await c.query("INSERT INTO vie.volume_surge_events SELECT * FROM vie.volume_surge_events WHERE false");
  return { finish: async () => { const r = await outcome(c.query("UPDATE vie.scan_markets SET last_error = NULL WHERE false")); await c.query(r === "ok" ? "COMMIT" : "ROLLBACK"); c.release(); return r; } };
}

// ------------------------------------------------------------------------------------------------ 043 and the scanner
test("[MF1] 043 and a scan that writes its tables in the opposite order: no deadlock, both complete", async () => {
  // The deadlock hit whichever side waited longer (deadlock_timeout 1 s), so both timings matter.
  for (const delay of [200, 1500]) {
    await withDb(T042, async db => {
      assert.match((await db.query("SELECT prosrc FROM pg_proc WHERE pronamespace = 'vie'::regnamespace AND proname = 'scan_tick'")).rows[0].prosrc,
        /BEGIN\s+IF NOT pg_try_advisory_xact_lock\(hashtext\('vie\.scan_tick'\)\) THEN/u, "scan_tick takes this lock before anything else");
      const running = await scan(db);
      const stage = outcome(applyMigrations(db, M1, { shipped: FILES, lockTimeoutMs: 5000 }));
      await sleep(delay);
      assert.deepEqual({ delay, scan: await running.finish(), stage: await stage }, { delay, scan: "ok", stage: "ok" });
      assert.equal(await level(db), "044");
    });
  }
});

test("[MF2] while 043 runs, scans return at once and lose nothing; the next scan after it works", async () => {
  await withDb(T042, async db => {
    const c = await db.pool.connect();
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'");
    await c.query(FILES.find(f => f.version === v("043")).sql);
    assert.deepEqual((await c.query("SELECT current_setting('lock_timeout') AS l, current_setting('statement_timeout') AS s")).rows, [{ l: "5s", s: "15s" }], "the caller's limits apply again to the table locks");
    const logged = (await db.query("SELECT count(*)::int AS n FROM vie.scan_log")).rows[0].n;
    for (let i = 0; i < 3; i++) {
      const started = Date.now();
      assert.deepEqual((await db.query("SELECT vie.scan_tick() AS r")).rows[0].r, { skipped: "already_running" });
      assert.ok(Date.now() - started < 1000);
    }
    assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.scan_log")).rows[0].n, logged, "a skipped scan writes nothing");
    await c.query("ROLLBACK"); c.release();
    const again = await scan(db);
    assert.equal(await again.finish(), "ok");
  });
});

test("[MF3] a slow scan: 043 waits for it past the table and statement limits and blocks no other writer; a scan that never ends is a clean timeout", async () => {
  await withDb(T042, async (db, name) => {
    const limited = open(name, { statementTimeoutMs: 1000 });
    try {
      const running = await scan(db);
      const stage = outcome(applyMigrations(limited, M1, { shipped: FILES, lockTimeoutMs: 500 }));
      await sleep(1500);
      const started = Date.now();
      await db.query("UPDATE vie.scan_markets SET last_error = NULL WHERE false"); // any other writer
      assert.ok(Date.now() - started < 1000, "nobody queues behind the waiting migration");
      await sleep(1000);
      assert.equal(await running.finish(), "ok");
      assert.equal(await stage, "ok");
    } finally { await limited.close(); }
  });
  await withDb(T042, async db => {
    const sql = FILES.find(f => f.version === v("043")).sql, short = sql.replace("SET LOCAL lock_timeout = '30s';", "SET LOCAL lock_timeout = '1s';");
    assert.notEqual(short, sql);
    const running = await scan(db);
    await assert.rejects(applyMigrations(db, M1.map(f => (f.version === v("043") ? { ...f, sql: short } : f)), { shipped: FILES, lockTimeoutMs: 5000 }), /^Error: Migration 043_\w+ failed and was rolled back: canceling statement due to lock timeout$/u);
    assert.equal(await running.finish(), "ok", "the scan is not disturbed");
    assert.deepEqual(await differences(db, "042"), []);
    assert.deepEqual((await applyMigrations(db, M1, { shipped: FILES, lockTimeoutMs: 5000 })).applied.map(x => x.slice(0, 3)), ["043", "044"]);
  });
});

test("[MF4] rolling 043 back waits for a scan too", async () => {
  await withDb(T042, async db => {
    await applyMigrations(db, through("043"), { shipped: FILES });
    const down = readFileSync(path.join(MIGRATIONS, v("043") + ".down.sql"), "utf8");
    for (const delay of [200, 1500]) {
      const running = await scan(db), undo = outcome(db.withTransaction(c => c.query(down)));
      await sleep(delay);
      assert.deepEqual({ delay, scan: await running.finish(), undo: await undo }, { delay, scan: "ok", undo: "ok" });
      assert.deepEqual(await differences(db, "042"), []);
      await applyMigrations(db, through("043"), { shipped: FILES });
    }
  });
});

// ------------------------------------------------------------------------------------------------ an abandoned runner
test("[MF5] a frozen or killed runner: the server ends its session, the scanner continues, nothing of 043 stays, and the stage resumes", async () => {
  for (const [signal, idle, within] of [["SIGSTOP", "1500", 6000], ["SIGKILL", "default", 3000]]) {
    await withDb(T042, async (db, name) => {
      const child = spawn(process.execPath, [path.join(ROOT, "test/integration/support/held-migration.mjs"), at(name), MIGRATIONS, v("043"), idle], { stdio: ["ignore", "pipe", "inherit"] });
      const ended = new Promise(r => child.once("exit", r));
      try {
        await new Promise((resolve, reject) => { child.stdout.once("data", resolve); child.once("exit", () => reject(new Error("the runner ended early"))); });
        child.kill(signal);
        const started = Date.now();
        await db.query("UPDATE vie.scan_markets SET last_error = NULL WHERE false"); // waits for the abandoned locks
        assert.ok(Date.now() - started < within, `${signal}: released after ${Date.now() - started} ms`);
        const again = await scan(db);
        assert.equal(await again.finish(), "ok");
        assert.deepEqual((await db.query("SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).rows, [], "the migration lock is free too");
        assert.deepEqual(await differences(db, "042"), []);
        assert.equal(await level(db), "042");
        assert.deepEqual((await applyMigrations(db, M1, { shipped: FILES })).applied.map(x => x.slice(0, 3)), ["043", "044"]);
      } finally { child.kill("SIGKILL"); await ended; }
    });
  }
});

test("[MF6] a runner that wakes up after its session ended reports a rollback and leaves no setting behind", async () => {
  await withDb(T042, async db => {
    const connect = db.pool.connect.bind(db.pool);
    db.pool.connect = async () => {
      const client = await connect(), query = client.query.bind(client);
      client.query = async (...args) => { const r = await query(...args); if (args[0] === FILES.find(f => f.version === v("043")).sql) await sleep(1500); return r; };
      return client;
    };
    await assert.rejects(applyMigrations(db, M1, { shipped: FILES, idleTimeoutMs: 500 }), /^Error: Migration 043_\w+ failed and was rolled back: /u);
    db.pool.connect = connect;
    assert.equal(await level(db), "042");
    await applyMigrations(db, M1, { shipped: FILES, idleTimeoutMs: 500, lockTimeoutMs: 5000 });
    for (const name of ["idle_in_transaction_session_timeout", "idle_session_timeout", "lock_timeout"]) assert.equal((await db.query("SELECT current_setting($1) AS v", [name])).rows[0].v, "0", name);
    await assert.rejects(applyMigrations(db, M1, { shipped: FILES, idleTimeoutMs: 0 }), /idleTimeoutMs must be/u);
  });
});

// -------------------------------------------------------------------------------------------- after a dump and a restore
/** The backup's own dump and restore options (scripts/ops/full-backup-oneoff.mjs), with the server's own tools. */
async function restored(source) {
  const target = await database(), user = new URL(url).username, file = `/tmp/${target}.dump`;
  const run = args => execFileSync("docker", ["exec", container, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  run(["pg_dump", "-U", user, "--format=custom", "--schema=vie", "--schema=vie_app", "--schema=vie_pub", "--file=" + file, source]);
  run(["pg_restore", "-U", user, "--no-owner", "--exit-on-error", "--single-transaction", "--dbname=" + target, file]);
  return target;
}
const rawChecks = async db => (await db.query("SELECT conrelid::regclass || ' ' || conname AS k, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE contype = 'c' AND connamespace::regnamespace::text LIKE 'vie%' ORDER BY 1")).rows.map(r => r.k + " " + r.d);
const problems = (db, phase) => readOnly(db, c => stageState(c, phase)).then(s => s.problems);
const using = async (name, fn) => { const db = open(name); try { return await fn(db); } finally { await db.close(); } };

test("[MF7] a restored database passes the exact schema check at 039 and 044, although PostgreSQL prints four constraints differently", async () => {
  const s039 = await database(T039), s044 = await database(T042);
  await using(s039, async db => assert.equal((await applyC1(db)).ok, true));
  await using(s044, db => applyMigrations(db, M1, { shipped: FILES }));
  for (const [source, n, phase] of [[s039, "039", "before"], [s044, "044", "after"]]) {
    const was = await using(source, rawChecks), target = await restored(source);
    await using(target, async db => {
      const now = await rawChecks(db);
      assert.deepEqual(was.filter(x => !now.includes(x)).map(x => x.split(" CHECK ")[0]).sort(), [
        "vie.portfolio_positions portfolio_positions_check5", "vie.scan_surge_rules scan_surge_rules_fixed_severity_thresholds_ck",
        "vie.scan_surge_rules scan_surge_rules_window_minutes_ck", "vie_app.user_volume_alert_cooldowns user_volume_alert_cooldowns_window_minutes_check"
      ], "without these differences this test would prove nothing");
      assert.deepEqual(await differences(db, n), []);
      assert.deepEqual(await problems(db, phase), []);
      assert.equal((await c1State(db)).state, "reconciled", "C1 travels in the ledger and vie.audit_events");
    });
  }
});

test("[MF8] M1 on a restored database: applied, verified, repeated without effect, rolled back and applied again", async () => {
  const source = await database(T039);
  await using(source, async db => assert.equal((await applyC1(db)).ok, true));
  await using(await restored(source), async db => {
    const steps = M1.map(f => (f.version === v("044") ? { ...f, sql: f.sql + "\nSELECT 1/0;" } : f));
    await assert.rejects(applyMigrations(db, steps, { shipped: FILES, lockTimeoutMs: 5000 }), /^Error: Migration 044_\w+ failed and was rolled back: division by zero$/u);
    assert.equal(await level(db), "043");
    assert.deepEqual(await differences(db, "043"), []);
    assert.deepEqual((await applyMigrations(db, M1, { shipped: FILES, lockTimeoutMs: 5000 })).applied, [v("044")]);
    assert.deepEqual(await problems(db, "after"), []);
    assert.deepEqual((await applyMigrations(db, M1, { shipped: FILES, lockTimeoutMs: 5000 })).applied, []);
    for (const n of ["044", "043", "042", "041", "040"]) await db.withTransaction(c => c.query(readFileSync(path.join(MIGRATIONS, v(n) + ".down.sql"), "utf8")));
    assert.deepEqual(await problems(db, "before"), []);
    assert.equal((await applyMigrations(db, M1, { shipped: FILES, lockTimeoutMs: 5000 })).applied.length, 5);
    assert.deepEqual(await problems(db, "after"), []);
    assert.equal((await validateSchema(db, FILES, { allowPending: true })).status, "ok");
  });
});

test("[MF9] a restore of the backup from before C1: C1 has to run again, and refuses until Supabase's migration log is there", async () => {
  await using(await restored(T039), async db => {
    assert.deepEqual(await differences(db, "039"), []);
    assert.notEqual((await problems(db, "before")).length, 0, "M1 is refused before C1");
    assert.equal((await c1State(db)).state, "unexpected", "supabase_migrations is not in the backup");
    assert.equal((await applyC1(db)).ok, false);
    await db.query("CREATE SCHEMA supabase_migrations; CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text)");
    for (const r of c1Rows()) await db.query("INSERT INTO supabase_migrations.schema_migrations VALUES ($1, ARRAY[$2::text], $3)", [r.version.slice(0, 3), FILES.find(f => f.version === r.version).sql, r.version]);
    assert.equal((await c1State(db)).state, "ready");
    assert.equal((await applyC1(db)).ok, true);
    assert.deepEqual(await problems(db, "before"), []);
  });
});

test("[MF10] real changes to a restored database are still refused, also in the constraints whose brackets are ignored", async () => {
  const source = await database(T039);
  await using(source, async db => assert.equal((await applyC1(db)).ok, true));
  const copy = await restored(source), rules = "vie.scan_surge_rules", ck = "scan_surge_rules_window_minutes_ck";
  const redefine = check => `ALTER TABLE ${rules} DROP CONSTRAINT ${ck}; ALTER TABLE ${rules} ADD CONSTRAINT ${ck} CHECK (${check})`;
  const cases = [
    ["same rule, written flat", redefine("window_minutes >= 5 AND window_minutes <= 1440 AND window_minutes % 5 = 0"), []],
    ["same rule, grouped to the right", redefine("window_minutes >= 5 AND (window_minutes <= 1440 AND window_minutes % 5 = 0)"), []],
    ["a bound changed", redefine("window_minutes >= 5 AND window_minutes <= 1441 AND window_minutes % 5 = 0"), [rules]],
    ["a member missing", redefine("window_minutes >= 5 AND window_minutes <= 1440"), [rules]],
    ["AND became OR", redefine("(window_minutes >= 5 AND window_minutes <= 1440) OR window_minutes % 5 = 0"), [rules]],
    ["same words, other grouping", redefine("window_minutes >= 5 AND (window_minutes <= 1440 OR window_minutes % 5 = 0)"), [rules]],
    ["arithmetic regrouped", redefine("window_minutes >= 5 AND window_minutes <= 1440 AND window_minutes % (5 * 1) = 0"), [rules]],
    ["not validated", redefine("window_minutes >= 5 AND window_minutes <= 1440 AND window_minutes % 5 = 0") + " NOT VALID", [rules]],
    ["dropped", `ALTER TABLE ${rules} DROP CONSTRAINT ${ck}`, [rules]],
    ["a default", "ALTER TABLE vie.scan_markets ALTER COLUMN active SET DEFAULT true", ["vie.scan_markets"]],
    ["an index", "CREATE INDEX by_hand ON vie.scan_markets (symbol)", ["vie.scan_markets"]]
  ];
  await using(copy, async db => {
    for (const [name, sql, tables] of cases) {
      const c = await db.pool.connect();
      try {
        await c.query("BEGIN"); await c.query(sql);
        assert.deepEqual(fingerprintProblems(expectedAt(loadReference(), v("039")), await readFingerprint(c)), tables.map(t => "differs: table " + t), name);
      } finally { await c.query("ROLLBACK"); c.release(); }
    }
    assert.deepEqual(await problems(db, "before"), []);
  });
});
