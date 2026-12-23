import assert from "node:assert/strict";
import test from "node:test";
import { combineHealth, migrationSection } from "../../apps/worker/dist/health-report.js";

const s = (id, status) => ({ id, status, failureClass: status === "ok" ? null : "threshold", summary: id, detail: {} });
const T = Date.UTC(2026, 11, 20, 12);

test("[HR01] the worst section decides; a check that could not run never yields ok", () => {
  assert.deepEqual([combineHealth([s("a", "ok"), s("b", "ok")], T).status, combineHealth([s("a", "ok")], T).exitCode], ["ok", 0]);
  const unavailable = combineHealth([s("a", "ok"), s("b", "unavailable")], T);
  assert.deepEqual([unavailable.status, unavailable.exitCode, unavailable.unavailable], ["degraded", 1, ["b"]]);
  const failing = combineHealth([s("a", "degraded"), s("b", "failing"), s("c", "unavailable")], T);
  assert.deepEqual([failing.status, failing.exitCode, failing.failing, failing.degraded], ["failing", 2, ["b"], ["a"]]);
  const notChecked = combineHealth([s("a", "ok"), s("api", "not_checked")], T);
  assert.deepEqual([notChecked.status, notChecked.notChecked], ["ok", ["api"]], "an unconfigured probe is listed, not hidden");
  assert.equal(combineHealth([], T).checkedAt, "2026-12-20T12:00:00.000Z");
});

test("[HR02] migration ledger: pending needs approval (degraded); versions unknown to the repository are drift (failing)", () => {
  const repo = ["001_a", "002_b", "003_c"];
  assert.equal(migrationSection(repo, repo).status, "ok");
  const pending = migrationSection(repo, ["001_a"]);
  assert.deepEqual([pending.status, pending.failureClass, pending.detail.pending], ["degraded", "pending_migration", ["002_b", "003_c"]]);
  const drift = migrationSection(repo, ["001_a", "002_b", "009_rogue"]);
  assert.deepEqual([drift.status, drift.failureClass, drift.detail.unknownApplied], ["failing", "policy_violation", ["009_rogue"]]);
  assert.equal(migrationSection(repo, []).detail.latestApplied, null);
});
