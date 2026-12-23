import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalDirectoryDestination } from "../../apps/worker/dist/backup/destination.js";
import { backupConfigFromEnv, backupReadiness, resolveBackupComponents } from "../../apps/worker/dist/backup/config.js";
import {
  RestoreIsolationError, RetryingDestination, assertRestoreIsolated, backupFreshness, planRotation,
} from "../../apps/worker/dist/backup/lifecycle.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-20T12:00:00Z");
const rec = (id, daysAgo, status = "verified") => ({ backupId: id, status, createdAt: new Date(NOW - daysAgo * DAY).toISOString() });

// Pseudo-random histories (seeded) so rotation is checked against invariants, not fixed outputs.
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

test("rotation invariants hold over random histories", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed);
    const n = 1 + Math.floor(r() * 40);
    const records = Array.from({ length: n }, (_, i) => rec(`b${seed}-${i}`, r() * 60, r() < 0.8 ? "verified" : "failed"));
    const retentionDays = 7 + Math.floor(r() * 10);
    const minVerifiedKeep = 2 + Math.floor(r() * 3);
    const plan = planRotation(records, NOW, { retentionDays, minVerifiedKeep });
    assert.equal(plan.keep.length + plan.remove.length, n);
    const removed = new Set(plan.remove.map(x => x.backupId));
    for (const x of records) if (NOW - Date.parse(x.createdAt) < retentionDays * DAY) assert.ok(!removed.has(x.backupId), "never removes inside the window");
    const verifiedNewest = records.filter(x => x.status === "verified").sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, minVerifiedKeep);
    for (const x of verifiedNewest) assert.ok(!removed.has(x.backupId), "keeps the newest verified floor");
    if (plan.newestVerified !== null) assert.ok(!removed.has(plan.newestVerified));
  }
});

test("rotation with a stalled scheduler keeps the last verified backups even when all are expired", () => {
  const plan = planRotation([rec("old1", 40), rec("old2", 41), rec("old3", 42), rec("bad", 39, "failed")], NOW, { retentionDays: 7, minVerifiedKeep: 2 });
  assert.deepEqual(plan.keep.map(k => k.backupId).sort(), ["old1", "old2"]);
  assert.deepEqual(plan.remove.map(k => k.backupId).sort(), ["bad", "old3"]);
  assert.throws(() => planRotation([], NOW, { retentionDays: 6, minVerifiedKeep: 2 }));
  assert.throws(() => planRotation([], NOW, { retentionDays: 7, minVerifiedKeep: 1 }));
});

test("freshness: missing and stale exit 2, degraded exits 1, ok exits 0", () => {
  const base = { nowMs: NOW, maxAgeHours: 26, failedJobs: 0, lastRestoreTestResult: "passed", readinessReasons: [] };
  assert.equal(backupFreshness({ ...base, records: [] }).exitCode, 2);
  assert.equal(backupFreshness({ ...base, records: [rec("f", 1, "failed")] }).status, "missing");
  const stale = backupFreshness({ ...base, records: [rec("a", 2)] });
  assert.equal(stale.status, "stale"); assert.equal(stale.exitCode, 2); assert.equal(stale.currentRpoHours, 48);
  assert.equal(backupFreshness({ ...base, records: [rec("a", 0.5)] }).status, "ok");
  const failedLatest = backupFreshness({ ...base, records: [rec("a", 0.5), rec("b", 0.1, "failed")] });
  assert.equal(failedLatest.status, "degraded"); assert.ok(failedLatest.reasons.some(r => r.startsWith("latest_attempt_failed")));
  assert.equal(backupFreshness({ ...base, records: [rec("a", 0.5)], lastRestoreTestResult: null }).exitCode, 1);
  assert.equal(backupFreshness({ ...base, records: [rec("a", 0.5)], lastRestoreTestResult: "failed" }).exitCode, 1);
  assert.equal(backupFreshness({ ...base, records: [rec("a", 0.5)], readinessReasons: ["key_reference_not_configured"] }).status, "degraded");
  assert.throws(() => backupFreshness({ ...base, records: [], maxAgeHours: 0 }));
});

test("restore isolation refuses production hosts and the source cluster in production", () => {
  const ok = { environment: "production", adminUrl: "postgres://u@restore.internal:5432/postgres", sourceSystemIdentifier: "111", targetSystemIdentifier: "222", productionHosts: [] };
  assert.equal(assertRestoreIsolated(ok).sameCluster, false);
  for (const host of ["db.xvlahjereqrwamjhnqhc.supabase.co", "aws-0-eu-central-1.pooler.supabase.com"]) {
    assert.throws(() => assertRestoreIsolated({ ...ok, adminUrl: `postgres://u@${host}:5432/postgres` }), RestoreIsolationError);
    assert.throws(() => assertRestoreIsolated({ ...ok, environment: "test", adminUrl: `postgres://u@${host}:6543/postgres` }), RestoreIsolationError, "managed production hosts are refused in every environment");
  }
  assert.throws(() => assertRestoreIsolated({ ...ok, productionHosts: [" RESTORE.internal "] }), /SPATIUM_PRODUCTION_DB_HOSTS/);
  assert.throws(() => assertRestoreIsolated({ ...ok, targetSystemIdentifier: "111" }), /source cluster/);
  assert.throws(() => assertRestoreIsolated({ ...ok, sourceSystemIdentifier: null }), /cannot prove separation/);
  assert.equal(assertRestoreIsolated({ ...ok, environment: "test", targetSystemIdentifier: "111" }).sameCluster, true);
  assert.throws(() => assertRestoreIsolated({ ...ok, adminUrl: "not a url" }), RestoreIsolationError);
});

test("retrying destination: transient upload faults are retried, refusals and exhaustion are not hidden", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spatium-dest-"));
  try {
    const local = new LocalDirectoryDestination(dir);
    const src = path.join(dir, "..", path.basename(dir) + "-src"); writeFileSync(src, "payload");
    let failures = 2; const retries = []; const sleeps = [];
    const flaky = { uri: local.uri, list: () => local.list(), fetch: (n, f) => local.fetch(n, f), readManifest: (n) => local.readManifest(n), writeManifest: (n, j) => local.writeManifest(n, j),
      promote: async (f, n) => { if (failures-- > 0) throw new Error("ECONNRESET upload interrupted"); return local.promote(f, n); } };
    const d = new RetryingDestination(flaky, { attempts: 3, baseDelayMs: 10, sleep: async (ms) => { sleeps.push(ms); }, onRetry: (op, a) => retries.push(`${op}#${a}`) });
    assert.match(await d.promote(src, "backup-0001.spatium-backup"), /backup-0001/);
    assert.deepEqual(retries, ["promote#1", "promote#2"]);
    assert.deepEqual(sleeps, [10, 20], "exponential backoff");
    assert.equal(readFileSync(path.join(dir, "backup-0001.spatium-backup"), "utf8"), "payload");
    // A second promote of the same name is a refusal: not retried, surfaced.
    retries.length = 0;
    await assert.rejects(d.promote(src, "backup-0001.spatium-backup"), /Refusing to overwrite/);
    assert.deepEqual(retries, []);
    // Exhausted retries fail loudly and leave no promoted artifact.
    failures = 10;
    await assert.rejects(d.promote(src, "backup-0002.spatium-backup"), /promote failed after retries: ECONNRESET/);
    assert.ok(!(await local.list()).includes("backup-0002.spatium-backup"));
    // Missing artifact on fetch is permanent (no retries).
    retries.length = 0;
    await assert.rejects(d.fetch("backup-9999.spatium-backup", path.join(dir, "x")), /fetch failed after retries/);
    assert.deepEqual(retries, []);
    assert.equal(await local.remove("backup-0001.spatium-backup"), true);
    assert.equal(await local.remove("backup-0001.spatium-backup"), false);
    rmSync(src, { force: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("missing configuration is reported, not defaulted, and components refuse to resolve", () => {
  const c = backupConfigFromEnv({});
  const r = backupReadiness(c);
  assert.equal(r.ready, false);
  for (const reason of ["destination_not_configured", "key_reference_not_configured", "database_url_missing"]) assert.ok(r.reasons.includes(reason), reason);
  assert.throws(() => resolveBackupComponents(c, {}), /Backup not configured/);
  const prod = backupReadiness(backupConfigFromEnv({ SPATIUM_ENVIRONMENT: "production", SPATIUM_BACKUP_DESTINATION_DIR: "/x", SPATIUM_BACKUP_KEY_REFERENCE: "K", DATABASE_URL: "postgres://h/db", SPATIUM_BACKUP_UPLOAD_ATTEMPTS: "50" }));
  assert.ok(prod.reasons.includes("production_destination_and_kms_not_approved"));
  assert.ok(prod.reasons.includes("upload_attempts_out_of_range"));
  assert.deepEqual(backupConfigFromEnv({ SPATIUM_PRODUCTION_DB_HOSTS: "a.example, ,b.example" }).productionHosts, ["a.example", "b.example"]);
});
