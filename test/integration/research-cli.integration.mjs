import assert from "node:assert/strict";
import { approvedEntitlement } from "./rights-fixtures.mjs";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CandleRepository, FundingRepository, Database, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { defaultS05Config } from "../../packages/research/dist/index.js";
import { qualifyFundingForResearch, runPersistedBacktest, runPersistedWalkForward } from "../../apps/worker/dist/research-service.js";
import { COSTS, DAY, FILL, T0, candlesFromCloses, choppyDeclineCloses, series, trendCloses } from "../helpers/candles.mjs";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 4 });
test.after(async () => { await db.close(); });

const closes = [...trendCloses(380, 60, 60), ...choppyDeclineCloses().slice(380)];
const candles = candlesFromCloses(closes);

async function fresh() {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(path.join(ROOT, "db/migrations")));
}

test("funding persistence is idempotent across NUMERIC scale and preserves rate/mark-price conflicts", async () => {
  await fresh();
  const entitlementId = await approvedEntitlement(db, {
    provider: "bybit", venue: "bybit", product: "linear_perpetual",
    dataset: "funding_history", channel: "public_rest",
    purpose: "private_historical_research", terms: "funding-history-repository-test"
  });
  const repo = new FundingRepository(db);
  const series = await repo.ensureSeries({
    venue: "bybit", symbol: "BTCUSDT", provider: "bybit",
    sourceEndpoint: "https://api.bybit.com/v5/market/funding/history"
  });
  await repo.attachEntitlement(series.seriesId, entitlementId);
  const attached = await repo.getSeries(series.seriesId);
  const first = await repo.insertRates(attached, [{ fundingTimeMs: T0, rate: "0.0001", markPrice: "90000.00" }], "fixture:first", "a".repeat(64));
  const duplicate = await repo.insertRates(attached, [{ fundingTimeMs: T0, rate: "0.000100000000000000000000000000", markPrice: "90000.0000" }], "fixture:duplicate", "b".repeat(64));
  const conflict = await repo.insertRates(attached, [{ fundingTimeMs: T0, rate: "0.0001", markPrice: "90100" }], "fixture:mark-conflict", "c".repeat(64));
  const conflictAgain = await repo.insertRates(attached, [{ fundingTimeMs: T0, rate: "0.0001", markPrice: "90100.000" }], "fixture:mark-conflict", "c".repeat(64));
  assert.deepEqual(first, { inserted: 1, identicalDuplicates: 0, conflicts: 0 });
  assert.deepEqual(duplicate, { inserted: 0, identicalDuplicates: 1, conflicts: 0 });
  assert.deepEqual(conflict, { inserted: 0, identicalDuplicates: 0, conflicts: 1 });
  assert.deepEqual(conflictAgain, { inserted: 0, identicalDuplicates: 0, conflicts: 1 });
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.funding_rate_conflicts")).rows[0].n, 1,
    "re-importing the same conflicting page must not duplicate conflict evidence");
  const rates = await repo.listRates(series.seriesId);
  assert.deepEqual(rates, [{ fundingTimeMs: T0, rate: "0.0001", markPrice: "90000" }]);
  const status = await repo.status(series.seriesId);
  const invalidMarkPrices = [
    { value: "0", reason: /Funding mark price must be positive/ },
    { value: "-90000", reason: /plain non-negative decimal/ },
    { value: "1e3", reason: /plain non-negative decimal/ },
    { value: "123456789012345678901", reason: /NUMERIC\(50,30\) precision/ },
    { value: "1." + "1".repeat(31), reason: /NUMERIC\(50,30\) precision/ }
  ];
  for (const [index, invalid] of invalidMarkPrices.entries()) {
    await assert.rejects(
      () => repo.insertRates(
        attached,
        [{ fundingTimeMs: T0 + (index + 1) * 60_000, rate: "0.0001", markPrice: invalid.value }],
        "fixture:invalid-mark:" + index,
        "d".repeat(64)
      ),
      invalid.reason
    );
  }
  const afterInvalid = await repo.status(series.seriesId);
  assert.equal(afterInvalid.rows, 1, "invalid mark prices must not persist");
  assert.equal(afterInvalid.conflicts, 1);
  assert.equal(afterInvalid.cadenceUniform, null, "one timestamp is insufficient to infer cadence");
});

test("Binance USD-M funding is available only with approved B10 scope, full boundaries and uniform observed cadence", async () => {
  await fresh();
  const entitlementId = await approvedEntitlement(db, {
    provider: "binance", venue: "binance", product: "linear_perpetual",
    dataset: "funding_history", channel: "public_rest",
    purpose: "private_historical_research", terms: "binance-funding-research-input-v1"
  });
  const fundingRepo = new FundingRepository(db);
  const fundingSeries = await fundingRepo.ensureSeries({
    venue: "binance", symbol: "BTCUSDT", provider: "binance",
    sourceEndpoint: "https://fapi.binance.com/fapi/v1/fundingRate"
  });
  await fundingRepo.attachEntitlement(fundingSeries.seriesId, entitlementId);

  const perpKey = series({ venue: "binance", productType: "linear_perpetual", symbol: "BTCUSDT" });
  const candleRepo = new CandleRepository(db);
  const candleSeries = await candleRepo.ensureSeries(perpKey, "fixture", "fixture", null);
  const perpCandles = candlesFromCloses(closes, { seriesKey: perpKey });
  await candleRepo.insertCandles(candleSeries, perpCandles, "fixture:binance-linear", perpCandles.at(-1).closeTimeMs);

  const now = Date.now();
  const fromMs = T0 + 370 * DAY;
  const untilMs = perpCandles.at(-1).closeTimeMs;
  const intervalMs = 8 * 60 * 60_000;
  const paddedStart = fromMs - 7 * DAY;
  const paddedEnd = Math.min(untilMs + 7 * DAY, now);
  const rateRows = [];
  for (let at = paddedStart; at <= paddedEnd; at += intervalMs) {
    rateRows.push({ fundingTimeMs: at, rate: "0.0001", markPrice: "90000.00" });
  }
  const pageHash = "7".repeat(64);
  const sourceRef = "binance-funding-history:BTCUSDT:startTime=" + paddedStart +
    ":endTime=" + paddedEnd + ":sha256=" + pageHash;
  await fundingRepo.insertRates(fundingSeries, rateRows, sourceRef, pageHash);

  const qualified = await qualifyFundingForResearch(db, candleSeries, fromMs, untilMs, now);
  assert.equal(qualified.funding.status, "available");
  assert.equal(qualified.qualification.status, "available");
  assert.equal(qualified.qualification.intervalMinutes, 480);
  assert.equal(qualified.qualification.markPriceCount, rateRows.length);
  assert.equal(qualified.qualification.fundingEntitlementId, entitlementId);
  assert.equal(qualified.qualification.metadataEntitlementId, null, "Binance funding must not depend on Bybit's Y11 metadata scope");
  assert.ok(qualified.qualification.rateSha256);
  if (qualified.funding.status !== "available") throw new Error("Binance funding should qualify with the complete fixture history.");
  assert.equal(qualified.funding.evidence.entitlementId, entitlementId);
  assert.equal(qualified.funding.evidence.metadataEntitlementId, null);
  assert.equal(qualified.funding.evidence.rateCount, rateRows.length);
  assert.equal(qualified.funding.evidence.markPriceCount, rateRows.length);
  assert.equal(qualified.funding.rates[0].markPrice, "90000");
  assert.equal(qualified.funding.evidence.metadataSnapshotId, null);

  const reports = await runPersistedBacktest(db, {
    series: candleSeries, config: defaultS05Config("1d"), costs: COSTS, fill: FILL,
    fromMs, toMs: untilMs, split: null, runKeyPrefix: "it-binance-funded-backtest"
  });
  assert.equal(reports[0].fundingQualification.status, "available");
  const persisted = (await db.query(
    `SELECT funding_status, manifest->'fundingEvidence' AS evidence
       FROM vie.research_runs WHERE run_key LIKE 'it-binance-funded-backtest:full_period:%'`
  )).rows[0];
  assert.equal(persisted.funding_status, "available");
  assert.equal(persisted.evidence.entitlementId, entitlementId);
  assert.equal(persisted.evidence.metadataEntitlementId, null);
  assert.equal(persisted.evidence.rateSha256, qualified.funding.evidence.rateSha256);

  const gapEntitlement = await approvedEntitlement(db, {
    provider: "binance", venue: "binance", product: "linear_perpetual",
    dataset: "funding_history", channel: "public_rest",
    purpose: "private_historical_research", terms: "binance-funding-gap-test-v1"
  });
  const gapSeries = await fundingRepo.ensureSeries({
    venue: "binance", symbol: "ETHUSDT", provider: "binance",
    sourceEndpoint: "https://fapi.binance.com/fapi/v1/fundingRate"
  });
  await fundingRepo.attachEntitlement(gapSeries.seriesId, gapEntitlement);
  const gapRows = rateRows.filter((_, index) => index !== 20);
  const gapHash = "8".repeat(64);
  const gapRef = "binance-funding-history:ETHUSDT:startTime=" + paddedStart +
    ":endTime=" + paddedEnd + ":sha256=" + gapHash;
  await fundingRepo.insertRates(gapSeries, gapRows, gapRef, gapHash);
  const gapCandles = await candleRepo.ensureSeries(series({ venue: "binance", productType: "linear_perpetual", symbol: "ETHUSDT" }), "fixture", "fixture", null);
  const gap = await qualifyFundingForResearch(db, gapCandles, fromMs, untilMs, now);
  assert.equal(gap.funding.status, "unavailable");
  assert.match(gap.qualification.reason, /funding_history_cadence_gap/);
});

test("Bybit funding is available to historical replay only with both rights scopes, fresh metadata and gap-free boundary coverage", async () => {
  await fresh();
  const fundingEntitlement = await approvedEntitlement(db, {
    provider: "bybit", venue: "bybit", product: "linear_perpetual",
    dataset: "funding_history", channel: "public_rest",
    purpose: "private_historical_research", terms: "funding-research-input-v1"
  });
  const metadataEntitlement = await approvedEntitlement(db, {
    provider: "bybit", venue: "bybit", product: "linear_perpetual",
    dataset: "instrument_metadata", channel: "public_rest",
    purpose: "private_historical_research", terms: "funding-interval-metadata-v1"
  });
  const fundingRepo = new FundingRepository(db);
  const fundingSeries = await fundingRepo.ensureSeries({
    venue: "bybit", symbol: "BTCUSDT", provider: "bybit",
    sourceEndpoint: "https://api.bybit.com/v5/market/funding/history"
  });
  await fundingRepo.attachEntitlement(fundingSeries.seriesId, fundingEntitlement);

  const now = Date.now();
  const perpKey = series({ venue: "bybit", productType: "linear_perpetual", symbol: "BTCUSDT" });
  const candleRepo = new CandleRepository(db);
  const candleSeries = await candleRepo.ensureSeries(perpKey, "fixture", "fixture", null);
  const perpCandles = candlesFromCloses(closes, { seriesKey: perpKey });
  await candleRepo.insertCandles(candleSeries, perpCandles, "fixture:linear", perpCandles.at(-1).closeTimeMs);

  const btcMetadata = await fundingRepo.persistBybitMetadataSnapshot({
    symbol: "BTCUSDT", fundingIntervalMinutes: 480, launchTimeMs: T0 - 100 * DAY,
    sourceEndpoint: "https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=BTCUSDT",
    payloadSha256: "d".repeat(64), entitlementId: metadataEntitlement, fetchedAtMs: now
  });

  const fromMs = T0 + 370 * DAY;
  const untilMs = perpCandles.at(-1).closeTimeMs;
  const intervalMs = 8 * 60 * 60_000;
  const rateRows = [];
  for (let at = fromMs - intervalMs; at <= untilMs + intervalMs; at += intervalMs) {
    rateRows.push({ fundingTimeMs: at, rate: "0.0001" });
  }
  const btcPageHash = "e".repeat(64);
  const btcSourceRef = "bybit-funding-history:BTCUSDT:endTime=" + (untilMs + intervalMs) + ":sha256=" + btcPageHash;
  await fundingRepo.insertRates(fundingSeries, rateRows, btcSourceRef, btcPageHash);

  const qualified = await qualifyFundingForResearch(db, candleSeries, fromMs, untilMs, now);
  assert.equal(qualified.funding.status, "available");
  assert.equal(qualified.qualification.status, "available");
  assert.equal(qualified.qualification.intervalMinutes, 480);
  assert.ok(qualified.funding.status === "available" && qualified.funding.rates.length >= 3);
  if (qualified.funding.status !== "available") throw new Error("Funding source should be available for this test.");
  assert.equal(btcMetadata.entitlementId, metadataEntitlement);
  assert.equal(btcMetadata.payloadSha256, "d".repeat(64));
  assert.equal(qualified.funding.evidence.entitlementId, fundingEntitlement);
  assert.equal(qualified.funding.evidence.metadataEntitlementId, metadataEntitlement);
  assert.equal(qualified.funding.evidence.metadataSnapshotId, btcMetadata.snapshotId);
  assert.equal(qualified.funding.evidence.metadataSourceEndpoint, btcMetadata.sourceEndpoint);
  assert.equal(qualified.funding.evidence.metadataPayloadSha256, btcMetadata.payloadSha256);
  assert.equal(qualified.funding.evidence.rateCount, rateRows.length);

  const reports = await runPersistedBacktest(db, {
    series: candleSeries, config: defaultS05Config("1d"), costs: COSTS, fill: FILL,
    fromMs, toMs: untilMs, split: null, runKeyPrefix: "it-funded-backtest"
  });
  assert.equal(reports[0].fundingQualification.status, "available");
  const persisted = (await db.query(
    `SELECT funding_status, manifest->'fundingEvidence' AS evidence
       FROM vie.research_runs WHERE run_key LIKE 'it-funded-backtest:full_period:%'`
  )).rows[0];
  assert.equal(persisted.funding_status, "available");
  assert.equal(persisted.evidence.seriesId, fundingSeries.seriesId);
  assert.equal(persisted.evidence.metadataEntitlementId, metadataEntitlement);
  assert.equal(persisted.evidence.metadataSnapshotId, btcMetadata.snapshotId);
  assert.equal(persisted.evidence.metadataPayloadSha256, btcMetadata.payloadSha256);
  assert.equal(persisted.evidence.rateSha256, qualified.funding.evidence.rateSha256);
  assert.equal(reports[0].fundingQualification.fundingEntitlementId, fundingEntitlement);
  assert.equal(reports[0].fundingQualification.metadataEntitlementId, metadataEntitlement);
  assert.equal(reports[0].fundingQualification.metadataPayloadSha256, btcMetadata.payloadSha256);

  const gapSeries = await fundingRepo.ensureSeries({
    venue: "bybit", symbol: "ETHUSDT", provider: "bybit",
    sourceEndpoint: "https://api.bybit.com/v5/market/funding/history"
  });
  await fundingRepo.attachEntitlement(gapSeries.seriesId, fundingEntitlement);
  await fundingRepo.persistBybitMetadataSnapshot({
    symbol: "ETHUSDT", fundingIntervalMinutes: 480, launchTimeMs: T0 - 100 * DAY,
    sourceEndpoint: "https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=ETHUSDT",
    payloadSha256: "f".repeat(64), entitlementId: metadataEntitlement, fetchedAtMs: now
  });
  const gapRows = rateRows.filter((_, index) => index !== 5);
  const gapPageHash = "9".repeat(64);
  const gapSourceRef = "bybit-funding-history:ETHUSDT:endTime=" + (untilMs + intervalMs) + ":sha256=" + gapPageHash;
  await fundingRepo.insertRates(gapSeries, gapRows, gapSourceRef, gapPageHash);
  const gapCandles = await candleRepo.ensureSeries(series({ venue: "bybit", productType: "linear_perpetual", symbol: "ETHUSDT" }), "fixture", "fixture", null);
  const gap = await qualifyFundingForResearch(db, gapCandles, fromMs, untilMs, now);
  assert.equal(gap.funding.status, "unavailable");
  assert.match(gap.qualification.reason, /funding_history_cadence_gap/);

  const noMetadataSeries = await fundingRepo.ensureSeries({
    venue: "bybit", symbol: "SOLUSDT", provider: "bybit",
    sourceEndpoint: "https://api.bybit.com/v5/market/funding/history"
  });
  await fundingRepo.attachEntitlement(noMetadataSeries.seriesId, fundingEntitlement);
  const noMetadataCandles = await candleRepo.ensureSeries(series({ venue: "bybit", productType: "linear_perpetual", symbol: "SOLUSDT" }), "fixture", "fixture", null);
  const noMetadata = await qualifyFundingForResearch(db, noMetadataCandles, fromMs, untilMs, now);
  assert.equal(noMetadata.funding.status, "unavailable");
  assert.equal(noMetadata.qualification.reason, "funding_interval_metadata_missing");

  // A newer pending Y11 record supersedes an older approved metadata entitlement.
  const staleMetadataSeries = await fundingRepo.ensureSeries({
    venue: "bybit", symbol: "XRPUSDT", provider: "bybit",
    sourceEndpoint: "https://api.bybit.com/v5/market/funding/history"
  });
  await fundingRepo.attachEntitlement(staleMetadataSeries.seriesId, fundingEntitlement);
  await fundingRepo.persistBybitMetadataSnapshot({
    symbol: "XRPUSDT", fundingIntervalMinutes: 480, launchTimeMs: T0 - 100 * DAY,
    sourceEndpoint: "https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=XRPUSDT",
    payloadSha256: "8".repeat(64), entitlementId: metadataEntitlement, fetchedAtMs: now
  });
  await db.query(
    `INSERT INTO vie.provider_entitlements
      (provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status)
     VALUES ('bybit','bybit','linear_perpetual','instrument_metadata','public_rest','private_historical_research',
       vie.current_territory(),'newer-pending-metadata-entitlement','pending_written_clarification')`
  );
  const staleMetadataCandles = await candleRepo.ensureSeries(series({ venue: "bybit", productType: "linear_perpetual", symbol: "XRPUSDT" }), "fixture", "fixture", null);
  const staleMetadata = await qualifyFundingForResearch(db, staleMetadataCandles, fromMs, untilMs, now);
  assert.equal(staleMetadata.funding.status, "unavailable");
  assert.match(staleMetadata.qualification.reason, /instrument_metadata_rights_refused/);

  // Likewise, a newer pending Y6 record supersedes the entitlement already attached to BTCUSDT.
  await db.query(
    `INSERT INTO vie.provider_entitlements
      (provider,venue,product_type,dataset,access_channel,purpose,territory_code,terms_version,rights_status)
     VALUES ('bybit','bybit','linear_perpetual','funding_history','public_rest','private_historical_research',
       vie.current_territory(),'newer-pending-funding-entitlement','pending_written_clarification')`
  );
  const staleFunding = await qualifyFundingForResearch(db, candleSeries, fromMs, untilMs, now);
  assert.equal(staleFunding.funding.status, "unavailable");
  assert.match(staleFunding.qualification.reason, /funding_history_rights_refused/);
});
test("persisted chronological split and walk-forward runs keep segments separate", async () => {
  await fresh();
  const repo = new CandleRepository(db);
  const record = await repo.ensureSeries(series(), "fixture", "fixture", null);
  await repo.insertCandles(record, candles, "fixture", candles.at(-1).closeTimeMs);
  const end = candles.at(-1).closeTimeMs;
  const reports = await runPersistedBacktest(db, { series: record, config: defaultS05Config("1d"), costs: COSTS, fill: FILL,
    fromMs: T0 + 370 * DAY, toMs: end, split: { trainFraction: 0.5, validationFraction: 0.25 }, runKeyPrefix: "it-split" });
  assert.deepEqual(reports.map(r => r.window.label), ["train", "validation", "out_of_sample"]);
  const runs = (await db.query("SELECT window_label, window_start, window_end FROM vie.research_runs ORDER BY window_start")).rows;
  for (let i = 1; i < runs.length; i += 1) assert.ok(runs[i - 1].window_end.getTime() <= runs[i].window_start.getTime(), "segments do not overlap");
  assert.ok(reports.every(r => r.summary.sampleAdequacy === "statistically_insufficient"));
  const again = await runPersistedBacktest(db, { series: record, config: defaultS05Config("1d"), costs: COSTS, fill: FILL,
    fromMs: T0 + 370 * DAY, toMs: end, split: { trainFraction: 0.5, validationFraction: 0.25 }, runKeyPrefix: "it-split" });
  assert.ok(again.every(r => r.status === "already_persisted"));

  const wf = await runPersistedWalkForward(db, { series: record, grid: [defaultS05Config("1d"), { ...defaultS05Config("1d"), entryScoreThreshold: "0.7", exitScoreThreshold: "0.2" }],
    costs: COSTS, fill: FILL, fromMs: T0 + 370 * DAY, toMs: end, trainMs: 80 * DAY, testMs: 40 * DAY, minimumTrainingTrades: 1, runKeyPrefix: "it-wf" });
  assert.ok(wf.folds.length >= 1);
  const kinds = (await db.query("SELECT DISTINCT run_kind FROM vie.research_runs ORDER BY 1")).rows.map(r => r.run_kind);
  assert.ok(kinds.includes("backtest"));
  assert.ok(wf.folds.every(f => f.persisted === null || f.persisted === "created"));
});

test("operator CLI: fixture series, CSV import, S05 research run and report", async () => {
  await fresh();
  const dir = mkdtempSync(path.join(tmpdir(), "vie-cli-"));
  const csv = path.join(dir, "BTCUSDT-1d.csv");
  writeFileSync(csv, candles.map(c => [c.openTimeMs, c.open, c.high, c.low, c.close, c.baseVolume, c.closeTimeMs - 1, c.quoteVolume, c.tradeCount, "0", "0", "0"].join(",")).join("\n"));
  const env = { ...process.env, DATABASE_URL: url, VIE_DATABASE_SSL_MODE: "disable", VIE_LOG_LEVEL: "error" };
  const cli = (...args) => {
    const run = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), ...args], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    return JSON.parse(run.stdout);
  };
  const raw = (...args) => spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/admin.js"), ...args], { env, encoding: "utf8" });

  // The dedicated Bybit metadata command must refuse before network access when
  // the exact instrument_metadata scope is absent in the current territory.
  const refusedMetadataFetch = raw("funding:metadata:fetch", "--symbol", "BTCUSDT");
  assert.notEqual(refusedMetadataFetch.status, 0);
  assert.match(refusedMetadataFetch.stderr, /instrument_metadata_entitlement_missing/);

  // Engineering flow on SYNTHETIC fixture data (no rights needed; never publishable).
  const created = cli("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "BTCUSDT", "--timeframe", "1d", "--source", "fixture");
  const imported = cli("candles:import", "--series-id", created.seriesId, "--file", csv);
  assert.equal(imported.inserted, candles.length);
  const status = cli("candles:status", "--series-id", created.seriesId);
  assert.equal(status[0].status.missingCandles, 0);
  const refuse = raw("research:s05", "--series-id", created.seriesId, "--from", "2025-01-15T00:00:00Z", "--to", "2025-06-01T00:00:00Z");
  assert.notEqual(refuse.status, 0, "a research run without explicit costs (or --no-costs) is refused");
  const reports = cli("research:s05", "--series-id", created.seriesId, "--from", new Date(T0 + 370 * DAY).toISOString(), "--to", new Date(candles.at(-1).closeTimeMs).toISOString(),
    "--fee-bps", "10", "--half-spread-bps", "1", "--slippage-bps", "2");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].summary.basis, "net");
  const report = cli("research:report", "--run-key", reports[0].runKey);
  assert.equal(report.ledgerTotals.closed, reports[0].summary.completed);
  assert.match(report.label, /SIMULATED, NOT VALIDATED/);
  const blocked = raw("candles:collect", "--series-id", created.seriesId, "--mode", "historical");
  assert.equal(blocked.status, 3);
  assert.equal(JSON.parse(blocked.stdout).status, "refused_rights", "fixture data never triggers exchange collection");
  assert.equal(JSON.parse(blocked.stdout).plan.refusal, "series_not_exchange_rest");

  // Rights register v2: recorded as current (non-approved) states only.
  cli("rights:operating-profile", "--territory", "ZZ", "--location-label", "ci", "--location-kind", "ci");
  const synced = cli("rights:sync-register", "--file", path.join(ROOT, "config/market-data-rights-register.v2.json"), "--territory", "ZZ");
  assert.ok(synced.recorded >= 10);
  assert.ok(synced.rows.every(r => !r.status.startsWith("approved")), "register sync never approves");
  assert.ok(synced.skipped.some(s => s.startsWith("B9-binance-usdm-leverage-bracket")), "signed leverageBracket is never registered for use");
  assert.equal(cli("rights:sync-register", "--file", path.join(ROOT, "config/market-data-rights-register.v2.json"), "--territory", "ZZ").recorded, 0, "idempotent");
  const listed = cli("rights:list");
  assert.ok(listed.entitlements.every(e => !String(e.permission_state).startsWith("approved")));
  const cddRegistered = listed.entitlements.filter(e => e.provider === "cryptodatadownload");
  assert.deepEqual(cddRegistered.map(e => e.product_type).sort(), ["linear_perpetual", "spot"]);
  assert.ok(cddRegistered.every(e => e.access_channel === "archive_download" && e.purpose === "private_historical_research"
    && e.permission_state === "pending_written_clarification"), "CDD sources are recorded as pending, never auto-approved");
  const bybit = listed.entitlements.filter(e => e.provider === "bybit");
  assert.ok(bybit.filter(e => e.territory_code === "ZZ").every(e => e.permission_state === "pending_written_clarification"));
  assert.ok(bybit.filter(e => e.territory_code === "NG" && ["private_forward_research", "third_party_display"].includes(e.purpose))
    .every(e => e.permission_state === "owner_risk_accepted_pending_provider_review"));
  assert.ok(bybit.filter(e => e.territory_code === "NG" && e.dataset === "ticker_24h" && e.purpose === "internal_derivation")
    .every(e => e.permission_state === "owner_risk_accepted_pending_provider_review"));
  assert.ok(bybit.every(e => !String(e.permission_state).startsWith("approved")), "owner risk is never presented as provider approval");

  // Bybit API benchmarking / connectivity probes are refused without written permission (API Terms 6.6).
  for (const command of ["qualify:benchmark", "qualify:connectivity"]) {
    const run = raw(command, "--venue", "bybit", "--product", "linear_perpetual");
    assert.equal(run.status, 3, run.stderr);
    assert.equal(JSON.parse(run.stdout).refusal, "bybit_api_terms_6_6_written_permission_required");
  }
  assert.equal(JSON.parse(raw("qualify:connectivity", "--venue", "binance", "--product", "spot").stdout).refusal, "service_monitoring_not_permitted_in_register");

  // Archive import needs its own approved archive entitlement; Vision data is historical-only and never publishable.
  const archive = cli("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "ETHUSDT", "--timeframe", "1d", "--source", "local_import");
  const ethCsv = path.join(dir, "ETHUSDT-1d.csv");
  writeFileSync(ethCsv, readFileSync(csv, "utf8"));
  const noRights = raw("candles:import", "--series-id", archive.seriesId, "--file", ethCsv);
  assert.notEqual(noRights.status, 0);
  assert.match(noRights.stderr, /no_entitlement/);
  const forwardArchive = raw("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "ETHUSDT", "--timeframe", "1d", "--source", "local_import", "--purpose", "forward");
  assert.notEqual(forwardArchive.status, 0, "archives are never forward series");
  const vision = await approvedEntitlement(db, { provider: "binance-vision", dataset: "klines", channel: "archive_download", purpose: "private_historical_research", terms: "vision-test" });
  cli("candles:entitle-import", "--series-id", archive.seriesId, "--entitlement-id", vision);
  const eth = cli("candles:import", "--series-id", archive.seriesId, "--file", ethCsv);
  assert.equal(eth.inserted, candles.length);
  assert.equal(cli("rights:check", "--series-id", archive.seriesId).publicationRefusal, "archive_import_never_publishable");

  // CryptoDataDownload stays separate from Vision and requires a provider-matched entitlement.
  const cddSameKey = cli("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "ETHUSDT", "--timeframe", "1d",
    "--source", "local_import", "--provider", "cryptodatadownload");
  assert.notEqual(cddSameKey.seriesId, archive.seriesId, "archive providers keep separate series identities");
  const wrongProvider = raw("candles:entitle-import", "--series-id", cddSameKey.seriesId, "--entitlement-id", vision);
  assert.notEqual(wrongProvider.status, 0);
  assert.match(wrongProvider.stderr, /provider mismatch/);

  const cddSeries = cli("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "BTCUSDT", "--timeframe", "1d",
    "--source", "local_import", "--provider", "cryptodatadownload");
  const cddCsv = path.join(dir, "CDD-BTCUSDT-1d.csv");
  const cddRows = candles.map(c => [
    Math.floor(c.openTimeMs / 1000),
    new Date(c.openTimeMs).toISOString().slice(0, 19).replace("T", " "),
    "BTCUSDT", c.open, c.high, c.low, c.close, c.baseVolume, c.quoteVolume, c.tradeCount ?? 0
  ].join(","));
  writeFileSync(cddCsv, ["Unix Timestamp,Date,Symbol,Open,High,Low,Close,Volume (Crypto),Volume Base Ccy,Trade Count", ...cddRows].join("\n"));
  const wrongMarket = raw("candles:import", "--series-id", cddSeries.seriesId, "--file", cddCsv,
    "--format", "cryptodatadownload", "--market", "um");
  assert.notEqual(wrongMarket.status, 0);
  assert.match(wrongMarket.stderr, /does not match series product/);
  const cddNoRights = raw("candles:import", "--series-id", cddSeries.seriesId, "--file", cddCsv,
    "--format", "cryptodatadownload", "--market", "spot");
  assert.notEqual(cddNoRights.status, 0);
  assert.match(cddNoRights.stderr, /no_entitlement/);
  const cddEntitlement = await approvedEntitlement(db, {
    provider: "cryptodatadownload", dataset: "klines", channel: "archive_download",
    purpose: "private_historical_research", terms: "cdd-test-fixture"
  });
  cli("candles:entitle-import", "--series-id", cddSeries.seriesId, "--entitlement-id", cddEntitlement);
  const cddImport = cli("candles:import", "--series-id", cddSeries.seriesId, "--file", cddCsv,
    "--format", "cryptodatadownload", "--market", "spot");
  assert.equal(cddImport.provider, "cryptodatadownload");
  assert.equal(cddImport.market, "spot");
  assert.match(cddImport.sourceChecksum, /^[a-f0-9]{64}$/u);
  assert.equal(cddImport.inserted, candles.length);
  assert.equal(cli("rights:check", "--series-id", cddSeries.seriesId).publicationRefusal, "archive_import_never_publishable");

  // Binance Vision archive acquisition is likewise blocked before any network call without provider-specific rights.
  const visionSeries = cli("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "BTCUSDT", "--timeframe", "1d",
    "--source", "local_import", "--provider", "binance-vision");
  const refusedVisionBackfill = raw("candles:vision:backfill", "--series-id", visionSeries.seriesId, "--from", "2021-01-01", "--until", "2021-01-31");
  assert.notEqual(refusedVisionBackfill.status, 0);
  assert.match(refusedVisionBackfill.stderr, /refused before provider contact: no_entitlement/);

  // Bybit trade archive requests must also refuse before provider contact without a trades/archive entitlement.
  const bybitArchiveSeries = cli("candles:series", "--venue", "bybit", "--product", "spot", "--symbol", "BTCUSDT", "--timeframe", "1d",
    "--source", "local_import", "--provider", "bybit-public-trades");
  const refusedBybitArchive = raw("candles:bybit-trades:backfill", "--series-id", bybitArchiveSeries.seriesId,
    "--from", "2026-01-01", "--until", "2026-01-01");
  assert.notEqual(refusedBybitArchive.status, 0);
  assert.match(refusedBybitArchive.stderr, /refused before provider contact: no_entitlement/);

  // Funding history uses a separate funding_history/public_rest entitlement, not klines or trades.
  const bybitFundingSeries = cli("funding:series", "--venue", "bybit", "--symbol", "BTCUSDT");
  const refusedBybitFunding = raw("funding:bybit:backfill", "--series-id", bybitFundingSeries.seriesId,
    "--from", "2026-01-01", "--until", "2026-01-02");
  assert.notEqual(refusedBybitFunding.status, 0);
  assert.match(refusedBybitFunding.stderr, /refused before provider contact: funding_history_entitlement_missing/);

  // Even after funding history itself is approved, the separate instrument-metadata scope must block provider contact.
  const fundingApproved = await approvedEntitlement(db, {
    provider: "bybit", venue: "bybit", product: "linear_perpetual",
    dataset: "funding_history", channel: "public_rest",
    purpose: "private_historical_research", terms: "cli-funding-approved"
  });
  await new FundingRepository(db).attachEntitlement(bybitFundingSeries.seriesId, fundingApproved);
  const refusedMetadataBackfill = raw("funding:bybit:backfill", "--series-id", bybitFundingSeries.seriesId,
    "--from", "2026-01-01", "--until", "2026-01-02");
  assert.notEqual(refusedMetadataBackfill.status, 0);
  assert.match(refusedMetadataBackfill.stderr, /instrument_metadata_entitlement_missing|instrument_metadata_rights_refused/);
  const refusedMetadataFetch = raw("funding:metadata:fetch", "--symbol", "BTCUSDT");
  assert.notEqual(refusedMetadataFetch.status, 0);
  assert.match(refusedMetadataFetch.stderr, /instrument_metadata_entitlement_missing|no_entitlement|rights/);

  // Binance USD-M funding must refuse before network contact without a latest B10 entitlement.
  const binanceFundingSeries = cli("funding:series", "--venue", "binance", "--symbol", "BTCUSDT");
  const refusedBinanceFunding = raw("funding:binance:backfill", "--series-id", binanceFundingSeries.seriesId,
    "--from", "2026-01-01", "--until", "2026-01-02");
  assert.notEqual(refusedBinanceFunding.status, 0);
  assert.match(refusedBinanceFunding.stderr, /funding_history_entitlement_missing/);

  // Authenticated CDD API backfill must validate the exact archive entitlement
  // before reading a secret or opening a provider connection.
  const cddApiSeries = cli("candles:series", "--venue", "binance", "--product", "spot", "--symbol", "ETHUSDT", "--timeframe", "1d",
    "--source", "local_import", "--provider", "cryptodatadownload");
  const refusedApiBackfill = raw("candles:cdd:backfill", "--series-id", cddApiSeries.seriesId,
    "--from", "2021-01-06", "--until", "2026-11-30");
  assert.notEqual(refusedApiBackfill.status, 0);
  assert.match(refusedApiBackfill.stderr, /refused before provider contact: no_entitlement/);

  // Coverage report: deterministic, stored once per content.
  const cov1 = cli("qualify:coverage", "--series-id", archive.seriesId);
  const cov2 = cli("snapshot:create", "--series-id", archive.seriesId);
  assert.equal(cov1.reportHash, cov2.reportHash);
  assert.equal(cov2.status, "existing");
  assert.equal(cov1.report.integrity.status, "pass");
  assert.equal(cov1.report.dataClass, "local_import");

  // Real-data S05 needs the frozen protocol, and this short synthetic-shaped history is insufficient for it.
  const noProtocol = raw("research:s05", "--series-id", archive.seriesId, "--from", new Date(T0 + 370 * DAY).toISOString(), "--to", new Date(candles.at(-1).closeTimeMs).toISOString(),
    "--fee-bps", "10", "--half-spread-bps", "1", "--slippage-bps", "2");
  assert.notEqual(noProtocol.status, 0);
  assert.match(noProtocol.stderr, /require --protocol/);
  const protocolPath = path.join(ROOT, "config/s05-real-data-protocol.v1.json");
  const readiness = cli("s05:readiness", "--series-id", archive.seriesId, "--protocol", protocolPath);
  assert.equal(readiness.eligible, false);
  assert.ok(readiness.reasons.some(r => r.startsWith("insufficient_")));
  const gated = raw("research:s05", "--series-id", archive.seriesId, "--protocol", protocolPath, "--from", "2020-01-01T00:00:00Z", "--to", "2023-12-31T00:00:00Z",
    "--fee-bps", "10", "--half-spread-bps", "1", "--slippage-bps", "2");
  assert.notEqual(gated.status, 0);
  assert.match(gated.stderr, /S05 evaluation refused: .*insufficient_/);
});
