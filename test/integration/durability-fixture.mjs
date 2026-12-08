/**
 * Representative TEST-ONLY database fixture spanning every subsystem:
 * forward-shadow signals (synthetic candles), lifecycle events, simulation,
 * a test-policy portfolio run and report, a test_demo publication, rights
 * evidence, a coverage report, notification outbox rows and alerts, audit.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HealthRegistry } from "../../packages/ingestion/dist/index.js";
import { CandleRepository, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { defaultS05Config } from "../../packages/research/dist/index.js";
import { periodOf } from "../../packages/performance/dist/index.js";
import { ForwardS05Runner } from "../../apps/worker/dist/research-service.js";
import { buildPublication, generateReport } from "../../apps/worker/dist/performance-service.js";
import { generateCoverage } from "../../apps/worker/dist/qualification-cli.js";
import { observeHealth } from "../../apps/worker/dist/notification-service.js";
import { COSTS, DAY, FILL, T0, candlesFromCloses, series, trendCloses } from "../helpers/candles.mjs";
import { silent } from "../helpers/fakes.mjs";
import { testPolicy } from "../helpers/performance.mjs";
import { approvedEntitlement } from "./rights-fixtures.mjs";

export const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");
export const SYMBOLS = ["BTCUSDT", "ETHUSDT"];
const candlesBySymbol = Object.fromEntries(SYMBOLS.map((symbol, k) => [symbol, candlesFromCloses(trendCloses().map(c => c * (k + 1)), { seriesKey: series({ symbol }) })]));
export const LAST_CLOSE = Math.max(...Object.values(candlesBySymbol).map(c => c.at(-1).closeTimeMs));
export const FORWARD_START = T0 + 380 * DAY;
export const TEST_POLICY = testPolicy();

export async function freshSchema(db) {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(MIGRATIONS));
}

export async function buildFixture(db, { full = true } = {}) {
  await freshSchema(db);
  const repo = new CandleRepository(db);
  const entitlement = await approvedEntitlement(db, { purpose: "private_forward_research", terms: "fixture-t1" });
  for (const symbol of SYMBOLS) {
    const record = await repo.ensureSeries(series({ symbol }), "exchange_rest", "binance", "https://api.binance.com/api/v3/klines", "private_forward_research");
    const enabled = await repo.setCollection(record.seriesId, true, entitlement, true);
    await repo.insertCandles(enabled, candlesBySymbol[symbol], "test", LAST_CLOSE);
  }
  for (const record of (await repo.listSeries()).filter(s => s.forwardEvaluationEnabled)) {
    await new ForwardS05Runner(db, { config: defaultS05Config("1d"), costs: COSTS, fill: FILL, forwardStartMs: FORWARD_START, freshnessGraceMs: 0,
      now: () => LAST_CLOSE + 60_000, health: new HealthRegistry(LAST_CLOSE), logger: silent }).runOnce(record);
  }
  if (!full) return { entitlement };
  const ctx = { db, costs: COSTS, fillModelVersion: "next-open-v1", policy: { mode: "test", policy: TEST_POLICY } };
  await generateReport(ctx, periodOf("year", FORWARD_START), LAST_CLOSE);
  await buildPublication(ctx, "test_demo", LAST_CLOSE, "fixture");
  const first = (await repo.listSeries())[0];
  await generateCoverage(db, first.seriesId);
  await observeHealth(db, { alertKey: "worker:fixture", component: "worker", state: "failing", detail: { summary: "fixture failure" }, recipientKey: "owner",
    environment: "test", nowMs: LAST_CLOSE, policy: { version: "t", approvedStrategies: [], dedupeWindowMs: 0, degradedDebounceMs: 0, failingDebounceMs: 0, repeatAfterMs: null, quietHoursUtc: null }, recordClass: "test_only" });
  await db.query("INSERT INTO vie.audit_events (actor_key, event_type, entity_type, entity_id) VALUES ('fixture', 'fixture_created', 'test', 'durability')");
  await db.query("INSERT INTO vie.runtime_health_samples (sampled_at, location_label, mode, sample) VALUES (now() - interval '400 days', 'fixture', 'safe', '{}'), (now(), 'fixture', 'safe', '{}')");
  return { entitlement };
}

/** A TEST-ONLY notification intent request (never deliverable in production). */
export function testIntent(key, overrides = {}) {
  return {
    idempotencyKey: key, sourceKind: "test", alertKey: null, strategyId: null, strategyVersion: null, notificationType: "test_message", channel: "telegram",
    recipientKey: "owner", templateVersion: "spatium-telegram-templates-v1", priority: "medium", payload: { key }, renderedText: "<b>[TEST ONLY — SYNTHETIC]</b> " + key,
    recordClass: "test_only", dataQualityState: "not_applicable", dataClass: null, sourceProvenance: { fixture: true }, deliveryPolicyVersion: "spatium-notification-policy-v1",
    maxAttempts: 3, initialStatus: "pending", suppressionReason: null, signalUuid: null, signalEventUuid: null, ...overrides
  };
}
