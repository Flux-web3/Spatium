#!/usr/bin/env node
// End-to-end rehearsal of the release with Render auto-deploy ON. DISPOSABLE PostgreSQL 17 containers only: it never
// connects to production, Render or GitHub.
//
//   node scripts/ops/rehearse-auto-deploy.mjs --old <dir> --bridge <dir> --backup <dir> [--candidate <dir>] [--out <file>]
//
// Each directory is a built checkout: old = the production commit, bridge = the bridge release, backup = PR #82's tree
// (one-off backup and the C1 SQL), candidate = this tree. The script starts the REAL applications
// (node apps/product/dist/main.js, as the vie_product_app login) and the REAL baseline engine (as the vie_engine login),
// applies the REAL migrations with the staged runner from the tree on main, and simulates only Render:
// "checks pass" = that tree's deploy guard; then start the new instance, poll its health path, and swap or cancel.
// Differences from production: SPATIUM_PRODUCT_ENVIRONMENT=test without TLS or a bot token, synthetic data, and a
// health deadline of seconds instead of Render's 15 minutes.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { approvedEntitlement } from "../../test/integration/rights-fixtures.mjs";

const arg = n => { const i = process.argv.indexOf("--" + n); return i < 0 ? undefined : process.argv[i + 1]; };
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const need = n => { const v = arg(n); if (!v) { console.error(`--${n} <dir> is required`); process.exit(2); } return path.resolve(v); };
const DIR = { old: need("old"), bridge: need("bridge"), candidate: path.resolve(arg("candidate") ?? HERE) };
const BACKUP = need("backup");
const PGBIN = process.env.SPATIUM_PG_BIN_DIR ?? "/usr/lib/postgresql/17/bin";
const { Database } = await import(pathToFileURL(path.join(DIR.candidate, "packages/persistence/dist/index.js")));
const { describeTree, evaluateDeploy, ledgerProblems } = await import(pathToFileURL(path.join(DIR.bridge, "scripts/release/deploy-guard.mjs")));
const { stageProblems, STAGES } = await import(pathToFileURL(path.join(DIR.bridge, "scripts/release/migrate-guard.mjs")));

const RUN = randomBytes(3).toString("hex");
const IMAGE = "spatium-rehearsal-pg17-cron";
const WORK = mkdtempSync(path.join(os.tmpdir(), "auto-deploy-"));
const lines = [];
const say = s => { console.log(s); lines.push(s); };
const pass = (id, s) => say(`PASS ${id} — ${s}`);
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const containers = [`spatium-ad-src-${RUN}`, `spatium-ad-rst-${RUN}`];
const running = new Set();
const PRODUCT = { user: "spatium_app", password: "p-" + randomBytes(12).toString("hex") };
const ENGINE = { user: "spatium_engine", password: "e-" + randomBytes(12).toString("hex") };
const urlFor = (port, db = "postgres", who = { user: "postgres", password: "rehearsal" }) => `postgres://${who.user}:${who.password}@127.0.0.1:${port}/${db}`;

async function startPg(name, extra) {
  const port = await freePort();
  execFileSync("docker", ["run", "-d", "--rm", "--name", name, "--network", "host", "-e", "POSTGRES_PASSWORD=rehearsal", IMAGE, "-c", `port=${port}`, "-c", "listen_addresses=127.0.0.1", ...extra], { stdio: "ignore" });
  for (let i = 0, ok = 0; ok < 3; i++) { // three in a row: the entrypoint restarts the server once
    ok = spawnSync(`${PGBIN}/psql`, [urlFor(port), "-tAc", "SELECT 1"]).status === 0 ? ok + 1 : 0;
    if (i > 90) throw new Error("PostgreSQL did not start");
    await sleep(500);
  }
  return port;
}
const psql = (url, ...a) => execFileSync(`${PGBIN}/psql`, [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-tA", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 }).trim();
function admin(dir, url, args, env = {}) {
  const r = spawnSync(process.execPath, ["apps/worker/dist/admin.js", ...args], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, DATABASE_URL: url, VIE_DATABASE_SSL_MODE: "disable", ...env } });
  let json = null; try { json = JSON.parse(r.stdout); } catch { /* reported by status */ }
  return { code: r.status, json, text: (r.stdout + r.stderr).slice(0, 600) };
}
const level = url => psql(url, "-c", "SELECT max(version) FROM vie.schema_migrations");
const files = readdirSync(path.join(DIR.bridge, "db/migrations")).filter(f => f.endsWith(".up.sql")).map(f => f.slice(0, -7)).sort();
const v = n => files.find(f => f.startsWith(n));

/** Starts the real product application and polls its health path as Render does. */
async function start(app, url, waitMs = 15_000) {
  const port = await freePort();
  const u = new URL(url);
  const logs = [];
  const child = spawn(process.execPath, ["apps/product/dist/main.js"], { cwd: DIR[app], env: {
    PATH: process.env.PATH, SPATIUM_PRODUCT_ENABLED: "true", SPATIUM_PRODUCT_ENVIRONMENT: "test", SPATIUM_PRODUCT_PORT: String(port), SPATIUM_WEBHOOK_INTAKE: "edge",
    SPATIUM_PRODUCT_DB_HOST: "127.0.0.1", SPATIUM_PRODUCT_DB_PORT: u.port, SPATIUM_PRODUCT_DB_NAME: u.pathname.slice(1), SPATIUM_PRODUCT_DB_USER: PRODUCT.user, SPATIUM_PRODUCT_DB_PASSWORD: PRODUCT.password,
    VIE_DATABASE_SSL_MODE: "disable", SPATIUM_PUBLICATION_RIGHTS_APPROVED: "true", SPATIUM_LOOP_DELIVERY: "false", SPATIUM_LOOP_FANOUT: "false" } });
  running.add(child);
  child.stdout.on("data", d => logs.push(String(d))); child.stderr.on("data", d => logs.push(String(d)));
  child.on("exit", () => running.delete(child));
  const health = async () => { try { return (await fetch(`http://127.0.0.1:${port}/api/app/v1/health`, { signal: AbortSignal.timeout(3000) })).status; } catch { return 0; } };
  const inst = { app, health, logs, stop: () => new Promise(r => { if (child.exitCode !== null) return r(); child.once("exit", r); child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 5000).unref(); }) };
  const end = Date.now() + waitMs;
  do { inst.status = await health(); if (inst.status === 200) break; await sleep(150); } while (Date.now() < end && child.exitCode === null);
  // The scheduler lock is taken through the product role, so it also proves database access.
  if (inst.status === 200) for (let i = 0; i < 20 && !logs.join("").includes("singleton_acquired"); i++) await sleep(100);
  inst.database = logs.join("").includes("singleton_acquired");
  return inst;
}

let series, market, tick = 0;
const T0 = Math.floor(Date.now() / 300_000) * 300_000 - 400 * 300_000;
/** One new scanner bar, then the real baseline engine of `app`: does it evaluate that bar? */
function engine(app, url) {
  const t = new Date(T0 + ++tick * 300_000).toISOString();
  psql(url, "-c", `INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at) VALUES (${market}, '${t}', 100, 101, 99, 100.5, 10, 1005, 3, now())`);
  const u = new URL(url); u.username = ENGINE.user; u.password = ENGINE.password;
  const r = spawnSync(process.execPath, ["apps/worker/dist/baseline-engine.js"], { cwd: DIR[app], encoding: "utf8", env: { PATH: process.env.PATH, DATABASE_URL: u.href, VIE_DATABASE_SSL_MODE: "disable", VIE_MODE: "safe", VIE_ENVIRONMENT: "test", VIE_DB_MAX_CONNECTIONS: "3", NODE_ENV: "production" } });
  assert.match(r.stdout, /baseline_engine_result/u, `${app} engine crashed: ${r.stderr.slice(0, 300)}`);
  return psql(url, "-c", `SELECT count(*) FROM vie.volume_baseline_observations WHERE series_id = '${series}' AND observation_open_time = '${t}'`) === "1" ? "fresh" : "stale";
}

const trees = { old: describeTree(DIR.old), bridge: describeTree(DIR.bridge), candidate: describeTree(DIR.candidate) };
let live = null;
/** What Render does after a push to main: only when the checks pass, start, poll health, swap or cancel. */
async function autoDeploy(app, url, ledger, { ignoreGuard = false, waitMs } = {}) {
  // The deployed production commit predates the guard; the guard's rules are applied to its tree all the same.
  const problems = [...ledgerProblems(ledger, files), ...evaluateDeploy({ tree: trees[app], ledger }).problems].map(p => p.code);
  if (problems.length > 0 && !ignoreGuard) return { deployed: false, by: "deploy guard", problems };
  const next = await start(app, url, waitMs);
  if (next.status !== 200) { const why = next.logs.join("").match(/"reason":"([a-z_]+)"/u)?.[1] ?? "no 200"; await next.stop(); return { deployed: false, by: "health check", status: next.status, problems, why }; }
  const before = live; live = next;
  if (before !== null) await before.stop();
  return { deployed: true };
}
const record = (n, drift = []) => ({ latest: v(n), checksumDrift: drift, evidenceRun: n > "039" ? "https://github.com/rehearsal/rehearsal/actions/runs/1" : null });

async function main() {
  const began = Date.now();
  if (spawnSync("docker", ["image", "inspect", IMAGE], { stdio: "ignore" }).status !== 0) {
    execFileSync("docker", ["build", "-q", "-t", IMAGE, "-"], { input: "FROM postgres:17\nRUN apt-get update && apt-get install -y --no-install-recommends postgresql-17-cron && rm -rf /var/lib/apt/lists/*\n" });
  }
  const [src, rst] = await Promise.all([startPg(containers[0], ["-c", "shared_preload_libraries=pg_cron", "-c", "cron.database_name=postgres"]), startPg(containers[1], [])]);
  const db = urlFor(src);
  const commit = d => execFileSync("git", ["-C", d, "rev-parse", "--short=10", "HEAD"], { encoding: "utf8" }).trim() + (execFileSync("git", ["-C", d, "status", "--porcelain", "--", "apps", "packages", "db", "scripts/release"], { encoding: "utf8" }) === "" ? "" : "+uncommitted");
  say(`Auto-deploy rehearsal ${new Date().toISOString()} · PostgreSQL ${psql(db, "-c", "SHOW server_version")}`);
  say(`old ${commit(DIR.old)} · bridge ${commit(DIR.bridge)} · candidate ${commit(DIR.candidate)} · backup tools ${commit(BACKUP)}`);

  // ---- 1. production-like state: 039, the recorded 019-025 drift, data in the tables, login roles, cron jobs
  psql(db, "-c", "CREATE EXTENSION pg_cron");
  assert.equal(admin(DIR.old, db, ["migrate"]).code, 0);
  const c1 = path.join(BACKUP, "docs/release/sql/c1-reconcile-019-025.sql");
  const drift = [...readFileSync(c1, "utf8").matchAll(/\('(0(?:19|2[0-5])_[a-z0-9_]+)', '([0-9a-f]{64})', '([0-9a-f]{64})'\)/gu)];
  assert.equal(drift.length, 7);
  const sql = ["CREATE SCHEMA supabase_migrations; CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);"];
  for (const [, ver, was] of drift) sql.push(`INSERT INTO supabase_migrations.schema_migrations VALUES ('${ver.slice(0, 3)}', ARRAY[$spatium$${readFileSync(path.join(DIR.old, "db/migrations", ver + ".up.sql"), "utf8")}$spatium$], '${ver}');`, `UPDATE vie.schema_migrations SET checksum = '${was}' WHERE version = '${ver}';`);
  writeFileSync(path.join(WORK, "drift.sql"), sql.join("\n"));
  psql(db, "-f", path.join(WORK, "drift.sql"));
  spawnSync(`${PGBIN}/psql`, [db, "-X", "-q", "-f", path.join(BACKUP, "scripts/ops/rehearsal/seed.sql")], { stdio: "ignore" });
  const pg = new Database({ connectionString: db, sslMode: "disable", maxConnections: 2 });
  const entitlement = (await pg.query("SELECT vie.scan_entitlement('binance','spot','private_forward_research') AS e")).rows[0].e ?? await approvedEntitlement(pg);
  market = (await pg.query("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance','spot','REHEARSALUSDT','REHEARSAL') RETURNING market_id")).rows[0].market_id;
  series = (await pg.query(`INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, purpose, collection_enabled, forward_evaluation_enabled)
    VALUES ('binance','spot','REHEARSALUSDT','5m','exchange_rest','binance','https://api.binance.com/api/v3/klines','private_forward_research',false,false) RETURNING series_id::text`)).rows[0].series_id;
  await pg.query("UPDATE vie.candle_series SET entitlement_id = $2, collection_enabled = true WHERE series_id = $1", [series, entitlement]);
  await pg.query("UPDATE vie.scan_markets SET series_5m_id = $2 WHERE market_id = $1", [market, series]);
  await pg.close();
  const roles = url => { for (const [cmd, r, k] of [["product:login-role", PRODUCT, "PRODUCT"], ["engine:login-role", ENGINE, "ENGINE"]]) { const x = admin(DIR.old, url, [cmd], { [`SPATIUM_${k}_DB_USER`]: r.user, [`SPATIUM_${k}_DB_PASSWORD`]: r.password }); assert.equal(x.code, 0, x.text); } };
  roles(db);
  const driftIds = drift.map(d => d[1].slice(0, 3));
  const status = admin(DIR.old, db, ["schema-status", "--allow-pending", "true"]);
  assert.equal(status.json.problems.length, 7);
  pass("1", `039 with checksum drift on 019–025; ${psql(db, "-c", "SELECT count(*) FROM vie.scan_bars")} scanner bars; product and engine login roles; ${psql(db, "-c", "SELECT count(*) FROM cron.job")} cron jobs`);

  // ---- 2. merges before any database change: each one is an auto-deploy at 039 with drift
  const led039 = record("039", driftIds);
  let r = await autoDeploy("old", db, led039); assert.ok(r.deployed);
  assert.equal(engine("old", db), "fresh");
  pass("2a", "merge #82, #84 (application unchanged): deploys, healthy, engine evaluates the new bar");
  r = await autoDeploy("candidate", db, led039);
  assert.equal(r.by, "deploy guard"); assert.deepEqual(r.problems.sort(), ["deploy_before_migration", "deploy_with_ledger_drift"]);
  r = await autoDeploy("candidate", db, led039, { ignoreGuard: true, waitMs: 5000 });
  assert.equal(r.by, "health check"); assert.equal(r.status, 503); assert.equal(await live.health(), 200); assert.equal(live.app, "old");
  pass("2b", `NEGATIVE CONTROL merge #80 at 039: refused by the deploy guard; with the guard bypassed the new instance answers 503 (${r.why}), the deploy is cancelled and the old instance keeps serving 200`);
  r = await autoDeploy("bridge", db, led039); assert.ok(r.deployed);
  assert.equal(engine("bridge", db), "fresh");
  pass("2c", "merge bridge: deploys at 039 with drift, healthy, engine evaluates the new bar");
  const rows = () => psql(db, "-c", "SELECT string_agg(t || '=' || n, ',' ORDER BY t) FROM (SELECT schemaname || '.' || tablename t, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) c FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint n FROM pg_tables WHERE schemaname IN ('vie','vie_app','vie_pub') AND tablename NOT IN ('schema_migrations')) s");

  // ---- 3. staged runner refuses to start early
  let m = admin(DIR.bridge, db, ["migrate", "--to", v("044"), "--lock-timeout-ms", "5000"]);
  assert.notEqual(m.code, 0); assert.match(m.text, /checksum/iu); assert.equal(level(db), v("039"));
  pass("3", "NEGATIVE CONTROL migrate before C1: the runner refuses the drifted ledger; nothing applied");

  // ---- 4. A0′ (real one-off backup with restore verification), then the old application on the restored copy
  const key = randomBytes(32).toString("base64"), out = path.join(WORK, "backup");
  execFileSync("mkdir", ["-p", out]);
  const b = spawnSync(process.execPath, ["scripts/ops/full-backup-oneoff.mjs"], { cwd: BACKUP, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, SPATIUM_ENVIRONMENT: "rehearsal", SPATIUM_SOURCE_DATABASE_URL: db, SPATIUM_RESTORE_ADMIN_URL: urlFor(rst), SPATIUM_PG_BIN_DIR: PGBIN, SPATIUM_OUT_DIR: out, SPATIUM_BACKUP_KEY_PRODUCTION: key } });
  assert.match(b.stdout, /^result: passed/mu, b.stdout.slice(-800) + b.stderr.slice(-800));
  const restored = psql(urlFor(rst), "-c", "SELECT datname FROM pg_database WHERE datname LIKE 'spatium_restore_%' AND datname NOT LIKE '%\\_cron'");
  const rdb = urlFor(rst, restored);
  roles(rdb);
  const onCopy = await start("old", rdb); assert.equal(onCopy.status, 200); assert.ok(onCopy.database); await onCopy.stop();
  assert.equal(engine("old", rdb), "fresh");
  pass("4", `A0′: ${b.stdout.match(/result: (passed \([^)]*\))/u)?.[1] ?? "passed"}, encrypted, restored into a separate server; the old application and engine run on the restored copy`);

  // ---- 5. C1
  psql(db, "-f", c1);
  assert.equal(admin(DIR.bridge, db, ["schema-status", "--allow-pending", "true"]).json.status, "ok");
  assert.equal(live.app, "bridge"); assert.equal(await live.health(), 200);
  pass("5", "C1: drift gone, 040–051 pending; the live bridge stays healthy");

  // ---- 6. the three stages, with every application and engine checked after each
  const plan = () => admin(DIR.bridge, db, ["migrate", "--plan", "true"]).json.plan.map(x => x.version ?? x);
  assert.match(stageProblems(v("051"), plan())[0], /earlier stage/u);
  pass("6a", "NEGATIVE CONTROL stage 051 straight after C1: refused by the migrate guard");
  const pending = (n, p) => p.filter(x => x <= v(n));
  const before = rows();
  const matrix = [];
  const probe = async (n, url, apps = ["old", "bridge", "candidate"]) => {
    for (const app of apps) {
      const i = await start(app, url, app === "candidate" && n !== "051" ? 2500 : 15_000);
      const e = engine(app, url);
      // A second instance must not take the scheduler lock from the live one.
      matrix.push({ level: n, app, health: i.status, database: i.database, engine: e, besideLive: live !== null });
      await i.stop();
    }
  };
  for (const stage of ["044", "046", "051"]) {
    assert.deepEqual(stageProblems(v(stage), pending(stage, plan())), []);
    if (stage === "046") {
      // A failure in the middle of a stage: a reader holds market_candles, so a DDL statement times out.
      const from = level(db);
      const hold = spawn(`${PGBIN}/psql`, [db, "-X", "-q", "-c", "BEGIN; LOCK TABLE vie.market_candles IN ACCESS SHARE MODE; SELECT pg_sleep(60);"], { stdio: "ignore" });
      for (let i = 0; i < 50 && psql(db, "-c", "SELECT count(*) FROM pg_locks WHERE relation = 'vie.market_candles'::regclass AND mode = 'AccessShareLock' AND granted") === "0"; i++) await sleep(100);
      m = admin(DIR.bridge, db, ["migrate", "--to", v("046"), "--lock-timeout-ms", "1000"]);
      psql(db, "-c", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%LOCK TABLE vie.market_candles IN ACCESS SHARE%' AND pid <> pg_backend_pid()");
      hold.kill();
      assert.notEqual(m.code, 0); assert.match(m.text, /lock timeout/iu);
      const stopped = level(db); assert.ok(stopped < v("046") && stopped >= from);
      assert.equal(await live.health(), 200); assert.equal(engine("bridge", db), "fresh");
      pass("6b", `failure during a stage: lock timeout, transaction rolled back, ledger at ${stopped.slice(0, 3)}; the live bridge stays healthy and fresh; the same stage is run again`);
    }
    m = admin(DIR.bridge, db, ["migrate", "--to", v(stage), "--lock-timeout-ms", "5000"]);
    assert.equal(m.code, 0, m.text); assert.equal(level(db), v(stage));
    assert.equal(await live.health(), 200); assert.equal(live.app, "bridge");
    await probe(stage, db);
    if (stage !== "051") {
      const c = await autoDeploy("candidate", db, record(stage)); assert.equal(c.by, "deploy guard");
      // A wrong record gets past the guard: the application's own gate still stops the deploy.
      const w = await autoDeploy("candidate", db, record("051"), { waitMs: 3000 });
      assert.equal(w.by, "health check"); assert.equal(w.status, 503); assert.deepEqual(w.problems, []); assert.equal(await live.health(), 200); assert.equal(live.app, "bridge");
      pass("6c@" + stage, "NEGATIVE CONTROL merge #80 early: refused by the guard; with a falsified ledger record it answers 503 and the bridge keeps serving");
    }
  }
  const counts = s => Object.fromEntries(s.split(",").map(x => x.split("=")));
  const [a0, a1] = [counts(before), counts(rows())];
  const lost = Object.keys(a0).filter(t => a1[t] === undefined || Number(a1[t]) < Number(a0[t]));
  assert.deepEqual(lost, [], "a migration removed rows");
  pass("6d", `044, 046, 051 applied one stage at a time; no table lost a row (${Object.keys(a0).length} tables compared)`);

  // ---- 7. the release, and rollback by revert
  r = await autoDeploy("old", db, record("051")); assert.equal(r.by, "deploy guard");
  assert.deepEqual(r.problems.sort(), ["reader_predates_046", "tree_missing_applied_migration"]);
  pass("7a", "NEGATIVE CONTROL reverting main to the old application at 051: refused by the guard's rules (evaluated outside that tree: such a revert also removes the guard job from CI)");
  r = await autoDeploy("candidate", db, record("051")); assert.ok(r.deployed); assert.equal(live.app, "candidate");
  assert.equal(engine("candidate", db), "fresh");
  pass("7b", "merge #80 with 051 applied and recorded: guard passes, schema gate ready, healthy, engine fresh");
  r = await autoDeploy("bridge", db, record("051")); assert.ok(r.deployed); assert.equal(live.app, "bridge"); assert.equal(engine("bridge", db), "fresh");
  pass("7c", "rollback: reverting #80 returns main to the bridge, which auto-deploys and runs on 051");
  r = await autoDeploy("candidate", db, record("051")); assert.ok(r.deployed);

  // ---- 8. destructive controls still refuse without backup evidence
  assert.throws(() => psql(db, "-c", "SELECT vie.set_retention_policy('scan_mirror_5m', true, 'rehearsal', 'no evidence given')"));
  assert.equal(JSON.parse(psql(db, "-c", "SELECT vie.scan_prune()")).mirrorCandles, 0);
  pass("8", "retention cannot be enabled without backup evidence; until then scan_prune deletes no mirror rows");

  // ---- 9. recovery after 046, on a copy: down to 045, backfill, old application
  await live.stop(); live = null;
  psql(urlFor(src, "template1"), "-c", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'postgres' AND pid <> pg_backend_pid() AND backend_type = 'client backend'");
  psql(urlFor(src, "template1"), "-c", "ALTER SYSTEM SET cron.launch_active_jobs = off");
  psql(urlFor(rst), "-c", "CREATE DATABASE after046");
  const cdb = urlFor(rst, "after046");
  const dump = path.join(WORK, "after.dump");
  execFileSync(`${PGBIN}/pg_dump`, [db, "-Fc", "-f", dump, "-n", "vie", "-n", "vie_app", "-n", "vie_pub", "-n", "public"]);
  spawnSync(`${PGBIN}/pg_restore`, ["-d", cdb, "--no-owner", dump], { stdio: "ignore" });
  assert.equal(level(cdb), v("051"));
  assert.equal(engine("old", cdb), "stale");
  for (const x of files.filter(f => f >= v("046")).reverse()) {
    // 051's down removes its own ledger view; each file runs in one transaction, as the runner does for up files.
    psql(cdb, "-1", "-f", path.join(DIR.bridge, "db/migrations", x + ".down.sql"));
    psql(cdb, "-c", `DELETE FROM vie.schema_migrations WHERE version = '${x}'`);
  }
  assert.equal(level(cdb), v("045"));
  psql(cdb, "-f", path.join(DIR.bridge, "scripts/ops/sql/backfill-baseline-mirror-after-046-rollback.sql"));
  const gap = psql(cdb, "-c", `SELECT count(*) FROM vie.scan_bars b WHERE b.market_id = ${market} AND NOT EXISTS (SELECT 1 FROM vie.market_candles c WHERE c.series_id = '${series}' AND c.open_time = b.open_time)`);
  assert.equal(gap, "0");
  await probe("045 after 051→046 down", cdb, ["old", "bridge"]);
  pass("9", "undoing 046 (051→046 down files, then the backfill): no bar missing from the mirror; the old application and engine are fresh again");

  // ---- 10. every single level, not only the stages, on throwaway copies of the 039 state
  const each = files.filter(f => f >= v("039")).map(f => f.slice(0, 3));
  for (const n of each) {
    const name = "lvl_" + n;
    psql(urlFor(rst), "-c", `CREATE DATABASE ${name} TEMPLATE ${n === "039" ? restored : "lvl_" + each[each.indexOf(n) - 1]}`);
    const u = urlFor(rst, name);
    // C1 checks Supabase's own apply log, which a logical backup does not contain: rebuild it on the copy first.
    if (n === "039") { psql(u, "-f", path.join(WORK, "drift.sql")); psql(u, "-f", c1); } else assert.equal(admin(DIR.bridge, u, ["migrate", "--to", v(n)]).code, 0);
  }
  const from = matrix.length;
  for (const n of each) await probe(n, urlFor(rst, "lvl_" + n));
  const all = matrix.slice(from);
  for (const x of [...matrix]) {
    const want = x.app === "candidate" ? (x.level === "051" ? 200 : 503) : 200;
    assert.equal(x.health, want, JSON.stringify(x));
    if (want === 200) assert.equal(x.database, !x.besideLive, JSON.stringify(x));
    const stale = x.app === "old" && /^\d{3}$/u.test(x.level) && x.level >= "046";
    assert.equal(x.engine, stale ? "stale" : "fresh", JSON.stringify(x));
  }
  pass("10", `${all.length} application × schema combinations at every level 039–051 behave as documented`);
  say("");
  say("| Level | Old 8801c02 (health / engine) | Bridge | Candidate |");
  say("| --- | --- | --- | --- |");
  for (const n of each) say(`| ${n} | ${["old", "bridge", "candidate"].map(a => { const x = all.find(y => y.level === n && y.app === a); return `${x.health} / ${x.engine}`; }).join(" | ")} |`);
  say("");
  say(`REHEARSAL PASSED in ${Math.round((Date.now() - began) / 1000)} s`);
}

let code = 0;
try { await main(); } catch (e) { say("FAIL " + (e.stack ?? e).toString().slice(0, 1500)); code = 1; } finally {
  for (const c of running) c.kill("SIGKILL");
  for (const c of containers) spawnSync("docker", ["rm", "-f", c], { stdio: "ignore" });
  rmSync(WORK, { recursive: true, force: true });
  if (arg("out")) writeFileSync(arg("out"), lines.join("\n") + "\n");
}
process.exit(code);
