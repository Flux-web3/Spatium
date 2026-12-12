import assert from "node:assert/strict";
import test from "node:test";
import {
  rightsRefusal, rightsPolicyInconsistency, rightsMatrix, validateSourceObservation, stripUnlicensedText, dataClassCompatible, FundamentalsError,
} from "../../packages/fundamentals/dist/index.js";

// SYNTHETIC test fixtures only: no real provider grant is represented here.
const NOW = new Date("2026-12-12T12:00:00Z");
const base = {
  sourceId: "fixture-news", version: 1, status: "APPROVED", effectiveAt: "2026-12-01T00:00:00Z", expiresAt: "2027-12-01T00:00:00Z", revokedAt: null,
  canIngest: true, canStoreMetadata: true, canStoreHeadline: true, canStoreExcerpt: false, canDerive: true, canModelProcess: false,
  canDisplayTitle: true, canDisplayExcerpt: false, canDisplayDerived: true, canAlert: false, canExport: false, canRetainHistory: true,
  canHistoricalReplay: false, maxExcerptChars: 0, retentionDays: null, attributionText: "Fixture", termsReference: "synthetic", termsEvidenceSha256: "a".repeat(64), reviewer: "test",
};
const obs = (over = {}) => ({ sourceId: "fixture-news", sourceEventId: "e1", headline: "Exchange will list TOKEN", contentSha256: "b".repeat(64),
  observedCategory: "CEX_LISTING", publishedAt: "2026-12-12T11:00:00Z", firstSeenAt: "2026-12-12T11:01:00Z", dataClass: "SYNTHETIC", ...over });
const fixtureSource = { sourceClass: "SYNTHETIC_FIXTURE", enabled: true };

test("rights: every purpose is refused without a recorded grant (public availability is not permission)", () => {
  for (const purpose of ["INGEST", "DERIVE", "DISPLAY_TITLE", "ALERT", "EXPORT", "HISTORY"]) assert.equal(rightsRefusal(null, NOW, purpose, true), "no_rights_recorded");
});

test("rights: purposes are independent; alert/export/model stay refused when only display is granted", () => {
  const m = rightsMatrix(base, NOW, true);
  assert.equal(m.INGEST, null); assert.equal(m.DERIVE, null); assert.equal(m.DISPLAY_TITLE, null); assert.equal(m.DISPLAY_DERIVED, null);
  assert.equal(m.ALERT, "purpose_not_permitted:alert"); assert.equal(m.EXPORT, "purpose_not_permitted:export");
  assert.equal(m.MODEL, "purpose_not_permitted:model"); assert.equal(m.STORE_EXCERPT, "purpose_not_permitted:store_excerpt");
  assert.equal(m.REPLAY, "purpose_not_permitted:replay");
});

test("rights: disabled sources refuse ingest only; window, suspension and revocation refuse everything", () => {
  assert.equal(rightsRefusal(base, NOW, "INGEST", false), "source_disabled");
  assert.equal(rightsRefusal(base, NOW, "DISPLAY_TITLE", false), null);
  assert.equal(rightsRefusal(base, new Date("2026-11-30T00:00:00Z"), "DERIVE", true), "rights_not_yet_effective");
  assert.equal(rightsRefusal(base, new Date("2027-12-01T00:00:00Z"), "DERIVE", true), "rights_expired");
  assert.equal(rightsRefusal({ ...base, status: "SUSPENDED" }, NOW, "DERIVE", true), "rights_suspended");
  assert.equal(rightsRefusal({ ...base, status: "REVOKED", revokedAt: "2026-12-10T00:00:00Z" }, NOW, "DISPLAY_TITLE", true), "rights_revoked");
});

test("rights: flag dependencies mirror the database CHECK constraints", () => {
  assert.equal(rightsPolicyInconsistency(base), null);
  assert.equal(rightsPolicyInconsistency({ ...base, canDerive: false }), "display_title_requires_headline_and_derive");
  assert.equal(rightsPolicyInconsistency({ ...base, canAlert: true, canDisplayTitle: false, canDisplayDerived: false }), "alert_requires_display_title_and_derive");
  assert.equal(rightsPolicyInconsistency({ ...base, canHistoricalReplay: true, canRetainHistory: false }), "replay_requires_history");
  assert.equal(rightsPolicyInconsistency({ ...base, maxExcerptChars: 100 }), "excerpt_length_without_excerpt_right");
  assert.equal(rightsPolicyInconsistency({ ...base, status: "REVOKED" }), "revocation_mismatch");
});

test("observations: valid synthetic observation keeps every timestamp separate and cites the rights version", () => {
  const v = validateSourceObservation(obs(), base, fixtureSource, NOW);
  assert.equal(v.rightsVersion, 1);
  assert.equal(v.publishedAt, "2026-12-12T11:00:00.000Z");
  assert.equal(v.firstSeenAt, "2026-12-12T11:01:00.000Z");
  assert.equal(v.ingestedAt, "2026-12-12T12:00:00.000Z");
  assert.equal(v.dataClass, "SYNTHETIC");
});

test("observations: rights, data-class and timestamp violations are refused", () => {
  const code = (fn) => { try { fn(); return null; } catch (e) { assert.ok(e instanceof FundamentalsError); return e.code; } };
  assert.equal(code(() => validateSourceObservation(obs({ excerpt: "body text" }), base, fixtureSource, NOW)), "SOURCE_EXCERPT_BLOCKED");
  assert.equal(code(() => validateSourceObservation(obs(), { ...base, canStoreHeadline: false, canDisplayTitle: false }, fixtureSource, NOW)), "SOURCE_HEADLINE_BLOCKED");
  assert.equal(code(() => validateSourceObservation(obs({ dataClass: "LICENSED_EXTERNAL" }), base, fixtureSource, NOW)), "SOURCE_DATA_CLASS_MISMATCH");
  assert.equal(code(() => validateSourceObservation(obs(), base, { sourceClass: "LICENSED_NEWS", enabled: true }, NOW)), "SOURCE_DATA_CLASS_MISMATCH");
  assert.equal(code(() => validateSourceObservation(obs({ publishedAt: "2026-12-12T11:02:00Z" }), base, fixtureSource, NOW)), "INVALID_TIMESTAMP_ORDER");
  assert.equal(code(() => validateSourceObservation(obs({ firstSeenAt: "2026-12-12T12:30:00Z", publishedAt: null }), base, fixtureSource, NOW)), "INVALID_TIMESTAMP_ORDER");
  assert.equal(code(() => validateSourceObservation(obs({ firstSeenAt: "2026-12-12 11:01" }), base, fixtureSource, NOW)), "INVALID_TIMESTAMP");
  assert.equal(code(() => validateSourceObservation(obs(), base, { sourceClass: "SYNTHETIC_FIXTURE", enabled: false }, NOW)), "SOURCE_RIGHTS_REFUSED");
  assert.equal(code(() => validateSourceObservation(obs({ dataClass: "REPLAY" }), base, fixtureSource, NOW)), "SOURCE_RIGHTS_REFUSED");
  assert.equal(code(() => validateSourceObservation(obs({ sourceId: "other-source" }), base, fixtureSource, NOW)), "SOURCE_ID_MISMATCH");
});

test("observations: unlicensed text is stripped before validation, never stored", () => {
  const stripped = stripUnlicensedText(obs({ excerpt: "long body" }), { ...base, canStoreHeadline: false, canDisplayTitle: false }, NOW, true);
  assert.equal(stripped.headline, null);
  assert.equal(stripped.excerpt, null);
  const withExcerpt = stripUnlicensedText(obs({ excerpt: "0123456789" }), { ...base, canStoreExcerpt: true, maxExcerptChars: 4 }, NOW, true);
  assert.equal(withExcerpt.excerpt, "0123");
});

test("observations: synthetic data only from fixture sources and vice versa", () => {
  assert.equal(dataClassCompatible("SYNTHETIC_FIXTURE", "SYNTHETIC"), true);
  assert.equal(dataClassCompatible("SYNTHETIC_FIXTURE", "LICENSED_EXTERNAL"), false);
  assert.equal(dataClassCompatible("LICENSED_NEWS", "SYNTHETIC"), false);
  assert.equal(dataClassCompatible("MACRO_OFFICIAL", "PUBLIC_EXTERNAL"), true);
  assert.equal(dataClassCompatible("LICENSED_NEWS", "PUBLIC_EXTERNAL"), false);
});
