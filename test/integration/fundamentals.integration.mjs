// Crypto Fundamental Intelligence Engine (ADR 0016) on PostgreSQL 17: rights-gated bounded ingestion,
// idempotency, revocation, and the surge → fundamental-context handoff. Every feed body here is a
// SYNTHETIC sample served by a local fake fetch (no network); the asset/market/surge rows are test fixtures
// in a disposable database. Nothing here is a market observation or evidence of anything.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

import { Database, FundamentalsRepository, applyMigrations, loadMigrationFiles } from "../../packages/persistence/dist/index.js";
import { eventAssetLinkFingerprint, validateSourceObservation } from "../../packages/fundamentals/dist/index.js";
import { ingestOfficialSource, investigatePendingSurges } from "../../apps/worker/dist/fundamentals-service.js";

const url = process.env.VIE_TEST_DATABASE_URL;
if (url === undefined || url === "") throw new Error("VIE_TEST_DATABASE_URL is required (see test/postgres/run-integration.sh).");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const db = new Database({ connectionString: url, sslMode: "disable", maxConnections: 6 });
const repo = new FundamentalsRepository(db);
// Start from a clean, fully migrated database (as release-readiness and product do). Earlier files in the
// shared suite record a ZZ operating profile and approved ZZ fixture entitlements; vie.current_territory()
// would then resolve to ZZ and FI04's refusal path could not be proven by withdrawing migration 017's acceptance.
test.before(async () => {
  await db.query("DROP SCHEMA IF EXISTS vie_app CASCADE; DROP SCHEMA IF EXISTS vie_pub CASCADE; DROP SCHEMA IF EXISTS vie CASCADE");
  await applyMigrations(db, await loadMigrationFiles(path.join(ROOT, "db/migrations")));
});
test.after(async () => { await db.close(); });

const sha = s => createHash("sha256").update(s).digest("hex");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const DAY = 86_400_000;
const iso = ms => new Date(ms).toISOString();
const GRANT = { canIngest: true, canStoreMetadata: true, canStoreHeadline: true, canDerive: true, canDisplayTitle: true, canDisplayDerived: true, canRetainHistory: true };
const rights = (sourceId, over = {}) => ({ sourceId, status: "APPROVED", effectiveAt: iso(Date.now() - DAY), expiresAt: iso(Date.now() + 365 * DAY),
  permissions: GRANT, termsReference: "TEST FIXTURE TERMS (not a real grant)", termsEvidenceSha256: sha("fixture terms " + sourceId), reviewer: "integration-test", ...over });

const ICS = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT", "UID:it-bls-cpi", "SUMMARY:Consumer Price Index (synthetic test entry)", "DTSTART;TZID=America/New_York:20261210T083000", "URL:https://www.bls.gov/cpi/", "END:VEVENT",
  "BEGIN:VEVENT", "UID:it-bls-cancelled", "SUMMARY:Cancelled release (synthetic test entry)", "DTSTART;VALUE=DATE:20261215", "STATUS:CANCELLED", "END:VEVENT",
  "END:VCALENDAR", ""
].join("\r\n");

function fakeFetch(body) {
  const calls = [];
  const f = async (u, init) => { calls.push({ u, init }); return new Response(body, { status: 200, headers: { "content-type": "text/calendar" } }); };
  return { f, calls };
}

test("[FI01] seeded official sources are disabled with no rights: ingest is refused and audited, nothing is fetched, enabling is refused", async () => {
  const fx = fakeFetch(ICS);
  const r = await ingestOfficialSource(repo, "bls-release-calendar", fx.f, { trigger: "test" });
  assert.equal(r.status, "refused");
  assert.match(r.refusalReason, /no_rights_recorded/u);
  assert.equal(fx.calls.length, 0, "no network call without a permit");
  const run = (await db.query("SELECT status, refusal_reason FROM vie.fi_ingestion_runs WHERE run_id = $1", [r.runId])).rows[0];
  assert.equal(run.status, "refused");
  await assert.rejects(repo.setSourceEnabled("bls-release-calendar", true, "integration-test"), /rights/u);
  assert.equal((await repo.source("bls-release-calendar")).enabled, false);
  const unknown = await ingestOfficialSource(repo, "some-news-site", fx.f);
  assert.equal(unknown.refusalReason, "no_adapter_for_source");
  const cov = (await db.query("SELECT source_id, enabled, ingest_refusal FROM vie_app.v_fi_source_coverage ORDER BY source_id")).rows;
  assert.deepEqual(cov.map(c => [c.source_id, c.enabled, c.ingest_refusal]), [
    ["bls-release-calendar", false, "no_rights_recorded"], ["fed-board-monetary-policy", false, "no_rights_recorded"]]);
});

test("[FI02] with recorded rights and explicit enablement, one bounded run stores observations and events; a re-run is idempotent", async () => {
  const version = await repo.recordRights(rights("bls-release-calendar"));
  assert.equal(version, 1);
  assert.equal((await repo.source("bls-release-calendar")).enabled, false, "recording rights never enables a source");
  await repo.setSourceEnabled("bls-release-calendar", true, "integration-test");

  const fx = fakeFetch(ICS);
  const first = await ingestOfficialSource(repo, "bls-release-calendar", fx.f, { trigger: "test" });
  assert.equal(first.status, "succeeded", JSON.stringify(first));
  assert.deepEqual([first.fetched, first.inserted, first.duplicates, first.rejected, first.events], [2, 2, 0, 0, 2]);
  assert.equal(fx.calls.length, 1);
  assert.equal(fx.calls[0].init.redirect, "error");

  const again = await ingestOfficialSource(repo, "bls-release-calendar", fakeFetch(ICS).f, { trigger: "test" });
  assert.deepEqual([again.inserted, again.duplicates, again.events], [0, 2, 0], "same content stores nothing new");

  const events = (await db.query("SELECT title, status, first_published_at, sources FROM vie_app.v_fi_events WHERE title LIKE '%synthetic test entry%' ORDER BY title")).rows;
  assert.equal(events.length, 2);
  const cpi = events.find(e => e.title.startsWith("Consumer"));
  assert.equal(cpi.status, "SCHEDULED");
  assert.equal(cpi.first_published_at, null, "a calendar has no publication time");
  assert.equal(cpi.sources[0].sourceId, "bls-release-calendar");
  assert.equal(events.find(e => e.title.startsWith("Cancelled")).status, "RETRACTED");
  const obs = (await db.query("SELECT published_at, first_seen_at, ingested_at, recorded_at, data_class FROM vie.fi_source_observations WHERE source_id = 'bls-release-calendar'")).rows;
  for (const o of obs) {
    assert.equal(o.data_class, "PUBLIC_EXTERNAL");
    assert.ok(o.first_seen_at <= o.ingested_at && o.ingested_at <= o.recorded_at, "timestamps are ordered and separate");
  }
  const cov = (await db.query("SELECT ingest_refusal, display_refusal, last_success_at FROM vie_app.v_fi_source_coverage WHERE source_id = 'bls-release-calendar'")).rows[0];
  assert.equal(cov.ingest_refusal, null);
  assert.equal(cov.display_refusal, null);
  assert.ok(cov.last_success_at instanceof Date);
  await assert.rejects(db.query("UPDATE vie.fi_source_observations SET headline = 'x'"), /append-only|not allowed|55000|mutation/iu);
});

test("[FI03] one run per source; revoking rights hides stored events at read time and refuses the next run", async () => {
  const running = await repo.startRun("bls-release-calendar", "test");
  await assert.rejects(repo.startRun("bls-release-calendar", "test"), e => e.code === "RUN_IN_PROGRESS");
  await repo.finishRun(running, { status: "failed", errorClass: "test", errorMessage: "closed by test" });

  await repo.recordRights(rights("bls-release-calendar", { status: "REVOKED", revokedAt: iso(Date.now() - 1000) }));
  const visible = (await db.query("SELECT count(*)::int AS n FROM vie_app.v_fi_events WHERE title LIKE '%synthetic test entry%'")).rows[0].n;
  assert.equal(visible, 0, "revocation hides previously stored content");
  const fx = fakeFetch(ICS);
  const r = await ingestOfficialSource(repo, "bls-release-calendar", fx.f, { trigger: "test" });
  assert.equal(r.status, "refused");
  assert.match(r.refusalReason, /revoked/u);
  assert.equal(fx.calls.length, 0);
  assert.equal((await repo.status()).counts.observations >= 2, true, "evidence is retained, not deleted");
});

test("[FI04] surge handoff: crosswalked surge → refused without market-data entitlement → stored context with causality NOT_ESTABLISHED; synthetic events never displayed", async () => {
  await repo.registerSource({ sourceId: "it-fixture-feed", displayName: "Integration fixture feed (synthetic)", sourceClass: "SYNTHETIC_FIXTURE" });
  await repo.recordRights(rights("it-fixture-feed"));
  const source = await repo.setSourceEnabled("it-fixture-feed", true, "integration-test");
  await repo.registerAsset({ assetId: "it:fitoken", symbol: "FITOKEN", name: "Synthetic integration asset", identityStatus: "VERIFIED", identityEvidence: "synthetic fixture", reviewer: "integration-test" });
  const marketId = (await db.query("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', 'FITOKENUSDT', 'FITOKEN') RETURNING market_id")).rows[0].market_id;
  await assert.rejects(repo.addCrosswalk({ assetId: "it:fitoken", marketId, relationship: "SAME_ASSET_PERPETUAL", verificationStatus: "VERIFIED",
    evidenceUrl: "https://example.invalid/x", evidenceSha256: sha("x"), reviewer: "t", validFrom: iso(Date.now() - DAY) }), /product|relationship/iu);
  const crosswalkId = await repo.addCrosswalk({ assetId: "it:fitoken", marketId, relationship: "SAME_ASSET_SPOT", verificationStatus: "VERIFIED",
    evidenceUrl: "https://example.invalid/listing", evidenceSha256: sha("listing evidence"), reviewer: "integration-test", validFrom: iso(Date.now() - DAY) });

  const t = Date.now();
  const policy = await repo.currentRights("it-fixture-feed");
  const validated = validateSourceObservation({ sourceId: "it-fixture-feed", sourceEventId: "it-listing-1", headline: "Exchange lists FITOKEN (synthetic)",
    contentSha256: sha("it-listing-1"), observedCategory: "CEX_LISTING", publishedAt: iso(t - 60_000), firstSeenAt: iso(t - 50_000), dataClass: "SYNTHETIC" },
    policy, source, new Date(t));
  const stored = await repo.storeObservationWithEvent(validated, { category: "CEX_LISTING", status: "REPORTED_UNCONFIRMED", severity: "MEDIUM",
    title: "Exchange lists FITOKEN (synthetic)", eventOccurredAt: iso(t - 60_000), timePrecision: "EXACT", geographies: [], assetIdsForFingerprint: ["it:fitoken"],
    factText: "synthetic listing statement" }, "SYNTHETIC_FIXTURE", null);
  assert.equal(stored.eventVersion, 1);
  const link = { eventId: stored.eventId, eventVersion: 1, assetId: "it:fitoken", relationship: "DIRECT", mechanism: "Spot listing on a tracked venue", confidence: "HIGH" };
  const linked = await repo.linkEventAsset({ ...link, evidenceObservationIds: [stored.observationId], fingerprint: eventAssetLinkFingerprint({ ...link, evidenceObservationIds: [stored.observationId] }) });
  assert.equal(linked.created, true);
  await sleep(30);
  const surgeId = (await db.query(
    `INSERT INTO vie.volume_surge_events (market_id, venue, product_type, symbol, window_start, window_end, window_turnover, baseline_turnover,
       multiple, severity, price_open, price_close, price_change_pct, baseline_days, settings, detected_at)
     VALUES ($1, 'binance', 'spot', 'FITOKENUSDT', clock_timestamp(), clock_timestamp() + interval '10 milliseconds', 500, 100, 5, 'high', 1, 1.1, 10, 7, '{}'::jsonb,
       clock_timestamp() + interval '10 milliseconds') RETURNING event_id`, [marketId])).rows[0].event_id;
  await sleep(40);

  const pending = await repo.pendingSurges(10, iso(t - DAY));
  const candidate = pending.find(p => p.surgeEventId === surgeId);
  assert.ok(candidate !== undefined && candidate.crosswalkId === crosswalkId);
  // The market-data gate reuses the scanner's own kline entitlement decision (migration 017 records the owner's risk
  // acceptance for scanner collection). Withdraw it in this disposable DB to prove the refusal path, then restore it.
  const ent = (await db.query("SELECT vie.scan_entitlement('binance', 'spot', 'private_forward_research') AS id")).rows[0].id;
  const territory = (await db.query("SELECT territory_code FROM vie.provider_entitlements WHERE entitlement_id = $1", [ent])).rows[0].territory_code;
  const reason = "integration test: temporarily withdraw acceptance to prove the refusal path";
  await db.query("INSERT INTO vie.owner_risk_acceptance_events (entitlement_id, territory_code, action, actor, reason) VALUES ($1, $2, 'revoked', 'integration-test', $3)", [ent, territory, reason]);
  try {
    const refused = await repo.investigateSurge(candidate);
    assert.deepEqual(refused, { status: "refused", reason: "market_data_entitlement_missing" });
    assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.fi_surge_investigations WHERE surge_event_id = $1", [surgeId])).rows[0].n, 0);
  } finally {
    await db.query("INSERT INTO vie.owner_risk_acceptance_events (entitlement_id, territory_code, action, actor, reason) VALUES ($1, $2, 'accepted', 'integration-test', $3)", [ent, territory, "integration test: restore the acceptance recorded by migration 017"]);
  }
  const pass = await investigatePendingSurges(repo, { limit: 10, sinceIso: iso(t - DAY) });
  assert.ok(pass.recorded >= 1, JSON.stringify(pass));
  const inv = (await db.query("SELECT * FROM vie.fi_surge_investigations WHERE surge_event_id = $1", [surgeId])).rows[0];
  assert.equal(inv.causality, "NOT_ESTABLISHED");
  assert.equal(inv.directional_impact, "NOT_INFERRED");
  assert.equal(inv.status, "RELATED_CONTEXT_ONLY", "a single unconfirmed report is never a catalyst candidate");
  const ev = (await db.query("SELECT tier, timing FROM vie.fi_surge_investigation_events WHERE investigation_id = $1", [inv.investigation_id])).rows;
  assert.deepEqual(ev.map(e => [e.tier, e.timing]), [["PRE_MOVE_RELATED_CONTEXT", "SCANNER_KNOWN_BEFORE_MOVE"]]);

  const again = await repo.investigateSurge(candidate);
  assert.equal(again.status, "unchanged", "same evidence → same attribution hash → nothing new");
  assert.equal(again.investigationId, inv.investigation_id);

  const view = (await db.query("SELECT causality, events, hidden_event_count FROM vie_app.v_fi_surge_explanations WHERE surge_event_id = $1", [surgeId])).rows[0];
  assert.equal(view.causality, "NOT_ESTABLISHED");
  assert.deepEqual(view.events, [], "synthetic events are never displayed");
  assert.equal(view.hidden_event_count, 1, "hidden context is counted, not invented or silently dropped");
  await assert.rejects(db.query("UPDATE vie.fi_surge_investigations SET status = 'POTENTIAL_CATALYST_CANDIDATE'"), /append-only|not allowed|55000|mutation/iu);
});

test("[FI05] product read API over the views: rights-filtered events with keyset paging, honest coverage, public-audience surge context only", async () => {
  const { PostgresProductData, decodeFundamentalsCursor, encodeFundamentalsCursor } = await import("../../packages/product/dist/index.js");
  const data = new PostgresProductData(db);
  // FI03 revoked the BLS source: nothing from it is served.
  const before = await data.fundamentalEvents({ cursor: null, limit: 50 });
  assert.equal(before.provisioned, true);
  assert.equal(before.value.filter(e => e.title.includes("synthetic test entry")).length, 0, "revoked content is not served");
  // Re-approve (a new rights version; history is append-only) and the stored events are served again.
  await repo.recordRights(rights("bls-release-calendar"));
  const page1 = await data.fundamentalEvents({ cursor: null, limit: 1 });
  assert.equal(page1.value.length, 1);
  const c = decodeFundamentalsCursor(encodeFundamentalsCursor(String(page1.value[0].recordedAt), page1.value[0].eventId));
  const page2 = await data.fundamentalEvents({ cursor: c, limit: 1 });
  assert.equal(page2.value.length, 1);
  assert.notEqual(page2.value[0].eventId, page1.value[0].eventId, "keyset paging never repeats an item");
  const all = (await data.fundamentalEvents({ cursor: null, limit: 50 })).value;
  assert.deepEqual(all.map(e => e.title).sort(), ["Cancelled release (synthetic test entry)", "Consumer Price Index (synthetic test entry)"],
    "only rights-cleared events are served; the synthetic-fixture source never is");
  for (const e of all) {
    assert.equal(e.sources[0].sourceId, "bls-release-calendar");
    assert.ok(e.firstSeenAt !== null && e.recordedAt !== null, "separate first-seen and recorded timestamps");
  }
  const cat = await data.fundamentalEvents({ category: "CEX_LISTING", cursor: null, limit: 50 });
  assert.equal(cat.value.length, 0, "the category filter applies (the only listing is synthetic and hidden)");
  const one = await data.fundamentalEvent(all[0].eventId);
  assert.equal(one.value.eventId, all[0].eventId);
  assert.equal((await data.fundamentalEvent("00000000-0000-4000-8000-000000000000")).value, null);
  const cov = (await data.fundamentalCoverage()).value;
  assert.deepEqual(cov.map(s => s.sourceId), ["bls-release-calendar", "fed-board-monetary-policy"], "synthetic fixture sources are not listed as coverage");
  assert.equal(cov.find(s => s.sourceId === "bls-release-calendar").displayRefusal, null);
  assert.equal(cov.find(s => s.sourceId === "fed-board-monetary-policy").ingestRefusal, "no_rights_recorded");
  // Surge context: served only when the scanner's own gate puts the market in the public audience.
  const inv = (await db.query(`SELECT i.surge_event_id, vie.market_alert_audience(s.venue, s.product_type, now()) AS audience
                                 FROM vie.fi_surge_investigations i JOIN vie.volume_surge_events s ON s.event_id = i.surge_event_id LIMIT 1`)).rows[0];
  const ex = await data.surgeExplanation(inv.surge_event_id);
  assert.equal(ex.provisioned, true);
  if (inv.audience === "public") {
    assert.equal(ex.value.causality, "NOT_ESTABLISHED");
    assert.equal(ex.value.directionalImpact, "NOT_INFERRED");
    assert.deepEqual(ex.value.events, []);
    assert.equal(ex.value.hiddenEventCount, 1);
    // Migration 048: count-only market scope, public-audience surges only.
    for (const k of ["sameInstrumentOtherVenues", "sameVenueOtherInstruments", "otherInstruments", "venuesWithSurges"]) {
      assert.equal(typeof ex.value.marketConcurrency[k], "number", k);
    }
    assert.notEqual(ex.value.priceChangePct, undefined);
  } else {
    assert.equal(ex.value, null, "a market outside the public audience is never explained (audience=" + inv.audience + ")");
  }
  // Build 20 / migration 049: the volume dashboard feed is public-audience, last-48h, newest first, with the latest investigation status.
  const feed = await data.recentSurges(50);
  assert.equal(feed.provisioned, true);
  const mine = feed.value.find(r => r.eventId === inv.surge_event_id);
  if (inv.audience === "public") {
    assert.ok(mine !== undefined, "a recent public surge is listed");
    assert.equal(mine.symbol, "FITOKENUSDT");
    assert.equal(typeof mine.multiple, "number");
    assert.equal(typeof mine.windowMinutes, "number");
    assert.equal(typeof mine.investigationStatus, "string", "the investigation status travels with the row");
  } else {
    assert.equal(mine, undefined, "a market outside the public audience is never listed");
  }
  for (let i = 1; i < feed.value.length; i++) assert.ok(feed.value[i - 1].detectedAt >= feed.value[i].detectedAt, "newest first");
  assert.ok((await data.recentSurges(0)).value.length <= 1, "the limit is clamped");
  assert.ok((await data.recentSurges(Number.NaN)).value.length <= 100);
});

test("[FI06] event studies: DERIVE rights gate, closed windows only, ≥20 same-venue/product controls, FIRST_SEEN anchor, idempotent (synthetic candles in a disposable DB)", async () => {
  const { runPendingEventStudies } = await import("../../apps/worker/dist/fundamentals-service.js");
  const STEP = 300_000;
  const anchorMs = Math.floor((Date.now() - 6 * 3_600_000) / STEP) * STEP + 120_000; // mid-bar: the straddling bar is excluded
  const source = await repo.source("it-fixture-feed");
  const policy = await repo.currentRights("it-fixture-feed");
  const obs = validateSourceObservation({ sourceId: "it-fixture-feed", sourceEventId: "it-upgrade-1", headline: "FITOKEN protocol upgrade (synthetic)",
    contentSha256: sha("it-upgrade-1"), observedCategory: "PROTOCOL_UPGRADE", publishedAt: iso(anchorMs - 60_000), firstSeenAt: iso(anchorMs), dataClass: "SYNTHETIC" },
    policy, source, new Date());
  const stored = await repo.storeObservationWithEvent(obs, { category: "PROTOCOL_UPGRADE", status: "REPORTED_UNCONFIRMED", severity: "LOW",
    title: "FITOKEN protocol upgrade (synthetic)", eventOccurredAt: iso(anchorMs - 60_000), timePrecision: "EXACT", geographies: [], assetIdsForFingerprint: ["it:fitoken"],
    factText: "synthetic upgrade statement" }, "SYNTHETIC_FIXTURE", null);
  const link = { eventId: stored.eventId, eventVersion: stored.eventVersion, assetId: "it:fitoken", relationship: "DIRECT", mechanism: "Protocol upgrade of the asset", confidence: "MEDIUM" };
  await repo.linkEventAsset({ ...link, evidenceObservationIds: [stored.observationId], fingerprint: eventAssetLinkFingerprint({ ...link, evidenceObservationIds: [stored.observationId] }) });
  // The crosswalk must have been valid at the anchor, six hours ago: record a second, earlier-valid crosswalk with evidence.
  const marketId = (await db.query("SELECT market_id FROM vie.scan_markets WHERE symbol = 'FITOKENUSDT'")).rows[0].market_id;
  await repo.addCrosswalk({ assetId: "it:fitoken", marketId, relationship: "SAME_ASSET_SPOT", verificationStatus: "VERIFIED",
    evidenceUrl: "https://example.invalid/listing-history", evidenceSha256: sha("listing history"), reviewer: "integration-test", validFrom: iso(anchorMs - 30 * DAY) });

  // Synthetic exchange-shaped 5m candles (test fixture only) for the treated market and 24 controls, written through the normal rights gate.
  const ent = (await db.query("SELECT vie.scan_entitlement('binance', 'spot', 'private_forward_research') AS id")).rows[0].id;
  let seed = 42;
  const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
  async function series(symbol, jump) {
    await db.query("INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset) VALUES ('binance', 'spot', $1, $2) ON CONFLICT DO NOTHING", [symbol, symbol.replace(/USDT$/u, "")]);
    const sid = (await db.query(
      `INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, entitlement_id, collection_enabled, purpose)
       VALUES ('binance', 'spot', $1, '5m', 'exchange_rest', 'binance', '/api/v3/klines', $2, true, 'private_forward_research') RETURNING series_id`, [symbol, ent])).rows[0].series_id;
    const start = Math.floor(anchorMs / STEP) * STEP - 30 * STEP;
    let p = 10;
    const rows = [];
    for (let i = 0; i < 46; i++) {
      const open = start + i * STEP;
      const o = p;
      p = p * (1 + (rnd() - 0.5) * 0.004 + (jump && open >= anchorMs ? 0.003 : 0));
      rows.push([iso(open), iso(open + STEP), o, Math.max(o, p) * 1.001, Math.min(o, p) * 0.999, p, 1000 + rnd() * 50, (1000 + rnd() * 50) * p]);
    }
    await db.query(
      `INSERT INTO vie.market_candles (series_id, open_time, close_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, source_endpoint, fetched_at)
       SELECT $1, o::timestamptz, c::timestamptz, op, hi, lo, cl, bv, qv, '/api/v3/klines (synthetic test fixture)', clock_timestamp()
         FROM unnest($2::text[], $3::text[], $4::numeric[], $5::numeric[], $6::numeric[], $7::numeric[], $8::numeric[], $9::numeric[]) AS t(o, c, op, hi, lo, cl, bv, qv)`,
      [sid, ...[0, 1, 2, 3, 4, 5, 6, 7].map(k => rows.map(r => r[k]))]);
  }
  await series("FITOKENUSDT", true);
  for (let i = 1; i <= 24; i++) await series("CTL" + String(i).padStart(2, "0") + "USDT", false);

  // Derivation rights withdrawn: refused, nothing stored.
  await repo.recordRights(rights("it-fixture-feed", { permissions: { ...GRANT, canDerive: false, canDisplayDerived: false, canDisplayTitle: false } }));
  const blocked = await runPendingEventStudies(repo, { timeframe: "5m" });
  assert.deepEqual([blocked.considered, blocked.recorded, blocked.refused.source_rights], [1, 0, 1], JSON.stringify(blocked));
  assert.equal((await db.query("SELECT count(*)::int AS n FROM vie.fi_event_study_runs")).rows[0].n, 0);
  await repo.recordRights(rights("it-fixture-feed"));

  const pass = await runPendingEventStudies(repo, { timeframe: "5m" });
  assert.deepEqual([pass.considered, pass.recorded], [1, 1], JSON.stringify(pass));
  const run = (await db.query("SELECT * FROM vie.fi_event_study_runs WHERE event_id = $1", [stored.eventId])).rows[0];
  assert.equal(run.anchor_basis, "FIRST_SEEN");
  assert.equal(run.event_anchor_at.getTime(), anchorMs, "anchored on first sighting, never earlier");
  assert.equal(run.data_class, "VENUE_API");
  assert.equal(run.market_entitlement_id, ent);
  assert.equal(run.timeframe, "5m");
  const res = (await db.query("SELECT * FROM vie.fi_event_study_results WHERE study_id = $1", [run.study_id])).rows[0];
  assert.equal(res.quality_status, "VALID", JSON.stringify(res));
  assert.ok(res.control_count >= 20, "at least 20 matched controls");
  assert.ok(Number(res.post_return) > 0 && res.abnormal_return !== null && Number(res.empirical_tail_p) > 0);
  assert.deepEqual([res.pre_bar_count, res.post_bar_count], [24, 12]);
  const again = await runPendingEventStudies(repo, { timeframe: "5m" });
  assert.deepEqual([again.considered, again.recorded], [0, 0], "a stored study is never recomputed or edited");
  await assert.rejects(db.query("UPDATE vie.fi_event_study_results SET abnormal_return = 0"), /append-only|not allowed|55000|mutation/iu);
  await assert.rejects(runPendingEventStudies(repo, { timeframe: "4h" }), /5m, 15m or 1h|timeframe/iu);
});

test("[FI07] forecast research: stored NOT_RELEASED with review status, idempotent, leakage refused, release impossible, no product view", async () => {
  const { evaluateForecastResearch } = await import("../../packages/fundamentals/dist/index.js");
  const T0 = Date.parse("2026-01-01T00:00:00Z"), H = 3_600_000;
  // Synthetic samples (labelled SYNTHETIC; a test fixture, never evidence of skill).
  const samples = Array.from({ length: 200 }, (_, i) => ({ sampleId: "it-s" + i, assetId: "a" + (i % 50), target: "UPSIDE", probability: i % 2 === 0 ? 0.9 : 0.1,
    outcome: i % 2 === 0, eventClusterId: "c" + i, dataClass: "SYNTHETIC", trainingCutoffAt: iso(T0), issuedAt: iso(T0 + H + i * 10 * H),
    targetWindowStart: iso(T0 + H + i * 10 * H), targetWindowEnd: iso(T0 + 2 * H + i * 10 * H), labelAvailableAt: iso(T0 + 3 * H + i * 10 * H) }));
  const e = evaluateForecastResearch({ modelVersion: "it-model", methodologyVersion: "it-method", evaluatedAt: iso(T0 + 2_000 * H), samples });
  const r = await repo.recordForecastEvaluation(e, samples, [{ sourceId: "it-fixture-feed", version: 1 }]);
  assert.equal(r.status, "recorded");
  const run = (await db.query("SELECT release_status, data_class, independent_event_clusters FROM vie.fi_forecast_research_runs WHERE run_id = $1", [r.runId])).rows[0];
  assert.deepEqual([run.release_status, run.data_class, run.independent_event_clusters], ["NOT_RELEASED", "SYNTHETIC", 200]);
  const up = (await db.query("SELECT review_status FROM vie.fi_forecast_research_target_metrics WHERE run_id = $1 AND target = 'UPSIDE'", [r.runId])).rows[0];
  assert.equal(up.review_status, "SYNTHETIC_ONLY_NOT_ELIGIBLE", "synthetic data is never review-eligible");
  assert.equal((await repo.recordForecastEvaluation(e, samples, [{ sourceId: "it-fixture-feed", version: 1 }])).status, "unchanged");
  await assert.rejects(db.query("UPDATE vie.fi_forecast_research_runs SET release_status = 'RELEASED'"), /append-only|not allowed|55000|mutation/iu);
  await assert.rejects(db.query(`INSERT INTO vie.fi_forecast_research_runs (fingerprint, model_version, methodology_version, data_class, training_ended_at, holdout_started_at,
      holdout_ended_at, labels_available_through, evaluated_at, sample_count, independent_event_clusters, source_policy_versions, release_status)
    VALUES (repeat('a', 64), 'm', 'v', 'VENUE_API', now() - interval '3 days', now() - interval '2 days', now() - interval '1 day', now() - interval '1 day', now(), 1, 1, '[]', 'RELEASED')`), /check/iu);
  // A training cut-off at or after the first issue time (cross-sample leakage) is refused.
  const leaky = samples.map((s, i) => (i === 199 ? { ...s, sampleId: "it-leak", trainingCutoffAt: iso(T0 + 2 * H + 198 * 10 * H) } : s));
  const el = evaluateForecastResearch({ modelVersion: "it-model", methodologyVersion: "it-method-2", evaluatedAt: iso(T0 + 2_000 * H), samples: leaky });
  await assert.rejects(repo.recordForecastEvaluation(el, leaky, []), /check/iu);
  const exposed = (await db.query("SELECT count(*)::int AS n FROM information_schema.views WHERE table_schema IN ('vie_app', 'vie_pub') AND view_definition ILIKE '%fi_forecast%'")).rows[0].n;
  assert.equal(exposed, 0, "no product or publication view reads forecast research");
});
