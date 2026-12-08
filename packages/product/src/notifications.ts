import type { NotificationDef } from "./contract.js";
import type { Preferences } from "./validation.js";
import { clampText, miniAppButton, type BotReply } from "./bot.js";
import { NOT_ADVICE, SHADOW_DISCLOSURE, pct, type Rec } from "./views.js";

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
  | { readonly event: "payment.received" | "payment.refunded"; readonly chargeId: string; readonly amountStars: number; readonly orderId: string; readonly description: string };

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
}

export type Eligibility = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Whether a recipient may receive this event now. Service notices (access/payment) ignore alert preferences but still need a reachable chat. */
export function eligible(e: ProductEvent, r: RecipientFacts): Eligibility {
  if (r.chatId === null) return { ok: false, reason: "no_chat" };
  if (r.botBlocked) return { ok: false, reason: "bot_blocked" };
  const service = e.event.startsWith("access.") || e.event.startsWith("payment.");
  if (service) return { ok: true };
  if (!r.consented) return { ok: false, reason: "consent_missing" };
  if (!r.entitledToFeature) return { ok: false, reason: "not_entitled" };
  if (e.event === "report.published") return r.preferences.alerts.reports ? { ok: true } : { ok: false, reason: "opted_out" };
  if (!r.preferences.alerts.signalLifecycle) return { ok: false, reason: "opted_out" };
  if (r.preferences.alerts.watchlistOnly && "signal" in e) {
    const key = String(e.signal["venue"]) + ":" + String(e.signal["productType"]) + ":" + String(e.signal["symbol"]);
    if (!r.watchlistKeys.has(key)) return { ok: false, reason: "not_on_watchlist" };
  }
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

const sym = (r: Rec): string => String(r["symbol"]) + " " + String(r["productType"]).replace("linear_perpetual", "perp") + " · " + String(r["venue"]) + " · " + String(r["timeframe"]);

/** Render one notification. Signal alerts always carry the shadow label and the not-advice line. */
export function renderNotification(def: NotificationDef, e: ProductEvent, miniAppUrl: string | null): BotReply {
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
