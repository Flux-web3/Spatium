import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFundamentalAnalysis, buildEventReport, compareVenueReactions, detectConfounders, sourceReliability, FixtureEventProvider, fetchFromProvider,
} from "../../packages/fundamentals/dist/index.js";

// SYNTHETIC fixtures only; no headline is a real event and no provider here has commercial permission.
const src = (o = {}) => ({ sourceId: "s1", sourceClass: "OFFICIAL_PRIMARY", lineageType: "ORIGINATES", publishedAt: "2026-12-12T10:00:00Z", firstSeenAt: "2026-12-12T10:01:00Z", timestampPrecision: "MINUTE", url: null, ...o });
const metrics = (o = {}) => ({ preReturn: 0.001, postReturn: 0.05, preQuoteTurnover: 1, postQuoteTurnover: 3, turnoverRatio: 3, preRealizedVol: 0.01, preBarCount: 12, postBarCount: 12, qualityStatus: "VALID", reasonCodes: [], ...o });
const controls = { status: "MATCHED", controlMarketIds: [1], medianControlReturn: 0.001, abnormalReturn: 0.049, empiricalTailProbability: 0.01, methodology: "CROSS_SECTIONAL_MEDIAN_NEAREST_NEIGHBOURS_V1" };
const align = { informationAt: "2026-12-12T10:00:00.000Z", firstEligibleBarOpen: "2026-12-12T10:05:00.000Z", uncertaintyMs: 60_000, discoveryLagMs: 0, flags: [] };
const ctl = (o = {}) => ({ metrics: metrics(), controls, benchmarkPostReturn: 0.002, overlappingEventIds: [], hypothesesTested: 1, alignment: align, ...o });
const analysis = (o = {}) => buildFundamentalAnalysis({
  eventId: "e1", eventVersion: 1, headline: "ExampleEx will list XYZ", eventType: "CEX_LISTING", lifecycle: "CORROBORATED", confidence: "INDEPENDENTLY_CORROBORATED",
  sources: [src(), src({ sourceId: "s2", sourceClass: "LICENSED_NEWS", lineageType: "INDEPENDENT_CORROBORATION" })],
  affectedAssets: [{ assetId: "asset:xyz", relevance: { linkage: "DIRECT_NAME", documentedMarketConnection: null, tradesOnAffectedExchange: true } }],
  alignment: { occurredAt: null, publishedAt: "2026-12-12T10:00:00Z", discoveredAt: "2026-12-12T10:01:00Z", scheduled: false, precision: "MINUTE", barMs: 300_000 },
  responses: [{ assetId: "asset:xyz", control: ctl() }], comparables: [], ...o });
const history = [
  ...Array.from({ length: 6 }, (_, k) => ({ sourceId: "s2", reportedAt: "2026-11-01T00:00:00Z", resolvedAt: `2026-11-0${k + 2}T00:00:00Z`, outcome: "confirmed" })),
  { sourceId: "s2", reportedAt: "2026-12-01T00:00:00Z", resolvedAt: "2026-12-20T00:00:00Z", outcome: "retracted" },
];

test("source reliability is point in time and needs history", () => {
  const before = sourceReliability("s2", history, "2026-12-13T00:00:00Z");
  assert.equal(before.resolved, 6); assert.equal(before.retracted, 0, "a later retraction is not visible earlier");
  assert.equal(before.status, "RELIABLE"); assert.ok(Math.abs(before.score - 7 / 8) < 1e-12);
  const after = sourceReliability("s2", history, "2026-12-21T00:00:00Z");
  assert.equal(after.retracted, 1); assert.ok(after.score < before.score);
  assert.equal(sourceReliability("s9", history, "2026-12-21T00:00:00Z").status, "INSUFFICIENT_HISTORY");
  assert.throws(() => sourceReliability("s2", history, "not-a-date"));
});

test("cross-venue comparison distinguishes consistent, divergent, venue-specific and unmeasured reactions", () => {
  const r = (venue, postReturn) => ({ venue, productType: "spot", symbol: "XYZUSDT", postReturn, turnoverRatio: null });
  assert.equal(compareVenueReactions([]).status, "NOT_MEASURED");
  assert.equal(compareVenueReactions([r("a", 0.03)]).status, "SINGLE_VENUE");
  assert.equal(compareVenueReactions([r("a", 0.03), r("b", 0.025), r("c", 0.04)]).status, "CONSISTENT");
  const opp = compareVenueReactions([r("a", 0.03), r("b", -0.03)]);
  assert.equal(opp.status, "DIVERGENT"); assert.equal(opp.largestMove.venue, "a");
  const partial = compareVenueReactions([r("a", 0.06), r("b", 0.001), r("c", 0.0)]);
  assert.equal(partial.status, "DIVERGENT"); assert.match(partial.note, /venue-specific/);
});

test("confounders: overlapping and market-wide events inside the window, same-direction market moves, unmeasured benchmark", () => {
  const base = { eventId: "e1", assetIds: ["asset:xyz"], windowStart: "2026-12-12T09:00:00Z", windowEnd: "2026-12-12T12:00:00Z", benchmarkReturn: 0.001, assetReturn: 0.05,
    otherEvents: [
      { eventId: "e2", assetIds: ["asset:xyz"], scope: "ASSET", occurredAt: "2026-12-12T10:30:00Z", discoveredAt: "2026-12-12T10:31:00Z" },
      { eventId: "e3", assetIds: [], scope: "MARKET_WIDE", occurredAt: null, discoveredAt: "2026-12-12T11:00:00Z" },
      { eventId: "e4", assetIds: ["asset:xyz"], scope: "ASSET", occurredAt: "2026-12-13T10:00:00Z", discoveredAt: "2026-12-13T10:00:00Z" },
      { eventId: "e1", assetIds: ["asset:xyz"], scope: "ASSET", occurredAt: "2026-12-12T10:00:00Z", discoveredAt: "2026-12-12T10:00:00Z" },
    ] };
  const c = detectConfounders(base);
  assert.deepEqual(c.map(x => x.kind).sort(), ["MARKET_WIDE_EVENT", "OVERLAPPING_ASSET_EVENT"]);
  assert.ok(detectConfounders({ ...base, otherEvents: [], benchmarkReturn: 0.04 }).some(x => x.kind === "MARKET_MOVE"));
  assert.ok(!detectConfounders({ ...base, otherEvents: [], benchmarkReturn: -0.04 }).some(x => x.kind === "MARKET_MOVE"), "opposite market move is not a confounder of this kind");
  assert.ok(detectConfounders({ ...base, otherEvents: [], benchmarkReturn: null }).some(x => x.kind === "BENCHMARK_NOT_MEASURED"));
});

test("event report keeps the six kinds of statement apart and never claims cause or publishes", () => {
  const report = buildEventReport({ analysis: analysis(), headline: "ExampleEx will list XYZ", venueReactions: [], confounders: [], sourceHistory: history, asOf: "2026-12-13T00:00:00Z" });
  assert.ok(report.statisticalAssociations.every(s => /not a cause/.test(s)));
  assert.ok(report.statisticalAssociations.length >= 1);
  assert.ok(report.unknownCauses.some(s => /cause of any market move/.test(s)));
  assert.deepEqual(report.historicalObservations, ["No comparable events are stored."]);
  assert.equal(report.causality, "NOT_ESTABLISHED"); assert.equal(report.publication, "NOT_PUBLISHED"); assert.equal(report.alerts, "DISABLED");
  assert.deepEqual(report.sourceReliability.map(s => s.sourceId), ["s1", "s2"]);
  // An unconfirmed rumour cannot become a verified fact.
  const rumour = analysis({ lifecycle: "DETECTED", confidence: "SINGLE_SOURCE_UNCONFIRMED", headline: "Rumour: ExampleEx may list XYZ", sources: [src({ sourceId: "s3", sourceClass: "AGGREGATOR", lineageType: "SYNDICATED_COPY" })] });
  const rr = buildEventReport({ analysis: rumour, headline: "Rumour: ExampleEx may list XYZ", venueReactions: [], confounders: [{ kind: "MARKET_MOVE", detail: "market moved" }], sourceHistory: [], asOf: "2026-12-13T00:00:00Z" });
  assert.ok(rr.verifiedFacts.every(f => !/confirmed/.test(f)));
  assert.ok(rr.unverifiedClaims.some(c => /not confirmed/.test(c)));
  assert.ok(rr.unknownCauses.some(s => /Whether the event happened/.test(s)));
  assert.ok(rr.possibleExplanations.includes("market moved"));
  assert.equal(JSON.stringify(rr).match(/\b(BUY|SELL|bullish|bearish|caused by)\b/iu), null);
  // No measured association: the absence is stated, not filled in.
  const none = buildEventReport({ analysis: analysis({ responses: [] }), headline: "x", venueReactions: [], confounders: [], sourceHistory: [], asOf: "2026-12-13T00:00:00Z" });
  assert.deepEqual(none.statisticalAssociations, []);
  assert.ok(none.unknownCauses.some(s => /No price or volume response/.test(s)));
});

test("providers: disabled or unlicensed sources are never called; licensed fixtures are", async () => {
  const items = [{ externalId: "1", title: "Fixture item", url: null, publishedAt: null, firstSeenAt: "2026-12-12T10:00:00Z" }];
  const p = new FixtureEventProvider("fixture-source", "SYNTHETIC_FIXTURE", items);
  const now = new Date("2026-12-12T12:00:00Z");
  const policy = { sourceId: "fixture-source", version: 1, status: "APPROVED", effectiveAt: "2026-12-01T00:00:00Z", expiresAt: "2027-12-01T00:00:00Z", revokedAt: null,
    canIngest: true, canStoreMetadata: true, canStoreHeadline: true, canStoreExcerpt: false, canDerive: true, canModelProcess: false, canDisplayTitle: true,
    canDisplayExcerpt: false, canDisplayDerived: true, canAlert: false, canExport: false, canRetainHistory: true, canHistoricalReplay: false, maxExcerptChars: 0,
    retentionDays: null, attributionText: "x", termsReference: "x", termsEvidenceSha256: "a".repeat(64), reviewer: "test" };
  assert.deepEqual(await fetchFromProvider(p, { enabled: false, policy, sinceIso: "2026-12-01T00:00:00Z", now }), { status: "REFUSED", reason: "provider_disabled" });
  const noRights = await fetchFromProvider(p, { enabled: true, policy: null, sinceIso: "2026-12-01T00:00:00Z", now });
  assert.equal(noRights.status, "REFUSED"); assert.match(noRights.reason, /^rights:/);
  const revoked = await fetchFromProvider(p, { enabled: true, policy: { ...policy, status: "REVOKED", revokedAt: "2026-12-05T00:00:00Z" }, sinceIso: "2026-12-01T00:00:00Z", now });
  assert.equal(revoked.status, "REFUSED");
  assert.equal(p.calls, 0, "refused providers are never called");
  const ok = await fetchFromProvider(p, { enabled: true, policy, sinceIso: "2026-12-01T00:00:00Z", now });
  assert.equal(ok.status, "FETCHED"); assert.equal(ok.items.length, 1); assert.equal(p.calls, 1);
  const wrong = new FixtureEventProvider("other-source", "SYNTHETIC_FIXTURE", items);
  assert.equal((await fetchFromProvider(wrong, { enabled: true, policy, sinceIso: "2026-12-01T00:00:00Z", now })).status, "REFUSED");
});
