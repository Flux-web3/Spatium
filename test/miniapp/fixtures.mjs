// Mini App test fixtures. API bodies are produced by the real view functions of @vie-mavi/product
// from synthetic, clearly labelled records (FIXTURE, NOT EVIDENCE), so the client is tested against
// the server's actual response shapes rather than hand-written guesses.
import { DEFAULT_PREFERENCES, lifecycleTimeline, marketOverview, performanceBreakdown, performanceSummary, reportSnapshot, signalDetail, signalSummary } from "../../packages/product/dist/index.js";
export { DEFAULT_PREFERENCES };
import { ApiClient } from "../../apps/miniapp/build/api.js";

export const LABEL = "SHADOW / SIMULATED — FIXTURE, NOT EVIDENCE";
const T0 = Date.parse("2027-01-30T12:00:00Z");

export function signalRecord(i, state) {
  const resolved = !["qualified", "active"].includes(state);
  return { publicId: "sg_" + String(i).padStart(24, "0"), recordClass: "forward_shadow", dataClass: "synthetic", label: LABEL, strategyId: "fixture_strategy", strategyVersion: "0.0.0-fixture",
    configHashPrefix: "fixture0", venue: i % 2 === 0 ? "binance" : "bybit", productType: i % 3 === 0 ? "linear_perpetual" : "spot", symbol: ["BTCUSDT", "ETHUSDT", "SOLUSDT"][i % 3], timeframe: "1h",
    direction: i % 4 === 0 ? "short" : "long", issuedAt: new Date(T0 - i * 3_600_000).toISOString(), entryReferencePrice: "100.00", initialStopPrice: "95.00", lifecycleState: state,
    outcome: resolved ? (state === "stopped" ? "loss" : "win") : "open", exitReason: resolved ? state : null, entryAt: new Date(T0 - i * 3_600_000 + 60_000).toISOString(),
    exitAt: resolved ? new Date(T0 - i * 3_600_000 + 3_600_000).toISOString() : null, holdingHours: resolved ? 1 : null, grossReturn: resolved ? "0.0100" : null, netReturn: resolved ? (state === "stopped" ? "-0.0120" : "0.0080") : null,
    netCompleteness: "complete", rMultiple: resolved ? "0.5" : null, fillModel: "next_open", flags: [], asOf: new Date(T0).toISOString() };
}

export function snapshotRecord(kind, label, partial = false) {
  return { snapshotPublicId: "rp_" + "a".repeat(24), label: LABEL, dataClass: "synthetic", periodKind: kind, periodLabel: label, periodStart: "2027-01-29T00:00:00.000Z", periodEnd: "2027-01-30T00:00:00.000Z",
    cutoff: "2027-01-30T00:00:00.000Z", partial, revision: 1, generatedAt: "2027-01-30T00:05:00.000Z", funnel: null,
    independent: { completed: 2, open: 1, wins: 1, losses: 1, breakeven: 0, winRate: "0.5", netReturnSum: "0.004", maxDrawdownCumulativeReturn: "-0.012", netCompleteness: "complete", sampleAdequacy: "insufficient" },
    portfolio: null, limitations: ["fixture limitation"], sampleAdequacy: "insufficient", versions: {}, contentHash: "f".repeat(64) };
}

const SIGNALS = [signalRecord(1, "active"), signalRecord(2, "qualified"), signalRecord(3, "exited"), signalRecord(4, "stopped")];
const SNAP = snapshotRecord("daily", "2027-01-29");

export const ME = (over = {}) => ({ userId: "usr_" + "1".repeat(24), displayName: "Fixture User", languageCode: "en", roles: ["user"], status: "active", tier: "free",
  features: ["access.view", "market.overview.view", "methodology.view", "preferences.manage", "reports.view", "signals.detail.view", "signals.history.view", "watchlists.manage"],
  flags: {}, consented: true, consentVersion: "2026-12-07.1", label: LABEL, ...over });

export const ACCESS = (over = {}) => ({ tier: "free", proUntil: null, subscription: null,
  recurringSubscriptions: { enabled: false, note: "Recurring subscriptions are not offered at this time. Purchases are one-time and do not renew automatically." },
  grants: [], trial: { state: "eligible", endsAt: null }, route: null, offer: { available: false, reason: "no_route_selected" }, orders: [], paymentsEnabled: true, commercialEnabled: true, ...over });

export const PLANS = { currency: "XTR", offer: { available: false, reason: "no_route_selected" }, plans: [
  { planId: "monthly", tier: "pro", label: "Pro monthly", priceStars: 3000, billingMonths: 1, delivery: "recurring_subscription", renews: false, available: false, reason: "recurring_subscriptions_disabled" },
  { planId: "quarterly", tier: "pro", label: "Pro quarterly", priceStars: 7500, billingMonths: 3, delivery: "one_time_invoice", renews: false, available: true, reason: null },
  { planId: "annual", tier: "pro", label: "Pro annual", priceStars: 24000, billingMonths: 12, delivery: "one_time_invoice", renews: false, available: false, reason: "plan_evidence_missing" }] };

/** Response bodies keyed by "METHOD path" (path without query). `empty` gives the empty-state variant. */
export function routes({ empty = false } = {}) {
  const sig = empty ? [] : SIGNALS;
  return {
    "GET /me": ME(),
    "GET /market/overview": marketOverview(sig, empty ? null : "2027-01-30T12:00:00.000Z", "synthetic"),
    "GET /market/instruments": { instruments: (marketOverview(sig, null, "synthetic").instruments).map(i => ({ venue: i.venue, productType: i.productType, symbol: i.symbol })), label: LABEL },
    "GET /signals": { items: sig.map(r => signalSummary(r, false)), nextCursor: null, label: LABEL, realTime: false },
    ["GET /signals/" + SIGNALS[2].publicId]: signalDetail(SIGNALS[2], false),
    ["GET /signals/" + SIGNALS[2].publicId + "/lifecycle"]: lifecycleTimeline(SIGNALS[2]),
    "GET /performance/summary": performanceSummary(empty ? [] : [SNAP]),
    "GET /performance/breakdown": performanceBreakdown(sig, "strategy"),
    "GET /reports": { kind: "daily", items: empty ? [] : [reportSnapshot(SNAP)], nextCursor: null },
    "GET /reports/daily/2027-01-29": reportSnapshot(SNAP),
    "GET /methodology": empty ? { sections: [], versions: {}, label: LABEL } : { sections: [{ id: "overview", title: "Overview", body: "Fixture methodology text." }], versions: { methodologyVersion: "fixture-1" }, label: LABEL },
    "GET /watchlists": { items: empty ? [] : [{ watchlistId: "wl_" + "0".repeat(24), name: "Majors", instruments: [{ venue: "bybit", productType: "spot", symbol: "ETHUSDT" }] }], max: 10 },
    "GET /preferences": { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, quietHoursUtc: { start: 22, end: 7 } }, availableVolumeProfiles: [
      { windowMinutes: 5, label: "5m vs rolling 6h", baselineMode: "rolling", baselineLookbackMinutes: 360, baselineLookbackDays: null, minBaselineSamples: 12, alertMultiple: 3, cooldownMinutes: 30, minBaselineTurnover: 0 },
      { windowMinutes: 30, label: "30m vs 1–3d", baselineMode: "same_slot_daily", baselineLookbackMinutes: null, baselineLookbackDays: 3, minBaselineSamples: 3, alertMultiple: 3, cooldownMinutes: 120, minBaselineTurnover: 0 },
      { windowMinutes: 60, label: "1h vs 1–3d", baselineMode: "same_slot_daily", baselineLookbackMinutes: null, baselineLookbackDays: 3, minBaselineSamples: 3, alertMultiple: 3, cooldownMinutes: 180, minBaselineTurnover: 0 },
      { windowMinutes: 240, label: "4h vs 14d", baselineMode: "same_slot_daily", baselineLookbackMinutes: null, baselineLookbackDays: 14, minBaselineSamples: 14, alertMultiple: 3, cooldownMinutes: 480, minBaselineTurnover: 0 },
      { windowMinutes: 1440, label: "1d vs 90d", baselineMode: "rolling_daily", baselineLookbackMinutes: null, baselineLookbackDays: 90, minBaselineSamples: 90, alertMultiple: 3, cooldownMinutes: 1440, minBaselineTurnover: 0 }
    ], display: { timezone: "UTC", compact: false } },
    "PUT /preferences": { ok: true },
    "GET /access": ACCESS(),
    "GET /access/plans": PLANS,
    // Synthetic test fixture (labelled, never served): a fundamentals feed with one approved source.
    "GET /fundamentals/events": { provisioned: true, nextCursor: null, label: "fixture", items: empty ? [] : [{
      eventId: "00000000-0000-4000-8000-000000000001", version: 1, category: "MACRO_RELEASE", status: "SCHEDULED", severity: null,
      sourceConfidence: "OFFICIAL", title: "Fixture: CPI release", summary: null, eventOccurredAt: "2027-01-30T13:30:00.000Z", timePrecision: "MINUTE",
      firstPublishedAt: "2027-01-20T10:00:00.000Z", firstSeenAt: "2027-01-20T10:05:00.000Z", recordedAt: "2027-01-20T10:05:01.000Z",
      sources: [{ sourceId: "fixture-source", displayName: "Fixture source", sourceClass: "SYNTHETIC_FIXTURE", lineage: "ORIGINATES", attribution: "Fixture attribution" }],
      assets: [] }] },
    "GET /fundamentals/coverage": { provisioned: true, label: "fixture", displayableSources: empty ? 0 : 1, sources: [
      { sourceId: "fixture-source", displayName: "Fixture source", sourceClass: "SYNTHETIC_FIXTURE", enabled: !empty, ingestRefusal: null, displayRefusal: empty ? "rights_missing" : null, lastSuccessAt: null, lastFailureAt: null, observations7d: 0 }] },
  };
}

/** A fake fetch serving `table`; records every call. `fail` maps a key to an HTTP status or "offline". */
export function fakeFetch(table, fail = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url, "https://app.example.invalid");
    const key = init.method + " " + u.pathname.replace(/^\/api\/app\/v1/u, "");
    calls.push({ key, query: Object.fromEntries(u.searchParams), body: init.body === undefined ? undefined : JSON.parse(init.body), headers: init.headers });
    if (fail[key] === "offline") throw new TypeError("Failed to fetch");
    if (typeof fail[key] === "number") return { status: fail[key], headers: { get: n => (n === "retry-after" ? "7" : null) }, text: async () => JSON.stringify({ error: fail[key] === 403 ? "forbidden_feature" : "x", requestId: "req_fixture" }) };
    if (key === "POST /session") return { status: 201, headers: { get: () => null }, text: async () => JSON.stringify({ token: "t".repeat(43), expiresAt: "x", absoluteExpiresAt: "x", user: ME() }) };
    if (table[key] === undefined) return { status: 404, headers: { get: () => null }, text: async () => JSON.stringify({ error: "not_found", requestId: "req_fixture" }) };
    return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(table[key]) };
  };
  return { fetchImpl, calls };
}

/** A signed-in API client plus a Ctx stub recording navigation and local-state changes. */
export async function makeCtx({ table = routes(), fail = {}, me = ME(), local = {} } = {}) {
  const f = fakeFetch(table, fail);
  const api = new ApiClient(f.fetchImpl);
  await api.createSession("query_id=fixture&hash=" + "0".repeat(64));
  const events = { navigate: [], setLocal: [], acts: [] };
  const tg = { inTelegram: true, platform: "test", version: "8.0", colorScheme: "light", initData: () => "", ready() {}, expand() {}, setBackButton() {}, openInvoice: async () => "paid", onThemeChanged() {}, haptic() {} };
  const ctx = { api, tg, me, local, busy: false, setLocal: (p, r) => events.setLocal.push([p, r]), navigate: p => events.navigate.push(p), reload() {}, setMe() {}, act: (done, fn, after) => events.acts.push({ done, fn, after }) };
  return { ctx, calls: f.calls, events, api };
}
