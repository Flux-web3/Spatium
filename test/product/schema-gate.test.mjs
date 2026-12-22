// Product schema gate: classification, log sanitisation and the readiness state machine, without a database.
// The PostgreSQL behaviour is covered by test/integration/product-schema-gate.integration.mjs.
import assert from "node:assert/strict";
import test from "node:test";

import { DatabaseUnavailableError } from "../../packages/persistence/dist/index.js";
import { SchemaGate, classifyError, safeProblems } from "../../apps/product/dist/index.js";

const OK = { status: "ok", versions: ["001_initial"] };
const pgError = (code, message) => Object.assign(new Error(message), { code });

test("errors are classified by code only, never by message text", () => {
  assert.equal(classifyError(pgError("ECONNREFUSED", "connect ECONNREFUSED 10.0.0.1:5432")).reason, "database_unreachable");
  assert.equal(classifyError(new DatabaseUnavailableError("x")).reason, "database_unreachable");
  assert.deepEqual(classifyError(pgError("28P01", "password authentication failed for user secret_user")), { reason: "database_unreachable", sqlstate: "28P01" });
  assert.deepEqual(classifyError(pgError("57P01", "terminating connection")), { reason: "database_unreachable", sqlstate: "57P01" });
  assert.deepEqual(classifyError(pgError("42501", "permission denied for view")), { reason: "ledger_permission_denied", sqlstate: "42501" });
  assert.deepEqual(classifyError(pgError("42P01", "relation does not exist")), { reason: "ledger_view_missing", sqlstate: "42P01" });
  assert.deepEqual(classifyError(pgError("57014", "canceling statement due to statement timeout")), { reason: "validation_timeout", sqlstate: "57014" });
  assert.deepEqual(classifyError(pgError("22012", "division by zero")), { reason: "validation_query_failed", sqlstate: "22012" });
  assert.deepEqual(classifyError(new Error("anything")), { reason: "validation_query_failed" });
  assert.deepEqual(classifyError(pgError("not a code; DROP", "x")), { reason: "validation_query_failed" }, "a non-SQLSTATE code is not echoed");
});

test("problem codes are allow-listed; anything else is withheld and the list is bounded", () => {
  assert.deepEqual(safeProblems(["pending_migration:051_product_schema_status", "checksum_mismatch:019_crypto_only_market_universe"]),
    ["pending_migration:051_product_schema_status", "checksum_mismatch:019_crypto_only_market_universe"]);
  assert.deepEqual(safeProblems(["unknown_applied_migration:999_x'); DROP TABLE t; --"]), ["unknown_applied_migration:<withheld>"]);
  assert.deepEqual(safeProblems(["postgres://user:pw@host/db"]), ["postgres:<withheld>"]);
  const many = Array.from({ length: 25 }, (_, i) => "pending_migration:" + String(i + 100).padStart(3, "0") + "_m");
  const out = safeProblems(many);
  assert.equal(out.length, 21);
  assert.equal(out.at(-1), "more:5");
});

test("a validation that never answers is refused at the time limit", async () => {
  const gate = new SchemaGate({ validate: () => new Promise(() => {}), log: () => {}, timeoutMs: 50 });
  const s = await gate.checkOnce();
  assert.equal(s.status, "refused");
  assert.equal(s.reason, "validation_timeout");
  assert.equal(gate.ready(), false);
});

test("not ready until validation passes; recovers; closes again on a later failure; logs only on change", async () => {
  const results = [{ status: "invalid", problems: ["checksum_mismatch:019_crypto_only_market_universe"] }, { status: "invalid", problems: ["checksum_mismatch:019_crypto_only_market_universe"] }, OK, OK];
  const events = [];
  let i = 0;
  const gate = new SchemaGate({ validate: async () => results[Math.min(i++, results.length - 1)], log: (e, d) => events.push([e, d]), retryMs: 10, recheckMs: 10 });
  assert.equal(gate.state().status, "checking");
  const abort = new AbortController();
  const run = gate.run(abort.signal);
  assert.equal(await gate.whenReady(abort.signal), true);
  assert.equal(gate.ready(), true);
  assert.deepEqual(events.map(([e]) => e), ["schema_gate_refused", "schema_gate_ready"], "the repeated refusal is logged once");
  results.length = 0;
  results.push({ status: "invalid", problems: ["pending_migration:052_next"] });
  i = 0;
  await new Promise(r => setTimeout(r, 60));
  assert.equal(gate.ready(), false, "a re-check while ready closes the gate");
  assert.equal(gate.state().reason, "schema_incompatible");
  abort.abort();
  await run;
});

test("whenReady resolves false when aborted before readiness", async () => {
  const gate = new SchemaGate({ validate: async () => ({ status: "invalid", problems: ["schema_not_initialised"] }), log: () => {}, retryMs: 10 });
  const abort = new AbortController();
  const run = gate.run(abort.signal);
  const waiting = gate.whenReady(abort.signal);
  setTimeout(() => abort.abort(), 30);
  assert.equal(await waiting, false);
  await run;
});

test("while ready, availability failures are tolerated up to the limit; a schema failure closes at once; never tolerated at start", async () => {
  const unreachable = () => Promise.reject(pgError("ECONNREFUSED", "connect ECONNREFUSED"));
  let next = async () => OK;
  const events = [];
  const gate = new SchemaGate({ validate: () => next(), log: (e, d) => events.push([e, d]), transientFailuresTolerated: 2 });
  await gate.checkOnce();
  assert.equal(gate.ready(), true);
  next = unreachable;
  await gate.checkOnce();
  await gate.checkOnce();
  assert.equal(gate.ready(), true, "two tolerated failures");
  await gate.checkOnce();
  assert.equal(gate.ready(), false, "the third closes the gate");
  assert.equal(gate.state().reason, "database_unreachable");
  next = async () => OK;
  await gate.checkOnce();
  next = async () => ({ status: "invalid", problems: ["unknown_applied_migration:052_x"] });
  await gate.checkOnce();
  assert.equal(gate.ready(), false, "schema incompatibility is never tolerated");
  const fresh = new SchemaGate({ validate: unreachable, log: () => {}, transientFailuresTolerated: 5 });
  await fresh.checkOnce();
  assert.equal(fresh.ready(), false, "fail closed at start");
  assert.equal(events.filter(([e]) => e === "schema_gate_recheck_failed").length, 2);
});

test("single flight: a slow validation is not started again while it is still running", async () => {
  let started = 0;
  let release;
  const gate = new SchemaGate({ validate: () => { started += 1; return new Promise(r => { release = r; }); }, log: () => {}, timeoutMs: 20 });
  await gate.checkOnce();
  await gate.checkOnce();
  await gate.checkOnce();
  assert.equal(started, 1, "only one validation in flight");
  release(OK);
  await new Promise(r => setImmediate(r));
  await gate.checkOnce();
  assert.equal(started, 2);
});
