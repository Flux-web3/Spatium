// B28 unified health report against a real, fully migrated database.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Database, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { collectHealthReport } from "../../apps/worker/dist/health-report.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

const inputs = over => ({ db, nowMs: Date.now(), migrationsDir: MIGRATIONS, backupMaxAgeHours: 26, backupReadinessReasons: [],
  telegram: { ready: false, reasons: ["disabled"] }, approvedCapabilities: new Set(["product_runtime", "publication_rights"]), ...over });
const byId = (r, id) => r.sections.find(x => x.id === id);

test("[HR-I01] fresh database: every subsystem is reported; no backup is failing; policy checks pass with nothing enabled", async () => {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
  const r = await collectHealthReport(inputs());
  const ids = r.sections.map(x => x.id);
  for (const id of ["database", "migrations", "storage", "backups", "telegram:adapter", "fundamentals", "strategies", "api"]) assert.ok(ids.includes(id), id);
  assert.ok(ids.some(id => id.startsWith("operational:")), "047 checks are included");
  assert.equal(byId(r, "migrations").status, "ok");
  assert.equal(byId(r, "fundamentals").status, "ok");
  assert.equal(byId(r, "strategies").status, "ok");
  assert.deepEqual([byId(r, "backups").status, byId(r, "backups").failureClass], ["failing", "stale"], "no verified backup is failing, never ok");
  assert.equal(r.status, "failing");
  assert.equal(r.exitCode, 2);
  assert.ok(r.notChecked.includes("api") && r.notChecked.includes("telegram:adapter"));
});

test("[HR-I02] policy violations: an enabled fundamentals source without approval and an unknown applied migration are failing", async () => {
  // Simulate a source switched on (bypassing the rights trigger, as a direct database edit would).
  await db.query("SET session_replication_role = replica");
  await db.query("UPDATE vie.fi_content_sources SET enabled = true WHERE source_id = (SELECT min(source_id) FROM vie.fi_content_sources)");
  await db.query("SET session_replication_role = origin");
  const cols = (await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema='vie' AND table_name='schema_migrations'")).rows.map(x => x.column_name);
  const values = cols.map(c => c === "version" ? "'999_not_in_repository'" : c === "checksum" ? "'" + "0".repeat(64) + "'" : "DEFAULT");
  await db.query(`INSERT INTO vie.schema_migrations (${cols.join(",")}) VALUES (${values.join(",")})`);
  const r = await collectHealthReport(inputs());
  assert.deepEqual([byId(r, "fundamentals").status, byId(r, "fundamentals").failureClass], ["failing", "policy_violation"]);
  assert.deepEqual([byId(r, "migrations").status, byId(r, "migrations").detail.unknownApplied], ["failing", ["999_not_in_repository"]]);
  const approved = await collectHealthReport(inputs({ approvedCapabilities: new Set(["fundamentals_ingestion"]) }));
  assert.equal(byId(approved, "fundamentals").status, "ok", "the same state is ok once the owner approval is recorded");
});

test("[HR-I03] a probe that throws is unavailable, and the API probe reports the real HTTP status", async () => {
  const r = await collectHealthReport(inputs({ productHealth: async () => ({ ok: false, status: 503 }) }));
  assert.deepEqual([byId(r, "api").status, byId(r, "api").detail.httpStatus], ["failing", 503]);
  const thrown = await collectHealthReport(inputs({ productHealth: async () => { throw new Error("connect ECONNREFUSED"); } }));
  assert.equal(byId(thrown, "api").status, "unavailable");
  assert.match(byId(thrown, "api").summary, /ECONNREFUSED/u);
});
