import type { NotificationDef } from "./contract.js";
import type { Preferences } from "./validation.js";
import { clampText, miniAppButton, type BotReply } from "./bot.js";
import { NOT_ADVICE, SHADOW_DISCLOSURE, pct, type Rec } from "./views.js";
import type { SurgeExplanation } from "@vie-mavi/fundamentals";
import { CONTEXT_LABELS } from "./surge-feed.js";

/** Owner-controlled flag (B27): adds the fundamental-driver section to volume-surge alerts. Default off. */
export const DRIVER_EXPLANATION_FLAG = "alerts.driver_explanation.enabled";

/**
 * The fundamental-driver section of a volume-surge alert (B27). Never causal, never directional.
 * `explanation` null means nothing could be looked up (not provisioned, or the lookup failed): that is
 * reported as "not checked", never as "no news". Event context is mentioned only when the caller says
 * fundamentals may be shown; otherwise the section still tells the truth (no driver is established)
 * without describing events the reader is not entitled to see.
 */
export function driverExplanationLines(explanation: SurgeExplanation | null, fundamentalsVisible: boolean): string[] {
  // The leading phrase of each line is the shared vocabulary of the bot's /surges feed and the Mini App (CONTEXT_LABELS).
  const scope = "This alert reports unusual trading volume only; it does not say why the market moved.";
  if (explanation === null || explanation.status === "NOT_INVESTIGATED") {
    return [CONTEXT_LABELS.not_checked + " yet, so no fundamental driver is established.", scope];
  }
  if (explanation.status === "NO_DRIVER_ESTABLISHED") {
    return [CONTEXT_LABELS.no_driver_established + ": SPATIUM found no verified event published before this move"
      + (explanation.move.scope === "MARKET_WIDE" ? "; many markets moved together in this window." : "."), scope];
  }
  if (!fundamentalsVisible) return [CONTEXT_LABELS.no_driver_established + ". Related context may exist; see the Mini App when fundamentals are available.", scope];
  return [CONTEXT_LABELS.context_available + ": " + (explanation.status === "EVENT_CONTEXT_CONFIRMED"
    ? "a verified event was public before this move. It is not shown to have caused the move."
    : "a related event was known before this move, but the evidence does not establish it as the driver."), scope];
}

function withDriverSection(lines: string[], driver: readonly string[] | undefined): string[] {
  if (driver === undefined || driver.length === 0) return lines;
  // Insert before the closing not-advice line so the disclaimer stays last.
  const last = lines.length - 1;
  return [...lines.slice(0, last), ...driver, "", ...lines.slice(last)];
}

/**
 * Per-user alert rules: event → template, dedupe key, recipient eligibility
 * (checked at enqueue AND again at send, AC-NOT-03), retry back-off honouring
 * Telegram's retry_after (AC-NOT-04) and per-chat / global pacing.
 */
export const MAX_DELIVERY_ATTEMPTS = 8;
export const PER_CHAT_MIN_INTERVAL_MS = 1000;
export const GLOBAL_MAX_PER_SECOND = 25;

export type ProductEvent =
  | { readonly event: "signal.confirmed" | "signal.entry_filled" | "signal.stopped" | "signal.exited" | "signal.expired" | "signal.invalidated" | "signal.resolved"; readonly signal: Rec; readonly signalEventId: string }
  | { readonly event: "report.published"; readonly snapshot: Rec }
  | { readonly event: "access.granted" | "access.expiring" | "access.ended"; readonly grantId: string; readonly state: string; readonly endsAt: string | null; readonly tier: string }
  | { readonly event: "payment.received" | "payment.refunded"; readonly chargeId: string; readonly amountStars: number; readonly orderId: string; readonly description: string }
  /** Queued by the database scanner (vie_app.market_alerts): a volume surge, or an owner-only forward-shadow signal update. */
  | { readonly event: "market.volume_surge" | "signal.shadow_update"; readonly alertId: string; readonly alert: MarketAlert };

/** One row of vie_app.market_alerts as the fan-out reads it. */
export interface MarketAlert {
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  /** owner: only the owner (internal display rights); public: anyone eligible (third-party display rights). */
  readonly audience: "owner" | "public";
  readonly severity: string;
  readonly payload: Rec;
}

/** One venue-specific scanner event included in a single user-facing cross-exchange alert. */
export interface GroupedVolumeAlert {
  readonly alertId: string;
  readonly alert: MarketAlert;
}

/** User-scoped, already-delivered or queued surge context shown above a newer same-pair alert. */
export interface PreviousVolumeSurgeSummary {
  readonly windowMinutes: number;
  readonly ageMinutes: number;
  readonly venues: readonly { readonly venue: string; readonly multiple: number }[];
}

/**
 * Stable aggregation identity. This groups the same instrument, product class, completed interval and
 * UTC window across any venues; the venue's own measurements remain separate in the rendered message.
 */
export function volumeSurgeGroupKey(alert: MarketAlert): string {
  const symbol = alert.symbol.toUpperCase().replace(/[-_/:. ]/gu, "");
  return [symbol, alert.productType, String(alert.payload["windowMinutes"] ?? ""),
    String(alert.payload["windowStart"] ?? ""), String(alert.payload["windowEnd"] ?? "")].join("|");
}

/** Build the dedupe key from the contract pattern, e.g. "signal_id+event:issued+recipient". */
export function dedupeKey(def: NotificationDef, e: ProductEvent, recipientUserId: string): string {
  const parts = def.dedupeKey.split("+").map(p => {
    if (p === "recipient") return "u:" + recipientUserId;
    if (p.startsWith("event:")) return p;
    switch (p) {
      case "signal_id": return "sg:" + ("signal" in e ? String(e.signal["publicId"]) : "");
      case "signal_event_id": return "se:" + ("signalEventId" in e ? e.signalEventId : "");
      case "report_snapshot_id": return "rp:" + ("snapshot" in e ? String(e.snapshot["snapshotPublicId"]) : "");
      case "grant_id": case "subscription_id": return "gr:" + ("grantId" in e ? e.grantId : "");
      case "state": return "st:" + ("state" in e ? e.state : "");
      case "period_end": return "pe:" + ("endsAt" in e ? String(e.endsAt) : "");
      case "provider_charge_id": return "ch:" + ("chargeId" in e ? e.chargeId : "");
      case "alert_id": return "al:" + ("alertId" in e ? e.alertId : "");
      case "refund": return "refund";
      default: throw new Error("unknown dedupe key part " + p);
    }
  });
  return def.event + "|" + parts.join("|");
}

export interface RecipientFacts {
  readonly userId: string;
  readonly chatId: string | null;
  readonly consented: boolean;
  readonly botBlocked: boolean;
  readonly entitledToFeature: boolean;
  readonly preferences: Preferences;
  readonly watchlistKeys: ReadonlySet<string>;
  /** The SPATIUM owner (receives owner-audience market alerts). */
  readonly owner?: boolean;
}

export type Eligibility = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Whether a recipient may receive this event now. Service notices (access/payment) ignore alert preferences but still need a reachable chat. */
export function eligible(e: ProductEvent, r: RecipientFacts): Eligibility {
  if (r.chatId === null) return { ok: false, reason: "no_chat" };
  if (r.botBlocked) return { ok: false, reason: "bot_blocked" };
  const service = e.event.startsWith("access.") || e.event.startsWith("payment.");
  if (service) return { ok: true };
  if (!r.consented) return { ok: false, reason: "consent_missing" };
  if ("alert" in e) return eligibleForMarketAlert(e, r);
  if (!r.entitledToFeature) return { ok: false, reason: "not_entitled" };
  if (e.event === "report.published") return r.preferences.alerts.reports ? { ok: true } : { ok: false, reason: "opted_out" };
  if (!r.preferences.alerts.signalLifecycle) return { ok: false, reason: "opted_out" };
  if (r.preferences.alerts.watchlistOnly && "signal" in e) {
    const key = String(e.signal["venue"]) + ":" + String(e.signal["productType"]) + ":" + String(e.signal["symbol"]);
    if (!r.watchlistKeys.has(key)) return { ok: false, reason: "not_on_watchlist" };
  }
  return { ok: true };
}

/**
 * Market alerts from the scanner. Owner-audience alerts reach the owner only (the source's terms allow internal
 * display, not third-party distribution). Public alerts follow one rule for every user, owner included: every
 * instrument by default; with watchlist-only on, only the exact instrument (venue, market type, symbol) on one
 * of the user's watchlists. Non-owners also need the feature (tier and release flags).
 */
function eligibleForMarketAlert(e: Extract<ProductEvent, { alert: MarketAlert }>, r: RecipientFacts): Eligibility {
  const owner = r.owner === true;
  if (e.alert.audience === "owner" && !owner) return { ok: false, reason: "owner_only" };
  if (!owner && !r.entitledToFeature) return { ok: false, reason: "not_entitled" };
  const key = e.alert.venue + ":" + e.alert.productType + ":" + e.alert.symbol;
  if (e.event === "market.volume_surge") {
    if (!r.preferences.alerts.volumeSurges) return { ok: false, reason: "opted_out" };
    const windowMinutes = Number(e.alert.payload["windowMinutes"]);
    const target = r.preferences.alerts.volumeTargets.find(t => t.windowMinutes === windowMinutes);
    if (target === undefined || !target.enabled) return { ok: false, reason: "volume_window_disabled" };
    if ((r.preferences.alerts.watchlistOnly || target.scope === "watchlists") && !r.watchlistKeys.has(key)) return { ok: false, reason: "not_on_watchlist" };
    // A first volume surge is user-deliverable only after its order-book assessment qualifies the market.
    // Later restricted revisions are eligible for correction handling; ProductService verifies prior delivery.
    const rawLiquidity = e.alert.payload["liquidity"];
    if (rawLiquidity === null || typeof rawLiquidity !== "object" || Array.isArray(rawLiquidity)) {
      return { ok: false, reason: "liquidity_unavailable" };
    }
    const liquidity = rawLiquidity as Rec;
    if (liquidity["status"] !== "assessed") return { ok: false, reason: "liquidity_unverified" };
    const tradeabilityStatus = liquidity["tradeabilityStatus"];
    if (tradeabilityStatus !== "qualified" && tradeabilityStatus !== "restricted") {
      return { ok: false, reason: "liquidity_unverified" };
    }
    const revision = Number(liquidity["revision"] ?? 1);
    if (tradeabilityStatus === "restricted" && !(Number.isSafeInteger(revision) && revision > 1)) {
      return { ok: false, reason: "market_not_tradeable" };
    }
    const multiple = Number(e.alert.payload["multiple"]);
    const turnover = Number(e.alert.payload["turnover"]);
    const baselineSamples = Number(e.alert.payload["baselineSamples"]);
    if (!Number.isFinite(multiple) || multiple < target.minMultiple) return { ok: false, reason: "below_user_threshold" };
    if (!Number.isFinite(turnover) || turnover < target.minTurnoverUsdt) return { ok: false, reason: "below_user_turnover_floor" };
    if (!Number.isFinite(baselineSamples) || baselineSamples < target.minBaselineSamples) return { ok: false, reason: "below_user_baseline_samples" };
    return { ok: true };
  }
  if (!r.preferences.alerts.signalLifecycle) return { ok: false, reason: "opted_out" };
  if (r.preferences.alerts.watchlistOnly && !r.watchlistKeys.has(key)) return { ok: false, reason: "not_on_watchlist" };
  return { ok: true };
}

/** Earliest send time honouring quiet hours (UTC). Critical alerts are never held. */
export function notBefore(def: NotificationDef, prefs: Preferences, nowMs: number): number {
  const q = prefs.alerts.quietHoursUtc;
  if (q === null || def.priority === "critical") return nowMs;
  const d = new Date(nowMs);
  const h = d.getUTCHours();
  const inQuiet = q.start < q.end ? h >= q.start && h < q.end : h >= q.start || h < q.end;
  if (!inQuiet) return nowMs;
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), q.end, 0, 0, 0);
  return end > nowMs ? end : end + 86_400_000;
}

/** Back-off after a failed attempt: Telegram's retry_after wins; otherwise exponential with a cap. Null = dead letter. */
export function retryDelayMs(attempt: number, retryAfterSeconds: number | null, permanent: boolean): number | null {
  if (permanent || attempt >= MAX_DELIVERY_ATTEMPTS) return null;
  if (retryAfterSeconds !== null && retryAfterSeconds > 0) return retryAfterSeconds * 1000 + 250;
  return Math.min(30 * 60_000, 2000 * 2 ** Math.max(0, attempt - 1));
}

/** Pace sends: at most one message per chat per second and GLOBAL_MAX_PER_SECOND overall. */
export class SendPacer {
  private readonly lastPerChat = new Map<string, number>();
  private window: { start: number; count: number } = { start: 0, count: 0 };

  public delayFor(chatId: string, nowMs: number): number {
    const last = this.lastPerChat.get(chatId);
    const chatWait = last === undefined ? 0 : Math.max(0, last + PER_CHAT_MIN_INTERVAL_MS - nowMs);
    const globalWait = nowMs - this.window.start >= 1000 ? 0 : this.window.count >= GLOBAL_MAX_PER_SECOND ? this.window.start + 1000 - nowMs : 0;
    return Math.max(chatWait, globalWait);
  }

  public record(chatId: string, nowMs: number): void {
    this.lastPerChat.set(chatId, nowMs);
    if (nowMs - this.window.start >= 1000) this.window = { start: nowMs, count: 0 };
    this.window.count++;
    if (this.lastPerChat.size > 50_000) for (const [k, t] of this.lastPerChat) if (nowMs - t > 10_000) this.lastPerChat.delete(k);
  }
}

const VENUE_NAMES: Readonly<Record<string, string>> = { binance: "Binance", bybit: "Bybit" };
const marketName = (a: MarketAlert): string => a.symbol + " · " + (VENUE_NAMES[a.venue] ?? a.venue) + " " + (a.productType === "linear_perpetual" ? "perpetual" : a.productType);

/** 48,312,004 → "48.31M"; amounts are USDT quote turnover. */
export function compactAmount(v: unknown): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return "n/a";
  const abs = Math.abs(n);
  const [div, suffix] = abs >= 1e9 ? [1e9, "B"] : abs >= 1e6 ? [1e6, "M"] : abs >= 1e3 ? [1e3, "K"] : [1, ""];
  return (n / div).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: suffix === "" ? 0 : 2 }) + suffix;
}

const utc = (v: unknown): string => {
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString().slice(11, 16) : "??:??";
};
const utcDate = (v: unknown): string => {
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : "";
};
const signed = (v: unknown): string => {
  const n = Number(v);
  return Number.isFinite(n) ? (n > 0 ? "+" : "") + n.toFixed(2) + "%" : "n/a";
};
const multiple = (v: unknown): string => {
  const n = Number(v);
  if (!Number.isFinite(n)) return "n/a";
  const oneDecimal = Math.round(n * 10) / 10;
  // Do not round a just-over-15x critical multiple down to a displayed 15.0x high boundary.
  return (n > 15 && oneDecimal <= 15 ? n.toFixed(2) : n.toFixed(1)) + "×";
};

function liquidityAndBaselineLines(payload: Rec): string[] {
  const lines: string[] = [];
  const rawAnomalies = payload["anomalyFlags"];
  const anomalyFlags = Array.isArray(rawAnomalies) ? rawAnomalies.map(String) : [];
  if (anomalyFlags.length > 0) lines.push("Baseline / data-quality flags: " + anomalyFlags.join(", "));

  const raw = payload["liquidity"];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return lines;
  const liq = raw as Rec;
  const status = String(liq["status"] ?? "unverified");
  if (status !== "assessed") {
    const flags = Array.isArray(liq["flags"]) ? liq["flags"].map(String) : ["book not verified"];
    lines.push("Liquidity: UNVERIFIED — " + flags.join(", ") + ". No tradeability tier assigned.");
    return lines;
  }

  const revision = Number(liq["revision"] ?? 1);
  if (Number.isFinite(revision) && revision > 1) {
    lines.push("Liquidity update: a fresh order-book snapshot changed the assessment.");
  }
  const tier = String(liq["tier"] ?? "C");
  const baselineRestricted = liq["tradeabilityStatus"] === "restricted" && tier !== "C";
  const tradeabilityLabel = liq["tradeabilityStatus"] === "qualified"
    ? (tier === "A" ? "Highly tradeable" : "Tradeable")
    : baselineRestricted ? "Restricted by baseline quality" : "Restricted — low liquidity";
  lines.push("Liquidity: Tier " + tier + " · " + tradeabilityLabel);
  if (liq["spreadPct"] !== null && liq["spreadPct"] !== undefined) {
    lines.push("Book (±1% mid): Bid " + compactAmount(liq["bidDepth1PctUsdt"]) + " USDT · Ask " +
      compactAmount(liq["askDepth1PctUsdt"]) + " USDT · Spread " + Number(liq["spreadPct"]).toFixed(3) + "%");
  }

  const rawSlippage = liq["slippage"];
  if (rawSlippage !== null && typeof rawSlippage === "object" && !Array.isArray(rawSlippage)) {
    const slippage = rawSlippage as Rec;
    const sizes = [500, 1000, 5000, 10000];
    const formatSide = (entry: unknown): string => {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return "n/a";
      const metric = entry as Rec;
      if (metric["status"] !== "filled") return "insufficient depth";
      const n = Number(metric["slippagePctVsMid"]);
      return Number.isFinite(n) ? n.toFixed(3) + "%" : "n/a";
    };
    const parts = sizes.map(size => {
      const buy = slippage["buy_" + size];
      const sell = slippage["sell_" + size];
      if (buy === undefined && sell === undefined) return null;
      return "$" + size.toLocaleString("en-US") + ": " + formatSide(buy) + " / " + formatSide(sell);
    }).filter((part): part is string => part !== null);
    if (parts.length > 0) lines.push("Estimated slippage vs mid (buy / sell): " + parts.join(" · "));
  }

  const liquidityFlags = Array.isArray(liq["flags"]) ? liq["flags"].map(String) : [];
  if (liquidityFlags.length > 0) lines.push("Liquidity flags: " + liquidityFlags.join(", "));
  return lines;
}


/** Every surge notification names its own window and the exact historical comparison used. */
const surgeSeverityRank = (severity: string): number => severity === "critical" ? 3 : severity === "high" ? 2 : 1;
const surgeSeverityLabel = (severity: string): string =>
  severity === "critical" ? "CRITICAL" : severity === "high" ? "HIGH" : "SURGE";

const shortWindowLabel = (minutes: number): string =>
  minutes === 1440 ? "1d" : minutes === 60 ? "1h" : minutes === 240 ? "4h" : minutes % 60 === 0 ? (minutes / 60) + "h" : minutes + "m";

const agoLabel = (ageMinutes: number): string => {
  const minutes = Math.max(0, Math.floor(ageMinutes));
  if (minutes < 1) return "just now";
  if (minutes < 60) return minutes + (minutes === 1 ? " minute ago" : " minutes ago");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + (hours === 1 ? " hour ago" : " hours ago");
  const days = Math.floor(hours / 24);
  return days + (days === 1 ? " day ago" : " days ago");
};

function priorVolumeSurgeLines(
  symbol: string,
  previous: readonly PreviousVolumeSurgeSummary[],
  contextWindowMinutes: number
): string[] {
  if (previous.length === 0) return [];
  const duration = contextWindowMinutes >= 1440 ? "24 hours"
    : contextWindowMinutes >= 60 && contextWindowMinutes % 60 === 0 ? (contextWindowMinutes / 60) + " hours"
      : contextWindowMinutes + " minutes";
  return [
    "Earlier activity for " + symbol + " (last " + duration + "):",
    ...previous.map(item => "• " + shortWindowLabel(item.windowMinutes) + ": " +
      item.venues.map(venue => (VENUE_NAMES[venue.venue] ?? venue.venue) + " " + multiple(venue.multiple)).join(", ") +
      " (" + agoLabel(item.ageMinutes) + ")"),
    "",
    "New alert:"
  ];
}

/** Render one alert containing all eligible venue observations for the same closed market window. */
export function renderVolumeSurgeGroup(
  entries: readonly GroupedVolumeAlert[],
  miniAppUrl: string | null,
  previous: readonly PreviousVolumeSurgeSummary[] = [],
  contextWindowMinutes = 240,
  driver?: readonly string[]
): BotReply {
  if (entries.length === 0) return { text: "No eligible venue observations.", buttons: [] };
  if (entries.length === 1) return renderVolumeSurge(entries[0]!.alert, miniAppUrl, previous, contextWindowMinutes, driver);

  const first = entries[0]!.alert;
  const p = first.payload;
  const minutes = Number(p["windowMinutes"] ?? 30);
  const window = minutes === 1440 ? "1 day" : minutes === 60 ? "1 hour" : minutes % 60 === 0 ? minutes / 60 + " hours" : minutes + " minutes";
  const venues = [...new Set(entries.map(entry => entry.alert.venue))];
  const groupSeverity = entries.reduce((highest, entry) =>
    surgeSeverityRank(entry.alert.severity) > surgeSeverityRank(highest) ? entry.alert.severity : highest, "alert");
  const title = groupSeverity === "critical" ? "🚨 Synchronized CRITICAL volume alert"
    : groupSeverity === "high" ? "🔴 Synchronized HIGH volume alert" : "🟠 Synchronized volume surge";
  const lines = [
    ...priorVolumeSurgeLines(first.symbol, previous, contextWindowMinutes),
    title + ": " + first.symbol,
    "Detected on " + venues.length + " exchanges · " + (first.productType === "linear_perpetual" ? "linear perpetual" : first.productType)
      + " · " + window + " window",
    "Completed window: " + utc(p["windowStart"]) + "–" + utc(p["windowEnd"]) + " UTC · " + utcDate(p["windowEnd"]),
    ""
  ];
  for (const entry of [...entries].sort((a,b) => a.alert.venue.localeCompare(b.alert.venue))) {
    const a = entry.alert, data = a.payload;
    const venue = VENUE_NAMES[a.venue] ?? a.venue;
    lines.push(
      venue + " · " + surgeSeverityLabel(a.severity) + " · " + multiple(data["multiple"]) + " of its own baseline",
      "Turnover: " + compactAmount(data["turnover"]) + " USDT · baseline: " + compactAmount(data["baseline"]) + " USDT"
        + " · samples: " + String(data["baselineSamples"] ?? "n/a")
        + (data["priceChangePct"] === undefined ? "" : " · price move: " + signed(data["priceChangePct"])),
      "Comparison: " + String(data["baselineMode"] ?? "venue-specific baseline")
        + (data["baselineLookbackDays"] === undefined ? "" : " over " + String(data["baselineLookbackDays"]) + " days"),
      ...liquidityAndBaselineLines(data),
      ""
    );
  }
  lines.push(
    "Each exchange is measured against its own history. Turnover and baseline values are not pooled or compared across venues.",
    "Market-data alert only: not a trading signal and not financial advice."
  );
  const open = miniAppButton(miniAppUrl, "Open in SPATIUM", "/");
  return { text: clampText(withDriverSection(lines, driver).join("\n")), buttons: open.length === 0 ? [] : [open] };
}

export function renderVolumeSurge(
  a: MarketAlert,
  miniAppUrl: string | null,
  previous: readonly PreviousVolumeSurgeSummary[] = [],
  contextWindowMinutes = 240,
  driver?: readonly string[]
): BotReply {
  const p = a.payload;
  const minutes = Number(p["windowMinutes"] ?? 60);
  const window = minutes === 1440 ? "1 day" : minutes === 60 ? "1 hour" : minutes < 60 ? minutes + " minutes" : minutes / 60 + " hours";
  const mode = String(p["baselineMode"] ?? "same_slot_daily");
  const lookbackMinutes = Number(p["baselineLookbackMinutes"] ?? 0);
  const lookbackDays = Number(p["baselineLookbackDays"] ?? p["baselineDays"] ?? 7);
  const samples = Number(p["baselineSamples"] ?? 0);
  const baselineDescription = mode === "rolling_5m"
    ? "rolling average of " + samples + " closed 5-minute bars over the previous " + (lookbackMinutes / 60) + " hours"
    : mode === "same_slot_daily"
      ? "same UTC window over the previous " + lookbackDays + " days (" + samples + " complete samples)"
      : "average of the previous " + lookbackDays + " completed daily candles (" + samples + " samples)";
  const source = String(p["sourceTimeframe"] ?? "5m") === "1d" ? "closed daily candles" : "closed 5-minute candles";
  const lines = [
    ...priorVolumeSurgeLines(a.symbol, previous, contextWindowMinutes),
    (a.severity === "critical" ? "🚨 CRITICAL volume alert" : a.severity === "high" ? "🔴 HIGH volume alert" : "🟠 Volume surge") + ": " + marketName(a),
    a.symbol + " volume " + multiple(p["multiple"]) + " normal in " + (minutes === 60 ? "the last hour" : "the last " + window),
    "",
    "Turnover: " + compactAmount(p["turnover"]) + " USDT (" + utc(p["windowStart"]) + "–" + utc(p["windowEnd"]) + " UTC, " + utcDate(p["windowEnd"]) + ")",
    "Baseline: " + compactAmount(p["baseline"]) + " USDT · " + baselineDescription,
    ...liquidityAndBaselineLines(p),
    "Price move: " + signed(p["priceChangePct"]) + " (" + String(p["priceOpen"]) + " → " + String(p["priceClose"]) + ")",
    "Detected: " + utc(p["detectedAt"]) + " UTC · " + source + " from " + (VENUE_NAMES[a.venue] ?? a.venue) + "'s public market data",
    "",
    "Market-data alert only: not a trading signal and not financial advice."
  ];
  const open = miniAppButton(miniAppUrl, "Open in SPATIUM", "/");
  return { text: clampText(withDriverSection(lines, driver).join("\n")), buttons: open.length === 0 ? [] : [open] };
}

/** Forward-shadow (S05) lifecycle update. Hypothetical: nothing is executed. Owner-only unless the source permits third-party display. */
export function renderShadowSignalUpdate(a: MarketAlert, miniAppUrl: string | null): BotReply {
  const p = a.payload;
  const what = String(p["eventType"] ?? "update").replaceAll("_", " ");
  const lines = [
    "SHADOW / SIMULATED · " + String(p["strategyId"] ?? "strategy") + " " + what + ": " + marketName(a) + " · " + String(p["timeframe"] ?? ""),
    "Direction: " + String(p["direction"] ?? "n/a") + (p["toState"] === null || p["toState"] === undefined ? "" : " · state: " + String(p["fromState"] ?? "new") + " → " + String(p["toState"])),
    "Entry reference: " + String(p["entryPrice"] ?? "n/a") + " (" + String(p["entryType"] ?? "next candle open").replaceAll("_", " ") + ") · stop: " + String(p["stopPrice"] ?? "n/a"),
    "Targets: " + (Array.isArray(p["targets"]) && (p["targets"] as unknown[]).length > 0 ? (p["targets"] as unknown[]).join(", ") : "none (exit by rule)"),
    "Event time: " + String(p["eventTime"] ?? "").slice(0, 16).replace("T", " ") + " UTC",
    "",
    (a.audience === "owner" ? "Owner-only research output" : "Research output") + " from closed daily candles; no order is placed. " + NOT_ADVICE
  ];
  const open = miniAppButton(miniAppUrl, "Open in SPATIUM", "/");
  return { text: clampText(lines.join("\n")), buttons: open.length === 0 ? [] : [open] };
}

const sym = (r: Rec): string => String(r["symbol"]) + " " + String(r["productType"]).replace("linear_perpetual", "perp") + " · " + String(r["venue"]) + " · " + String(r["timeframe"]);

/** Render one notification. Signal alerts always carry the shadow label and the not-advice line. */
export function renderNotification(def: NotificationDef, e: ProductEvent, miniAppUrl: string | null): BotReply {
  if ("alert" in e) return e.event === "market.volume_surge" ? renderVolumeSurge(e.alert, miniAppUrl) : renderShadowSignalUpdate(e.alert, miniAppUrl);
  const lines: string[] = [];
  let route = "/";
  if ("signal" in e) {
    const r = e.signal;
    route = "/signals/" + String(r["publicId"]);
    const head: Record<string, string> = {
      qualified_signal: "New SPATIUM signal", triggered_signal: "Simulated entry filled", stop_exit: "Stop hit (simulated)", rule_exit: "Rule exit (simulated)",
      signal_expired: "Signal expired without entry", signal_invalidated: "Signal invalidated", final_outcome: "Signal resolved", stop_adjusted: "Stop adjusted", partial_exit: "Partial exit (simulated)"
    };
    lines.push((head[def.template] ?? "Signal update") + ": " + sym(r));
    lines.push("Direction: " + String(r["direction"]) + " · status: " + String(r["lifecycleState"]));
    if (r["entryReferencePrice"] !== null && r["entryReferencePrice"] !== undefined) lines.push("Entry reference: " + String(r["entryReferencePrice"]) + " · stop: " + String(r["initialStopPrice"] ?? "n/a"));
    if (def.template === "final_outcome" || def.template === "stop_exit" || def.template === "rule_exit") {
      const net = pct(r["netReturn"]), gross = pct(r["grossReturn"]);
      lines.push("Hypothetical outcome: " + String(r["outcome"]) + " · gross " + (gross ?? "n/a") + "% · net " + (net ?? "n/a") + "%");
    }
    lines.push("", SHADOW_DISCLOSURE, NOT_ADVICE);
  } else if ("snapshot" in e) {
    route = "/reports";
    lines.push("New " + String(e.snapshot["periodKind"]).replace("iso_week", "weekly") + " report: " + String(e.snapshot["periodLabel"]) + (e.snapshot["partial"] === true ? " (partial)" : ""), "", SHADOW_DISCLOSURE);
  } else if ("grantId" in e) {
    route = "/account";
    if (e.event === "access.granted") lines.push("SPATIUM " + (e.tier === "pro" ? "Pro" : e.tier) + " access is active" + (e.endsAt !== null ? " until " + e.endsAt.slice(0, 16).replace("T", " ") + " UTC." : "."));
    else if (e.event === "access.expiring") lines.push("Your SPATIUM Pro access ends on " + String(e.endsAt).slice(0, 16).replace("T", " ") + " UTC. It does not renew automatically; see /plan.");
    else lines.push("Your SPATIUM Pro access has ended (" + e.state + "). See /plan.");
  } else {
    route = "/account";
    lines.push(e.event === "payment.received" ? "Payment received: " + e.amountStars.toLocaleString("en-US") + " ⭐ for " + e.description + "." : "Refund issued: " + e.amountStars.toLocaleString("en-US") + " ⭐.",
      "Order reference: " + e.orderId, "Questions: /paysupport");
  }
  const open = miniAppButton(miniAppUrl, "Open in SPATIUM", route);
  return { text: clampText(lines.join("\n")), buttons: open.length === 0 ? [] : [open] };
}

/** Map a change in a published signal's lifecycle state to the alert event (null when nothing user-visible changed). */
export function signalTransitionEvent(previous: string | null, current: string): ProductEvent["event"] | null {
  if (previous === current) return null;
  if (previous === null) return current === "qualified" ? "signal.confirmed" : current === "active" ? "signal.entry_filled" : null;
  switch (current) {
    case "active": return "signal.entry_filled";
    case "stopped": return "signal.stopped";
    case "exited": return "signal.exited";
    case "expired": return "signal.expired";
    case "invalidated": case "cancelled": return "signal.invalidated";
    default: return null;
  }
}
