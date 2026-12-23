#!/usr/bin/env node
// One-off FULL production backup with an isolated PostgreSQL 17 restore verification.
//
// Read-only on the source by construction:
//   - every source session sets default_transaction_read_only = on, and all reads run inside one
//     REPEATABLE READ, READ ONLY transaction whose exported snapshot pg_dump shares;
//   - nothing is inserted, updated or deleted in the source (unlike backup:run, which records jobs
//     and manifests in vie.backup_*), and the script proves it by comparing write evidence before/after;
//   - no migration, cleanup, VACUUM or configuration statement exists in this file.
//
// Coverage: every row of every table in vie, vie_app and vie_pub (including vie.scan_bars and
// vie.scan_requests), their full schema and ACLs, the pg_cron job definitions (cron.job), and a database
// configuration snapshot (server version, extensions, roles and memberships without passwords, role
// settings, publications, RLS flags, the migration ledger with recorded checksums and the repository's
// checksums for comparison). Platform schemas (auth, storage, realtime, vault, ...) are not dumped.
//
// Everything leaving the runner is AES-256-GCM encrypted with the owner's key before upload (the
// repository is public: logs and artifacts are readable by others, so only hashes, sizes and pass/fail
// lines are printed, and the manifest and restore report travel encrypted too).
//
// Usage (see .github/workflows/spatium-full-backup.yml):
//   node scripts/ops/full-backup-oneoff.mjs
// Environment:
//   SPATIUM_SOURCE_DATABASE_URL     source (production: Supabase session pooler URL, no sslmode)
//   SPATIUM_SOURCE_SSL_ROOT_CERT    CA file for verify-full TLS (production), unset for local tests
//   SPATIUM_EXPECTED_PROJECT_REF    Supabase project ref the URL must name (production)
//   SPATIUM_ENVIRONMENT             production | development
//   SPATIUM_BACKUP_KEY_PRODUCTION   base64 32-byte key (never printed)
//   SPATIUM_RESTORE_ADMIN_URL       isolated PostgreSQL 17 (must be localhost)
//   SPATIUM_PG_BIN_DIR              PostgreSQL 17 client tools
//   SPATIUM_OUT_DIR                 upload directory: receives only encrypted files and SHA256SUMS
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync, openSync, readSync, closeSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { promises as dns } from "node:dns";
import { publicToolError, redactPublic } from "./lib/public-error.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { encryptFile, decryptFile, ARTIFACT_MAGIC } from "../../apps/worker/dist/backup/crypto.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCHEMAS = ["vie", "vie_app", "vie_pub"];
const KEY_REFERENCE = "production";
const env = process.env;
const log = (...a) => console.log(...a);
const fail = message => { console.error("::error::" + message); process.exit(1); };

function need(name) { const v = env[name]; if (v === undefined || v === "") fail("Missing " + name); return v; }
const sha256File = file => new Promise((resolve, reject) => {
  const h = createHash("sha256"); createReadStream(file).on("data", d => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
});
const sha256Text = t => createHash("sha256").update(t).digest("hex");

// ---------------------------------------------------------------------------------------------- target
const environment = env.SPATIUM_ENVIRONMENT ?? "development";
const sourceUrl = need("SPATIUM_SOURCE_DATABASE_URL");
const restoreUrl = need("SPATIUM_RESTORE_ADMIN_URL");
const binDir = need("SPATIUM_PG_BIN_DIR").replace(/\/$/u, "");
const outDir = need("SPATIUM_OUT_DIR");
const keyRaw = need("SPATIUM_BACKUP_KEY_PRODUCTION");
const key = Buffer.from(keyRaw, "base64");
if (key.length !== 32) fail("SPATIUM_BACKUP_KEY_PRODUCTION must be 32 bytes, base64");
const keys = { name: "environment-secret", key: ref => { if (ref !== KEY_REFERENCE) throw new Error("unknown key reference"); return key; } };

const src = new URL(sourceUrl);
if (/sslmode=/u.test(src.search)) fail("Remove sslmode from the source URL; TLS mode is set by this script");
const projectRef = (() => {
  const host = src.hostname.toLowerCase(); const user = decodeURIComponent(src.username);
  const direct = /^db\.([a-z0-9]{20})\.supabase\.co$/u.exec(host);
  if (direct) return direct[1];
  const pooled = /^[a-z0-9_]+\.([a-z0-9]{20})$/u.exec(user);
  if (pooled && /\.pooler\.supabase\.com$/u.test(host)) return pooled[1];
  return null;
})();
if (environment === "production") {
  const expected = need("SPATIUM_EXPECTED_PROJECT_REF");
  if (projectRef !== expected) fail("Source URL does not target Supabase project " + expected + " (refusing)");
  // The exported snapshot is shared with pg_dump, which needs one server session per connection: the shared
  // session pooler (<region>.pooler.supabase.com:5432) or a direct connection (db.<ref>.supabase.co:5432).
  // Port 6543 on either host is a transaction-mode pooler (Supavisor, or the dedicated PgBouncer on db.<ref>),
  // which cannot share a snapshot. Only port 5432 is accepted.
  const pooled = /\.pooler\.supabase\.com$/u.test(src.hostname.toLowerCase());
  if ((src.port || "5432") !== "5432") fail("Use port 5432 (Supabase session pooler or direct connection); port " + src.port + " is a transaction-mode pooler that cannot share a snapshot");
  log("target: Supabase project ref verified (" + expected + "), " + (pooled ? "session pooler" : "direct connection"));
} else {
  log("target: non-production run (project ref " + (projectRef ?? "n/a") + ")");
}
const rst = new URL(restoreUrl);
if (!["127.0.0.1", "localhost", "::1"].includes(rst.hostname)) fail("Restore server must be a local isolated PostgreSQL (localhost), not " + rst.hostname);
if (rst.hostname === src.hostname && rst.port === src.port && environment === "production") fail("Restore server equals source");

const sslRoot = env.SPATIUM_SOURCE_SSL_ROOT_CERT;
const sourceSsl = sslRoot ? { ca: readFileSync(sslRoot, "utf8"), rejectUnauthorized: true } : false;
if (environment === "production" && !sslRoot) fail("Production requires SPATIUM_SOURCE_SSL_ROOT_CERT (verify-full)");
const pgEnvFor = (u, ssl) => ({
  PGHOST: u.hostname, PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password),
  PGDATABASE: decodeURIComponent(u.pathname.slice(1)) || "postgres",
  ...(ssl ? { PGSSLMODE: "verify-full", PGSSLROOTCERT: sslRoot } : { PGSSLMODE: "disable" })
});
function tool(name, args, pgenv, { stdout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binDir + "/" + name, args, { env: { ...process.env, ...pgenv }, stdio: ["ignore", stdout ? "pipe" : "pipe", "pipe"] });
    let err = ""; let out = "";
    let sink = null;
    if (stdout) { sink = openSync(stdout, "w", 0o600); }
    child.stdout.on("data", d => { if (sink !== null) { require_write(sink, d); } else out += d; });
    child.stderr.on("data", d => { err += d; });
    child.on("error", reject);
    child.on("close", code => {
      if (sink !== null) closeSync(sink);
      code === 0 ? resolve(out) : reject(new Error(publicToolError(name, code, err, [decodeURIComponent(src.password)])));
    });
  });
}
function require_write(fd, buf) { let off = 0; while (off < buf.length) off += writeSync(fd, buf, off); }

async function sourceClient() {
  const c = new pg.Client({ connectionString: sourceUrl, ssl: sourceSsl, application_name: "spatium-full-backup-oneoff" });
  await c.connect();
  await c.query("SET default_transaction_read_only = on");
  await c.query("SET statement_timeout = 0");
  return c;
}

// ------------------------------------------------------------------------------------- fingerprints
// Order-independent, constant-memory table fingerprint: row count plus two 60-bit sums over the row's
// md5. No ORDER BY, so no sort spills to disk on a source with little free disk.
const fingerprintSql = (s, t) =>
  `SELECT count(*)::text AS n, coalesce(sum(('x'||substr(m,1,15))::bit(60)::bigint),0)::text AS a,
          coalesce(sum(('x'||substr(m,16,15))::bit(60)::bigint),0)::text AS b
     FROM (SELECT md5(x::text) AS m FROM ONLY "${s}"."${t}" x) q`;

async function catalog(c) {
  const q = async (sql, p = [SCHEMAS]) => (await c.query(sql, p)).rows;
  const tables = await q("SELECT schemaname AS s, tablename AS t FROM pg_tables WHERE schemaname = ANY($1) ORDER BY 1, 2");
  const fp = {};
  for (const { s, t } of tables) { const r = (await c.query(fingerprintSql(s, t))).rows[0]; fp[s + "." + t] = { rows: Number(r.n), fingerprint: r.a + ":" + r.b }; }
  const list = async sql => (await q(sql)).map(r => r.x);
  return {
    tables: fp,
    views: await list("SELECT schemaname||'.'||viewname AS x FROM pg_views WHERE schemaname = ANY($1) ORDER BY 1"),
    matviews: await list("SELECT schemaname||'.'||matviewname AS x FROM pg_matviews WHERE schemaname = ANY($1) ORDER BY 1"),
    functions: await list("SELECT n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')' AS x FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname = ANY($1) ORDER BY 1"),
    triggers: await list("SELECT n.nspname||'.'||c.relname||':'||t.tgname||':'||t.tgenabled::text AS x FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND n.nspname = ANY($1) ORDER BY 1"),
    constraints: await list("SELECT n.nspname||'.'||cl.relname||':'||k.conname||':'||k.contype::text AS x FROM pg_constraint k JOIN pg_namespace n ON n.oid=k.connamespace LEFT JOIN pg_class cl ON cl.oid=k.conrelid WHERE n.nspname = ANY($1) ORDER BY 1"),
    indexes: await list("SELECT schemaname||'.'||indexname AS x FROM pg_indexes WHERE schemaname = ANY($1) ORDER BY 1"),
    policies: await list("SELECT schemaname||'.'||tablename||':'||policyname||':'||cmd||':'||array_to_string(roles,',') AS x FROM pg_policies WHERE schemaname = ANY($1) ORDER BY 1"),
    rls: await list("SELECT n.nspname||'.'||c.relname||':'||c.relrowsecurity||':'||c.relforcerowsecurity AS x FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname = ANY($1) ORDER BY 1"),
    sequences: await list("SELECT schemaname||'.'||sequencename||':'||coalesce(last_value::text,'null') AS x FROM pg_sequences WHERE schemaname = ANY($1) ORDER BY 1"),
    migrations: (await c.query("SELECT version, checksum FROM vie.schema_migrations ORDER BY version")).rows
  };
}

// Rows that a backup tool would write; compared before and after to prove the source was not written.
async function writeEvidence(c) {
  const r = (await c.query(`SELECT (SELECT count(*) FROM vie.backup_jobs)::text AS jobs, (SELECT count(*) FROM vie.backup_manifests)::text AS manifests,
    (SELECT count(*) FROM vie.restore_tests)::text AS restores, (SELECT count(*) FROM vie.schema_migrations)::text AS migrations,
    (SELECT coalesce(max(updated_at)::text,'') FROM vie.backup_jobs) AS jobs_updated`)).rows[0];
  return r;
}

// GitHub-hosted runners have no IPv6 route. Supabase's direct host (db.<ref>.supabase.co) has only an IPv6 address
// unless the paid IPv4 add-on is enabled, so a direct URL would fail there with a bare ENETUNREACH. Check before any
// connection and say what to use instead.
if (environment === "production") {
  const v4 = await dns.resolve4(src.hostname).catch(() => []);
  if (v4.length === 0) fail("Source host has no IPv4 address, and GitHub-hosted runners are IPv4-only. Use the Supabase session pooler URL (<region>.pooler.supabase.com:5432, user postgres.<project ref>)");
  log("target: source host has an IPv4 address");
}

const work = mkdtempSync(path.join(tmpdir(), "spatium-oneoff-"));
mkdirSync(outDir, { recursive: true });
for (const f of readdirSync(outDir)) fail("SPATIUM_OUT_DIR must be empty (found " + f + ")");
const createdAt = new Date().toISOString();
const backupId = "full-" + createdAt.replace(/[-:]/gu, "").replace(/\..*$/u, "").toLowerCase() + "-" + randomBytes(4).toString("hex");
const results = {}; // check name -> {ok, detail}
const check = (name, ok, detail) => { results[name] = { ok: Boolean(ok), detail }; log((ok ? "PASS " : "FAIL ") + name); };

try {
  // ------------------------------------------------------------------------------------------ backup
  const c = await sourceClient();
  let source, config, cronCols, cronJobs, evidenceBefore;
  const files = {};
  try {
    evidenceBefore = await writeEvidence(c);
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    const snapshot = (await c.query("SELECT pg_export_snapshot() AS s")).rows[0].s;
    const ver = (await c.query("SELECT current_setting('server_version_num') AS v, current_database() AS db")).rows[0];
    const dumpVer = (await tool("pg_dump", ["--version"], {})).trim();
    if (Number(/(\d+)/u.exec(dumpVer.replace(/^\D+/u, ""))?.[1]) < Math.floor(Number(ver.v) / 10000)) throw new Error("pg_dump older than server");
    // Schema + data dump of the three schemas, no table excluded, shared snapshot.
    files.dump = path.join(work, "db.pgcustom");
    await tool("pg_dump", ["--format=custom", "--snapshot=" + snapshot, ...SCHEMAS.map(s => "--schema=" + s), "--no-password"], pgEnvFor(src, sourceSsl), { stdout: files.dump });
    const hasCron = (await c.query("SELECT to_regclass('cron.job') IS NOT NULL AS ok")).rows[0].ok;
    if (hasCron) {
      cronCols = (await c.query("SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a WHERE a.attrelid = 'cron.job'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum")).rows;
      cronJobs = (await c.query("SELECT coalesce(jobname,'') AS jobname, schedule, active, encode(sha256(convert_to(command,'UTF8')),'hex') AS command_sha256 FROM cron.job ORDER BY 1, 2")).rows;
      files.cron = path.join(work, "cron.pgcustom");
      await tool("pg_dump", ["--format=custom", "--snapshot=" + snapshot, "--data-only", "--table=cron.job", "--no-password"], pgEnvFor(src, sourceSsl), { stdout: files.cron });
    } else if (environment === "production") throw new Error("cron.job not found on the production source");
    source = await catalog(c);
    config = {
      server: { versionNum: ver.v, database: ver.db, projectRef },
      extensions: (await c.query("SELECT e.extname AS name, e.extversion AS version, n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace ORDER BY 1")).rows,
      migrationLedger: (await c.query("SELECT version, checksum, applied_at FROM vie.schema_migrations ORDER BY version")).rows,
      roles: (await c.query(`SELECT r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb, r.rolcanlogin, r.rolreplication, r.rolbypassrls, r.rolconnlimit
                               FROM pg_roles r WHERE r.rolname !~ '^pg_' ORDER BY 1`)).rows,
      memberships: (await c.query("SELECT g.rolname AS role, m.rolname AS member, am.admin_option FROM pg_auth_members am JOIN pg_roles g ON g.oid=am.roleid JOIN pg_roles m ON m.oid=am.member WHERE g.rolname !~ '^pg_' ORDER BY 1,2")).rows,
      roleSettings: (await c.query(`SELECT coalesce(r.rolname,'(all)') AS role, coalesce(d.datname,'(all)') AS database,
                                      ARRAY(SELECT x FROM unnest(s.setconfig) x WHERE x !~* '(password|secret|key|token)') AS settings
                                 FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid=s.setrole LEFT JOIN pg_database d ON d.oid=s.setdatabase ORDER BY 1,2`)).rows,
      settings: (await c.query(`SELECT name, setting, unit, source FROM pg_settings WHERE source NOT IN ('default','client','session') AND name !~* '(password|secret|key|token|ssl_)' ORDER BY 1`)).rows,
      publications: (await c.query("SELECT p.pubname, p.puballtables, coalesce(array_agg(t.schemaname||'.'||t.tablename ORDER BY 1) FILTER (WHERE t.tablename IS NOT NULL), '{}') AS tables FROM pg_publication p LEFT JOIN pg_publication_tables t ON t.pubname=p.pubname GROUP BY 1,2 ORDER BY 1")).rows,
      cronJobs: cronJobs ?? null
    };
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  }
  // Repository checksums, for the reconciliation record only (the backup preserves the recorded values).
  const repoSums = Object.fromEntries(readdirSync(path.join(ROOT, "db/migrations")).filter(f => f.endsWith(".up.sql"))
    .map(f => [f.replace(/\.up\.sql$/u, ""), sha256Text(readFileSync(path.join(ROOT, "db/migrations", f), "utf8"))]));
  config.checksumDrift = source.migrations.filter(m => repoSums[m.version] !== undefined && m.checksum !== null && repoSums[m.version] !== m.checksum)
    .map(m => ({ version: m.version, recorded: m.checksum, repository: repoSums[m.version] }));
  const evidenceAfter = await writeEvidence(c);
  await c.end();
  check("source_not_written", JSON.stringify(evidenceBefore) === JSON.stringify(evidenceAfter), "vie.backup_jobs, backup_manifests, restore_tests, schema_migrations unchanged");
  const scan = ["vie.scan_bars", "vie.scan_requests"].every(t => source.tables[t] !== undefined);
  check("coverage_complete", scan && Object.keys(source.tables).length > 0, Object.keys(source.tables).length + " tables, none excluded (incl. vie.scan_bars, vie.scan_requests)");
  if (environment === "production") check("cron_definitions_captured", (cronJobs ?? []).length > 0, String((cronJobs ?? []).length) + " cron.job rows");
  log("tables: " + Object.keys(source.tables).length + "; cron jobs: " + String((cronJobs ?? []).length) + "; migration ledger rows: " + source.migrations.length + "; checksum drift entries: " + config.checksumDrift.length);

  // ------------------------------------------------------------------------------------ encrypt
  files.config = path.join(work, "config.json");
  writeFileSync(files.config, JSON.stringify(config, null, 1), { mode: 0o600 });
  const artifacts = {};
  for (const [kind, plain] of Object.entries(files)) {
    const name = backupId + "." + kind + ".spatium-backup";
    const out = path.join(outDir, name);
    await encryptFile(plain, out, key, { backupId, keyReference: KEY_REFERENCE, createdAt });
    artifacts[kind] = { name, bytes: statSync(out).size, sha256: await sha256File(out), plaintextSha256: await sha256File(plain), plaintextBytes: statSync(plain).size };
  }
  // Plaintext never stays next to the upload directory.
  for (const plain of Object.values(files)) rmSync(plain, { force: true });

  // ----------------------------------------------------------------------- isolated restore verification
  for (const [kind, a] of Object.entries(artifacts)) {
    const out = path.join(outDir, a.name);
    check("artifact_checksum:" + kind, (await sha256File(out)) === a.sha256, a.sha256);
    const plain = path.join(work, kind + ".restored");
    await decryptFile(out, plain, keys);
    check("decrypt_and_plaintext_hash:" + kind, (await sha256File(plain)) === a.plaintextSha256, "authenticated decryption; plaintext sha256 matches");
  }
  const admin = new pg.Client({ connectionString: restoreUrl, ssl: false });
  await admin.connect();
  const targetSysid = (await admin.query("SELECT system_identifier::text AS id FROM pg_control_system()")).rows[0].id;
  check("restore_isolation", true, "local server " + rst.hostname + ":" + (rst.port || "5432") + " (system identifier " + targetSysid.slice(0, 6) + "…)");
  const target = "spatium_restore_" + backupId.replace(/[^a-z0-9]/gu, "_").slice(0, 40);
  await admin.query(`CREATE DATABASE "${target}"`);
  // Roles referenced by GRANT/REVOKE/policies/default privileges, created NOLOGIN without passwords.
  const ddl = await tool("pg_restore", ["--schema-only", "--file=-", path.join(work, "dump.restored")], {});
  const roles = new Set();
  for (const line of ddl.split("\n")) {
    let m;
    if ((m = /^(?:GRANT|REVOKE) .* (?:TO|FROM) (.+?)(?: WITH GRANT OPTION| GRANTED BY .*)?;$/u.exec(line))) m[1].split(",").forEach(r => roles.add(r.trim()));
    if ((m = /FOR ROLE ([^ ]+)/u.exec(line))) roles.add(m[1]);
    if (/^CREATE POLICY /u.test(line) && (m = / TO (.+?)(?: USING| WITH CHECK|;|$)/u.exec(line))) m[1].split(",").forEach(r => roles.add(r.trim()));
  }
  const roleNames = [...roles].map(r => r.replace(/^"|"$/gu, "")).filter(r => r !== "" && r.toUpperCase() !== "PUBLIC" && /^[A-Za-z_][A-Za-z0-9_$.-]{0,62}$/u.test(r));
  for (const r of roleNames) {
    const exists = (await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [r])).rowCount > 0;
    if (!exists) await admin.query(`CREATE ROLE "${r.replace(/"/gu, '""')}" NOLOGIN`);
  }
  await admin.end();
  const restoreEnv = pgEnvFor(new URL(restoreUrl), false);
  await tool("pg_restore", ["--no-owner", "--exit-on-error", "--single-transaction", "--dbname=" + target, path.join(work, "dump.restored")], restoreEnv);
  check("pg_restore", true, "--single-transaction --exit-on-error completed; " + roleNames.length + " referenced roles created NOLOGIN");
  const restoredUrl = new URL(restoreUrl); restoredUrl.pathname = "/" + target;
  const r = new pg.Client({ connectionString: restoredUrl.toString(), ssl: false });
  await r.connect();
  const restored = await catalog(r);
  const tableDiffs = [];
  for (const [t, v] of Object.entries(source.tables)) {
    const got = restored.tables[t];
    if (got === undefined) tableDiffs.push(t + ": missing");
    else if (got.rows !== v.rows || got.fingerprint !== v.fingerprint) tableDiffs.push(t + ": rows/fingerprint differ");
  }
  for (const t of Object.keys(restored.tables)) if (source.tables[t] === undefined) tableDiffs.push(t + ": unexpected");
  check("table_data_identical", tableDiffs.length === 0, Object.keys(source.tables).length + " tables compared by row count and fingerprint" + (tableDiffs.length ? "; " + tableDiffs.slice(0, 10).join("; ") : ""));
  check("scan_bars_and_scan_requests_identical", ["vie.scan_bars", "vie.scan_requests"].every(t => restored.tables[t] && restored.tables[t].fingerprint === source.tables[t].fingerprint && restored.tables[t].rows === source.tables[t].rows), "row counts and fingerprints match");
  for (const k of ["views", "matviews", "functions", "triggers", "constraints", "indexes", "policies", "rls", "sequences"]) {
    check("schema_" + k, JSON.stringify(restored[k]) === JSON.stringify(source[k]), restored[k].length + " " + k);
  }
  check("migration_ledger_preserved", JSON.stringify(restored.migrations) === JSON.stringify(source.migrations), restored.migrations.length + " rows, recorded checksums preserved verbatim");
  // Read paths: every view executes on the restored copy.
  const viewErrors = [];
  for (const v of restored.views) { try { await r.query(`SELECT count(*) FROM ${v.split(".").map(p => '"' + p + '"').join(".")}`); } catch (e) { viewErrors.push(v + ": " + String(e.message).slice(0, 80)); } }
  check("read_paths_views_execute", viewErrors.length === 0, restored.views.length + " views queried" + (viewErrors.length ? "; " + viewErrors.slice(0, 5).join("; ") : ""));
  // Append-only guards still fire after restore (tested on the restored copy only, rolled back).
  const guards = [];
  for (const t of ["vie.market_candles", "vie.volume_baseline_observations", "vie.signal_events"]) {
    const has = (await r.query("SELECT to_regclass($1) IS NOT NULL AS ok", [t])).rows[0].ok;
    if (!has) continue;
    // Look for a row first: a refused DELETE aborts the transaction, so nothing can be queried after it.
    if ((await r.query(`SELECT 1 FROM ${t} LIMIT 1`)).rows.length === 0) { guards.push({ t, state: "empty, not testable" }); continue; }
    let refused = false;
    await r.query("BEGIN");
    try { await r.query(`DELETE FROM ${t} WHERE ctid = (SELECT ctid FROM ${t} LIMIT 1)`); } catch { refused = true; }
    await r.query("ROLLBACK");
    guards.push({ t, state: refused ? "refused" : "ALLOWED" });
  }
  check("append_only_guards_enforced", guards.every(g => g.state !== "ALLOWED"), guards.map(g => g.t + " " + g.state).join(", "));
  await r.end();
  // cron.job definitions restore into a scratch table with the source column layout.
  if (artifacts.cron) {
    const a2 = new pg.Client({ connectionString: restoreUrl, ssl: false }); await a2.connect();
    const scratch = target + "_cron"; await a2.query(`CREATE DATABASE "${scratch}"`); await a2.end();
    const su = new URL(restoreUrl); su.pathname = "/" + scratch;
    const sc = new pg.Client({ connectionString: su.toString(), ssl: false }); await sc.connect();
    await sc.query("CREATE SCHEMA cron");
    await sc.query(`CREATE TABLE cron.job (${cronCols.map(col => `"${col.name.replace(/"/gu, '""')}" ${col.type.replace(/[^a-z0-9 ()_,]/giu, "")}`).join(", ")})`);
    // The data-only dump also restores the job id sequence position; create the sequences it names.
    const cronSql = await tool("pg_restore", ["--data-only", "--file=-", path.join(work, "cron.restored")], {});
    for (const m of cronSql.matchAll(/setval\('([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)'/gu)) await sc.query(`CREATE SEQUENCE IF NOT EXISTS "${m[1]}"."${m[2]}"`);
    await sc.end();
    await tool("pg_restore", ["--data-only", "--exit-on-error", "--dbname=" + scratch, path.join(work, "cron.restored")], restoreEnv);
    const sc2 = new pg.Client({ connectionString: su.toString(), ssl: false }); await sc2.connect();
    const got = (await sc2.query("SELECT coalesce(jobname,'') AS jobname, schedule, active, encode(sha256(convert_to(command,'UTF8')),'hex') AS command_sha256 FROM cron.job ORDER BY 1, 2")).rows;
    await sc2.end();
    check("cron_definitions_restored", JSON.stringify(got) === JSON.stringify(cronJobs), got.length + " job definitions (name, schedule, active, command hash) match the source");
  }
  check("config_snapshot_readable", (() => { const j = JSON.parse(readFileSync(path.join(work, "config.restored"), "utf8")); return Array.isArray(j.migrationLedger) && j.migrationLedger.length === source.migrations.length; })(), "configuration snapshot decrypts and parses");

  // ---------------------------------------------------------------------------- report (encrypted)
  const passed = Object.values(results).every(x => x.ok);
  const report = { reportVersion: "spatium-full-backup-oneoff-v1", backupId, createdAt, endedAt: new Date().toISOString(), environment, projectRef,
    result: passed ? "passed" : "failed", artifacts, checks: results, source: { tables: source.tables, migrations: source.migrations },
    checksumDrift: config.checksumDrift, writeEvidence: { before: evidenceBefore, after: evidenceAfter },
    note: "Logical backup of schemas vie, vie_app, vie_pub (all rows), cron.job definitions and a configuration snapshot. Platform schemas are not included. Not a managed-provider PITR backup." };
  const reportPlain = path.join(work, "report.json");
  writeFileSync(reportPlain, JSON.stringify(report, null, 1), { mode: 0o600 });
  const reportName = backupId + ".report.spatium-backup";
  await encryptFile(reportPlain, path.join(outDir, reportName), key, { backupId, keyReference: KEY_REFERENCE, createdAt });
  rmSync(reportPlain, { force: true });
  // Upload directory holds encrypted files only, plus their hashes.
  const sums = [];
  for (const f of readdirSync(outDir).sort()) {
    const fd = openSync(path.join(outDir, f), "r"); const head = Buffer.alloc(ARTIFACT_MAGIC.length); readSync(fd, head, 0, head.length, 0); closeSync(fd);
    if (!head.equals(ARTIFACT_MAGIC)) fail("Refusing to leave an unencrypted file in the upload directory: " + f);
    sums.push((await sha256File(path.join(outDir, f))) + "  " + f);
  }
  writeFileSync(path.join(outDir, "SHA256SUMS"), sums.join("\n") + "\n");
  log("backup id: " + backupId);
  for (const line of sums) log("sha256 " + line);
  for (const a of Object.values(artifacts)) log("size " + a.name + " " + a.bytes + " bytes");
  log("result: " + report.result + " (" + Object.values(results).filter(x => x.ok).length + "/" + Object.keys(results).length + " checks)");
  if (!passed) process.exitCode = 1;
} catch (e) {
  // Our own messages carry no data; a PostgreSQL error (it has a SQLSTATE code) may quote values, so it is redacted.
  const msg = String(e instanceof Error ? (e.message || e.code || e.name) : e);
  const isPg = e && typeof e === "object" && typeof e.code === "string" && /^[0-9A-Z]{5}$/u.test(e.code);
  console.error("::error::" + (isPg ? "PostgreSQL " + e.code + ": " + redactPublic(msg, [decodeURIComponent(src.password)]) : msg.split(decodeURIComponent(src.password)).join("***")).slice(0, 600));
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
  // Open connections must not keep a failed run alive.
  process.exit(process.exitCode ?? 0);
}
