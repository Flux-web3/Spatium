import assert from "node:assert/strict";
import test from "node:test";
import { attributeSurge, classifyAttributionTiming, SURGE_ATTRIBUTION_METHODOLOGY } from "../../packages/fundamentals/dist/index.js";

// SYNTHETIC fixtures. Move starts 12:00; observed 12:15.
const MOVE = "2026-12-12T12:00:00.000Z";
const OBS = "2026-12-12T12:15:00.000Z";
const ev = (over = {}) => ({ observationId: "o1", sourceId: "venue-ann", sourceClass: "OFFICIAL_PRIMARY", lineageType: "ORIGINATES", rightsVersion: 1,
  publishedAt: "2026-12-12T10:00:00Z", firstSeenAt: "2026-12-12T10:01:00Z", ingestedAt: "2026-12-12T10:01:05Z", sourceUpdatedAt: null, recordedAt: "2026-12-12T10:01:06Z", ...over });
const link = (over = {}) => ({ linkId: "l1", relationship: "DIRECT", confidence: "HIGH", recordedAt: "2026-12-12T10:05:00Z", evidence: [ev()], ...over });
const ver = (over = {}) => ({ eventId: "e1", version: 1, category: "CEX_LISTING", status: "CONFIRMED", sourceConfidence: "PRIMARY_CONFIRMED",
  eventOccurredAt: "2026-12-12T10:00:00Z", recordedAt: "2026-12-12T10:02:00Z", links: [link()], sourceIds: ["venue-ann"], ...over });
const run = (versions, over = {}) => attributeSurge({ surgeEventId: "s1", assetId: "a1", moveStartedAt: MOVE, observedAt: OBS, attributionAsOf: OBS,
  versions, deriveRefusalBySource: { "venue-ann": null, "news-a": null }, ...over });

test("timing: known-before, published-before-but-processed-after, published-after and unknown are distinct", () => {
  const t = { publishedAt: "2026-12-12T10:00:00Z", firstSeenAt: "2026-12-12T10:01:00Z", ingestedAt: "2026-12-12T10:02:00Z", sourceUpdatedAt: null,
    eventVersionRecordedAt: "2026-12-12T10:03:00Z", assetLinkRecordedAt: "2026-12-12T10:04:00Z" };
  assert.equal(classifyAttributionTiming(t, MOVE), "SCANNER_KNOWN_BEFORE_MOVE");
  assert.equal(classifyAttributionTiming({ ...t, ingestedAt: "2026-12-12T12:01:00Z" }, MOVE), "PUBLISHED_PRE_MOVE_NOT_READY");
  assert.equal(classifyAttributionTiming({ ...t, assetLinkRecordedAt: "2026-12-12T12:10:00Z" }, MOVE), "PUBLISHED_PRE_MOVE_NOT_READY");
  assert.equal(classifyAttributionTiming({ ...t, sourceUpdatedAt: "2026-12-12T12:05:00Z" }, MOVE), "PUBLISHED_PRE_MOVE_NOT_READY");
  assert.equal(classifyAttributionTiming({ ...t, publishedAt: "2026-12-12T12:01:00Z" }, MOVE), "PUBLISHED_AFTER_MOVE");
  assert.equal(classifyAttributionTiming({ ...t, publishedAt: null }, MOVE), "UNKNOWN");
});

test("attribution: causality and direction are never asserted, even for a primary-confirmed pre-move event", () => {
  const r = run([ver()]);
  assert.equal(r.causality, "NOT_ESTABLISHED");
  assert.equal(r.directionalImpact, "NOT_INFERRED");
  assert.equal(r.methodologyVersion, SURGE_ATTRIBUTION_METHODOLOGY);
  assert.equal(r.status, "POTENTIAL_CATALYST_CANDIDATE");
  assert.equal(r.items[0].tier, "POTENTIAL_CATALYST");
  assert.ok(r.items[0].reasonCodes.includes("CAUSALITY_NOT_ESTABLISHED"));
  assert.ok(r.items[0].reasonCodes.includes("DIRECTIONAL_IMPACT_NOT_INFERRED"));
  assert.deepEqual(r.sourcePolicyVersions, [{ sourceId: "venue-ann", rightsVersion: 1 }]);
});

test("attribution: single-source or unconfirmed reports are related context, never a catalyst candidate", () => {
  const single = run([ver({ sourceConfidence: "SINGLE_SOURCE", links: [link({ evidence: [ev({ sourceId: "news-a", sourceClass: "LICENSED_NEWS" })] })], sourceIds: ["news-a"] })]);
  assert.equal(single.status, "RELATED_CONTEXT_ONLY");
  assert.equal(single.items[0].tier, "PRE_MOVE_RELATED_CONTEXT");
  const unconfirmed = run([ver({ status: "REPORTED_UNCONFIRMED" })]);
  assert.equal(unconfirmed.items[0].tier, "PRE_MOVE_RELATED_CONTEXT");
  const indirect = run([ver({ links: [link({ relationship: "INDIRECT" })] })]);
  assert.equal(indirect.items[0].tier, "PRE_MOVE_RELATED_CONTEXT");
});

test("attribution: evidence ingested after the move is PUBLISHED_PRE_MOVE_NOT_READY, not known-before", () => {
  const r = run([ver({ recordedAt: "2026-12-12T12:05:00Z", links: [link({ recordedAt: "2026-12-12T12:06:00Z", evidence: [ev({ ingestedAt: "2026-12-12T12:04:00Z", recordedAt: "2026-12-12T12:04:01Z" })] })] })]);
  assert.equal(r.items[0].timing, "PUBLISHED_PRE_MOVE_NOT_READY");
  assert.equal(r.items[0].tier, "PUBLISHED_PRE_MOVE_NOT_READY");
  assert.equal(r.status, "RELATED_CONTEXT_ONLY");
});

test("attribution: anything recorded after as-of is invisible (no look-ahead)", () => {
  const late = ver({ recordedAt: "2026-12-12T13:00:00Z" });
  assert.equal(run([late]).status, "NO_MATCHING_EVENT_CONTEXT");
  const lateLink = ver({ links: [link({ recordedAt: "2026-12-12T13:00:00Z" })] });
  const r = run([lateLink]);
  assert.equal(r.status, "NO_MATCHING_EVENT_CONTEXT");
  assert.equal(r.excluded.NOT_LINKED_TO_ASSET_AS_OF, 1);
  // The same evidence becomes visible when the investigation is re-run later; the item is then post-move evidence.
  const later = run([lateLink], { attributionAsOf: "2026-12-12T14:00:00Z" });
  assert.equal(later.items[0].timing, "PUBLISHED_PRE_MOVE_NOT_READY");
});

test("attribution: a newer retraction known by as-of dominates the linked version", () => {
  const r = run([ver(), ver({ version: 2, status: "RETRACTED", links: [], recordedAt: "2026-12-12T12:10:00Z" })]);
  assert.equal(r.items[0].tier, "RETRACTED_OR_SUPERSEDED");
  assert.ok(r.items[0].reasonCodes.includes("NEWER_UNLINKED_VERSION_EXISTS"));
  assert.equal(r.status, "RELATED_CONTEXT_ONLY");
  // ...but a retraction recorded after as-of is not yet known.
  const before = run([ver(), ver({ version: 2, status: "RETRACTED", links: [], recordedAt: "2026-12-12T12:30:00Z" })]);
  assert.equal(before.items[0].tier, "POTENTIAL_CATALYST");
});

test("attribution: refused or unknown rights exclude the event and are counted", () => {
  const refused = run([ver()], { deriveRefusalBySource: { "venue-ann": "rights_revoked" } });
  assert.equal(refused.items.length, 0);
  assert.equal(refused.excluded.SOURCE_RIGHTS_RIGHTS_REVOKED, 1);
  const unknown = run([ver()], { deriveRefusalBySource: {} });
  assert.equal(unknown.excluded.SOURCE_RIGHTS_RIGHTS_UNKNOWN, 1);
});

test("attribution: events outside the lookback window are excluded; inputs are validated", () => {
  const old = run([ver({ eventOccurredAt: "2026-12-01T00:00:00Z" })]);
  assert.equal(old.excluded.OUTSIDE_CONTEXT_WINDOW, 1);
  assert.throws(() => run([], { observedAt: MOVE }), /observedAt/u);
  assert.throws(() => run([], { attributionAsOf: "2026-12-12T12:10:00Z" }), /attributionAsOf/u);
  assert.throws(() => run([], { lookbackMs: -1 }), /lookback/u);
});

test("attribution: the hash is idempotent across re-runs and excludes the as-of instant", () => {
  const a = run([ver()]);
  const b = run([ver()], { attributionAsOf: "2026-12-12T12:20:00Z" });
  assert.equal(a.attributionHash, b.attributionHash);
  assert.notEqual(a.attributionHash, run([ver({ status: "UPDATED" })]).attributionHash);
});
