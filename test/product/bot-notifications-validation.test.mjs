import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CONSENT_VERSION, DEFAULT_PREFERENCES, FixedWindowLimiter, GLOBAL_MAX_PER_SECOND, MAX_DELIVERY_ATTEMPTS, NOT_ADVICE, QUERY_ALLOWLISTS, RequestValidationError,
  SHADOW_DISCLOSURE, SendPacer, decodeCursor, dedupeKey, eligible, encodeCursor, lifecycleTimeline, loadProductContract, matchEndpoint, notBefore,
  parseCallbackData, parseInvoiceRequest, parsePreferences, parseStrictJson, parseUpdate, parseWatchlistUpsert, renderMyId, renderNotification, renderPlan,
  renderSignals, renderVolumeSettings, renderVolumeSurge, renderVolumeSurgeGroup, volumeSurgeGroupKey, reportSnapshot, retryDelayMs, signalDetail, signalSummary, signalTransitionEvent, strictQuery, visibleTo
} from "../../packages/product/dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const contract = loadProductContract();
const T0 = Date.UTC(2027, 0, 31, 12, 0, 0);
/** Clearly labelled fixture record shaped like vie_pub.v_signals.record. Not real data. */
const SIGNAL = Object.freeze({ publicId: "sg_" + "a".repeat(24), strategyId: "fixture_strategy", strategyVersion: "0.0.0-fixture", venue: "binance", productType: "spot", symbol: "BTCUSDT",
  timeframe: "1h", direction: "long", lifecycleState: "active", issuedAt: new Date(T0).toISOString(), entryAt: new Date(T0 + 60_000).toISOString(), entryReferencePrice: "100.00",
  initialStopPrice: "95.00", dataClass: "synthetic", label: "FIXTURE — SYNTHETIC", outcome: "open", netReturn: "0.0123" });

// ---------------------------------------------------------------------------
// Bot: AC-BOT-02 (fuzz), commands, callbacks
// ---------------------------------------------------------------------------
const from = { id: 777, first_name: "Ada", is_bot: false };
const msg = (text, over = {}) => ({ update_id: 1, message: { message_id: 5, from, chat: { id: 777, type: "private" }, text, ...over } });

test("[P-BOT-01] commands parse, are lower-cased, accept @ThisBot and ignore other bots", () => {
  const c = parseUpdate(msg("/Signals@SpatiumBot  active"), "spatiumbot");
  assert.deepEqual([c.kind, c.command, c.args, c.chatId, c.from.telegramUserId], ["command", "signals", "active", "777", "777"]);
  assert.deepEqual(parseUpdate(msg("/start@OtherBot"), "spatiumbot"), { kind: "ignored", updateId: 1, reason: "command_for_other_bot" });
  assert.equal(parseUpdate(msg("hello"), "spatiumbot").kind, "text");
  assert.deepEqual(parseUpdate(msg("/start", { from: { ...from, is_bot: true } }), "spatiumbot"), { kind: "ignored", updateId: 1, reason: "message_from_bot" });
  for (const cmd of contract.botCommands.map(b => b.command)) assert.equal(parseUpdate(msg("/" + cmd), null).command, cmd);
});

test("[P-BOT-01b] /myid parses (also as /myid@ThisBot), and its reply carries only the caller's numeric id: no name, username or buttons", () => {
  for (const t of ["/myid", "/MyId@SpatiumBot"]) {
    const u = parseUpdate(msg(t), "spatiumbot");
    assert.deepEqual([u.kind, u.command, u.from.telegramUserId, u.chatType], ["command", "myid", "777", "private"]);
  }
  assert.equal(parseUpdate(msg("/myid@OtherBot"), "spatiumbot").kind, "ignored");
  const r = renderMyId("777");
  assert.deepEqual(r, { text: "Your Telegram user ID: 777\n\nShare it only with the SPATIUM operator who is setting up your access.", buttons: [] });
  assert.equal(r.text.includes("Ada"), false);
  const cmd = contract.botCommands.find(b => b.command === "myid");
  assert.ok(cmd && cmd.feature === null, "myid is a public command with no feature gate");
});

test("[P-BOT-02] payment, chat-member and callback updates parse strictly", () => {
  const pcq = parseUpdate({ update_id: 2, pre_checkout_query: { id: "q1", from, currency: "XTR", total_amount: 7500, invoice_payload: "ord_" + "0".repeat(32) } }, null);
  assert.equal(pcq.kind, "pre_checkout");
  assert.equal(pcq.query.totalAmount, 7500);
  const sp = parseUpdate(msg(undefined, { successful_payment: { currency: "XTR", total_amount: 7500, invoice_payload: "ord_x", telegram_payment_charge_id: "ch" } }), null);
  assert.deepEqual([sp.kind, sp.payment.isRecurring, sp.payment.telegramPaymentChargeId], ["successful_payment", false, "ch"]);
  const rp = parseUpdate(msg(undefined, { refunded_payment: { currency: "XTR", total_amount: 7500, invoice_payload: "ord_x", telegram_payment_charge_id: "ch" } }), null);
  assert.equal(rp.kind, "refunded_payment");
  const blocked = parseUpdate({ update_id: 3, my_chat_member: { from, chat: { id: 777 }, new_chat_member: { status: "kicked" } } }, null);
  assert.deepEqual([blocked.kind, blocked.blocked], ["chat_member", true]);
  assert.deepEqual(parseCallbackData("consent:" + CONSENT_VERSION), { action: "consent", version: CONSENT_VERSION });
  assert.deepEqual(parseCallbackData("pref:reports:off"), { action: "pref", key: "reports", on: false });
  assert.deepEqual(parseCallbackData("stop"), { action: "stop" });
  assert.deepEqual(parseCallbackData("volume:open"), { action: "volume_open" });
  assert.deepEqual(parseCallbackData("vwin:240:off"), { action: "volume_window", windowMinutes: 240, on: false });
  for (const bad of ["consent:", "pref:x:on", "pref:reports:maybe", "vwin:5:on", "STOP", "x".repeat(65), "consent:2026-12-07.1;drop"]) assert.equal(parseCallbackData(bad).action, "invalid", bad);
});

test("[P-BOT-03] AC-BOT-02: 5,000 malformed or random updates never throw and are ignored or parsed safely", () => {
  let seed = 42;
  const rnd = () => { seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31; return seed / 2 ** 31; };
  const atoms = [null, undefined, 0, -1, 1.5, 2 ** 60, "", "x", "/start", "/" + "a".repeat(40), true, [], {}, [1, 2], { id: "1" }, { id: -5 }, { id: 1e300 }, "\u0000", "🙂".repeat(3000)];
  const pick = a => a[Math.floor(rnd() * a.length)];
  const randomValue = depth => depth > 3 || rnd() < 0.5 ? pick(atoms) : rnd() < 0.5 ? Object.fromEntries(Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => [pick(["update_id", "message", "from", "chat", "id", "text", "callback_query", "pre_checkout_query", "successful_payment", "my_chat_member", "data", "currency", "total_amount", "invoice_payload"]), randomValue(depth + 1)])) : [randomValue(depth + 1)];
  const kinds = new Set(["command", "text", "callback", "pre_checkout", "successful_payment", "refunded_payment", "chat_member", "ignored"]);
  for (let i = 0; i < 5000; i++) {
    const u = i % 3 === 0 ? { update_id: i, message: randomValue(0) } : i % 3 === 1 ? randomValue(0) : { update_id: i, callback_query: randomValue(0), pre_checkout_query: rnd() < 0.3 ? randomValue(0) : undefined };
    const r = parseUpdate(u, "spatiumbot");
    assert.ok(kinds.has(r.kind), JSON.stringify(r));
    if (r.kind === "command") assert.match(r.command, /^[a-z0-9_]{1,32}$/u);
  }
  for (const raw of [null, undefined, 1, "x", [], { update_id: "1" }, { update_id: -1 }, { update_id: 1 }, { update_id: 1, message: { text: "/start" } }]) assert.equal(parseUpdate(raw, null).kind, "ignored");
});

test("[P-BOT-04] replies are plain text with labels and never carry exchange actions", () => {
  const sigs = renderSignals([signalSummary(SIGNAL, true)], "https://app.example.invalid/", true);
  assert.match(sigs.text, /BTCUSDT/u);
  assert.ok(sigs.text.length <= 4096);
  const plan = renderPlan({ tier: "free", until: null, trialState: "eligible", purchasable: [{ label: "Quarterly — 7,500 ⭐ (one-time)" }] }, "https://app.example.invalid/");
  assert.doesNotMatch(plan.text, /subscribe|auto-?renew/iu);
});

// ---------------------------------------------------------------------------
// AC-BOT-04: the bot and the Mini App API share the same service functions
// ---------------------------------------------------------------------------
test("[P-BOT-05] AC-BOT-04: one ProductService serves the HTTP API, the bot and the workers; no direct SQL in the runtime", () => {
  const dir = path.join(ROOT, "apps/product/src");
  const files = readdirSync(dir).filter(f => f.endsWith(".ts"));
  for (const f of files) {
    const text = readFileSync(path.join(dir, f), "utf8");
    assert.doesNotMatch(text, /\b(SELECT|INSERT|UPDATE|DELETE)\s+(\*|[a-z_]+\s+(FROM|INTO|SET))/u, f + " must not issue SQL; persistence lives in packages/product");
  }
  const server = readFileSync(path.join(dir, "server.ts"), "utf8");
  const workers = readFileSync(path.join(dir, "workers.ts"), "utf8");
  assert.match(server, /service\.(signals|createInvoice|startTrial)\(/u);
  assert.match(workers, /service\.handleUpdate\(/u);
  const svc = readFileSync(path.join(ROOT, "packages/product/src/service.ts"), "utf8");
  // the bot's /signals and the API's signals endpoint resolve through the same method
  assert.match(svc, /case "signals":[\s\S]{0,400}this\.signals\(/u);
});

// ---------------------------------------------------------------------------
// Notifications: dedupe, eligibility, quiet hours, retries, pacing
// ---------------------------------------------------------------------------
/** Clearly labelled fixture shaped like vie_app.market_alerts (kind volume_surge). Not real data. */
const SURGE = Object.freeze({ venue: "binance", productType: "spot", symbol: "BTCUSDT", audience: "public", severity: "high",
  payload: { windowStart: "2027-01-31T11:00:00Z", windowEnd: "2027-01-31T12:00:00Z", windowMinutes: 60, sourceTimeframe: "5m",
    baselineMode: "same_slot_daily", baselineLookbackDays: 7, baselineSamples: 7,
    turnover: 48312004.5, baseline: 9290000, multiple: 5.2,
    priceOpen: 100, priceClose: 103.4, priceChangePct: 3.4, baselineDays: 7, detectedAt: "2027-01-31T12:00:10Z",
    eventId: "event-17", liquidity: { status: "assessed", tier: "B", tradeabilityStatus: "qualified", revision: 1 } } });
const recipient = (over = {}) => ({ userId: "usr_a", chatId: "777", consented: true, botBlocked: false, entitledToFeature: true, preferences: DEFAULT_PREFERENCES, watchlistKeys: new Set(), ...over });

test("[P-NOT-01] every contract notification has a per-recipient dedupe key that differs by recipient and is stable", () => {
  const ev = n => n.event === "market.volume_surge" || n.event === "signal.shadow_update" ? { event: n.event, alertId: "17", alert: SURGE }
    : n.event.startsWith("signal.") ? { event: n.event, signal: SIGNAL, signalEventId: "se_1" } : n.event === "report.published" ? { event: n.event, snapshot: { snapshotPublicId: "rp_1" } }
    : n.event.startsWith("access.") ? { event: n.event, grantId: "gr_1", state: "active", endsAt: "2027-03-01T00:00:00.000Z", tier: "pro" } : { event: n.event, chargeId: "ch_1", amountStars: 7500, orderId: "ord_1", description: "x" };
  for (const n of contract.notifications) {
    const a = dedupeKey(n, ev(n), "usr_a");
    assert.equal(dedupeKey(n, ev(n), "usr_a"), a);
    assert.notEqual(dedupeKey(n, ev(n), "usr_b"), a);
    assert.ok(a.startsWith(n.event + "|"));
  }
});

test("[P-NOT-02] eligibility honours chat, block, consent, entitlement, opt-outs and watchlists; service notices bypass preferences", () => {
  const e = { event: "signal.entry_filled", signal: SIGNAL, signalEventId: "se_1" };
  assert.deepEqual(eligible(e, recipient()), { ok: true });
  assert.equal(eligible(e, recipient({ chatId: null })).reason, "no_chat");
  assert.equal(eligible(e, recipient({ botBlocked: true })).reason, "bot_blocked");
  assert.equal(eligible(e, recipient({ consented: false })).reason, "consent_missing");
  assert.equal(eligible(e, recipient({ entitledToFeature: false })).reason, "not_entitled");
  assert.equal(eligible(e, recipient({ preferences: { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, signalLifecycle: false } } })).reason, "opted_out");
  const watchOnly = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, watchlistOnly: true } };
  assert.equal(eligible(e, recipient({ preferences: watchOnly })).reason, "not_on_watchlist");
  assert.deepEqual(eligible(e, recipient({ preferences: watchOnly, watchlistKeys: new Set(["binance:spot:BTCUSDT"]) })), { ok: true });
  const pay = { event: "payment.received", chargeId: "c", amountStars: 7500, orderId: "o", description: "d" };
  assert.deepEqual(eligible(pay, recipient({ consented: false, entitledToFeature: false })), { ok: true });
  assert.equal(eligible(pay, recipient({ botBlocked: true })).reason, "bot_blocked");
});

test("[P-NOT-02b] market alerts: owner-only stays with the owner; public alerts reach every registered user for every instrument unless they chose watchlist-only", () => {
  const surge = { event: "market.volume_surge", alertId: "17", alert: SURGE };
  const owned = { ...surge, alert: { ...SURGE, audience: "owner" } };
  const onList = new Set(["binance:spot:BTCUSDT"]);
  assert.equal(eligible(owned, recipient({ watchlistKeys: onList })).reason, "owner_only");
  assert.deepEqual(eligible(owned, recipient({ owner: true })), { ok: true });
  // default: any registered, consented, entitled user gets every coin, watchlist or not; owner and users alike
  assert.deepEqual(eligible(surge, recipient()), { ok: true });
  assert.deepEqual(eligible(surge, recipient({ owner: true })), { ok: true });
  const watchOnlyUser = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, watchlistOnly: true } };
  assert.equal(DEFAULT_PREFERENCES.alerts.watchlistOnly, false, "watchlist-only is opt-in");
  assert.equal(eligible(surge, recipient({ preferences: watchOnlyUser })).reason, "not_on_watchlist");
  assert.deepEqual(eligible(surge, recipient({ preferences: watchOnlyUser, watchlistKeys: onList })), { ok: true });
  // the same symbol on another venue or market type is a different instrument
  assert.equal(eligible(surge, recipient({ preferences: watchOnlyUser, watchlistKeys: new Set(["bybit:spot:BTCUSDT", "binance:linear_perpetual:BTCUSDT"]) })).reason, "not_on_watchlist");
  assert.equal(eligible(surge, recipient({ watchlistKeys: onList, entitledToFeature: false })).reason, "not_entitled");
  assert.equal(eligible(surge, recipient({ watchlistKeys: onList, consented: false })).reason, "consent_missing");
  assert.equal(eligible(surge, recipient({ watchlistKeys: onList, botBlocked: true })).reason, "bot_blocked");
  const off = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, volumeSurges: false } };
  assert.equal(eligible(surge, recipient({ watchlistKeys: onList, preferences: off })).reason, "opted_out");
  assert.equal(eligible(surge, recipient({ owner: true, preferences: off })).reason, "opted_out");
  const watchOnly = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, watchlistOnly: true } };
  assert.equal(eligible(surge, recipient({ owner: true, preferences: watchOnly })).reason, "not_on_watchlist");
  const shadow = { event: "signal.shadow_update", alertId: "18", alert: { ...SURGE, audience: "owner", severity: "info", payload: { eventType: "issued" } } };
  assert.equal(eligible(shadow, recipient({ watchlistKeys: onList })).reason, "owner_only");
  assert.deepEqual(eligible(shadow, recipient({ owner: true })), { ok: true });
  const publicShadow = { ...shadow, alert: { ...shadow.alert, audience: "public" } };
  assert.deepEqual(eligible(publicShadow, recipient()), { ok: true }, "with third-party display rights every user gets signal updates");
  // every alert feature is open to the free tier: registering is enough
  for (const id of ["alerts.volume_surge", "alerts.signal_lifecycle", "alerts.reports"]) assert.ok(contract.features.find(f => f.id === id).tiers.includes("free"), id);
  assert.ok(contract.features.every(f => f.tiers.includes("free")), "every product feature, including real-time signals and analytics breakdowns, is available to Free registrants; payments still require the disabled payments flag");
  assert.equal(DEFAULT_PREFERENCES.alerts.volumeSurges, true);
  // preferences saved before volume alerts existed parse with the alert on; an explicit choice is kept
  const legacy = { alerts: { signalLifecycle: true, reports: true, watchlistOnly: false, quietHoursUtc: null }, display: DEFAULT_PREFERENCES.display };
  assert.equal(parsePreferences(legacy).alerts.volumeSurges, true);
  assert.equal(parsePreferences({ ...legacy, alerts: { ...legacy.alerts, volumeSurges: false } }).alerts.volumeSurges, false);
  // Mini App appearance: optional, account-level, enum-checked; legacy bodies without it stay valid.
  assert.equal(parsePreferences(legacy).display.theme, undefined);
  for (const theme of ["system", "light", "dark"]) assert.equal(parsePreferences({ ...legacy, display: { ...legacy.display, theme } }).display.theme, theme);
  for (const theme of ["sepia", "", 1, null]) assert.throws(() => parsePreferences({ ...legacy, display: { ...legacy.display, theme } }));
  assert.throws(() => parsePreferences({ ...legacy, alerts: { ...legacy.alerts, volumeSurges: "yes" } }));
});

test("[P-BOT-02d] preferences reject legacy 5-minute user-facing targets", () => {
  assert.deepEqual(DEFAULT_PREFERENCES.alerts.volumeTargets.map(t => t.windowMinutes), [30,60,240,1440]);
  const invalid = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts,
    volumeTargets: [
      { windowMinutes: 5, enabled: true, minMultiple: 3, minTurnoverUsdt: 0, minBaselineSamples: 12, scope: "all", cooldownMinutes: 30 },
      ...DEFAULT_PREFERENCES.alerts.volumeTargets.filter(t => t.windowMinutes !== 30)
    ] } };
  assert.throws(() => parsePreferences(invalid), /invalid_volume_window/u);
});

test("[P-BOT-02c] volume settings renderer exposes the supported windows and hourly cap", () => {
  const r = renderVolumeSettings(DEFAULT_PREFERENCES.alerts.volumeTargets, "https://app.example.invalid/", DEFAULT_PREFERENCES.alerts.maxVolumeAlertsPerHour);
  assert.match(r.text, /Hourly cap: 20 alerts/u);
  for (const window of ["30m", "1h", "4h", "1d"]) assert.ok(r.text.includes(window), window);
  assert.doesNotMatch(r.text, /(^|\\n)5m:/u);
  assert.deepEqual(DEFAULT_PREFERENCES.alerts.volumeTargets.map(t => t.windowMinutes), [30,60,240,1440]);
  assert.ok(r.buttons.flat().some(b => b.callbackData === "vwin:60:off"));
});

test("[P-NOT-02d] personal volume targets independently filter windows, surge multiples and turnover", () => {
  const surge = { event: "market.volume_surge", alertId: "17", alert: SURGE };
  assert.deepEqual(eligible(surge, recipient()), { ok: true });
  const highThreshold = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts,
    volumeTargets: DEFAULT_PREFERENCES.alerts.volumeTargets.map(t => t.windowMinutes === 60 ? { ...t, minMultiple: 6 } : t) } };
  assert.equal(eligible(surge, recipient({ preferences: highThreshold })).reason, "below_user_threshold");
  const turnoverFloor = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts,
    volumeTargets: DEFAULT_PREFERENCES.alerts.volumeTargets.map(t => t.windowMinutes === 60 ? { ...t, minTurnoverUsdt: 50_000_000 } : t) } };
  assert.equal(eligible(surge, recipient({ preferences: turnoverFloor })).reason, "below_user_turnover_floor");
  const disabledWindow = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts,
    volumeTargets: DEFAULT_PREFERENCES.alerts.volumeTargets.map(t => t.windowMinutes === 60 ? { ...t, enabled: false } : t) } };
  assert.equal(eligible(surge, recipient({ preferences: disabledWindow })).reason, "volume_window_disabled");
  const baselineFilter = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts,
    volumeTargets: DEFAULT_PREFERENCES.alerts.volumeTargets.map(t => t.windowMinutes === 60 ? { ...t, minBaselineSamples: 8 } : t) } };
  assert.equal(eligible(surge, recipient({ preferences: baselineFilter })).reason, "below_user_baseline_samples");
  const scoped = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts,
    volumeTargets: DEFAULT_PREFERENCES.alerts.volumeTargets.map(t => t.windowMinutes === 60 ? { ...t, scope: "watchlists" } : t) } };
  assert.equal(eligible(surge, recipient({ preferences: scoped })).reason, "not_on_watchlist");
  assert.deepEqual(eligible(surge, recipient({ preferences: scoped, watchlistKeys: new Set(["binance:spot:BTCUSDT"]) })), { ok: true });
  const otherWindow = { ...surge, alert: { ...SURGE, payload: { ...SURGE.payload, windowMinutes: 240, baselineSamples: 14 } } };
  assert.deepEqual(eligible(otherWindow, recipient({ preferences: highThreshold })), { ok: true }, "a 1h rule must not affect a 4h alert");
});

test("[P-NOT-02e] pure eligibility permits restricted revisions for service-level correction checks", () => {
  const surge = { event: "market.volume_surge", alertId: "17", alert: SURGE };
  const missing = { ...surge, alert: { ...SURGE, payload: { ...SURGE.payload, liquidity: undefined } } };
  assert.equal(eligible(missing, recipient()).reason, "liquidity_unavailable");

  const unverified = { ...surge, alert: { ...SURGE, payload: { ...SURGE.payload,
    liquidity: { status: "unverified", tier: null, tradeabilityStatus: null, revision: 1 } } } };
  assert.equal(eligible(unverified, recipient()).reason, "liquidity_unverified");

  const restricted = { ...surge, alert: { ...SURGE, payload: { ...SURGE.payload,
    liquidity: { status: "assessed", tier: "C", tradeabilityStatus: "restricted", revision: 1 } } } };
  assert.equal(eligible(restricted, recipient()).reason, "market_not_tradeable");
  assert.equal(eligible(restricted, recipient({ owner: true })).reason, "market_not_tradeable",
    "owner status does not bypass the liquidity gate");

  const corrected = { ...surge, alert: { ...SURGE, payload: { ...SURGE.payload,
    liquidity: { status: "assessed", tier: "C", tradeabilityStatus: "restricted", revision: 2 } } } };
  assert.deepEqual(eligible(corrected, recipient()), { ok: true },
    "a later restricted snapshot is allowed through as a correction to an earlier assessment");
});

test("[P-NOT-02h] liquidity qualification and baseline anomalies are visible without implying guaranteed fills", () => {
  const assessment = {
    status: "assessed",
    tier: "B",
    tradeabilityStatus: "restricted",
    spreadPct: 0.08,
    bidDepth1PctUsdt: 42000,
    askDepth1PctUsdt: 38500,
    flags: [],
    slippage: {
      buy_500: { status: "filled", slippagePctVsMid: 0.04 },
      sell_500: { status: "filled", slippagePctVsMid: 0.04 },
      buy_1000: { status: "filled", slippagePctVsMid: 0.05 },
      sell_1000: { status: "filled", slippagePctVsMid: 0.05 },
      buy_5000: { status: "filled", slippagePctVsMid: 0.12 },
      sell_5000: { status: "filled", slippagePctVsMid: 0.13 },
      buy_10000: { status: "insufficient_depth" },
      sell_10000: { status: "insufficient_depth" }
    }
  };
  const rendered = renderVolumeSurge({
    ...SURGE,
    payload: {
      ...SURGE.payload,
      anomalyFlags: ["SPARSE_HISTORY", "LOW_BASELINE_ANOMALY"],
      liquidity: assessment
    }
  }, null).text;
  assert.match(rendered, /SPARSE_HISTORY, LOW_BASELINE_ANOMALY/u);
  assert.match(rendered, /Liquidity: Tier B · Restricted by baseline quality/u);
  assert.ok(rendered.includes("Bid 42.00K USDT · Ask 38.50K USDT · Spread 0.080%"));
  assert.ok(rendered.includes("Estimated slippage vs mid (buy / sell)"));
  assert.ok(rendered.includes("$10,000: insufficient depth / insufficient depth"));
  assert.match(rendered, /Market-data alert only/u);

  const reassessed = renderVolumeSurge({
    ...SURGE,
    payload: { ...SURGE.payload, liquidity: { ...assessment, revision: 2 } }
  }, null).text;
  assert.match(reassessed, /Liquidity update: a fresh order-book snapshot changed the assessment/u);

  const unverified = renderVolumeSurge({
    ...SURGE,
    payload: { ...SURGE.payload, liquidity: { status: "unverified", tier: null, flags: ["STALE_BOOK"] } }
  }, null).text;
  assert.match(unverified, /Liquidity: UNVERIFIED — STALE_BOOK/u);
  assert.match(unverified, /No tradeability tier assigned/u);
});

test("[P-NOT-02f] surge severity labels distinguish surge, high and critical", () => {
  const surge = renderVolumeSurge({ ...SURGE, severity: "alert", payload: { ...SURGE.payload, multiple: 4.9 } }, null);
  const atFive = renderVolumeSurge({ ...SURGE, severity: "alert", payload: { ...SURGE.payload, multiple: 5 } }, null);
  const high = renderVolumeSurge({ ...SURGE, severity: "high", payload: { ...SURGE.payload, multiple: 5.01 } }, null);
  const critical = renderVolumeSurge({ ...SURGE, severity: "critical", payload: { ...SURGE.payload, multiple: 15.01 } }, null);
  assert.match(surge.text, /Volume surge/u);
  assert.match(atFive.text, /Volume surge/u, "exactly 5x remains in the surge tier");
  assert.match(high.text, /HIGH volume alert/u, "high starts above 5x");
  assert.match(critical.text, /CRITICAL volume alert/u);

  const group = renderVolumeSurgeGroup([
    { alertId: "201", alert: { ...SURGE, severity: "high", payload: { ...SURGE.payload, multiple: 15 } } },
    { alertId: "202", alert: { ...SURGE, venue: "okx", severity: "critical", payload: { ...SURGE.payload, multiple: 15.01 } } }
  ], null);
  assert.match(group.text, /Synchronized CRITICAL volume alert/u);
  assert.match(group.text, /Binance · HIGH · 15.0×/u);
  assert.match(group.text, /okx · CRITICAL · 15.01×/u);
});

test("[P-NOT-02e] one grouped volume alert preserves each exchange's independent measurements", () => {
  const bybit = { ...SURGE, venue: "bybit", payload: { ...SURGE.payload, multiple: 4.8, turnover: 31_200_000, baseline: 6_500_000 } };
  const okx = { ...SURGE, venue: "okx", payload: { ...SURGE.payload, multiple: 6.1, turnover: 18_400_000, baseline: 3_000_000 } };
  assert.equal(volumeSurgeGroupKey(SURGE), volumeSurgeGroupKey(bybit), "venue is not part of logical grouping identity");
  const rendered = renderVolumeSurgeGroup([
    { alertId: "101", alert: SURGE },
    { alertId: "102", alert: bybit },
    { alertId: "103", alert: okx }
  ], null);
  assert.match(rendered.text, /Detected on 3 exchanges/u);
  assert.match(rendered.text, /Binance/u);
  assert.match(rendered.text, /Bybit/u);
  assert.match(rendered.text, /okx/u);
  assert.match(rendered.text, /48.31M USDT/u);
  assert.match(rendered.text, /31.20M USDT/u);
  assert.match(rendered.text, /18.40M USDT/u);
  assert.match(rendered.text, /not pooled/u);
});

test("[P-NOT-02g] same-pair prior surges render above the new alert without pooling exchanges", () => {
  const withHistory = renderVolumeSurgeGroup(
    [{ alertId: "new-301", alert: { ...SURGE, payload: { ...SURGE.payload, windowMinutes: 60, multiple: 6.2 } } }],
    null,
    [{ windowMinutes: 30, ageMinutes: 120, venues: [
      { venue: "binance", multiple: 10 },
      { venue: "bybit", multiple: 7.4 }
    ] }],
    240
  );
  assert.ok(withHistory.text.indexOf("Earlier activity for BTCUSDT") < withHistory.text.indexOf("New alert:"));
  assert.ok(withHistory.text.indexOf("New alert:") < withHistory.text.indexOf("HIGH volume alert"));
  assert.match(withHistory.text, /30m: Binance 10\.0×, Bybit 7\.4× \(2 hours ago\)/u);

  const withoutHistory = renderVolumeSurgeGroup([{ alertId: "new-302", alert: SURGE }], null);
  assert.doesNotMatch(withoutHistory.text, /Earlier activity/u, "standalone alerts stay unchanged when no recent same-pair event exists");
});

test("[P-NOT-02c] volume-surge and shadow-signal messages show the facts and their labels", () => {
  const def = contract.notifications.find(n => n.event === "market.volume_surge");
  const t = renderNotification(def, { event: "market.volume_surge", alertId: "17", alert: SURGE }, null).text;
  for (const part of ["🔴 HIGH volume alert: BTCUSDT · Binance spot", "BTCUSDT volume 5.2× normal in the last hour", "Turnover: 48.31M USDT (11:00–12:00 UTC, 2027-01-31)",
    "Baseline: 9.29M USDT", "same UTC window over the previous 7 days (7 complete samples)", "Price move: +3.40% (100 → 103.4)", "Detected: 12:00 UTC", "not a trading signal and not financial advice"]) assert.ok(t.includes(part), part + "\n" + t);
  const perp = renderNotification(def, { event: "market.volume_surge", alertId: "19", alert: { ...SURGE, venue: "bybit", productType: "linear_perpetual", severity: "alert" } }, null).text;
  assert.ok(perp.startsWith("🟠 Volume surge: BTCUSDT · Bybit perpetual"), perp);
  const fast = renderNotification(def, { event: "market.volume_surge", alertId: "20", alert: { ...SURGE, payload: { ...SURGE.payload,
    windowMinutes: 5, baselineMode: "rolling_5m", baselineLookbackMinutes: 360, baselineLookbackDays: null, baselineSamples: 70 } } }, null).text;
  assert.ok(fast.includes("last 5 minutes"), fast);
  assert.ok(fast.includes("rolling average of 70 closed 5-minute bars over the previous 6 hours"), fast);
  const daily = renderNotification(def, { event: "market.volume_surge", alertId: "21", alert: { ...SURGE, payload: { ...SURGE.payload,
    windowMinutes: 1440, sourceTimeframe: "1d", baselineMode: "rolling_daily", baselineLookbackMinutes: null,
    baselineLookbackDays: 28, baselineSamples: 28 } } }, null).text;
  assert.ok(daily.includes("last 1 day"), daily);
  assert.ok(daily.includes("average of the previous 28 completed daily candles (28 samples)"), daily);
  assert.ok(daily.includes("closed daily candles"), daily);
  const sdef = contract.notifications.find(n => n.event === "signal.shadow_update");
  const s = renderNotification(sdef, { event: "signal.shadow_update", alertId: "18", alert: { ...SURGE, audience: "owner", severity: "info",
    payload: { strategyId: "s05", eventType: "issued", timeframe: "1d", direction: "long", entryPrice: "100", stopPrice: "95", targets: [], eventTime: "2027-01-31T00:00:00Z" } } }, null).text;
  assert.ok(s.startsWith("SHADOW / SIMULATED"), s);
  assert.ok(s.includes(NOT_ADVICE));
});

test("[P-NOT-03] quiet hours hold non-critical alerts until the window ends; retry policy honours retry_after and dead-letters", () => {
  const prefs = { ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, quietHoursUtc: { start: 22, end: 7 } } };
  const def = { ...contract.notifications[0], priority: "high" };
  const at23 = Date.UTC(2027, 0, 31, 23, 0, 0);
  assert.equal(notBefore(def, prefs, at23), Date.UTC(2027, 1, 1, 7, 0, 0));
  assert.equal(notBefore(def, prefs, Date.UTC(2027, 0, 31, 12)), Date.UTC(2027, 0, 31, 12));
  assert.equal(notBefore({ ...def, priority: "critical" }, prefs, at23), at23);
  assert.equal(retryDelayMs(1, 7, false), 7250);
  assert.equal(retryDelayMs(1, null, false), 2000);
  assert.equal(retryDelayMs(3, null, false), 8000);
  assert.equal(retryDelayMs(20, null, false), null);
  assert.equal(retryDelayMs(MAX_DELIVERY_ATTEMPTS, null, false), null);
  assert.equal(retryDelayMs(1, null, true), null);
});

test("[P-NOT-04] AC-NOT-04: pacing keeps <= 1 message/s per chat and <= 25/s overall", () => {
  const p = new SendPacer();
  let t = T0;
  const sent = [];
  for (let i = 0; i < 400; i++) {
    const chat = "c" + (i % 40);
    const wait = p.delayFor(chat, t);
    if (wait > 0) { t += wait; }
    assert.equal(p.delayFor(chat, t), 0);
    p.record(chat, t);
    sent.push([chat, t]);
  }
  const perChat = new Map();
  for (const [c, at] of sent) { const prev = perChat.get(c); if (prev !== undefined) assert.ok(at - prev >= 1000, c); perChat.set(c, at); }
  for (let i = 0; i < sent.length; i++) {
    const inWindow = sent.filter(([, at]) => at >= sent[i][1] && at < sent[i][1] + 1000).length;
    assert.ok(inWindow <= GLOBAL_MAX_PER_SECOND + 1, "window starting " + i + " had " + inWindow);
  }
});

test("[P-NOT-05] signal alerts always carry the shadow label and the not-advice line; transitions map exactly", () => {
  const def = contract.notifications.find(n => n.event === "signal.stopped");
  const r = renderNotification(def, { event: "signal.stopped", signal: { ...SIGNAL, lifecycleState: "stopped" }, signalEventId: "se" }, null);
  assert.match(r.text, /SHADOW|SIMULATED|FIXTURE/u);
  assert.ok(r.text.includes(NOT_ADVICE) || /not financial advice/iu.test(r.text));
  assert.equal(signalTransitionEvent(null, "qualified"), "signal.confirmed");
  assert.equal(signalTransitionEvent("qualified", "active"), "signal.entry_filled");
  assert.equal(signalTransitionEvent("active", "active"), null);
  assert.equal(signalTransitionEvent("active", "cancelled"), "signal.invalidated");
  assert.equal(signalTransitionEvent(null, "stopped"), null, "already-resolved signals seen for the first time do not alert");
});

// ---------------------------------------------------------------------------
// Validation (AC-API-01), routing, rate limits, cursors and views
// ---------------------------------------------------------------------------
const rejects = (fn, re) => assert.throws(fn, e => e instanceof RequestValidationError && (re === undefined || re.test(e.message)));

test("[P-VAL-01] strict JSON: duplicate keys, depth, trailing data and size are rejected", () => {
  const parsed = parseStrictJson('{"a":1,"b":[1,{"c":"d"}],"__proto__":{"polluted":true}}');
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), JSON.parse('{"a":1,"b":[1,{"c":"d"}],"__proto__":{"polluted":true}}'));
  assert.equal({}.polluted, undefined, "no prototype pollution");
  assert.equal(Object.getPrototypeOf(parsed), null, "parsed objects have no prototype");
  rejects(() => parseStrictJson('{"a":1,"a":2}'));
  rejects(() => parseStrictJson('{"a":{"b":1},"a":{"b":1}}'));
  rejects(() => parseStrictJson('{"a":1} {"b":2}'));
  rejects(() => parseStrictJson("[".repeat(20) + "]".repeat(20)));
  rejects(() => parseStrictJson('{"a":"' + "x".repeat(17_000) + '"}'));
  rejects(() => parseStrictJson("{'a':1}"));
  rejects(() => parseStrictJson(""));
});

test("[P-VAL-02] request schemas reject unknown fields and invalid values", () => {
  assert.deepEqual(parseInvoiceRequest({ planId: "quarterly" }), { planId: "quarterly", offer: null });
  assert.deepEqual(parseInvoiceRequest({ planId: "monthly", offer: "first_month" }), { planId: "monthly", offer: "first_month" });
  rejects(() => parseInvoiceRequest({ planId: "quarterly", offer: "first_month" }), /monthly_only/u);
  rejects(() => parseInvoiceRequest({ planId: "quarterly", amount: 1 }));
  rejects(() => parseInvoiceRequest({ planId: "lifetime" }));
  rejects(() => parseInvoiceRequest({ planId: "monthly", offer: "half_off" }));
  assert.deepEqual(parsePreferences(DEFAULT_PREFERENCES), DEFAULT_PREFERENCES);
  assert.equal(DEFAULT_PREFERENCES.alerts.maxVolumeAlertsPerHour, 20);
  assert.equal(parsePreferences({ ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, maxVolumeAlertsPerHour: 7 } }).alerts.maxVolumeAlertsPerHour, 7);
  rejects(() => parsePreferences({ ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, maxVolumeAlertsPerHour: 101 } }));
  const customized = parsePreferences({ ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts,
    volumeTargets: DEFAULT_PREFERENCES.alerts.volumeTargets.map(t => t.windowMinutes === 60 ? { ...t, minMultiple: 3.5, cooldownMinutes: 15, minTurnoverUsdt: 25000 } : t) } });
  assert.deepEqual(customized.alerts.volumeTargets.find(t => t.windowMinutes === 60), { windowMinutes: 60, enabled: true, minMultiple: 3.5, minTurnoverUsdt: 25000, minBaselineSamples: 3, scope: "all", cooldownMinutes: 15 });
  rejects(() => parsePreferences({ ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, volumeTargets: [{ windowMinutes: 60, enabled: true, minMultiple: "2", minTurnoverUsdt: 0, cooldownMinutes: 60 }] } }));
  rejects(() => parsePreferences({ ...DEFAULT_PREFERENCES, extra: 1 }));
  rejects(() => parsePreferences({ ...DEFAULT_PREFERENCES, alerts: { ...DEFAULT_PREFERENCES.alerts, quietHoursUtc: { start: 5, end: 5 } } }));
  const wl = parseWatchlistUpsert({ name: "Majors", instruments: [{ venue: "binance", productType: "spot", symbol: "BTCUSDT" }] });
  assert.equal(wl.instruments.length, 1);
  rejects(() => parseWatchlistUpsert({ name: "x", instruments: [{ venue: "kraken", productType: "spot", symbol: "BTCUSD" }] }));
  rejects(() => parseWatchlistUpsert({ name: "x", instruments: [{ venue: "binance", productType: "option", symbol: "BTCUSDT" }] }));
  rejects(() => parseWatchlistUpsert({ name: "x", instruments: [{ venue: "binance", productType: "spot", symbol: "BTCUSDT" }, { venue: "binance", productType: "spot", symbol: "BTCUSDT" }] }));
  rejects(() => parseWatchlistUpsert({ name: "x", instruments: Array.from({ length: 51 }, (_, i) => ({ venue: "binance", productType: "spot", symbol: "S" + i + "USDT" })) }));
  rejects(() => parseWatchlistUpsert({ name: "<script>", instruments: [] }));
});

test("[P-VAL-03] query allowlists reject unknown and duplicate parameters for every endpoint", () => {
  assert.deepEqual(strictQuery(new URLSearchParams("view=active&limit=20"), QUERY_ALLOWLISTS["signals.list"]), { view: "active", limit: "20" });
  rejects(() => strictQuery(new URLSearchParams("view=active&view=history"), QUERY_ALLOWLISTS["signals.list"]));
  rejects(() => strictQuery(new URLSearchParams("limit=51"), QUERY_ALLOWLISTS["signals.list"]));
  rejects(() => strictQuery(new URLSearchParams("venue=kraken"), QUERY_ALLOWLISTS["signals.list"]));
  for (const e of contract.endpoints) {
    rejects(() => strictQuery(new URLSearchParams("__proto__=1"), QUERY_ALLOWLISTS[e.id] ?? {}));
    rejects(() => strictQuery(new URLSearchParams("unknown=1"), QUERY_ALLOWLISTS[e.id] ?? {}));
  }
});

test("[P-VAL-04] contract routing matches every endpoint path, rejects bad parameters and reports method mismatches", () => {
  const sample = { publicId: "sg_" + "0".repeat(24), kind: "month", label: "2027-01", watchlistId: "wl_" + "0".repeat(24), userId: "usr_" + "0".repeat(24), grantId: "gr_" + "0".repeat(24),
    eventId: "00000000-0000-4000-8000-000000000000", surgeEventId: "00000000-0000-4000-8000-000000000000", symbol: "BTCUSDT" };
  for (const e of contract.endpoints) {
    const p = e.path.replace(/\{(\w+)\}/gu, (_, k) => sample[k]);
    const m = matchEndpoint(contract.endpoints, e.method, p);
    assert.ok(m !== null && m !== "method_not_allowed", e.id + " " + p);
    assert.equal(m.endpoint.id, e.id);
  }
  assert.equal(matchEndpoint(contract.endpoints, "GET", "/api/app/v1/signals/sg_bad"), null);
  assert.equal(matchEndpoint(contract.endpoints, "GET", "/api/app/v1/signals/../admin"), null);
  assert.equal(matchEndpoint(contract.endpoints, "PATCH", "/api/app/v1/me"), "method_not_allowed");
  assert.equal(matchEndpoint(contract.endpoints, "GET", "/api/app/v2/me"), null);
  for (const bad of ["btcusdt", "BTC-USDT", "B", "BTC%2FUSDT", "A".repeat(25)]) assert.equal(matchEndpoint(contract.endpoints, "GET", "/api/app/v1/assets/" + bad), null, bad);
});

test("[P-VAL-05] the fixed-window limiter enforces each class and bounds its memory", () => {
  const l = new FixedWindowLimiter({ auth: { perMinute: 3 } }, 5);
  for (let i = 0; i < 3; i++) assert.equal(l.check("auth", "ip1", T0).allowed, true);
  const denied = l.check("auth", "ip1", T0 + 1);
  assert.deepEqual([denied.allowed, denied.retryAfterSeconds], [false, 60]);
  assert.equal(l.check("auth", "ip1", T0 + 60_000).allowed, true, "new window");
  assert.equal(l.check("unknown", "x", T0).allowed, false, "unknown classes fail closed");
  for (let i = 0; i < 10; i++) l.check("auth", "k" + i, T0 + 60_000);
  assert.ok(l.size <= 5);
});

test("[P-VIEW-01] views: free-tier delay is exact, cursors round-trip, detail and reports keep labels", () => {
  assert.deepEqual(visibleTo(SIGNAL, false, 3600, T0 + 3_599_999), { visible: false, delayed: true });
  assert.deepEqual(visibleTo(SIGNAL, false, 3600, T0 + 3_600_000), { visible: true, delayed: true });
  assert.deepEqual(visibleTo(SIGNAL, false, 7200, T0 + 7_199_999), { visible: false, delayed: true }, "future Free policy: hidden one millisecond before two hours");
  assert.deepEqual(visibleTo(SIGNAL, false, 7200, T0 + 7_200_000), { visible: true, delayed: true }, "future Free policy: visible exactly at two hours");
  assert.deepEqual(visibleTo(SIGNAL, true, 3600, T0), { visible: true, delayed: false });
  assert.deepEqual(visibleTo({ ...SIGNAL, lifecycleState: "exited" }, false, 3600, T0), { visible: true, delayed: false });
  const cur = encodeCursor(SIGNAL.issuedAt, SIGNAL.publicId);
  assert.match(cur, /^[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeCursor(cur), { at: SIGNAL.issuedAt, id: SIGNAL.publicId });
  for (const bad of ["", "!!", Buffer.from("x|y").toString("base64url"), Buffer.from("not-a-date|sg_1").toString("base64url")]) assert.equal(decodeCursor(bad), null, bad);
  const d = signalDetail(SIGNAL, false);
  assert.equal(d.label, "FIXTURE — SYNTHETIC");
  assert.equal(d.disclaimer, NOT_ADVICE);
  assert.equal(d.outcome.kind, "hypothetical_simulated");
  assert.equal(d.outcome.netReturnPct, "1.23");
  const tl = lifecycleTimeline({ ...SIGNAL, lifecycleState: "stopped", exitAt: new Date(T0 + 7_200_000).toISOString(), exitReason: "stop" });
  assert.deepEqual(tl.events.map(e => e.type), ["issued", "entry_filled", "stop_hit"]);
  const rep = reportSnapshot({ periodKind: "month", periodLabel: "2027-01", independent: { completed: 3 } });
  assert.equal(rep.disclosure, SHADOW_DISCLOSURE);
  assert.equal(rep.metrics.completed, 3);
});

test("[P-NOT-B27] driver section: one honest statement per explanation status, never causal, event context only when fundamentals are visible", async () => {
  const { classifyMove, explainSurge } = await import("../../packages/fundamentals/dist/index.js");
  const { driverExplanationLines, DRIVER_EXPLANATION_FLAG } = await import("../../packages/product/dist/index.js");
  const flag = contract.flags.find(f => f.id === DRIVER_EXPLANATION_FLAG);
  assert.ok(flag !== undefined && flag.default === false && flag.authorization === "owner", "owner-controlled flag, default off");

  const single = classifyMove({ sameInstrumentOtherVenues: 0, sameVenueOtherInstruments: 0, otherInstruments: 0, venuesWithSurges: 1 }, 4);
  const wide = classifyMove({ sameInstrumentOtherVenues: 2, sameVenueOtherInstruments: 12, otherInstruments: 40, venuesWithSurges: 3 }, 4);
  assert.equal(wide.scope, "MARKET_WIDE");
  const event = over => ({ eventId: "ev1", tier: "POTENTIAL_CATALYST", relationship: "DIRECT", status: "CORROBORATED", sourceConfidence: "PRIMARY_CONFIRMED", category: "PROTOCOL_UPGRADE", ...over });
  const cases = {
    notChecked: driverExplanationLines(null, true),
    notInvestigated: driverExplanationLines(explainSurge({ investigated: false, events: [], move: single }), true),
    noDriver: driverExplanationLines(explainSurge({ investigated: true, events: [], move: single }), true),
    noDriverWide: driverExplanationLines(explainSurge({ investigated: true, events: [], move: wide }), true),
    afterMoveOnly: driverExplanationLines(explainSurge({ investigated: true, events: [event({ tier: "PUBLISHED_AFTER_MOVE_CONTEXT" })], move: single }), true),
    confirmed: driverExplanationLines(explainSurge({ investigated: true, events: [event()], move: single }), true),
    confirmedHidden: driverExplanationLines(explainSurge({ investigated: true, events: [event()], move: single }), false),
    possible: driverExplanationLines(explainSurge({ investigated: true, events: [event({ sourceConfidence: "SINGLE_SOURCE" })], move: single }), true)
  };
  const scopeLine = "This alert reports unusual trading volume only; it does not say why the market moved.";
  for (const [name, lines] of Object.entries(cases)) {
    assert.equal(lines.length, 2, name);
    assert.equal(lines[1], scopeLine, name);
    assert.doesNotMatch(lines.join(" "), /caused by|because of|due to|bullish|bearish|buy|sell/iu, name + ": no causal or directional wording");
  }
  assert.deepEqual(cases.notChecked, cases.notInvestigated, "a failed lookup reads exactly like an uninvestigated surge");
  assert.equal(cases.notChecked[0], "Not checked against fundamental events yet, so no fundamental driver is established.");
  assert.match(cases.noDriver[0], /^No fundamental driver established: SPATIUM found no verified event published before this move\.$/u);
  assert.match(cases.noDriverWide[0], /many markets moved together in this window\.$/u);
  assert.deepEqual(cases.afterMoveOnly, cases.noDriver, "news published after the move is never an explanation");
  assert.match(cases.confirmed[0], /^Fundamental context available \(not a cause\): a verified event was public before this move\. It is not shown to have caused the move\.$/u);
  assert.match(cases.possible[0], /does not establish it as the driver/u);
  assert.match(cases.confirmedHidden[0], /^No fundamental driver established\./u, "without fundamentals visibility no event context is described");
  assert.doesNotMatch(cases.confirmedHidden[0], /verified event/u);

  // Renderer: omitting the section, or passing an empty one, is byte-identical to the pre-B27 call.
  const entries = [{ alertId: "1", alert: SURGE }, { alertId: "2", alert: { ...SURGE, venue: "okx" } }];
  for (const args of [[entries, null], [entries, "https://miniapp.example.invalid/"], [[entries[0]], null]]) {
    const base = renderVolumeSurgeGroup(...args);
    assert.deepEqual(renderVolumeSurgeGroup(...args, [], 240, undefined), base);
    assert.deepEqual(renderVolumeSurgeGroup(...args, [], 240, []), base);
    const withSection = renderVolumeSurgeGroup(...args, [], 240, cases.noDriver);
    assert.equal(withSection.text.split("\n").at(-1), "Market-data alert only: not a trading signal and not financial advice.", "the disclaimer stays last");
    assert.ok(withSection.text.includes(cases.noDriver[0]));
    assert.deepEqual(withSection.buttons, base.buttons);
  }
});
