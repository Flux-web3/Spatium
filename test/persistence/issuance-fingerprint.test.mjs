// VIE-005: the issuance fingerprint covers every domain issuance field and the
// persistence context, normalises decimals exactly and ignores key order.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { ISSUANCE_FINGERPRINT_VERSION, issuanceFingerprint, issuanceFingerprintDocument } from "../../packages/persistence/dist/index.js";

const base = {
  issuance: {
    signalId: "s-1", strategyId: "VIE-S05", strategyVersion: "s05-v1", configHash: "c".repeat(64), venue: "binance", productType: "spot",
    symbol: "BTCUSDT", timeframe: "1d", direction: "long", issuedAtMs: 1_700_000_060_000, sourceCandleOpenTimeMs: 1_699_913_600_000,
    entryReferencePrice: "100.50", initialStopPrice: "90", quantity: "1", entryDeadlineMs: 1_700_086_400_000, dataSnapshotRef: "candles:abc"
  },
  candleSeriesId: "8A3F0E8E-0000-4000-8000-000000000001",
  recordClass: "forward_shadow",
  researchRunId: null,
  evidence: { runKey: "r", nested: { z: 1, a: [2, "x"] } },
  sourceReferences: ["candles:abc"]
};
const with_ = (patch, ctx = {}) => ({ ...base, ...ctx, issuance: { ...base.issuance, ...patch } });

test("fingerprint is SHA-256 hex, versioned and deterministic", () => {
  const fp = issuanceFingerprint(base);
  assert.match(fp, /^[0-9a-f]{64}$/);
  assert.equal(fp, issuanceFingerprint(structuredClone(base)));
  assert.equal(ISSUANCE_FINGERPRINT_VERSION, "vie-issuance-fingerprint-v1");
  assert.equal(issuanceFingerprintDocument(base).version, ISSUANCE_FINGERPRINT_VERSION);
  // Independently recomputable: canonical JSON (sorted keys) of the documented structure.
  const doc = issuanceFingerprintDocument(base);
  const canon = v => v === null || typeof v !== "object" ? JSON.stringify(v)
    : Array.isArray(v) ? "[" + v.map(canon).join(",") + "]"
    : "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  assert.equal(fp, createHash("sha256").update(canon(doc)).digest("hex"));
});

test("decimals are exact-normalised; key order, UUID case and JSON-equivalent evidence do not matter", () => {
  const fp = issuanceFingerprint(base);
  assert.equal(issuanceFingerprint(with_({ entryReferencePrice: "100.5", initialStopPrice: "90.000", quantity: "1.0" })), fp);
  assert.equal(issuanceFingerprint({ ...base, candleSeriesId: base.candleSeriesId.toLowerCase() }), fp);
  assert.equal(issuanceFingerprint({ ...base, evidence: { nested: { a: [2, "x"], z: 1 }, runKey: "r", dropped: undefined } }), fp);
  assert.equal(issuanceFingerprintDocument(base).issuance.entryReferencePrice, "100.5");
});

test("every domain issuance field changes the fingerprint", () => {
  const fp = issuanceFingerprint(base);
  const changes = {
    signalId: "s-2", strategyId: "VIE-S06", strategyVersion: "s05-v2", configHash: "d".repeat(64), venue: "bybit", productType: "linear_perpetual",
    symbol: "ETHUSDT", timeframe: "4h", direction: "short", issuedAtMs: base.issuance.issuedAtMs + 1, sourceCandleOpenTimeMs: base.issuance.sourceCandleOpenTimeMs + 1,
    entryReferencePrice: "100.51", initialStopPrice: "90.0001", quantity: "2", entryDeadlineMs: base.issuance.entryDeadlineMs + 1, dataSnapshotRef: "candles:xyz"
  };
  assert.deepEqual(Object.keys(changes).sort(), Object.keys(base.issuance).sort(), "the test covers every issuance field");
  for (const [field, value] of Object.entries(changes)) assert.notEqual(issuanceFingerprint(with_({ [field]: value })), fp, field);
});

test("every persistence-context field changes the fingerprint (including source reference order)", () => {
  const fp = issuanceFingerprint(base);
  const changes = {
    candleSeriesId: "8a3f0e8e-0000-4000-8000-000000000002", recordClass: "backtest", researchRunId: "00000000-0000-4000-8000-000000000001",
    evidence: { runKey: "r2", nested: { z: 1, a: [2, "x"] } }, sourceReferences: ["candles:abc", "manifest:m"]
  };
  for (const [field, value] of Object.entries(changes)) assert.notEqual(issuanceFingerprint({ ...base, [field]: value }), fp, field);
  const two = { ...base, sourceReferences: ["a", "b"] };
  assert.notEqual(issuanceFingerprint(two), issuanceFingerprint({ ...base, sourceReferences: ["b", "a"] }), "reference order is evidence");
  assert.notEqual(issuanceFingerprint({ ...base, evidence: { runKey: "r", nested: { z: 1, a: ["x", 2] } } }), fp, "array order inside evidence matters");
});
