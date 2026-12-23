// C1 (docs/release/sql) rewrites seven checksum cells in production's migration ledger. Its safety properties are
// pinned here so an edit cannot quietly widen what it may change. The behaviour itself is rehearsed end to end on
// disposable PostgreSQL 17 by scripts/ops/rehearse-recovery.sh (needs Docker, so it is not part of CI).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const dir = "docs/release/sql/";
const apply = readFileSync(dir + "c1-reconcile-019-025.sql", "utf8");
const rollback = readFileSync(dir + "c1-rollback-019-025.sql", "utf8");
const postcheck = readFileSync(dir + "c1-postcheck-019-025.sql", "utf8");
const code = sql => sql.replace(/--[^\n]*/gu, "").replace(/\$\$[\s\S]*?\$\$/gu, m => m); // comments out
const statements = sql => code(sql).toUpperCase();

const ROWS = [...apply.matchAll(/\('(0(?:19|2[0-5])_[a-z0-9_]+)', '([0-9a-f]{64})', '([0-9a-f]{64})'\)/gu)];

test("C1 targets exactly migrations 019–025, and each new checksum is the sha256 of the repository file", () => {
  assert.deepEqual(ROWS.map(r => r[1].slice(0, 3)), ["019", "020", "021", "022", "023", "024", "025"]);
  for (const [, version, recorded, repository] of ROWS) {
    const file = readFileSync(`db/migrations/${version}.up.sql`);
    assert.equal(createHash("sha256").update(file).digest("hex"), repository, version + " repository checksum");
    assert.notEqual(recorded, repository, version + " is actually drifted");
  }
});

test("C1 runs in one transaction with lock and statement timeouts and an exclusive-writer lock on the ledger", () => {
  const s = statements(apply);
  assert.equal((s.match(/^\s*BEGIN;/gmu) ?? []).length, 1);
  assert.equal((s.match(/^\s*COMMIT;/gmu) ?? []).length, 1);
  assert.ok(s.trimEnd().endsWith("COMMIT;"), "COMMIT is the last statement");
  assert.match(s, /SET LOCAL LOCK_TIMEOUT = '5S'/u);
  assert.match(s, /SET LOCAL STATEMENT_TIMEOUT = '60S'/u);
  assert.match(s, /LOCK TABLE VIE\.SCHEMA_MIGRATIONS IN SHARE ROW EXCLUSIVE MODE/u);
});

test("C1 can change only checksum cells of the seven reviewed rows, guarded by their exact recorded values", () => {
  const s = statements(apply);
  const updates = s.match(/UPDATE\s+[\w.]+/gu) ?? [];
  assert.deepEqual(updates, ["UPDATE VIE.SCHEMA_MIGRATIONS"], "one UPDATE, of the ledger only");
  assert.match(s, /UPDATE VIE\.SCHEMA_MIGRATIONS M SET CHECKSUM = E\.REPOSITORY\s+FROM C1_EXPECTED E WHERE M\.VERSION = E\.VERSION AND M\.CHECKSUM = E\.RECORDED;/u,
    "only the checksum column, only rows still holding the reviewed value");
  assert.doesNotMatch(s, /DELETE\s+FROM|TRUNCATE|DROP\s+(?:TABLE|SCHEMA|FUNCTION|INDEX|TRIGGER|VIEW|ROLE|POLICY|EXTENSION|DATABASE|SEQUENCE|TYPE)|ALTER\s|INSERT\s+INTO\s+VIE\.SCHEMA_MIGRATIONS|VACUUM|GRANT|REVOKE/u);
  const inserts = s.match(/INSERT\s+INTO\s+[\w.]+/gu) ?? [];
  assert.deepEqual([...new Set(inserts)].sort(), ["INSERT INTO C1_EXPECTED", "INSERT INTO VIE.AUDIT_EVENTS"]);
  assert.match(s, /CREATE TEMP TABLE C1_EXPECTED .* ON COMMIT DROP/u);
  assert.match(s, /CREATE TEMP TABLE C1_UNTOUCHED ON COMMIT DROP/u);
});

test("C1 preconditions and post-conditions are all present and fail closed", () => {
  for (const guard of [
    "ledger differs from the reviewed state",                 // exact recorded values
    "applied SQL does not hash to the repository checksum",   // Supabase apply log proves the new value
    "an unreverted reconciliation already exists",            // no stacking
    "the ledger is not the reviewed 39-version ledger",       // nothing applied since review
    "post-condition failed",                                   // 7 rows, 7 events, other rows unchanged
  ]) assert.ok(apply.includes("C1 aborted: " + guard), guard);
  assert.match(apply, /event_time = now\(\)\) <> 7/u, "counts only this transaction's audit events");
  assert.match(apply, /IS DISTINCT FROM \(\s*SELECT \(count\(\*\), md5/u, "the other ledger rows are fingerprinted and compared");
});

test("C1 audit events keep the original value and the evidence", () => {
  for (const field of ["'approval', 'C1'", "'previous_checksum', e.recorded", "'new_checksum', e.repository", "'previous_applied_at', m.applied_at",
    "'supabase_migrations_version'", "'applied_sql_sha256'", "'repository_file'", "'previous_checksum_origin'", "'executed_by', current_user"]) {
    assert.ok(apply.includes(field), field);
  }
  assert.match(apply, /'schema_migration\.checksum_reconciled'/u);
});

test("rollback is guarded, reverts only the latest batch, verifies its result and appends (never rewrites) audit events", () => {
  const s = statements(rollback);
  assert.equal((s.match(/^\s*BEGIN;/gmu) ?? []).length, 1);
  assert.ok(s.trimEnd().endsWith("COMMIT;"));
  assert.match(s, /LOCK TABLE VIE\.SCHEMA_MIGRATIONS IN SHARE ROW EXCLUSIVE MODE/u);
  assert.match(s, /SET LOCAL STATEMENT_TIMEOUT/u);
  assert.deepEqual(s.match(/UPDATE\s+[\w.]+/gu), ["UPDATE VIE.SCHEMA_MIGRATIONS"]);
  assert.match(s, /SET CHECKSUM = R\.PREVIOUS FROM C1_REVERT R WHERE M\.VERSION = R\.VERSION AND M\.CHECKSUM = R\.CURRENT/u);
  assert.doesNotMatch(s, /DELETE\s+FROM|TRUNCATE|DROP\s+(?:TABLE|SCHEMA|FUNCTION|INDEX|TRIGGER|VIEW|ROLE|POLICY|EXTENSION|DATABASE|SEQUENCE|TYPE)|ALTER\s|UPDATE VIE\.AUDIT_EVENTS/u);
  for (const guard of ["expected 7 reconciliation events", "the latest reconciliation was already reverted", "ledger changed since reconciliation", "post-condition failed"]) {
    assert.ok(rollback.includes("rollback aborted: " + guard), guard);
  }
  assert.match(rollback, /'schema_migration\.checksum_reconciliation_reverted'/u);
});

test("post-check is read-only", () => {
  const s = statements(postcheck);
  assert.match(s, /BEGIN READ ONLY;/u);
  assert.match(s, /ROLLBACK;/u);
  assert.doesNotMatch(s, /UPDATE\s|INSERT\s|DELETE\s|COMMIT/u);
});
