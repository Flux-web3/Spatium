import assert from "node:assert/strict";
import test from "node:test";
import { classifyMove, explainSurge, parseConcurrency, eventMarketReaction, explanationLine, MOVE_SCOPE_THRESHOLDS } from "../../packages/fundamentals/dist/index.js";
import { surgeExplanationResponse } from "../../packages/product/dist/index.js";

// SYNTHETIC fixtures only.
const conc = (o = {}) => ({ sameInstrumentOtherVenues: 0, sameVenueOtherInstruments: 0, otherInstruments: 0, venuesWithSurges: 1, ...o });
const ev = (o = {}) => ({ eventId: "e1", tier: "POTENTIAL_CATALYST", category: "CEX_LISTING", status: "CORROBORATED",
  sourceConfidence: "PRIMARY_CONFIRMED", relationship: "DIRECT", ...o });

test("move scope: asset-specific, cross-venue, exchange-specific, market-wide, undetermined", () => {
  assert.equal(classifyMove(conc(), 0.2).scope, "ASSET_SPECIFIC");
  assert.equal(classifyMove(conc(), 0.2).kind, "VOLUME_SURGE");
  assert.equal(classifyMove(conc(), -3).kind, "VOLUME_AND_PRICE_MOVE");
  assert.equal(classifyMove(conc({ sameInstrumentOtherVenues: 2, venuesWithSurges: 3 }), 1).scope, "CROSS_VENUE_ASSET");
  assert.equal(classifyMove(conc({ sameVenueOtherInstruments: 7, otherInstruments: 8 }), 1).scope, "EXCHANGE_SPECIFIC");
  assert.equal(classifyMove(conc({ sameVenueOtherInstruments: 6, otherInstruments: 25, venuesWithSurges: 3 }), 1).scope, "MARKET_WIDE");
  const u = classifyMove(null, null);
  assert.equal(u.scope, "UNDETERMINED");
  assert.ok(u.reasons.includes("price_change_not_measured"));
  assert.match(MOVE_SCOPE_THRESHOLDS.approval, /not owner-approved/u);
});

test("concurrency parsing refuses malformed input instead of guessing", () => {
  assert.equal(parseConcurrency(null), null);
  assert.equal(parseConcurrency({ sameInstrumentOtherVenues: 1 }), null);
  assert.equal(parseConcurrency({ ...conc(), otherInstruments: -1 }), null);
  assert.equal(parseConcurrency({ ...conc(), otherInstruments: "3" }), null);
  assert.deepEqual(parseConcurrency({ ...conc({ otherInstruments: 2 }), basis: "x" }), conc({ otherInstruments: 2 }));
});

test("an unexplained surge stays unexplained; after-move news is not an explanation", () => {
  const move = classifyMove(conc(), 2);
  const none = explainSurge({ investigated: true, events: [], move });
  assert.equal(none.status, "NO_DRIVER_ESTABLISHED");
  assert.equal(none.primaryEventId, null);
  const after = explainSurge({ investigated: true, events: [ev({ tier: "PUBLISHED_AFTER_MOVE_CONTEXT" })], move });
  assert.equal(after.status, "NO_DRIVER_ESTABLISHED");
  assert.deepEqual(after.afterMoveEventIds, ["e1"]);
  assert.equal(explainSurge({ investigated: false, events: [], move }).status, "NOT_INVESTIGATED");
  assert.match(explanationLine(none), /No driver established/u);
  assert.match(explanationLine(explainSurge({ investigated: false, events: [], move })), /Not checked/u);
});

test("confirmed event context requires verified, direct, pre-move and scope-consistent evidence", () => {
  const asset = classifyMove(conc(), 2);
  const ok = explainSurge({ investigated: true, events: [ev()], move: asset });
  assert.equal(ok.status, "EVENT_CONTEXT_CONFIRMED");
  assert.equal(ok.primaryEventId, "e1");
  assert.match(ok.statement, /not shown to have caused/u);
  assert.equal(explainSurge({ investigated: true, events: [ev({ status: "REPORTED_UNCONFIRMED" })], move: asset }).status, "POSSIBLE_EXPLANATION");
  assert.equal(explainSurge({ investigated: true, events: [ev({ relationship: "INDIRECT" })], move: asset }).status, "POSSIBLE_EXPLANATION");
  assert.equal(explainSurge({ investigated: true, events: [ev({ tier: "PRE_MOVE_RELATED_CONTEXT" })], move: asset }).status, "POSSIBLE_EXPLANATION");
  assert.equal(explainSurge({ investigated: true, events: [ev({ sourceConfidence: "SINGLE_SOURCE" })], move: asset }).status, "POSSIBLE_EXPLANATION");
  // A token listing does not explain a market-wide move; a macro release can be consistent with one.
  const wide = classifyMove(conc({ otherInstruments: 30, venuesWithSurges: 3 }), 2);
  const listing = explainSurge({ investigated: true, events: [ev()], move: wide });
  assert.equal(listing.status, "POSSIBLE_EXPLANATION");
  assert.ok(listing.reasons.some(r => r.startsWith("verified_event_inconsistent_with_move_scope")));
  assert.equal(explainSurge({ investigated: true, events: [ev({ category: "MACRO", status: "SCHEDULED" })], move: wide }).status, "EVENT_CONTEXT_CONFIRMED");
  // An exchange-specific move is consistent with an exchange outage, not a governance vote.
  const exch = classifyMove(conc({ sameVenueOtherInstruments: 8, otherInstruments: 8 }), 0);
  assert.equal(explainSurge({ investigated: true, events: [ev({ category: "OUTAGE" })], move: exch }).status, "EVENT_CONTEXT_CONFIRMED");
  assert.equal(explainSurge({ investigated: true, events: [ev({ category: "GOVERNANCE" })], move: exch }).status, "POSSIBLE_EXPLANATION");
  for (const e of [ok, listing]) { assert.equal(e.causality, "NOT_ESTABLISHED"); assert.equal(e.directionalImpact, "NOT_INFERRED"); }
});

test("news without a measured reaction is not a confirmed catalyst", () => {
  const a = label => ({ label, controlsPassed: label !== "INCONCLUSIVE", adjustedTailProbability: null, warnings: [], causality: "NOT_ESTABLISHED", directionalImpact: "NOT_INFERRED" });
  assert.equal(eventMarketReaction(null), "REACTION_NOT_MEASURED");
  assert.equal(eventMarketReaction(a("NO_DISTINGUISHABLE_RESPONSE")), "NO_REACTION_OBSERVED");
  assert.equal(eventMarketReaction(a("INCONCLUSIVE")), "REACTION_INCONCLUSIVE");
  assert.equal(eventMarketReaction(a("ASSOCIATION_OBSERVED")), "REACTION_ASSOCIATED");
});

test("API response: explanation derived from displayable events, raw concurrency not exposed, causality restated last", () => {
  const base = { surgeEventId: "s", causality: "NOT_ESTABLISHED", directionalImpact: "NOT_INFERRED", label: "x" };
  assert.equal(surgeExplanationResponse({ provisioned: false }, base).explanation.status, "NOT_INVESTIGATED");
  assert.equal(surgeExplanationResponse({ provisioned: true, value: null }, base).explanation.status, "NOT_INVESTIGATED");
  const r = surgeExplanationResponse({ provisioned: true, value: { events: [ev()], hiddenEventCount: 3, priceChangePct: "2.5",
    marketConcurrency: { ...conc(), basis: "b" }, causality: "ESTABLISHED" } }, base);
  assert.equal(r.explanation.status, "EVENT_CONTEXT_CONFIRMED");
  assert.equal(r.explanation.move.kind, "VOLUME_AND_PRICE_MOVE");
  assert.equal(r.marketConcurrency, undefined);
  assert.equal(r.causality, "NOT_ESTABLISHED", "a stronger stored value can never reach a client");
  // Pre-048 database: no concurrency/price columns → scope UNDETERMINED, still answered.
  const old = surgeExplanationResponse({ provisioned: true, value: { events: [], hiddenEventCount: 1 } }, base);
  assert.equal(old.explanation.status, "NO_DRIVER_ESTABLISHED");
  assert.equal(old.explanation.move.scope, "UNDETERMINED");
});
