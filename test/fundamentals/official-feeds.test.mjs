import assert from "node:assert/strict";
import test from "node:test";
import { grantIngestPermit, fetchOfficialFeed, parseBlsCalendar, parseFedMonetaryRss, parseIcsInstant, safeHttpsUrl, prepareEventVersion } from "../../packages/fundamentals/dist/index.js";

// No network: every fetch here is a local fake. The feed bodies are SYNTHETIC samples in the documented formats.
const NOW = new Date("2026-12-12T12:00:00Z");
const policy = (over = {}) => ({ sourceId: "fed-board-monetary-policy", version: 1, status: "APPROVED", effectiveAt: "2026-12-01T00:00:00Z", expiresAt: "2027-12-01T00:00:00Z", revokedAt: null,
  canIngest: true, canStoreMetadata: true, canStoreHeadline: true, canStoreExcerpt: false, canDerive: true, canModelProcess: false, canDisplayTitle: true,
  canDisplayExcerpt: false, canDisplayDerived: true, canAlert: false, canExport: false, canRetainHistory: true, canHistoricalReplay: false, maxExcerptChars: 0,
  retentionDays: null, attributionText: "x", termsReference: "x", termsEvidenceSha256: "a".repeat(64), reviewer: "test", ...over });
const fed = { sourceId: "fed-board-monetary-policy", sourceClass: "MACRO_OFFICIAL", enabled: true };

test("feeds: no permit without approved rights on an enabled source (seeded sources stay disabled)", () => {
  assert.throws(() => grantIngestPermit(null, fed, NOW), /no_rights_recorded/u);
  assert.throws(() => grantIngestPermit(policy(), { ...fed, enabled: false }, NOW), /source_disabled/u);
  assert.throws(() => grantIngestPermit(policy({ canRetainHistory: false }), fed, NOW), /history/u);
  assert.throws(() => grantIngestPermit(policy({ sourceId: "other" }), fed, NOW), /differ/u);
  const p = grantIngestPermit(policy(), fed, NOW);
  assert.equal(p.rightsVersion, 1);
});

test("feeds: fetch refuses forged permits and never calls the network without one", async () => {
  let calls = 0;
  const fake = async () => { calls += 1; return new Response("<rss></rss>", { status: 200 }); };
  await assert.rejects(fetchOfficialFeed({ sourceId: "fed-board-monetary-policy", rightsVersion: 1 }, "fed-board-monetary-policy", fake), /permit/u);
  await assert.rejects(fetchOfficialFeed(null, "fed-board-monetary-policy", fake), /permit/u);
  const p = grantIngestPermit(policy(), fed, NOW);
  await assert.rejects(fetchOfficialFeed(p, "bls-release-calendar", fake), /different source/u);
  assert.equal(calls, 0);
  let init;
  const ok = await fetchOfficialFeed(p, "fed-board-monetary-policy", async (_u, i) => { init = i; calls += 1; return new Response("<rss></rss>", { status: 200 }); });
  assert.equal(calls, 1);
  assert.equal(init.redirect, "error");
  assert.match(ok.sha256, /^[a-f0-9]{64}$/u);
  await assert.rejects(fetchOfficialFeed(p, "fed-board-monetary-policy", async () => new Response("x".repeat(50), { status: 200 }), { maxBytes: 10 }), /size limit/u);
  await assert.rejects(fetchOfficialFeed(p, "fed-board-monetary-policy", async () => new Response("", { status: 503 })), /503/u);
});

test("feeds: Fed RSS parsing keeps exact publication times, skips future-dated items and off-domain links", () => {
  const rss = `<rss><channel>
    <item><title>Federal Reserve issues FOMC statement</title><link>https://www.federalreserve.gov/newsevents/pressreleases/monetary20261210a.htm</link><guid>g1</guid><pubDate>Wed, 10 Dec 2026 19:00:00 GMT</pubDate></item>
    <item><title>Future item</title><link>https://www.federalreserve.gov/x.htm</link><guid>g2</guid><pubDate>Wed, 31 Dec 2026 19:00:00 GMT</pubDate></item>
    <item><title>Off-domain</title><link>https://evil.example/x</link><guid>g3</guid><pubDate>Wed, 10 Dec 2026 19:00:00 GMT</pubDate></item>
  </channel></rss>`;
  const items = parseFedMonetaryRss(rss, NOW);
  assert.equal(items.length, 1);
  assert.equal(items[0].observation.publishedAt, "2026-12-10T19:00:00.000Z");
  assert.equal(items[0].observation.dataClass, "PUBLIC_EXTERNAL");
  assert.throws(() => parseFedMonetaryRss("<!DOCTYPE x [<!ENTITY a 'b'>]><rss/>", NOW), /invalid/u);
  // A single primary official source supports a CORROBORATED status (PRIMARY_CONFIRMED), matching the DB CHECK.
  const v = prepareEventVersion({ ...items[0].event, facts: [], sourceObservations: [{ observationId: "o1", lineageType: "ORIGINATES" }] },
    [{ observationId: "o1", sourceId: "fed-board-monetary-policy", sourceClass: "MACRO_OFFICIAL" }]);
  assert.equal(v.sourceConfidence, "PRIMARY_CONFIRMED");
});

test("feeds: BLS calendar entries are scheduled with no publication time (attribution timing UNKNOWN)", () => {
  const ics = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:bls-cpi-2026-12\r\nSUMMARY:Consumer Price Index\\, November 2026\r\nDTSTART;TZID=America/New_York:20261210T083000\r\nURL:https://www.bls.gov/cpi/\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:x2\r\nSUMMARY:Cancelled release\r\nDTSTART;VALUE=DATE:20261215\r\nSTATUS:CANCELLED\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  const items = parseBlsCalendar(ics, NOW);
  assert.equal(items.length, 2);
  assert.equal(items[0].observation.publishedAt, null);
  assert.equal(items[0].event.status, "SCHEDULED");
  assert.equal(items[0].event.eventOccurredAt, "2026-12-10T13:30:00.000Z", "08:30 Eastern (EST) = 13:30 UTC");
  assert.equal(items[0].event.title, "Consumer Price Index, November 2026");
  assert.equal(items[1].event.status, "RETRACTED");
  assert.equal(items[1].event.timePrecision, "DATE");
  assert.deepEqual(parseIcsInstant("20260710T083000", "America/New_York"), { at: "2026-07-10T12:30:00.000Z", precision: "EXACT" }, "EDT offset");
  assert.equal(parseIcsInstant("garbage", "UTC"), null);
  assert.equal(safeHttpsUrl("http://www.bls.gov/x", "bls.gov"), null);
  assert.equal(safeHttpsUrl("https://bls.gov.evil.example/x", "bls.gov"), null);
});
