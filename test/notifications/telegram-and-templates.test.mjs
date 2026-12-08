import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_NOTIFICATION_POLICY, MockTelegramSender, NOTIFICATION_TRANSITIONS, TELEGRAM_API_ORIGIN, TelegramConfigError, TelegramSender, canTransition,
  classifyResponse, classifyTransportError, escapeHtml, evaluateAlert, evaluateEligibility, inQuietHours, nextRetryDelayMs, redact, renderMessage,
  stateAfter, telegramConfigFromEnv, telegramReadiness
} from "../../packages/notifications/dist/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TOKEN = "123456789:AAEexampleexampleexampleexample_x1";
const OWNER = "555000111";
const readyEnv = { SPATIUM_TELEGRAM_ENABLED: "true", SPATIUM_TELEGRAM_DRY_RUN: "false", SPATIUM_TELEGRAM_BOT_TOKEN: TOKEN,
  SPATIUM_TELEGRAM_ALLOWED_CHAT_IDS: OWNER, SPATIUM_TELEGRAM_RECIPIENTS: "owner:" + OWNER, SPATIUM_ENVIRONMENT: "production" };
const msg = (o = {}) => ({ recipientKey: "owner", text: "hello", recordClass: "production", dataClass: null, eligible: true, ...o });

function fetchSpy(response) {
  const calls = [];
  const impl = async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); if (response instanceof Error) throw response; return response(); };
  return { calls, impl };
}
const json = (status, body) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("[16][27] sender calls only the official Bot API sendMessage, HTML mode, no paid-broadcast flag", async () => {
  const spy = fetchSpy(json(200, { ok: true, result: { message_id: 42 } }));
  const out = await new TelegramSender(telegramConfigFromEnv(readyEnv), { fetchImpl: spy.impl }).send(msg());
  assert.deepEqual(out, { kind: "sent", providerMessageId: "42", httpStatus: 200 });
  assert.equal(spy.calls.length, 1);
  assert.ok(spy.calls[0].url.startsWith(TELEGRAM_API_ORIGIN + "/bot"));
  assert.ok(spy.calls[0].url.endsWith("/sendMessage"));
  assert.deepEqual(Object.keys(spy.calls[0].body).sort(), ["chat_id", "link_preview_options", "parse_mode", "text"]);
  assert.equal(spy.calls[0].body.parse_mode, "HTML");
  assert.equal("allow_paid_broadcast" in spy.calls[0].body, false);
});

test("[18][19][20][21] fail closed: disabled, dry-run, missing token, unknown/unlisted recipient, group chat IDs, test/demo environment", async () => {
  const cases = [
    [{ SPATIUM_TELEGRAM_ENABLED: "false" }, "delivery_disabled"],
    [{ SPATIUM_TELEGRAM_DRY_RUN: "true" }, "dry_run"],
    [{ SPATIUM_TELEGRAM_BOT_TOKEN: "" }, "bot_token_missing"],
    [{ SPATIUM_TELEGRAM_ALLOWED_CHAT_IDS: "" }, "recipient_allowlist_empty"],
    [{ SPATIUM_TELEGRAM_RECIPIENTS: "owner:777000111" }, "recipient_not_allowlisted:owner"],
    [{ SPATIUM_ENVIRONMENT: "demo" }, "environment_demo"]
  ];
  for (const [over, reason] of cases) {
    const spy = fetchSpy(json(200, { ok: true, result: { message_id: 1 } }));
    const out = await new TelegramSender(telegramConfigFromEnv({ ...readyEnv, ...over }), { fetchImpl: spy.impl }).send(msg());
    assert.equal(out.kind, "refused_before_send", reason);
    assert.equal(spy.calls.length, 0, "no request when " + reason);
    assert.ok(telegramReadiness(telegramConfigFromEnv({ ...readyEnv, ...over })).reasons.includes(reason));
  }
  const spy = fetchSpy(json(200, { ok: true, result: { message_id: 1 } }));
  const sender = new TelegramSender(telegramConfigFromEnv(readyEnv), { fetchImpl: spy.impl });
  assert.equal((await sender.send(msg({ recipientKey: "someone_else" }))).errorClass, "recipient_reference_unknown");
  assert.equal((await sender.send(msg({ recordClass: "test_only" }))).errorClass, "test_record_never_sent");
  assert.equal((await sender.send(msg({ dataClass: "synthetic" }))).errorClass, "non_exchange_data_never_sent");
  assert.equal((await sender.send(msg({ eligible: false }))).errorClass, "message_not_eligible");
  assert.equal(spy.calls.length, 0);
  assert.throws(() => telegramConfigFromEnv({ ...readyEnv, SPATIUM_TELEGRAM_ALLOWED_CHAT_IDS: "-1001234567890" }), TelegramConfigError, "group/channel IDs refused");
  assert.throws(() => telegramConfigFromEnv({ ...readyEnv, SPATIUM_TELEGRAM_RECIPIENTS: "owner:abc" }), TelegramConfigError);
  assert.equal(telegramConfigFromEnv({}).enabled, false, "disabled by default");
  assert.equal(telegramConfigFromEnv({}).dryRun, true, "dry-run by default");
});

test("[17] the token never appears in errors, classifications or redacted strings", () => {
  let error;
  try { telegramConfigFromEnv({ SPATIUM_TELEGRAM_BOT_TOKEN: "not-a-token-secret-value" }); } catch (e) { error = e; }
  assert.ok(!String(error.message).includes("not-a-token-secret-value"));
  const leaked = "request to https://api.telegram.org/bot" + TOKEN + "/sendMessage failed";
  const safe = redact(leaked, TOKEN);
  assert.ok(!safe.includes(TOKEN));
  assert.ok(!safe.includes(TOKEN.split(":")[1]));
  const outcome = classifyTransportError(Object.assign(new Error("fetch failed " + TOKEN), { cause: { code: "ECONNRESET" } }));
  assert.ok(!JSON.stringify(outcome).includes(TOKEN));
});

test("[24][25][26] classification: 429 retry_after, auth permanent, recipient/format permanent, timeouts and 500 are delivery_unknown", () => {
  assert.deepEqual(classifyResponse(429, { ok: false, error_code: 429, description: "Too Many Requests: retry after 7", parameters: { retry_after: 7 } }),
    { kind: "retryable_failure", errorClass: "rate_limited", httpStatus: 429, retryAfterMs: 7000 });
  assert.equal(classifyResponse(401, { ok: false, description: "Unauthorized" }).kind, "permanent_failure");
  assert.equal(classifyResponse(401, { ok: false }).errorClass, "authentication_failed");
  assert.equal(classifyResponse(400, { ok: false, description: "Bad Request: chat not found" }).errorClass, "invalid_recipient");
  assert.equal(classifyResponse(400, { ok: false, description: "Bad Request: can't parse entities" }).errorClass, "invalid_formatting");
  assert.equal(classifyResponse(403, { ok: false, description: "Forbidden: bot was blocked by the user" }).errorClass, "recipient_blocked_bot");
  assert.equal(classifyResponse(502, {}).kind, "retryable_failure");
  assert.equal(classifyResponse(500, {}).kind, "delivery_unknown");
  assert.equal(classifyResponse(200, { ok: true, result: {} }).kind, "delivery_unknown", "unexpected success schema is not assumed sent");
  assert.equal(classifyTransportError(Object.assign(new Error("t"), { name: "TimeoutError" })).kind, "delivery_unknown");
  assert.equal(classifyTransportError(Object.assign(new Error("r"), { cause: { code: "ECONNRESET" } })).kind, "delivery_unknown");
  assert.equal(classifyTransportError(Object.assign(new Error("d"), { cause: { code: "ENOTFOUND" } })).kind, "retryable_failure");
});

test("[11][12][13] bounded retries, permanent and unknown outcomes never retried automatically", () => {
  assert.equal(stateAfter({ kind: "retryable_failure", errorClass: "x", httpStatus: 502, retryAfterMs: null }, 2, 5), "retryable_failure");
  assert.equal(stateAfter({ kind: "retryable_failure", errorClass: "x", httpStatus: 502, retryAfterMs: null }, 5, 5), "dead_letter");
  assert.equal(stateAfter({ kind: "permanent_failure", errorClass: "authentication_failed", httpStatus: 401 }, 1, 5), "permanent_failure");
  assert.equal(stateAfter({ kind: "delivery_unknown", errorClass: "timeout_after_send", httpStatus: null }, 1, 5), "delivery_unknown");
  assert.equal(nextRetryDelayMs(1, null, { baseMs: 1000, maxMs: 60_000 }), 1000);
  assert.equal(nextRetryDelayMs(10, null, { baseMs: 1000, maxMs: 60_000 }), 60_000, "capped");
  assert.equal(nextRetryDelayMs(1, 30_000, { baseMs: 1000, maxMs: 60_000 }), 30_000, "retry_after honoured");
  assert.equal(canTransition("delivery_unknown", "claimed"), false, "no blind resend");
  assert.equal(canTransition("sent", "pending"), false);
  assert.equal(canTransition("permanent_failure", "claimed"), false);
});

test("[9] TypeScript transition table mirrors migration 007 exactly", () => {
  const sql = readFileSync(path.join(ROOT, "db/migrations/007_operational_durability.up.sql"), "utf8");
  const block = sql.slice(sql.indexOf("INSERT INTO vie.notification_transitions"), sql.indexOf("CREATE TRIGGER notification_transitions_append_only"));
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/gu)].map(m => m[1] + ">" + m[2]).sort();
  assert.deepEqual(pairs, NOTIFICATION_TRANSITIONS.map(([a, b]) => a + ">" + b).sort());
});

test("[22][23] templates escape untrusted text, label SHADOW / SIMULATED and truncate deterministically", () => {
  const signal = { type: "stop_exit", occurredAtMs: Date.UTC(2026, 0, 2), instrument: { venue: "binance", productType: "spot", symbol: "BTC<b>USDT", timeframe: "1d" },
    strategy: { id: "VIE-S05", version: "1.0.0" }, evidenceRef: "report <x>", fields: { reason: "stop & <script>" }, testOnly: true };
  const a = renderMessage(signal);
  assert.equal(a.text, renderMessage(signal).text, "deterministic");
  assert.ok(a.text.includes("BTC&lt;b&gt;USDT"));
  assert.ok(a.text.includes("stop &amp; &lt;script&gt;"));
  assert.ok(!a.text.includes("<script>"));
  assert.ok(a.text.includes("SHADOW / SIMULATED"));
  assert.ok(a.text.includes("Not a real trade"));
  assert.ok(a.text.startsWith("<b>[TEST ONLY — SYNTHETIC]</b>"));
  const obs = renderMessage({ ...signal, type: "developing_setup" });
  assert.ok(obs.text.includes("OBSERVATION — developing setup (not a signal)"));
  const big = renderMessage({ ...signal, fields: Object.fromEntries(Array.from({ length: 400 }, (_, i) => ["f" + String(i).padStart(3, "0"), "x".repeat(40)])) }, 4096);
  assert.equal(big.truncated, true);
  assert.ok(big.text.length <= 4096);
  assert.ok(big.text.includes("SHADOW / SIMULATED"), "risk label survives truncation");
  assert.ok(big.text.includes("truncated; full details"));
  assert.equal(big.sha256, renderMessage({ ...signal, fields: Object.fromEntries(Array.from({ length: 400 }, (_, i) => ["f" + String(i).padStart(3, "0"), "x".repeat(40)])) }, 4096).sha256);
  assert.equal(escapeHtml(`a&b<c>"d`), "a&amp;b&lt;c&gt;&quot;d");
  // Balanced tags: only fixed b/i/code tags, all closed.
  for (const tag of ["b", "i", "code"]) assert.equal((a.text.match(new RegExp("<" + tag + ">", "gu")) ?? []).length, (a.text.match(new RegExp("</" + tag + ">", "gu")) ?? []).length);
});

test("eligibility: unapproved strategies, synthetic/stale data and test records are suppressed with a reason; alerts always eligible", () => {
  const base = { type: "qualified_signal", recordClass: "production", environment: "production", dataClass: "exchange", dataQualityState: "valid", strategy: { id: "VIE-S05", version: "1.0.0" } };
  assert.equal(evaluateEligibility(base).reason, "strategy_not_approved:VIE-S05@1.0.0", "S05 is research-only");
  const approved = { ...DEFAULT_NOTIFICATION_POLICY, approvedStrategies: [{ id: "VIE-S05", version: "1.0.0" }] };
  assert.equal(evaluateEligibility(base, approved).status, "pending");
  assert.equal(evaluateEligibility({ ...base, dataClass: "synthetic" }, approved).reason, "non_exchange_data:synthetic");
  assert.equal(evaluateEligibility({ ...base, dataQualityState: "stale" }, approved).reason, "data_quality_stale");
  assert.equal(evaluateEligibility({ ...base, recordClass: "test_only" }, approved).reason, "test_record_in_production");
  assert.equal(evaluateEligibility({ ...base, type: "system_status", strategy: null, dataClass: null, dataQualityState: "not_applicable" }).status, "pending");
  assert.equal(DEFAULT_NOTIFICATION_POLICY.quietHoursUtc, null, "no invented quiet hours");
  assert.equal(inQuietHours("critical", Date.UTC(2026, 0, 1, 3), { ...DEFAULT_NOTIFICATION_POLICY, quietHoursUtc: { startHour: 0, endHour: 6 } }), false, "critical never quieted");
});

test("alert deduplication: debounce transient states, one alert per sustained state, recovery once", () => {
  const p = { ...DEFAULT_NOTIFICATION_POLICY, degradedDebounceMs: 600_000, failingDebounceMs: 120_000 };
  let s = evaluateAlert(null, "degraded", 0, p);
  assert.equal(s.emit, null); assert.equal(s.suppressedReason, "debounce_degraded");
  s = evaluateAlert(s.next, "ok", 60_000, p);
  assert.equal(s.emit, null, "transient reconnect never alerted");
  s = evaluateAlert(s.next, "failing", 100_000, p);
  s = evaluateAlert(s.next, "failing", 300_000, p);
  assert.equal(s.emit, "alert");
  s = evaluateAlert(s.next, "failing", 900_000, p);
  assert.equal(s.emit, null); assert.equal(s.suppressedReason, "already_alerted");
  s = evaluateAlert(s.next, "ok", 950_000, p);
  assert.equal(s.emit, "recovery");
  s = evaluateAlert(s.next, "ok", 999_000, p);
  assert.equal(s.emit, null);
});

test("mock sender never performs network I/O", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network forbidden in mock"); };
  try {
    const mock = new MockTelegramSender([{ kind: "delivery_unknown", errorClass: "timeout_after_send", httpStatus: null }]);
    assert.equal((await mock.send(msg())).kind, "delivery_unknown");
    assert.equal((await mock.send(msg())).kind, "sent");
  } finally {
    globalThis.fetch = original;
  }
});

test("[28] no inbound Telegram path: no webhook, getUpdates, polling or command handler anywhere in runtime code", () => {
  const files = [];
  const walk = dir => { for (const n of readdirSync(dir)) { if (["node_modules", "dist"].includes(n)) continue; const f = path.join(dir, n); if (statSync(f).isDirectory()) walk(f); else if (f.endsWith(".ts")) files.push(f); } };
  walk(path.join(ROOT, "packages")); walk(path.join(ROOT, "apps"));
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const pattern of [/getUpdates/u, /setWebhook/u, /deleteWebhook/u, /allow_paid_broadcast\s*:/u, /bot_command/u, /sendMessage.*chat_id.*-100/u]) {
      if (f.endsWith("telegram.ts") && pattern.source.startsWith("allow_paid")) continue;
      // VIE-009: the product runtime (apps/product) is the one authorized inbound path: an authenticated webhook that
      // its operator CLI registers. getUpdates polling stays forbidden everywhere, including there.
      if (f.startsWith(path.join(ROOT, "apps", "product", "src") + path.sep) && /^(setWebhook|deleteWebhook)$/u.test(pattern.source)) continue;
      assert.doesNotMatch(text, pattern, path.relative(ROOT, f));
    }
  }
  const publication = readFileSync(path.join(ROOT, "apps/publication/src/server.ts"), "utf8");
  assert.doesNotMatch(publication, /telegram|notification_outbox/iu, "publication API has no path into notifications");
});
