import assert from "node:assert/strict";
import test from "node:test";
import {
  EVENT_TYPES, FUNDAMENTAL_EVENT_CATEGORIES, suggestEventType, deriveVerificationStatus, assessSourceEvidence, resolveEntities,
  clusterEvents, scoreAssetRelevance, alignEventToMarket, assessEventStudyControls, buildFundamentalAnalysis
} from "../../packages/fundamentals/dist/index.js";

// SYNTHETIC fixtures only. No headline here is a real event.

test("every fine event type maps to a stored category and has unique name", () => {
  const names = new Set();
  for (const t of EVENT_TYPES) {
    assert.ok(FUNDAMENTAL_EVENT_CATEGORIES.includes(t.category), t.type);
    assert.ok(!names.has(t.type), "duplicate " + t.type);
    names.add(t.type);
  }
  for (const required of ["CEX_LISTING", "CEX_DELISTING", "TOKEN_LAUNCH", "TOKEN_UNLOCK", "EXCHANGE_ANNOUNCEMENT", "EXCHANGE_OUTAGE",
    "PROTOCOL_UPGRADE", "ECOSYSTEM_RELEASE", "FUNDING_ROUND", "REGULATORY_ACTION", "MACRO_RELEASE", "SECURITY_EXPLOIT", "PARTNERSHIP",
    "INTEGRATION", "GOVERNANCE_PROPOSAL", "GOVERNANCE_DECISION", "NATURAL_DISASTER", "GEOPOLITICAL"]) assert.ok(names.has(required), required);
});

test("type suggestions are review-only and specific types win", () => {
  assert.equal(suggestEventType("ExampleEx will delist XYZ perpetual").type, "CEX_DELISTING");
  assert.equal(suggestEventType("ExampleEx will list $XYZ for spot trading").type, "CEX_LISTING");
  assert.equal(suggestEventType("Bridge exploited, $40m drained").type, "SECURITY_EXPLOIT");
  assert.equal(suggestEventType("Coinbase withdrawals unavailable due to outage").type, "EXCHANGE_OUTAGE");
  assert.equal(suggestEventType("Protocol X raises $20 million seed round led by Fund Y").type, "FUNDING_ROUND");
  assert.equal(suggestEventType("Governance proposal passed to change fee switch").type, "GOVERNANCE_DECISION");
  const quake = suggestEventType("Earthquake near data-centre region");
  assert.equal(quake.type, "NATURAL_DISASTER");
  assert.equal(quake.marketConnection, "REQUIRES_EVIDENCE");
  assert.equal(quake.requiresReview, true);
  assert.equal(suggestEventType("Team posts a picture of a cat").type, "OTHER");
});

test("verification status: primary confirms, hedges are rumours, retraction wins", () => {
  assert.equal(deriveVerificationStatus({ confidence: "PRIMARY_CONFIRMED", lifecycle: "CORROBORATED", headline: "Listing" }), "CONFIRMED");
  assert.equal(deriveVerificationStatus({ confidence: "INDEPENDENTLY_CORROBORATED", lifecycle: "CORROBORATED", headline: "Listing" }), "CONFIRMED");
  assert.equal(deriveVerificationStatus({ confidence: "INDEPENDENTLY_CORROBORATED", lifecycle: "CORROBORATED", headline: "Exchange reportedly plans listing" }), "REPORTED");
  assert.equal(deriveVerificationStatus({ confidence: "SINGLE_SOURCE", lifecycle: "REPORTED_UNCONFIRMED", headline: "Rumoured listing" }), "RUMOUR");
  assert.equal(deriveVerificationStatus({ confidence: "SINGLE_SOURCE", lifecycle: "REPORTED_UNCONFIRMED", headline: "Listing" }), "REPORTED");
  assert.equal(deriveVerificationStatus({ confidence: "UNVERIFIED", lifecycle: "REPORTED_UNCONFIRMED", headline: "Listing" }), "UNVERIFIED_CLAIM");
  assert.equal(deriveVerificationStatus({ confidence: "PRIMARY_CONFIRMED", lifecycle: "RETRACTED", headline: "Listing" }), "RETRACTED");
});

const src = (o = {}) => ({ sourceId: "s1", sourceClass: "OFFICIAL_PRIMARY", lineageType: "ORIGINATES", publishedAt: "2026-12-12T10:00:00Z",
  firstSeenAt: "2026-12-12T10:01:00Z", timestampPrecision: "MINUTE", url: "https://example.invalid/a", ...o });

test("evidence quality: syndicated copies and synthetic fixtures are not independent", () => {
  assert.equal(assessSourceEvidence(src()).grade, "A");
  const synd = assessSourceEvidence(src({ sourceClass: "LICENSED_NEWS", lineageType: "SYNDICATED_COPY", timestampPrecision: "DAY", publishedAt: null }));
  assert.equal(synd.countsAsIndependent, false);
  assert.equal(synd.grade, "D");
  const fx = assessSourceEvidence(src({ sourceClass: "SYNTHETIC_FIXTURE" }));
  assert.equal(fx.countsAsIndependent, false);
  assert.ok(fx.reasons.includes("synthetic_not_market_evidence"));
});

test("entity resolution: ambiguous stays ambiguous, tickers need explicit form, validity windows apply", () => {
  const aliases = [
    { entityId: "token:aaa", kind: "TOKEN", alias: "ABC", aliasType: "TICKER", verified: true, validFrom: null, validTo: null },
    { entityId: "token:bbb", kind: "TOKEN", alias: "ABC", aliasType: "TICKER", verified: true, validFrom: null, validTo: null },
    { entityId: "ex:one", kind: "EXCHANGE", alias: "ExampleEx", aliasType: "NAME", verified: true, validFrom: null, validTo: null },
    { entityId: "proto:old", kind: "PROTOCOL", alias: "Oldname", aliasType: "NAME", verified: true, validFrom: null, validTo: "2026-01-01T00:00:00Z" },
    { entityId: "org:u", kind: "ORGANISATION", alias: "Unverified Labs", aliasType: "NAME", verified: false, validFrom: null, validTo: null }
  ];
  const m = resolveEntities("ExampleEx lists $ABC; Oldname and Unverified Labs comment", "2026-12-12T00:00:00Z", aliases);
  const by = Object.fromEntries(m.map(x => [x.surface, x]));
  assert.equal(by.ABC.status, "AMBIGUOUS");
  assert.deepEqual(by.ABC.entityIds, ["token:aaa", "token:bbb"]);
  assert.equal(by.EXAMPLEEX.status, "RESOLVED");
  assert.equal(by.OLDNAME, undefined, "expired alias must not resolve");
  assert.equal(by["UNVERIFIED LABS"].status, "UNRESOLVED");
  assert.equal(resolveEntities("abc is a word", "2026-12-12T00:00:00Z", aliases).length, 0, "bare ticker word must not match");
});

test("clustering merges reports of one event, keeps unrelated events apart, counts only independent sources", () => {
  const it = (id, o) => ({ id, sourceId: id, headline: "ExampleEx will list XYZ", type: "CEX_LISTING", entityIds: ["token:xyz"],
    firstSeenAt: "2026-12-12T10:00:00Z", contentSha256: id, lineageType: "ORIGINATES", ...o });
  const clusters = clusterEvents([
    it("a"),
    it("b", { sourceId: "wire", headline: "XYZ to be listed on ExampleEx", firstSeenAt: "2026-12-12T10:20:00Z", lineageType: "SYNDICATED_COPY" }),
    it("c", { sourceId: "news2", firstSeenAt: "2026-12-12T11:00:00Z", lineageType: "INDEPENDENT_CORROBORATION" }),
    it("d", { headline: "Other protocol exploited", type: "SECURITY_EXPLOIT", entityIds: ["token:other"] }),
    it("e", { firstSeenAt: "2026-12-14T10:00:00Z" })
  ]);
  assert.equal(clusters.length, 3);
  const main = clusters.find(c => c.memberIds.includes("a"));
  assert.deepEqual([...main.memberIds].sort(), ["a", "b", "c"]);
  assert.equal(main.representativeId, "a");
  assert.equal(main.distinctSources, 3);
  assert.equal(main.independentSources, 2, "syndicated copy is not independent");
});

test("relevance: requires-evidence events are capped; exchange events need the asset on that exchange", () => {
  const base = { linkage: "DIRECT_NAME", verification: "CONFIRMED", documentedMarketConnection: null, tradesOnAffectedExchange: null };
  assert.equal(scoreAssetRelevance({ ...base, eventType: "CEX_LISTING" }).band, "HIGH");
  const quake = scoreAssetRelevance({ ...base, eventType: "NATURAL_DISASTER" });
  assert.ok(quake.score <= 0.1);
  assert.ok(quake.reasons.includes("no_documented_market_connection"));
  assert.equal(scoreAssetRelevance({ ...base, eventType: "EXCHANGE_OUTAGE", tradesOnAffectedExchange: false }).band, "NONE");
  assert.equal(scoreAssetRelevance({ ...base, eventType: "CEX_LISTING", verification: "RETRACTED" }).band, "NONE");
  assert.ok(scoreAssetRelevance({ ...base, eventType: "CEX_LISTING", verification: "RUMOUR" }).score < 0.6);
});

test("alignment: first eligible bar follows publication plus timestamp precision; unknown precision is not aligned", () => {
  const a = alignEventToMarket({ occurredAt: null, publishedAt: "2026-12-12T10:02:30Z", discoveredAt: "2026-12-12T10:03:00Z", scheduled: false, precision: "MINUTE", barMs: 300_000 });
  assert.equal(a.firstEligibleBarOpen, "2026-12-12T10:05:00.000Z");
  const exact = alignEventToMarket({ occurredAt: null, publishedAt: "2026-12-12T10:05:00Z", discoveredAt: "2026-12-12T10:05:00Z", scheduled: false, precision: "EXACT", barMs: 300_000 });
  assert.equal(exact.firstEligibleBarOpen, "2026-12-12T10:05:00.000Z");
  const late = alignEventToMarket({ occurredAt: null, publishedAt: "2026-12-12T00:00:00Z", discoveredAt: "2026-12-12T12:00:00Z", scheduled: false, precision: "HOUR", barMs: 300_000 });
  assert.ok(late.flags.includes("discovered_late"));
  const unknown = alignEventToMarket({ occurredAt: null, publishedAt: null, discoveredAt: "2026-12-12T12:00:00Z", scheduled: false, precision: "UNKNOWN", barMs: 300_000 });
  assert.equal(unknown.firstEligibleBarOpen, null);
  assert.ok(unknown.flags.includes("publication_time_unknown_using_discovery"));
  const sched = alignEventToMarket({ occurredAt: "2026-12-12T13:30:00Z", publishedAt: "2026-12-01T00:00:00Z", discoveredAt: "2026-12-01T01:00:00Z", scheduled: true, precision: "MINUTE", barMs: 300_000 });
  assert.equal(sched.informationAt, "2026-12-01T00:00:00.000Z", "a scheduled event is public from its announcement");
  assert.throws(() => alignEventToMarket({ occurredAt: null, publishedAt: null, discoveredAt: "2026-12-12T12:00:00Z", scheduled: false, precision: "EXACT", barMs: 1000 }));
});

const metrics = (o = {}) => ({ preReturn: 0.001, postReturn: 0.05, preQuoteTurnover: 1, postQuoteTurnover: 3, turnoverRatio: 3, preRealizedVol: 0.01,
  preBarCount: 12, postBarCount: 12, qualityStatus: "VALID", reasonCodes: [], ...o });
const controls = (o = {}) => ({ status: "MATCHED", controlMarketIds: [1], medianControlReturn: 0.001, abnormalReturn: 0.049, empiricalTailProbability: 0.01,
  methodology: "CROSS_SECTIONAL_MEDIAN_NEAREST_NEIGHBOURS_V1", ...o });
const align = { informationAt: "2026-12-12T10:00:00.000Z", firstEligibleBarOpen: "2026-12-12T10:05:00.000Z", uncertaintyMs: 60_000, discoveryLagMs: 0, flags: [] };
const ctl = (o = {}) => ({ metrics: metrics(), controls: controls(), benchmarkPostReturn: 0.002, overlappingEventIds: [], hypothesesTested: 1, alignment: align, ...o });

test("event-study controls: association only after confounds pass; never causal or directional", () => {
  const ok = assessEventStudyControls(ctl());
  assert.equal(ok.label, "ASSOCIATION_OBSERVED");
  assert.equal(ok.causality, "NOT_ESTABLISHED");
  assert.equal(ok.directionalImpact, "NOT_INFERRED");
  assert.equal(assessEventStudyControls(ctl({ hypothesesTested: 10 })).label, "NO_DISTINGUISHABLE_RESPONSE", "Bonferroni");
  assert.equal(assessEventStudyControls(ctl({ benchmarkPostReturn: 0.045 })).label, "INCONCLUSIVE");
  assert.ok(assessEventStudyControls(ctl({ benchmarkPostReturn: 0.045 })).warnings.includes("market_wide_move"));
  assert.ok(assessEventStudyControls(ctl({ metrics: metrics({ preReturn: 0.04 }) })).warnings.includes("pre_event_drift"));
  assert.equal(assessEventStudyControls(ctl({ overlappingEventIds: ["e2"] })).label, "INCONCLUSIVE");
  assert.equal(assessEventStudyControls(ctl({ controls: null })).label, "INCONCLUSIVE");
  assert.equal(assessEventStudyControls(ctl({ metrics: metrics({ qualityStatus: "GAP", postReturn: null, reasonCodes: ["NON_CONTIGUOUS_BARS"] }) })).label, "NOT_MEASURED");
});

test("structured analysis: complete shape, unmeasured is NOT_MEASURED, no fabricated comparables", () => {
  const input = {
    eventId: "e1", eventVersion: 2, headline: "ExampleEx will list XYZ", eventType: "CEX_LISTING", lifecycle: "CORROBORATED", confidence: "INDEPENDENTLY_CORROBORATED",
    sources: [src(), src({ sourceId: "s2", sourceClass: "LICENSED_NEWS", lineageType: "INDEPENDENT_CORROBORATION" }), src({ sourceId: "s3", sourceClass: "AGGREGATOR", lineageType: "SYNDICATED_COPY" })],
    affectedAssets: [
      { assetId: "asset:xyz", relevance: { linkage: "DIRECT_NAME", documentedMarketConnection: null, tradesOnAffectedExchange: true } },
      { assetId: "asset:sector", relevance: { linkage: "SECTOR_ONLY", documentedMarketConnection: null, tradesOnAffectedExchange: null } }
    ],
    alignment: { occurredAt: null, publishedAt: "2026-12-12T10:00:00Z", discoveredAt: "2026-12-12T10:01:00Z", scheduled: false, precision: "MINUTE", barMs: 300_000 },
    responses: [{ assetId: "asset:xyz", control: ctl({ benchmarkPostReturn: null }) }],
    comparables: []
  };
  const a = buildFundamentalAnalysis(input);
  assert.equal(a.classification.type, "CEX_LISTING");
  assert.equal(a.verificationStatus, "CONFIRMED");
  assert.equal(a.independentSources, 2);
  assert.equal(a.affectedAssets[0].assetId, "asset:xyz");
  assert.equal(a.observedResponse.find(r => r.assetId === "asset:sector").status, "NOT_MEASURED");
  assert.equal(a.observedResponse.find(r => r.assetId === "asset:xyz").status, "INCONCLUSIVE");
  assert.equal(a.historicalComparables.status, "NONE_STORED");
  assert.deepEqual(a.historicalComparables.items, []);
  assert.ok(a.alternativeExplanations.length >= 2);
  assert.ok(a.uncertainty.includes("No comparable stored events."));
  assert.equal(a.causality, "NOT_ESTABLISHED");
  assert.equal(a.directionalImpact, "NOT_INFERRED");
  assert.equal(JSON.stringify(a).match(/\b(BUY|SELL|bullish|bearish)\b/iu), null, "no directional language");
});
