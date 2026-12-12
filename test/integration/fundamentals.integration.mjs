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
test.before(async () => { await applyMigrations(db, await loadMigrationFiles(path.join(ROOT, "db/migrations"))); });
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
