import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalEventFingerprint, confidenceFromLineage, prepareEventVersion, eventAssetLinkFingerprint, resolveAlias,
  suggestClassification, extractTickerCandidates, findPossibleDuplicates, titleSimilarity,
} from "../../packages/fundamentals/dist/index.js";

test("events: fingerprint is stable across punctuation/case/asset order and refuses weak identity", () => {
  const a = canonicalEventFingerprint({ category: "CEX_LISTING", title: "Exchange LISTS Token!", eventOccurredAt: "2026-12-12T10:00:00Z", assetIds: ["b", "a"] });
  const b = canonicalEventFingerprint({ category: "CEX_LISTING", title: "exchange lists token", eventOccurredAt: "2026-12-12T23:00:00Z", assetIds: ["a", "b", "a"] });
  assert.equal(a, b);
  assert.match(a, /^[a-f0-9]{64}$/u);
  assert.notEqual(a, canonicalEventFingerprint({ category: "CEX_DELISTING", title: "exchange lists token", eventOccurredAt: "2026-12-12T10:00:00Z", assetIds: ["a", "b"] }));
  assert.equal(canonicalEventFingerprint({ category: "OTHER", title: "Something", eventOccurredAt: null, assetIds: [] }), null);
});

const sources = [
  { observationId: "o1", sourceId: "news-a", sourceClass: "LICENSED_NEWS" },
  { observationId: "o2", sourceId: "news-a", sourceClass: "LICENSED_NEWS" },
  { observationId: "o3", sourceId: "news-b", sourceClass: "LICENSED_NEWS" },
  { observationId: "o4", sourceId: "venue-announcements", sourceClass: "OFFICIAL_PRIMARY" },
];

test("events: syndicated copies are never independent corroboration", () => {
  assert.equal(confidenceFromLineage(sources, [{ observationId: "o1", lineageType: "ORIGINATES" }, { observationId: "o3", lineageType: "SYNDICATED_COPY" }]), "SINGLE_SOURCE");
  assert.equal(confidenceFromLineage(sources, [{ observationId: "o1", lineageType: "ORIGINATES" }, { observationId: "o2", lineageType: "INDEPENDENT_CORROBORATION" }]), "SINGLE_SOURCE");
  assert.equal(confidenceFromLineage(sources, [{ observationId: "o1", lineageType: "ORIGINATES" }, { observationId: "o3", lineageType: "INDEPENDENT_CORROBORATION" }]), "INDEPENDENTLY_CORROBORATED");
  assert.equal(confidenceFromLineage(sources, [{ observationId: "o4", lineageType: "ORIGINATES" }]), "PRIMARY_CONFIRMED");
  assert.equal(confidenceFromLineage(sources, [{ observationId: "o4", lineageType: "SYNDICATED_COPY" }]), "UNVERIFIED");
});

const eventInput = (over = {}) => ({ category: "CEX_LISTING", status: "REPORTED_UNCONFIRMED", severity: "MEDIUM", title: "Exchange lists token",
  eventOccurredAt: "2026-12-12T10:00:00Z", timePrecision: "EXACT", facts: [{ factType: "LISTING", subject: "TOKEN", valueText: "spot", observationId: "o1" }],
  geographies: [], sourceObservations: [{ observationId: "o1", lineageType: "ORIGINATES" }], assetIdsForFingerprint: ["asset:token"], ...over });

test("events: version preparation enforces corroboration, fact provenance and idempotent hashing", () => {
  const v = prepareEventVersion(eventInput(), sources);
  assert.equal(v.sourceConfidence, "SINGLE_SOURCE");
  assert.equal(v.contentSha256, prepareEventVersion(eventInput(), sources).contentSha256, "identical content hashes identically");
  assert.notEqual(v.contentSha256, prepareEventVersion(eventInput({ status: "UPDATED" }), sources).contentSha256);
  assert.throws(() => prepareEventVersion(eventInput({ status: "CORROBORATED" }), sources), /CORROBORATION|independent/u);
  assert.throws(() => prepareEventVersion(eventInput({ facts: [{ factType: "X", subject: "Y", valueText: "Z", observationId: "o9" }] }), sources), /cite/u);
  assert.throws(() => prepareEventVersion(eventInput({ sourceObservations: [{ observationId: "o1", lineageType: "ORIGINATES" }, { observationId: "o1", lineageType: "UPDATES" }] }), sources), /once/u);
  assert.throws(() => prepareEventVersion(eventInput({ eventOccurredAt: null, assetIdsForFingerprint: [] }), sources), /verified asset|date/u);
  const corroborated = prepareEventVersion(eventInput({ status: "CORROBORATED", sourceObservations: [{ observationId: "o1", lineageType: "ORIGINATES" }, { observationId: "o3", lineageType: "INDEPENDENT_CORROBORATION" }] }), sources);
  assert.equal(corroborated.sourceConfidence, "INDEPENDENTLY_CORROBORATED");
  const lf = eventAssetLinkFingerprint({ eventId: "e", eventVersion: 1, assetId: "a", relationship: "DIRECT", mechanism: " listing ", confidence: "HIGH", evidenceObservationIds: ["o2", "o1", "o1"] });
  assert.equal(lf, eventAssetLinkFingerprint({ eventId: "e", eventVersion: 1, assetId: "a", relationship: "DIRECT", mechanism: "listing", confidence: "HIGH", evidenceObservationIds: ["o1", "o2"] }));
});

test("assets: ticker collisions are AMBIGUOUS and unverified identities never resolve", () => {
  const at = new Date("2026-12-12T00:00:00Z");
  const assets = [
    { assetId: "eth:0xaaa", symbol: "ABC", identityStatus: "VERIFIED" },
    { assetId: "sol:abc", symbol: "ABC", identityStatus: "VERIFIED" },
    { assetId: "eth:0xbbb", symbol: "XYZ", identityStatus: "VERIFIED" },
    { assetId: "eth:0xccc", symbol: "UNV", identityStatus: "UNVERIFIED" },
  ];
  const aliases = [
    { aliasId: "1", assetId: "eth:0xbbb", alias: "Xyz Protocol", aliasType: "NAME", validFrom: null, validTo: null, retiredAt: null },
    { aliasId: "2", assetId: "eth:0xbbb", alias: "OLDX", aliasType: "LEGACY_SYMBOL", validFrom: null, validTo: null, retiredAt: "2026-06-01T00:00:00Z" },
  ];
  assert.deepEqual(resolveAlias("abc", at, assets, aliases), { status: "AMBIGUOUS", candidates: ["eth:0xaaa", "sol:abc"] });
  assert.deepEqual(resolveAlias("xyz protocol", at, assets, aliases), { status: "RESOLVED", assetId: "eth:0xbbb" });
  assert.deepEqual(resolveAlias("OLDX", at, assets, aliases), { status: "UNRESOLVED", reason: "NO_MATCH" }, "retired alias");
  assert.deepEqual(resolveAlias("OLDX", new Date("2026-01-01T00:00:00Z"), assets, aliases), { status: "RESOLVED", assetId: "eth:0xbbb" }, "alias valid before retirement");
  assert.deepEqual(resolveAlias("UNV", at, assets, aliases), { status: "UNRESOLVED", reason: "ONLY_UNVERIFIED" });
});

test("classification: rule-based suggestions always require review and only surface ticker candidates", () => {
  const s = suggestClassification("Exchange will delist $ABC and (XYZ) spot pairs");
  assert.equal(s.category, "CEX_DELISTING");
  assert.equal(s.requiresReview, true);
  assert.deepEqual(s.tickerCandidates, ["ABC", "XYZ"]);
  assert.equal(suggestClassification("Protocol drained in exploit").category, "EXPLOIT");
  assert.equal(suggestClassification("FOMC rate decision statement").category, "MACRO");
  assert.equal(suggestClassification("Weekly community update").category, "OTHER");
  assert.deepEqual(extractTickerCandidates("no tickers here"), []);
});

test("dedup: similar reports are flagged as possible duplicates, never as independent", () => {
  assert.ok(titleSimilarity("Exchange lists ABC token", "ABC token listed by exchange") > 0.3);
  const d = findPossibleDuplicates([
    { observationId: "1", sourceId: "a", headline: "Exchange will list ABC token today", firstSeenAt: "2026-12-12T10:00:00Z", contentSha256: "1".repeat(64) },
    { observationId: "2", sourceId: "b", headline: "Exchange will list ABC token today, report", firstSeenAt: "2026-12-12T10:05:00Z", contentSha256: "2".repeat(64) },
    { observationId: "3", sourceId: "c", headline: "Unrelated governance vote", firstSeenAt: "2026-12-12T10:06:00Z", contentSha256: "3".repeat(64) },
    { observationId: "4", sourceId: "a", headline: "Exchange will list ABC token today", firstSeenAt: "2026-12-13T10:00:00Z", contentSha256: "1".repeat(64) },
  ]);
  assert.equal(d.length, 1);
  assert.equal(d[0].relation, "POSSIBLE_SYNDICATION");
  assert.equal(d[0].independenceAssumed, false);
});
