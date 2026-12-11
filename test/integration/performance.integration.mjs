import { approvedEntitlement } from "./rights-fixtures.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { HealthRegistry } from "../../packages/ingestion/dist/index.js";
import {
  BenchmarkPolicyRepository,
  CandleRepository,
  Database,
  PerformanceConflictError,
  PortfolioRepository,
  ReportJobRepository,
  ReportRepository,
  SignalLifecycleRepository,
  ViewerAccessRepository,
  applyMigrations,
  insertBlockedEvaluation,
  loadMigrationFiles,
  reportKeyOf
} from "../../packages/persistence/dist/index.js";
import { defaultS05Config } from "../../packages/research/dist/index.js";
import { CANONICAL_BENCHMARK_POLICY_DRAFT, parsePeriod, periodOf } from "../../packages/performance/dist/index.js";
import { ForwardS05Runner } from "../../apps/worker/dist/research-service.js";
import { buildPublication, generateReport, loadForwardInputs, runReportSchedulerPass } from "../../apps/worker/dist/performance-service.js";
import { PostgresPublicationReader, RateLimiter, SHADOW_BANNER, createPublicationServer, databaseAuthenticator } from "../../apps/publication/dist/index.js";
import { COSTS, DAY, FILL, T0, candlesFromCloses, series, trendCloses } from "../helpers/candles.mjs";
import { silent } from "../helpers/fakes.mjs";
import { testPolicy } from "../helpers/performance.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
let db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 6 });
test.after(async () => { await db.close(); });

const SYMBOLS = ["BTCUSDT", "ETHUSDT"];
const candlesBySymbol = Object.fromEntries(SYMBOLS.map((symbol, k) => [symbol, candlesFromCloses(trendCloses().map(c => c * (k + 1)), { seriesKey: series({ symbol }) })]));
const LAST_CLOSE = Math.max(...Object.values(candlesBySymbol).map(c => c.at(-1).closeTimeMs));
const FORWARD_START = T0 + 380 * DAY;
const TEST_POLICY = testPolicy();
const policyFile = (() => { const dir = mkdtempSync(path.join(tmpdir(), "vie-policy-")); const file = path.join(dir, "test-policy.json"); writeFileSync(file, JSON.stringify(TEST_POLICY)); return file; })();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const testCtx = () => ({ db, costs: COSTS, fillModelVersion: "next-open-v1", policy: { mode: "test", policy: TEST_POLICY } });
const officialCtx = () => ({ db, costs: COSTS, fillModelVersion: "next-open-v1", policy: { mode: "official", policyId: "vie-benchmark" } });

/** Fresh schema + two forward-shadow series (exchange_rest series with SYNTHETIC test candles, endpoint "test"). */
async function pipeline() {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
  const repo = new CandleRepository(db);
  const entitlement = await approvedEntitlement(db, { purpose: "private_forward_research", terms: "t1" });
  for (const symbol of SYMBOLS) {
    const record = await repo.ensureSeries(series({ symbol }), "exchange_rest", "binance", "https://api.binance.com/api/v3/klines", "private_forward_research");
    const enabled = await repo.setCollection(record.seriesId, true, entitlement, true);
    await repo.insertCandles(enabled, candlesBySymbol[symbol], "test", LAST_CLOSE);
  }
  await forward();
}

async function forward() {
  const repo = new CandleRepository(db);
  for (const record of (await repo.listSeries()).filter(s => s.forwardEvaluationEnabled)) {
    const runner = new ForwardS05Runner(db, {
      config: defaultS05Config("1d"), costs: COSTS, fill: FILL, forwardStartMs: FORWARD_START, freshnessGraceMs: 0,
      now: () => LAST_CLOSE + 60_000, health: new HealthRegistry(LAST_CLOSE), logger: silent
    });
    const outcome = await runner.runOnce(record);
    assert.equal(outcome.status, "evaluated");
  }
}

test("benchmark policies: immutable versions; official draft is not configured; test-only can never run officially", async () => {
  await pipeline();
  const policies = new BenchmarkPolicyRepository(db);
  assert.equal(await policies.register(CANONICAL_BENCHMARK_POLICY_DRAFT, "test"), "created");
  assert.equal(await policies.register(CANONICAL_BENCHMARK_POLICY_DRAFT, "test"), "existing");
  await assert.rejects(() => policies.register({ ...CANONICAL_BENCHMARK_POLICY_DRAFT, description: "edited" }, "test"), PerformanceConflictError);
  assert.equal(await policies.approvedAt("vie-benchmark", Date.now()), null);
  await assert.rejects(() => db.query("UPDATE vie.benchmark_policies SET status = 'approved'"), /append-only|immutable|not allowed|reject/i);
  // Official report with no approved policy: independent view present, portfolio not configured, no monetary rows.
  const generated = await generateReport(officialCtx(), periodOf("year", FORWARD_START), LAST_CLOSE);
  assert.equal(generated.portfolioStatus, "not_configured");
  const run = (await db.query("SELECT status, summary FROM vie.portfolio_runs")).rows[0];
  assert.equal(run.status, "not_configured");
  assert.equal(run.summary, null);
  assert.equal(Number((await db.query("SELECT count(*) FROM vie.portfolio_ledger")).rows[0].count), 0);
  // DB refuses an official run that claims completion under a test-only policy.
  await policies.register(TEST_POLICY, "test");
  await assert.rejects(() => db.query(
    `INSERT INTO vie.portfolio_runs (run_key, scope, policy_id, policy_version, policy_hash, mode, status, cutoff_at, cutoff_inclusive, engine_version, admission_ordering, input_hash, result_hash, data_classes, summary)
     SELECT 'forged', 'forward_shadow', policy_id, version, policy_hash, 'official', 'completed', now(), true, 'e', 'o', repeat('a', 64), repeat('b', 64), '[]', '{}' FROM vie.benchmark_policies WHERE purpose = 'test_only'`), /test-only policy can never produce an official/);
});

test("portfolio runs persist atomically, reconcile in SQL, are idempotent and append-only", async () => {
  await pipeline();
  const inputs = await loadForwardInputs(db);
  assert.ok(inputs.sources.length >= 2, "fixture produces forward-shadow signals");
  assert.ok(inputs.sources.every(s => s.dataClass === "synthetic"), "test candles are never classed as exchange data");
  const generated = await generateReport(testCtx(), periodOf("year", FORWARD_START), LAST_CLOSE, inputs);
  assert.equal(generated.portfolioStatus, "completed");
  const runRow = (await db.query("SELECT run_id, run_key, mode FROM vie.portfolio_runs ORDER BY created_at LIMIT 1")).rows[0];
  assert.equal(runRow.mode, "test");
  const portfolio = new PortfolioRepository(db);
  const checks = await portfolio.reconciliation(runRow.run_id);
  assert.ok(checks.length >= 7 && checks.every(c => c.ok), JSON.stringify(checks));
  // Same run again → no-op; a different result under the same key → refused.
  const again = await portfolio.persistRun(generated.built.portfolioRun, "forward_shadow", inputs.signalUuidByKey);
  assert.equal(again.status, "already_persisted");
  await assert.rejects(() => portfolio.persistRun({ ...generated.built.portfolioRun, resultHash: "f".repeat(64) }, "forward_shadow", inputs.signalUuidByKey), PerformanceConflictError);
  // Quantity conservation and margin: DB checks hold; history is append-only.
  const positions = (await db.query("SELECT quantity_filled, quantity_closed, quantity_remaining, status FROM vie.portfolio_positions")).rows;
  assert.ok(positions.length > 0);
  for (const p of positions) assert.equal(Number(p.quantity_closed) + Number(p.quantity_remaining), Number(p.quantity_filled));
  for (const table of ["portfolio_ledger", "portfolio_events", "portfolio_positions", "portfolio_valuations", "portfolio_candidates", "portfolio_runs"]) {
    await assert.rejects(() => db.query("DELETE FROM vie." + table), /./, table + " is append-only");
  }
  // Ledger running balances cannot be forged.
  await assert.rejects(() => db.query(
    `INSERT INTO vie.portfolio_ledger (run_id, entry_no, event_sequence, position_key, occurred_at, kind, cash_delta, reserved_margin_delta, spot_cost_basis_delta,
       open_entry_fees_delta, open_funding_delta, realized_gross_delta, realized_net_delta, cash_after, reserved_margin_after)
     SELECT run_id, 9999, 1, position_key, now(), 'exit_fill', 1, 0, 0, 0, 0, 0, 0, 1, 0 FROM vie.portfolio_positions LIMIT 1`), /./);
  // Signals can never be removed while referenced by the portfolio.
  await assert.rejects(() => db.query("DELETE FROM vie.signals"), /./);
});

test("report snapshots: idempotent regeneration, new revisions with lineage, immutable history", async () => {
  await pipeline();
  const month = periodOf("month", FORWARD_START + 40 * DAY);
  const midMonth = month.startMs + 10 * DAY + 3_600_000;
  const first = await generateReport(testCtx(), month, midMonth);
  assert.equal(first.revision, 1);
  assert.equal(first.built.content.partial, true);
  const same = await generateReport(testCtx(), month, midMonth);
  assert.deepEqual([same.status, same.snapshotId], ["existing", first.snapshotId], "same inputs → same snapshot");
  const later = await generateReport(testCtx(), month, LAST_CLOSE);
  assert.equal(later.revision, 2);
  // A correction (e.g. a newly recorded suppressed evaluation in the period) creates revision 3 with an explicit reason.
  const seriesId = (await db.query("SELECT series_id FROM vie.candle_series ORDER BY symbol LIMIT 1")).rows[0].series_id;
  await insertBlockedEvaluation(db, { runKey: "forward:correction-test", seriesId, strategyId: "VIE-S05", strategyVersion: "s05-v1", configHash: "c".repeat(64) },
    month.startMs + 3 * DAY, "data_stale", { reason: "late correction fixture" });
  const corrected = await generateReport(testCtx(), month, LAST_CLOSE, undefined, "provider_correction_fixture");
  assert.equal(corrected.revision, 3);
  const key = reportKeyOf("forward_shadow", "month", month.label, { policyId: TEST_POLICY.policyId, version: TEST_POLICY.version });
  const history = await new ReportRepository(db).history(key);
  assert.deepEqual(history.map(h => h.revision), [1, 2, 3]);
  assert.equal(history[1].supersedes, history[0].snapshotId);
  assert.equal(history[1].correctionReason, "period_progressed_new_data");
  assert.equal(history[2].correctionReason, "provider_correction_fixture");
  assert.equal(history[2].supersedes, history[1].snapshotId);
  await assert.rejects(() => db.query("UPDATE vie.report_snapshots SET content_hash = repeat('0', 64)"), /./);
  await assert.rejects(() => db.query("DELETE FROM vie.report_snapshots"), /./);
});

test("durable scheduler: catches up missed periods, is idempotent, survives restarts and concurrent schedulers", async () => {
  await pipeline();
  const ctx = testCtx();
  const firstAsOf = FORWARD_START + 70 * DAY;
  const pass1 = await runReportSchedulerPass(ctx, { asOfMs: firstAsOf, owner: "w1", kinds: ["month"] });
  assert.equal(pass1.status, "ran");
  assert.ok(pass1.jobsCreated >= 1);
  assert.equal(pass1.failed.length, 0);
  const snapshotsAfter1 = Number((await db.query("SELECT count(*) FROM vie.report_snapshots")).rows[0].count);
  // Rerun at the same time: no new jobs, nothing regenerated.
  const pass2 = await runReportSchedulerPass(ctx, { asOfMs: firstAsOf, owner: "w2", kinds: ["month"] });
  assert.deepEqual([pass2.jobsCreated, pass2.completed.length], [0, 0]);
  // Later: newly completed months are detected and generated (missed-period catch-up).
  const pass3 = await runReportSchedulerPass(ctx, { asOfMs: LAST_CLOSE, owner: "w3", kinds: ["month"] });
  assert.ok(pass3.jobsCreated >= 1 && pass3.completed.length === pass3.jobsCreated);
  // A crashed worker's expired lease is reclaimed; a failing job is observable and retried within the limit.
  const jobs = new ReportJobRepository(db);
  const one = (await jobs.list("completed"))[0];
  await db.query("UPDATE vie.report_jobs SET status = 'running', lease_owner = 'dead-worker', lease_expires_at = now() - interval '1 minute' WHERE job_key = $1", [one.jobKey]);
  await jobs.ensure([{ scope: "forward_shadow", kind: "month", label: "2025-13", startMs: 0, endMs: 1, policy: { policyId: TEST_POLICY.policyId, version: TEST_POLICY.version } }]);
  const pass4 = await runReportSchedulerPass(ctx, { asOfMs: LAST_CLOSE, owner: "w4", kinds: ["month"], maxAttempts: 2 });
  assert.ok(pass4.completed.includes(one.jobKey), "expired lease reclaimed");
  assert.equal(pass4.failed.length, 1, JSON.stringify(pass4.failed));
  assert.match(pass4.failed[0].error, /Invalid month label|round-trip/);
  const failedJobs = await jobs.list("failed");
  assert.equal(failedJobs.length, 1);
  assert.notEqual(failedJobs[0].lastError, null);
  const pass5 = await runReportSchedulerPass(ctx, { asOfMs: LAST_CLOSE, owner: "w5", kinds: ["month"], maxAttempts: 2 });
  assert.equal(pass5.failed.length, 1, "retried once more, then stops at the attempt limit");
  const pass6 = await runReportSchedulerPass(ctx, { asOfMs: LAST_CLOSE, owner: "w6", kinds: ["month"], maxAttempts: 2 });
  assert.equal(pass6.failed.length, 0);
  // Concurrent schedulers: at most one runs; snapshots are never duplicated.
  const before = Number((await db.query("SELECT count(*) FROM vie.report_snapshots")).rows[0].count);
  const [a, b] = await Promise.all([
    runReportSchedulerPass(ctx, { asOfMs: LAST_CLOSE + DAY, owner: "c1" }),
    runReportSchedulerPass(ctx, { asOfMs: LAST_CLOSE + DAY, owner: "c2" })
  ]);
  assert.ok([a.status, b.status].includes("ran"));
  const dupes = (await db.query("SELECT report_key, input_hash, count(*) FROM vie.report_snapshots GROUP BY 1, 2 HAVING count(*) > 1")).rows;
  assert.equal(dupes.length, 0);
  assert.ok(Number((await db.query("SELECT count(*) FROM vie.report_snapshots")).rows[0].count) >= before);
  assert.ok(snapshotsAfter1 >= 1);
});

/** A LOGIN role that is only a member of the read-only publication role. */
async function readerDatabase() {
  await db.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_pub_viewer_it') THEN CREATE ROLE vie_pub_viewer_it LOGIN PASSWORD 'viewer_it_pw'; END IF; END $$");
  await db.query("GRANT vie_publication_reader TO vie_pub_viewer_it");
  const u = new URL(url);
  u.username = "vie_pub_viewer_it";
  u.password = "viewer_it_pw";
  return new Database({ connectionString: u.toString(), sslMode: "disable", maxConnections: 2, applicationName: "vie-publication-test" });
}

test("publication role reads only the sanitized views and can never write or read private tables", {
  skip: process.env.VIE_TEST_DATABASE_KIND === "pglite" &&
    process.env.VIE_TEST_PGLITE_PUBLICATION_ROLE_AUTH !== "supported"
    ? "PGlite socket does not reproduce non-superuser login isolation; native PostgreSQL validates private/public role separation."
    : false
}, async () => {
  await pipeline();
  await runReportSchedulerPass(testCtx(), { asOfMs: LAST_CLOSE, owner: "pub", kinds: ["month"] });
  const published = await buildPublication(testCtx(), "test_demo", LAST_CLOSE, "test");
  assert.equal(published.status, "created");
  await assert.rejects(() => buildPublication(testCtx(), "production", LAST_CLOSE, "test"), /refuses synthetic|Production publication refused for series [0-9a-f-]+: entitlement_purpose_private_forward_research/);
  const reader = await readerDatabase();
  try {
    assert.ok(Number((await reader.query("SELECT count(*) FROM vie_pub.v_signals")).rows[0].count) > 0);
    for (const sql of ["SELECT * FROM vie.signals", "SELECT * FROM vie.viewer_access_grants", "SELECT * FROM vie.portfolio_ledger", "SELECT * FROM vie.owner_preferences",
      "SELECT * FROM vie.watchlists", "SELECT * FROM vie_pub.published_signals", "SELECT * FROM vie.report_snapshots", "SELECT vie.portfolio_reconciliation(gen_random_uuid())"]) {
      await assert.rejects(() => reader.query(sql), /permission denied/, sql);
    }
    for (const sql of ["INSERT INTO vie_pub.current_publication (publication_id, mode, as_of) VALUES (gen_random_uuid(), 'production', now())",
      "UPDATE vie_pub.current_publication SET mode = 'production'", "DELETE FROM vie_pub.published_snapshots", "DELETE FROM vie_pub.v_signals",
      "UPDATE vie.signals SET signal_state = 'exited'", "CREATE TABLE vie_pub.x (a int)", "INSERT INTO vie.viewer_access_grants (label, token_sha256, scope, created_by, expires_at) VALUES ('x', repeat('a',64), 'performance_read', 'x', now() + interval '1 day')"]) {
      await assert.rejects(() => reader.query(sql), /permission denied|cannot (delete|insert|update)|not (allowed|updatable)/i, sql);
    }
  } finally {
    await reader.close();
  }
});

test("end-to-end: candles → forward signals → per-signal simulation → portfolio → reports → publication → authenticated API, identical after restart", async () => {
  await pipeline();
  const inputs = await loadForwardInputs(db);
  const pass = await runReportSchedulerPass(testCtx(), { asOfMs: LAST_CLOSE, owner: "e2e" });
  assert.equal(pass.failed.length, 0);
  const pub1 = await buildPublication(testCtx(), "test_demo", LAST_CLOSE, "e2e");
  const viewers = new ViewerAccessRepository(db);
  const grant = await viewers.grant("e2e viewer", Date.now() + DAY, "e2e");
  const revoked = await viewers.grant("revoked viewer", Date.now() + DAY, "e2e");
  await viewers.revoke(revoked.grantId, "test");
  const expiredToken = "vie_view_expired_" + "z".repeat(40);
  const { createHash } = await import("node:crypto");
  await db.query(`INSERT INTO vie.viewer_access_grants (label, token_sha256, scope, created_by, created_at, expires_at)
                  VALUES ('expired', $1, 'performance_read', 'e2e', now() - interval '2 days', now() - interval '1 day')`, [createHash("sha256").update(expiredToken).digest("hex")]);

  const snapshotApi = async () => {
    const readerDb = await readerDatabase();
    const reader = new PostgresPublicationReader(readerDb);
    const server = createPublicationServer({ reader, authenticator: databaseAuthenticator(reader), rateLimiter: new RateLimiter({ windowMs: 60_000, maxRequests: 1000 }) });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = "http://127.0.0.1:" + server.address().port;
    const get = (p, token = grant.token) => fetch(base + p, { headers: { authorization: "Bearer " + token } });
    try {
      // 49, 50: unauthorized, revoked and expired access is denied.
      assert.equal((await fetch(base + "/api/v1/overview")).status, 401);
      assert.equal((await get("/api/v1/overview", revoked.token)).status, 401);
      assert.equal((await get("/api/v1/overview", expiredToken)).status, 401);
      const overview = await (await get("/api/v1/overview")).json();
      assert.equal(overview.status, "published");
      assert.equal(overview.label, SHADOW_BANNER);
      assert.equal(overview.publicationMode, "test_demo");
      // 43, 44: every eligible bot signal is published (paged through completely).
      const all = [];
      let cursor = null;
      do {
        const page = await (await get("/api/v1/signals?limit=2" + (cursor ? "&cursor=" + cursor : ""))).json();
        all.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      assert.equal(all.length, inputs.sources.length);
      assert.equal(new Set(all.map(s => s.publicId)).size, all.length);
      for (const s of all) assert.ok(s.label.startsWith(SHADOW_BANNER) && /TEST \/ SYNTHETIC/.test(s.label));
      const detail = await (await get("/api/v1/signals/" + all[0].publicId)).json();
      assert.deepEqual(detail.signal, all[0]);
      const months = await (await get("/api/v1/reports?kind=month&limit=100")).json();
      assert.ok(months.items.length > 0);
      const report = await (await get("/api/v1/reports/month/" + months.items[0].periodLabel)).json();
      assert.equal(report.report.portfolio.status, "completed");
      assert.equal(report.report.portfolio.mode, "test");
      assert.ok((await (await get("/api/v1/methodology")).json()).methodology.label.startsWith("SHADOW / SIMULATED"));
      assert.ok((await get("/api/v1/data-quality")).ok);
      // 45: no internal identifiers or private fields leak.
      const blob = JSON.stringify([all, months, report]);
      for (const uuid of inputs.signalUuidByKey.values()) assert.ok(!blob.includes(uuid), "no internal UUIDs");
      for (const key of inputs.signalUuidByKey.keys()) assert.ok(!blob.includes(key), "no internal signal keys");
      for (const field of ["user", "account", "balance", "apiKey", "password", "journal", "watchlist"]) assert.ok(!new RegExp('"' + field, "i").test(blob), field);
      return { signals: all, months: months.items };
    } finally {
      await new Promise(resolve => server.close(resolve));
      await readerDb.close();
    }
  };
  const before = await snapshotApi();

  // ---- worker restart: new connection pool, rerun everything ----
  await db.close();
  db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 6 });
  await forward();
  const rerun = await runReportSchedulerPass(testCtx(), { asOfMs: LAST_CLOSE, owner: "e2e-restarted" });
  assert.deepEqual([rerun.jobsCreated, rerun.completed.length, rerun.failed.length], [0, 0, 0], "nothing to redo after restart");
  const regenerated = await generateReport(testCtx(), parsePeriod("month", before.months[0].periodLabel), LAST_CLOSE);
  assert.equal(regenerated.status, "existing", "regeneration after restart reproduces the same snapshot");
  const pub2 = await buildPublication(testCtx(), "test_demo", LAST_CLOSE, "e2e-restarted");
  assert.deepEqual([pub2.status, pub2.publicationId], ["existing", pub1.publicationId], "identical publication");
  const after = await snapshotApi();
  assert.deepEqual(after, before, "identical API output after database reload and worker restart");
  // The portfolio recomputed from the reloaded database equals the stored run exactly.
  const reloaded = await loadForwardInputs(db);
  assert.deepEqual([...reloaded.signalUuidByKey.keys()], [...inputs.signalUuidByKey.keys()]);
  const stored = (await db.query("SELECT result_hash FROM vie.portfolio_runs WHERE run_key = $1", [regenerated.built.portfolioRun.runKey])).rows[0];
  assert.equal(stored.result_hash, regenerated.built.portfolioRun.resultHash);
});

test("operator CLI: policy draft, report scheduling, publication and viewer grants", async () => {
  await pipeline();
  const env = { ...process.env, DATABASE_URL: url, VIE_DATABASE_SSL_MODE: "disable", VIE_LOG_LEVEL: "error",
    VIE_COST_FEE_BPS: COSTS.feeBpsPerSide, VIE_COST_HALF_SPREAD_BPS: COSTS.halfSpreadBps, VIE_COST_SLIPPAGE_BPS: COSTS.slippageBpsPerSide, VIE_COST_LABEL: COSTS.label };
  const cli = (...args) => {
    const run = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), ...args], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    return JSON.parse(run.stdout);
  };
  const draft = cli("policy:draft");
  assert.equal(draft.status, "awaiting_owner_approval");
  assert.equal(draft.startingCapital, null, "no invented owner values");
  const asOf = new Date(LAST_CLOSE).toISOString();
  const official = cli("reports:schedule", "--as-of", asOf, "--kinds", "month");
  assert.equal(official.failed.length, 0);
  const jobs = cli("reports:status").jobs;
  assert.ok(jobs.length > 0 && jobs.every(j => j.status === "completed"));
  // Regenerating a scheduled (completed) period reproduces the same snapshot; the official policy is not configured.
  const generated = cli("reports:generate", "--kind", "month", "--label", jobs[0].label, "--as-of", asOf);
  assert.equal(generated.portfolio, "not_configured");
  assert.equal(generated.status, "existing");
  const tested = cli("reports:schedule", "--as-of", asOf, "--kinds", "month", "--test-policy-file", policyFile);
  assert.equal(tested.failed.length, 0, JSON.stringify(tested.failed.slice(0, 2)));
  const published = cli("publication:build", "--mode", "test_demo", "--as-of", asOf, "--test-policy-file", policyFile);
  assert.ok(published.signalCount > 0 && published.snapshotCount > 0);
  const refused = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), "publication:build", "--mode", "production", "--as-of", asOf], { env, encoding: "utf8" });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /refuses synthetic|Production publication refused for series [0-9a-f-]+: entitlement_purpose_private_forward_research/);
  const prodTest = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), "reports:schedule", "--test-policy-file", policyFile], { env: { ...env, VIE_ENVIRONMENT: "production" }, encoding: "utf8" });
  assert.notEqual(prodTest.status, 0);
  assert.match(prodTest.stderr, /refused in production/);
  const grant = cli("viewer:grant", "--label", "cli viewer", "--days", "7");
  assert.match(grant.token, /^vie_view_/);
  assert.equal(cli("viewer:list").grants.some(g => JSON.stringify(g).includes(grant.token)), false, "the token is never listed");
  assert.equal(cli("viewer:revoke", "--grant-id", grant.grantId, "--reason", "test").revoked, true);
  assert.equal((await db.query("SELECT vie_pub.viewer_token_valid(encode(sha256(convert_to($1, 'UTF8')), 'hex')) AS v", [grant.token])).rows[0].v, false);
});

test("owner approval flow: periods before an approved policy's effective date stay not_configured; later periods use the approved version", async () => {
  await pipeline();
  const effective = Date.UTC(2025, 2, 1); // 1 March 2025 (inside the fixture history)
  // TEST FIXTURE standing in for an owner decision, in a disposable test database only.
  const approved = { ...testPolicy(), policyId: "vie-benchmark", version: "fixture-approved-1", purpose: "official", status: "approved",
    description: "TEST FIXTURE: simulated owner approval for the approval-flow test", effectiveFromMs: effective,
    approval: { approvedBy: "test-fixture-owner", approvedAtMs: effective } };
  await new BenchmarkPolicyRepository(db).register(approved, "test");
  const pass = await runReportSchedulerPass(officialCtx(), { asOfMs: LAST_CLOSE, owner: "approval", kinds: ["month"] });
  assert.equal(pass.failed.length, 0);
  const rows = (await db.query("SELECT period_label, policy_version, portfolio_status, portfolio_mode FROM vie.report_snapshots ORDER BY period_start")).rows;
  assert.ok(rows.length >= 3);
  for (const row of rows) {
    const end = parsePeriod("month", row.period_label).endMs;
    if (end < effective) assert.deepEqual([row.policy_version, row.portfolio_status], ["draft-1", "not_configured"], row.period_label);
    else assert.deepEqual([row.policy_version, row.portfolio_status, row.portfolio_mode], ["fixture-approved-1", "completed", "official"], row.period_label);
  }
  const pub = await buildPublication(officialCtx(), "test_demo", LAST_CLOSE, "approval");
  assert.equal(pub.snapshotCount, rows.length, "exactly one published snapshot per period");
});
