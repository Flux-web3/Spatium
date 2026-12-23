import { CONTEXT_LABELS, type SurgeFeedGroup } from "./surge-feed.js";
import type { PreCheckoutQuery, SuccessfulPayment } from "./payments.js";
import type { VolumeTarget } from "./validation.js";
import { NOT_ADVICE, SHADOW_DISCLOSURE, type SignalSummary } from "./views.js";

/**
 * Telegram update parsing and bot reply rendering. Pure: parseUpdate never
 * throws (AC-BOT-02), unknown shapes become `ignored`, and renderers only
 * format data that the shared service already authorized and loaded.
 */
export const CONSENT_VERSION = "2026-12-07.1";
export const CALLBACK_MAX_BYTES = 64;
export const MESSAGE_MAX_CHARS = 4096;

export interface TgFrom { readonly telegramUserId: string; readonly firstName: string; readonly username: string | null; readonly languageCode: string | null; readonly isBot: boolean }

export type BotUpdate =
  | { readonly kind: "command"; readonly updateId: number; readonly chatId: string; readonly chatType: string; readonly from: TgFrom; readonly command: string; readonly args: string }
  | { readonly kind: "text"; readonly updateId: number; readonly chatId: string; readonly chatType: string; readonly from: TgFrom }
  | { readonly kind: "callback"; readonly updateId: number; readonly callbackId: string; readonly chatId: string | null; readonly messageId: number | null; readonly from: TgFrom; readonly data: CallbackAction }
  | { readonly kind: "pre_checkout"; readonly updateId: number; readonly from: TgFrom; readonly query: PreCheckoutQuery }
  | { readonly kind: "successful_payment"; readonly updateId: number; readonly chatId: string; readonly from: TgFrom; readonly payment: SuccessfulPayment }
  | { readonly kind: "refunded_payment"; readonly updateId: number; readonly chatId: string; readonly from: TgFrom; readonly telegramPaymentChargeId: string; readonly invoicePayload: string; readonly totalAmount: number }
  | { readonly kind: "chat_member"; readonly updateId: number; readonly from: TgFrom; readonly chatId: string; readonly blocked: boolean }
  | { readonly kind: "ignored"; readonly updateId: number; readonly reason: string };

export type CallbackAction =
  | { readonly action: "consent"; readonly version: string }
  | { readonly action: "pref"; readonly key: "signalLifecycle" | "reports" | "volumeSurges" | "watchlistOnly"; readonly on: boolean }
  | { readonly action: "volume_open" }
  | { readonly action: "volume_window"; readonly windowMinutes: number; readonly on: boolean }
  | { readonly action: "stop" }
  | { readonly action: "invalid"; readonly raw: string };

const obj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const idStr = (v: unknown): string | null => (typeof v === "number" && Number.isSafeInteger(v) ? String(v) : null);

function parseFrom(v: unknown): TgFrom | null {
  const o = obj(v);
  if (o === null) return null;
  const id = o["id"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  const first = typeof o["first_name"] === "string" ? (o["first_name"] as string).slice(0, 256) : "";
  return { telegramUserId: String(id), firstName: first, username: typeof o["username"] === "string" ? (o["username"] as string).slice(0, 64) : null,
    languageCode: typeof o["language_code"] === "string" ? (o["language_code"] as string).slice(0, 16) : null, isBot: o["is_bot"] === true };
}

export function parseCallbackData(raw: string): CallbackAction {
  if (Buffer.byteLength(raw, "utf8") > CALLBACK_MAX_BYTES) return { action: "invalid", raw: raw.slice(0, 64) };
  let m = /^consent:(\d{4}-\d{2}-\d{2}\.\d{1,3})$/u.exec(raw);
  if (m !== null) return { action: "consent", version: m[1]! };
  m = /^pref:(signalLifecycle|reports|volumeSurges|watchlistOnly):(on|off)$/u.exec(raw);
  if (m !== null) return { action: "pref", key: m[1] as "signalLifecycle" | "reports" | "volumeSurges" | "watchlistOnly", on: m[2] === "on" };
  if (raw === "volume:open") return { action: "volume_open" };
  m = /^vwin:(\d{1,4}):(on|off)$/u.exec(raw);
  if (m !== null) {
    const windowMinutes = Number(m[1]);
    if (windowMinutes >= 30 && windowMinutes <= 1440 && windowMinutes % 5 === 0)
      return { action: "volume_window", windowMinutes, on: m[2] === "on" };
  }
  if (raw === "stop") return { action: "stop" };
  return { action: "invalid", raw };
}

/** Parse one webhook update. Never throws. `botUsername` is used to accept /cmd@ThisBot and ignore commands addressed to other bots. */
export function parseUpdate(raw: unknown, botUsername: string | null): BotUpdate {
  try {
    const u = obj(raw);
    const updateId = u === null ? -1 : (typeof u["update_id"] === "number" && Number.isSafeInteger(u["update_id"]) ? (u["update_id"] as number) : -1);
    if (u === null || updateId < 0) return { kind: "ignored", updateId: -1, reason: "malformed_update" };
    const pcq = obj(u["pre_checkout_query"]);
    if (pcq !== null) {
      const from = parseFrom(pcq["from"]);
      if (from === null || typeof pcq["id"] !== "string" || typeof pcq["currency"] !== "string" || typeof pcq["total_amount"] !== "number" || typeof pcq["invoice_payload"] !== "string") {
        return { kind: "ignored", updateId, reason: "malformed_pre_checkout_query" };
      }
      return { kind: "pre_checkout", updateId, from, query: { id: pcq["id"] as string, fromTelegramUserId: from.telegramUserId, currency: pcq["currency"] as string,
        totalAmount: pcq["total_amount"] as number, invoicePayload: (pcq["invoice_payload"] as string).slice(0, 128) } };
    }
    const cbq = obj(u["callback_query"]);
    if (cbq !== null) {
      const from = parseFrom(cbq["from"]);
      if (from === null || typeof cbq["id"] !== "string") return { kind: "ignored", updateId, reason: "malformed_callback_query" };
      const msg = obj(cbq["message"]);
      const chat = obj(msg?.["chat"]);
      return { kind: "callback", updateId, callbackId: cbq["id"] as string, chatId: idStr(chat?.["id"]), messageId: typeof msg?.["message_id"] === "number" ? (msg["message_id"] as number) : null,
        from, data: parseCallbackData(typeof cbq["data"] === "string" ? (cbq["data"] as string) : "") };
    }
    const member = obj(u["my_chat_member"]);
    if (member !== null) {
      const from = parseFrom(member["from"]);
      const chatId = idStr(obj(member["chat"])?.["id"]);
      const status = obj(member["new_chat_member"])?.["status"];
      if (from === null || chatId === null || typeof status !== "string") return { kind: "ignored", updateId, reason: "malformed_chat_member" };
      return { kind: "chat_member", updateId, from, chatId, blocked: status === "kicked" || status === "left" };
    }
    const msg = obj(u["message"]);
    if (msg === null) return { kind: "ignored", updateId, reason: "unsupported_update_type" };
    const from = parseFrom(msg["from"]);
    const chat = obj(msg["chat"]);
    const chatId = idStr(chat?.["id"]);
    const chatType = typeof chat?.["type"] === "string" ? (chat["type"] as string) : "";
    if (from === null || chatId === null) return { kind: "ignored", updateId, reason: "message_without_sender" };
    if (from.isBot) return { kind: "ignored", updateId, reason: "message_from_bot" };
    const sp = obj(msg["successful_payment"]);
    if (sp !== null) {
      if (typeof sp["currency"] !== "string" || typeof sp["total_amount"] !== "number" || typeof sp["invoice_payload"] !== "string" || typeof sp["telegram_payment_charge_id"] !== "string") {
        return { kind: "ignored", updateId, reason: "malformed_successful_payment" };
      }
      return { kind: "successful_payment", updateId, chatId, from, payment: {
        fromTelegramUserId: from.telegramUserId, currency: sp["currency"] as string, totalAmount: sp["total_amount"] as number,
        invoicePayload: (sp["invoice_payload"] as string).slice(0, 128), telegramPaymentChargeId: (sp["telegram_payment_charge_id"] as string).slice(0, 256),
        providerPaymentChargeId: typeof sp["provider_payment_charge_id"] === "string" ? (sp["provider_payment_charge_id"] as string).slice(0, 256) : null,
        isRecurring: sp["is_recurring"] === true, subscriptionExpirationDate: typeof sp["subscription_expiration_date"] === "number" ? (sp["subscription_expiration_date"] as number) : null } };
    }
    const rp = obj(msg["refunded_payment"]);
    if (rp !== null) {
      if (typeof rp["telegram_payment_charge_id"] !== "string" || typeof rp["invoice_payload"] !== "string" || typeof rp["total_amount"] !== "number") return { kind: "ignored", updateId, reason: "malformed_refunded_payment" };
      return { kind: "refunded_payment", updateId, chatId, from, telegramPaymentChargeId: rp["telegram_payment_charge_id"] as string, invoicePayload: rp["invoice_payload"] as string, totalAmount: rp["total_amount"] as number };
    }
    const text = typeof msg["text"] === "string" ? (msg["text"] as string) : null;
    if (text === null) return { kind: "ignored", updateId, reason: "non_text_message" };
    const cm = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]{3,64}))?(?:\s+([\s\S]{0,256}))?$/u.exec(text.trim());
    if (cm !== null) {
      if (cm[2] !== undefined && (botUsername === null || cm[2].toLowerCase() !== botUsername.toLowerCase())) return { kind: "ignored", updateId, reason: "command_for_other_bot" };
      return { kind: "command", updateId, chatId, chatType, from, command: cm[1]!.toLowerCase(), args: (cm[3] ?? "").trim() };
    }
    return { kind: "text", updateId, chatId, chatType, from };
  } catch {
    return { kind: "ignored", updateId: -1, reason: "parse_error" };
  }
}

// ---------------------------------------------------------------------------
// Replies (plain text; no parse_mode, so user-controlled strings cannot inject markup)
// ---------------------------------------------------------------------------
export interface InlineButton { readonly text: string; readonly callbackData?: string; readonly webAppUrl?: string; readonly url?: string }
export interface BotReply { readonly text: string; readonly buttons: readonly (readonly InlineButton[])[] }

export function clampText(t: string): string {
  return t.length <= MESSAGE_MAX_CHARS ? t : t.slice(0, MESSAGE_MAX_CHARS - 1) + "…";
}

/** A web_app button for the Mini App, optionally opening a screen (hash route). Only https URLs are allowed by Telegram. */
export function miniAppButton(miniAppUrl: string | null, label: string, route = "/"): InlineButton[] {
  if (miniAppUrl === null || !miniAppUrl.startsWith("https://")) return [];
  return [{ text: label, webAppUrl: miniAppUrl + "#" + route }];
}

export function renderConsentRequest(miniAppUrl: string | null): BotReply {
  return { text: clampText([
    "Welcome to SPATIUM.",
    "",
    "SPATIUM publishes informational crypto market signals (spot and linear perpetuals on Binance and Bybit) and their shadow, simulated outcomes.",
    "• " + SHADOW_DISCLOSURE + ".",
    "• Not financial advice. No trades are placed for you, and SPATIUM never connects to your exchange account.",
    "• Past or simulated results do not guarantee future results.",
    "",
    "Please read /terms, then confirm to continue."
  ].join("\n")), buttons: [[{ text: "I understand and agree", callbackData: "consent:" + CONSENT_VERSION }], ...(miniAppUrl === null ? [] : [])] };
}

export function renderWelcome(miniAppUrl: string | null, name: string): BotReply {
  const open = miniAppButton(miniAppUrl, "Open SPATIUM");
  return { text: clampText("Thanks, " + name.slice(0, 64) + ". You're set up.\n\nUse /signals, /market, /report, /plan or /settings, or open the app.\n\n" + NOT_ADVICE), buttons: open.length === 0 ? [] : [open] };
}

/** /myid: only the caller's own numeric Telegram user id; no username, chat or account data. */
export function renderMyId(telegramUserId: string): BotReply {
  return { text: "Your Telegram user ID: " + telegramUserId + "\n\nShare it only with the SPATIUM operator who is setting up your access.", buttons: [] };
}

export function renderHelp(miniAppUrl: string | null, commands: readonly { readonly command: string; readonly description: string }[]): BotReply {
  const lines = commands.map(c => "/" + c.command + " — " + c.description.split(/[:(]/u)[0]!.trim());
  const open = miniAppButton(miniAppUrl, "Open SPATIUM");
  return { text: clampText("SPATIUM commands\n\n" + lines.join("\n") + "\n\n" + NOT_ADVICE), buttons: open.length === 0 ? [] : [open] };
}

export function renderRefusal(reason: string, miniAppUrl: string | null): BotReply {
  const messages: Record<string, string> = {
    service_disabled: "SPATIUM is not available yet. Nothing is published while the service is disabled.",
    registration_closed: "Registration is not open yet.",
    consent_required: "Please accept the disclaimer first: send /start.",
    user_suspended: "Your SPATIUM access is suspended. Contact /support.",
    tier_required: "This feature is not available under the current access policy.",
    "data_gate:publication_rights": "This data is not cleared for publication yet.",
    not_found: "Nothing found.",
    unknown_command: "Unknown command. Send /help for the list."
  };
  const text = messages[reason] ?? (reason.startsWith("flag_disabled:") ? "This feature is not enabled yet." : "That didn't work. Please try again later.");
  const open = reason === "tier_required" ? miniAppButton(miniAppUrl, "Your access", "/account") : [];
  return { text, buttons: open.length === 0 ? [] : [open] };
}

export function renderSignals(items: readonly SignalSummary[], miniAppUrl: string | null, delayedForFree: boolean): BotReply {
  if (items.length === 0) return { text: "No signals to show yet.\n\n" + SHADOW_DISCLOSURE, buttons: [] };
  const lines = items.slice(0, 10).map(x => [
    (x.status === "qualified" || x.status === "active" ? "● " : "○ ") + x.symbol + " " + x.productType.replace("linear_perpetual", "perp") + " · " + x.venue + " · " + x.timeframe,
    "  " + x.direction + " · " + x.status + " · outcome: " + x.outcome + (x.delayed ? " · delayed" : "") + " · " + x.issuedAt.slice(0, 16).replace("T", " ") + " UTC"
  ].join("\n"));
  const open = miniAppButton(miniAppUrl, "Open signal explorer", "/signals");
  return { text: clampText("Latest SPATIUM signals\n\n" + lines.join("\n\n") + (delayedForFree ? "\n\nActive signals are delayed on the free tier." : "") + "\n\n" + SHADOW_DISCLOSURE + "\n" + NOT_ADVICE), buttons: open.length === 0 ? [] : [open] };
}

export function renderMarket(overview: { readonly instruments?: readonly { readonly symbol: string; readonly venue: string; readonly productType: string; readonly active: number; readonly dataQuality: string }[]; readonly asOf?: string | null }, miniAppUrl: string | null): BotReply {
  const ins = overview.instruments ?? [];
  if (ins.length === 0) return { text: "No instruments are published yet.", buttons: [] };
  const lines = ins.slice(0, 20).map(i => i.symbol + " " + i.productType.replace("linear_perpetual", "perp") + " · " + i.venue + " · active signals: " + i.active + " · data: " + i.dataQuality);
  const open = miniAppButton(miniAppUrl, "Open market", "/market");
  return { text: clampText("Market overview" + (overview.asOf ? " (as of " + overview.asOf.slice(0, 16).replace("T", " ") + " UTC)" : "") + "\n\n" + lines.join("\n") + "\n\nPrices are shown only where market-data publication rights are approved."), buttons: open.length === 0 ? [] : [open] };
}

/** /surges: recent public-audience volume surges grouped per instrument across venues and scanner intervals (Build 20). */
export function renderSurgeFeed(feed: { readonly provisioned?: boolean; readonly groups?: readonly SurgeFeedGroup[] }, miniAppUrl: string | null): BotReply {
  const open = miniAppButton(miniAppUrl, "Open volume dashboard", "/surges");
  const buttons = open.length === 0 ? [] : [open];
  if (feed.provisioned === false) return { text: "The volume-surge feed is not available yet.", buttons };
  const groups = feed.groups ?? [];
  if (groups.length === 0) return { text: "No public volume surges in the last 48 hours.\n\n" + NOT_ADVICE, buttons };
  const tf = (m: number): string => (m % 60 === 0 ? m / 60 + "h" : m + "m");
  const venue = (v: string): string => (v === "binance" ? "Binance" : v === "bybit" ? "Bybit" : v);
  const lines = groups.slice(0, 8).map(g => {
    const head = (g.severity === "high" ? "🔴 " : "🟠 ") + g.symbol + " " + g.productType.replace("linear_perpetual", "perp")
      + " · " + g.lastWindowEnd.slice(11, 16) + " UTC";
    const windows = g.timeframes.map(t => "  " + tf(t.windowMinutes) + ": " + t.venues.map(v => venue(v.venue) + " " + v.multiple.toFixed(1) + "×").join(", "));
    const context = CONTEXT_LABELS[g.fundamentalContext];
    return [head, ...windows, ...(context === "" ? [] : ["  " + context])].join("\n");
  });
  return { text: clampText("Recent volume surges (each venue against its own baseline)\n\n" + lines.join("\n\n")
    + "\n\nVolume observations, not signals. A surge with no established driver stays unexplained.\n" + NOT_ADVICE), buttons };
}

export const REPORT_KIND_ALIASES: Readonly<Record<string, string>> = { daily: "daily", day: "daily", week: "iso_week", weekly: "iso_week", month: "month", monthly: "month", quarter: "quarter", quarterly: "quarter", year: "year", yearly: "year" };

export function renderReport(snapshot: Record<string, unknown> | null, kind: string, miniAppUrl: string | null): BotReply {
  if (snapshot === null) return { text: "No " + kind.replace("iso_week", "weekly") + " report is published yet.\n\n" + SHADOW_DISCLOSURE, buttons: [] };
  const m = (snapshot["metrics"] ?? {}) as Record<string, unknown>;
  const f = (v: unknown): string => (v === null || v === undefined ? "n/a" : String(v));
  const text = [
    "Report " + f(snapshot["kind"]).replace("iso_week", "week") + " " + f(snapshot["label"]) + (snapshot["partial"] === true ? " (partial period)" : ""),
    "",
    "Completed: " + f(m["completed"]) + " · open: " + f(m["open"]),
    "Wins / losses / breakeven: " + f(m["wins"]) + " / " + f(m["losses"]) + " / " + f(m["breakeven"]),
    "Win rate: " + f(m["winRate"]) + " · expectancy: " + f(m["expectancy"]),
    "Net return sum: " + f(m["netReturnSum"]) + " (net completeness: " + f(m["netCompleteness"]) + ")",
    "Sample adequacy: " + f(m["sampleAdequacy"]),
    "",
    SHADOW_DISCLOSURE,
    "Snapshot " + f(snapshot["snapshotId"])
  ].join("\n");
  const open = miniAppButton(miniAppUrl, "Open reports", "/reports");
  return { text: clampText(text), buttons: open.length === 0 ? [] : [open] };
}

export function renderSettings(alerts: { readonly signalLifecycle: boolean; readonly reports: boolean; readonly volumeSurges: boolean; readonly watchlistOnly: boolean }): BotReply {
  const b = (key: "signalLifecycle" | "reports" | "volumeSurges" | "watchlistOnly", label: string, on: boolean): InlineButton => ({ text: label + ": " + (on ? "ON — turn off" : "OFF — turn on"), callbackData: "pref:" + key + ":" + (on ? "off" : "on") });
  return { text: "Alert settings\n\nSignal lifecycle alerts: " + (alerts.signalLifecycle ? "on" : "off") + "\nVolume-surge alerts: " + (alerts.volumeSurges ? "on" : "off")
      + "\nReport alerts: " + (alerts.reports ? "on" : "off")
      + "\nCoverage: " + (alerts.watchlistOnly ? "only coins on your watchlists" : "every scanned coin")
      + "\n\nSignal and volume alerts cover every scanned coin unless you choose watchlist only. Use /volume to tune your available volume windows, or /stop to turn alerts off.",
    buttons: [[b("signalLifecycle", "Signal alerts", alerts.signalLifecycle)], [b("volumeSurges", "Volume alerts", alerts.volumeSurges)], [b("reports", "Report alerts", alerts.reports)],
      [b("watchlistOnly", "Watchlist only", alerts.watchlistOnly)], [{ text: "Configure volume targets", callbackData: "volume:open" }]] };
}

export function renderVolumeSettings(targets: readonly VolumeTarget[], miniAppUrl: string | null, maxPerHour = 20): BotReply {
  const label = (n: number): string => n % 1440 === 0 ? (n / 1440) + "d" : n % 60 === 0 ? (n / 60) + "h" : n + "m";
  const lines = ["Your personal volume targets", "", "These rules filter alerts sent to you only. Scanner baselines are shared and are not changed by these settings.", ""];
  const buttons: InlineButton[][] = [];
  for (const t of targets) {
    lines.push(label(t.windowMinutes) + ": " + (t.enabled ? "ON" : "OFF") + " · minimum " + t.minMultiple.toFixed(1) + "× · cooldown " + t.cooldownMinutes + "m · turnover floor " + t.minTurnoverUsdt.toLocaleString("en-US") + " USDT · baseline samples ≥ " + t.minBaselineSamples + " · scope " + t.scope);
    buttons.push([{ text: label(t.windowMinutes) + ": " + (t.enabled ? "turn off" : "turn on"), callbackData: "vwin:" + t.windowMinutes + ":" + (t.enabled ? "off" : "on") }]);
  }
  lines.push("", "Hourly cap: " + maxPerHour + " alerts", "Change it with /volume limit <1–100>.", "", "Set thresholds with:", "/volume <window> <multiple> <cooldown-minutes> <min-turnover-USDT> [min-baseline-samples]", "Example: /volume 60 3 60 25000 3", "/volume scope 60 all|watchlists", "Windows must start at 30 minutes, match an enabled scanner profile and be five-minute aligned.");
  const open = miniAppButton(miniAppUrl, "Edit all settings in SPATIUM", "/settings");
  if (open.length > 0) buttons.push(open);
  return { text: clampText(lines.join("\n")), buttons };
}

export function renderWatchlists(lists: readonly { readonly name: string; readonly instruments: readonly unknown[] }[], miniAppUrl: string | null): BotReply {
  const open = miniAppButton(miniAppUrl, "Edit watchlists", "/watchlists");
  const text = (lists.length === 0 ? "You have no watchlists yet." : "Your watchlists\n\n" + lists.map(l => "• " + l.name + " (" + l.instruments.length + " instruments)").join("\n"))
    + "\n\nManage here in Telegram:"
    + "\n/watchlist create <name>"
    + "\n/watchlist add <name>|<venue>|<productType>|<symbol>"
    + "\n/watchlist remove <name>|<venue>|<productType>|<symbol>"
    + "\n/watchlist rename <old name>|<new name>"
    + "\n/watchlist delete <name>"
    + "\nVenues: binance/bybit · products: spot/linear_perpetual";
  return { text: clampText(text), buttons: open.length === 0 ? [] : [open] };
}

/**
 * /plan. While payments are locked (no commercial release) the reply shows only the caller's access: no plans,
 * prices, trial or payment-support text (the owner's rule: payment UI appears only once payments are authorized).
 */
export function renderPlan(state: { readonly tier: string; readonly until: string | null; readonly trialState: string; readonly purchasable: readonly { readonly label: string; readonly priceStars: number }[]; readonly paymentsEnabled: boolean; readonly recurringNote: string | null; readonly couponsEnabled?: boolean }, miniAppUrl: string | null): BotReply {
  const lines = ["Your access: " + (state.tier === "pro" ? "SPATIUM Pro" : "Free") + (state.until !== null ? " until " + state.until.slice(0, 16).replace("T", " ") + " UTC" : "")];
  if (state.paymentsEnabled) {
    lines.push("Trial: " + state.trialState.replace("_", " "));
    if (state.purchasable.length > 0) lines.push("", "Available (Telegram Stars, one-time, no automatic renewal):", ...state.purchasable.map(p => "• " + p.label + " — " + p.priceStars.toLocaleString("en-US") + " ⭐"));
    if (state.recurringNote !== null) lines.push("", state.recurringNote);
    lines.push("", "Read /terms before buying. Payment help: /paysupport.");
  }
  if (state.couponsEnabled === true) lines.push("", "Have a coupon code? Send /redeem followed by the code.");
  const open = miniAppButton(miniAppUrl, state.paymentsEnabled ? "Manage plan" : "Open account", "/account");
  return { text: clampText(lines.join("\n")), buttons: open.length === 0 ? [] : [open] };
}

/** /redeem result. */
export function renderRedeem(r: { readonly ok: true; readonly proDays: number; readonly endsAt: string } | { readonly ok: false; readonly reason: string }, miniAppUrl: string | null): BotReply {
  if (r.ok) {
    const open = miniAppButton(miniAppUrl, "Open SPATIUM", "/account");
    return { text: "Coupon redeemed: SPATIUM Pro for " + r.proDays + " day" + (r.proDays === 1 ? "" : "s") + ", until " + r.endsAt.slice(0, 16).replace("T", " ") + " UTC.", buttons: open.length === 0 ? [] : [open] };
  }
  const messages: Record<string, string> = {
    usage: "Send /redeem followed by your code, for example: /redeem SPX-ABCD-EFGH",
    invalid_code: "That code is not valid. Check it and try again.",
    unknown_code: "That code is not valid. Check it and try again.",
    coupon_disabled: "That code is paused right now. Try again later.",
    coupon_not_started: "That code is not active yet.",
    coupon_expired: "That code has expired.",
    coupon_exhausted: "That code has been fully used.",
    already_redeemed: "You have already used this code.",
    coupons_disabled: "Coupon codes cannot be redeemed right now.",
    too_many_attempts: "Too many attempts. Try again in an hour."
  };
  return { text: messages[r.reason] ?? "That didn't work. Please try again later.", buttons: [] };
}

/** A coupon code sent to a user by an admin (admin website, "Send to a user"). */
export function renderCouponGift(g: { readonly code: string; readonly promotion: string; readonly proDays: number; readonly validUntilMs: number | null }, miniAppUrl: string | null): BotReply {
  const open = miniAppButton(miniAppUrl, "Redeem in SPATIUM", "/account");
  return { text: clampText([
    "You have received a SPATIUM code: " + g.promotion,
    "",
    "Code: " + g.code,
    "SPATIUM Pro for " + g.proDays + " day" + (g.proDays === 1 ? "" : "s") + " from the moment you redeem it." + (g.validUntilMs === null ? "" : " Redeem by " + new Date(g.validUntilMs).toISOString().slice(0, 16).replace("T", " ") + " UTC."),
    "",
    "Redeem with /redeem " + g.code + (open.length === 0 ? "." : " or in the Mini App (Account).")
  ].join("\n")), buttons: open.length === 0 ? [] : [open] };
}

export function renderStop(): BotReply {
  return { text: "All SPATIUM alerts are now off. You can turn them back on in /settings.", buttons: [] };
}

export function renderTerms(termsUrl: string | null, paymentsEnabled = false): BotReply {
  return { text: clampText([
    "SPATIUM terms (summary)",
    "",
    "• SPATIUM provides informational crypto market signals and shadow (simulated) analytics for Binance and Bybit spot and linear perpetual markets.",
    "• " + SHADOW_DISCLOSURE + ". Not financial advice. Past or simulated results do not guarantee future results.",
    "• SPATIUM never executes trades, never connects to your exchange account and never asks for keys, seed phrases or withdrawals.",
    ...(paymentsEnabled ? ["• Purchases are digital access in Telegram Stars. Each purchase is a one-time payment for a fixed period and does not renew automatically.",
      "• Refunds: contact /paysupport; refunds are made in Stars through Telegram where approved."] : []),
    termsUrl === null ? "" : "\nFull terms: " + termsUrl
  ].join("\n")), buttons: [] };
}

export function renderNoPayments(): BotReply {
  return { text: "SPATIUM does not sell anything at the moment, so there are no payments to help with.", buttons: [] };
}

export function renderSupport(contact: string | null): BotReply {
  return { text: "SPATIUM support\n\n" + (contact === null ? "Reply here with your question and an operator will respond." : "Contact: " + contact) + "\n\nSPATIUM staff will never ask for exchange keys, passwords or seed phrases.", buttons: [] };
}

export function renderPaySupport(contact: string | null): BotReply {
  return { text: "Payment support (Telegram Stars)\n\nFor a problem with a purchase, send the date and the order reference from your receipt." + (contact === null ? "" : "\nContact: " + contact) + "\n\nTelegram support cannot help with purchases made in this bot.", buttons: [] };
}
