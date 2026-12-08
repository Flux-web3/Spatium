import type { BotAnswers, BotReply, PaymentOrder, PaymentProvider, PreCheckoutDecision } from "@vie-mavi/product";
import { starsInvoiceLinkParams } from "@vie-mavi/product";

/**
 * Minimal Telegram Bot API client (https://core.telegram.org/bots/api).
 * The token only appears in the request URL; every error message passes
 * through redact() so it can never reach a log. Telegram's test environment
 * is addressed with the documented /bot<token>/test/<method> path.
 */
export type SendResult =
  | { readonly ok: true; readonly messageId: number | null }
  | { readonly ok: false; readonly permanent: boolean; readonly retryAfterSeconds: number | null; readonly blocked: boolean; readonly description: string };

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface BotIdentity { readonly id: number | null; readonly isBot: boolean; readonly username: string | null; readonly firstName: string | null; readonly canJoinGroups: boolean; readonly hasMainWebApp: boolean }
export interface WebhookState { readonly url: string; readonly pendingUpdateCount: number; readonly lastErrorAt: string | null; readonly lastErrorMessage: string | null; readonly maxConnections: number | null; readonly allowedUpdates: readonly string[] | null }

export class BotApi implements BotAnswers {
  private readonly base: string;

  public constructor(private readonly token: string, testEnvironment: boolean, private readonly fetchImpl: Fetch = fetch as unknown as Fetch, private readonly timeoutMs = 8000) {
    this.base = "https://api.telegram.org/bot" + token + (testEnvironment ? "/test/" : "/");
  }

  public redact(text: string): string {
    return text.split(this.token).join("<redacted>").replace(/\d{5,15}:[A-Za-z0-9_-]{30,64}/gu, "<redacted>");
  }

  public async call(method: string, params: Record<string, unknown>): Promise<{ readonly ok: boolean; readonly status: number; readonly result: unknown; readonly description: string; readonly retryAfter: number | null }> {
    try {
      const res = await this.fetchImpl(this.base + method, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params), signal: AbortSignal.timeout(this.timeoutMs) });
      const body = (await res.json()) as { ok?: boolean; result?: unknown; description?: string; parameters?: { retry_after?: number } };
      return { ok: body.ok === true, status: res.status, result: body.result, description: this.redact(String(body.description ?? "")).slice(0, 300),
        retryAfter: typeof body.parameters?.retry_after === "number" ? body.parameters.retry_after : null };
    } catch (e) {
      return { ok: false, status: 0, result: null, description: this.redact(e instanceof Error ? e.message : String(e)).slice(0, 300), retryAfter: null };
    }
  }

  public static markup(r: BotReply): Record<string, unknown> | undefined {
    if (r.buttons.length === 0) return undefined;
    return { inline_keyboard: r.buttons.map(row => row.map(b => b.webAppUrl !== undefined ? { text: b.text, web_app: { url: b.webAppUrl } }
      : b.callbackData !== undefined ? { text: b.text, callback_data: b.callbackData } : { text: b.text, url: b.url })) };
  }

  /** Plain text only (no parse_mode), link previews off. */
  public async sendMessage(chatId: string, r: BotReply): Promise<SendResult> {
    const markup = BotApi.markup(r);
    const res = await this.call("sendMessage", { chat_id: chatId, text: r.text, link_preview_options: { is_disabled: true }, ...(markup === undefined ? {} : { reply_markup: markup }) });
    if (res.ok) {
      const id = (res.result as { message_id?: number } | null)?.message_id;
      return { ok: true, messageId: typeof id === "number" ? id : null };
    }
    const blocked = res.status === 403;
    const permanent = blocked || (res.status === 400 && !/too many requests/iu.test(res.description));
    return { ok: false, permanent, retryAfterSeconds: res.status === 429 ? (res.retryAfter ?? 5) : null, blocked, description: res.status + " " + res.description };
  }

  /** Read-only identity check. Returns only non-secret bot fields. */
  public async getMe(): Promise<{ readonly ok: true; readonly bot: BotIdentity } | { readonly ok: false; readonly description: string }> {
    const r = await this.call("getMe", {});
    const b = r.result as Record<string, unknown> | null;
    if (!r.ok || b === null || typeof b !== "object") return { ok: false, description: r.status + " " + r.description };
    return { ok: true, bot: { id: typeof b["id"] === "number" ? b["id"] : null, isBot: b["is_bot"] === true, username: typeof b["username"] === "string" ? b["username"] : null,
      firstName: typeof b["first_name"] === "string" ? b["first_name"] : null, canJoinGroups: b["can_join_groups"] === true, hasMainWebApp: b["has_main_web_app"] === true } };
  }

  /** Read-only webhook state. The URL never contains the secret (the secret travels in a header). */
  public async getWebhookInfo(): Promise<{ readonly ok: true; readonly webhook: WebhookState } | { readonly ok: false; readonly description: string }> {
    const r = await this.call("getWebhookInfo", {});
    const w = r.result as Record<string, unknown> | null;
    if (!r.ok || w === null || typeof w !== "object") return { ok: false, description: r.status + " " + r.description };
    const iso = (v: unknown): string | null => (typeof v === "number" && v > 0 ? new Date(v * 1000).toISOString() : null);
    return { ok: true, webhook: { url: typeof w["url"] === "string" ? this.redact(w["url"]) : "", pendingUpdateCount: typeof w["pending_update_count"] === "number" ? w["pending_update_count"] : 0,
      lastErrorAt: iso(w["last_error_date"]), lastErrorMessage: typeof w["last_error_message"] === "string" ? this.redact(w["last_error_message"]).slice(0, 300) : null,
      maxConnections: typeof w["max_connections"] === "number" ? w["max_connections"] : null,
      allowedUpdates: Array.isArray(w["allowed_updates"]) ? (w["allowed_updates"] as unknown[]).filter((x): x is string => typeof x === "string") : null } };
  }

  /** Register the webhook. Pending updates are kept unless dropPendingUpdates is explicitly true. */
  public async setWebhook(o: { readonly url: string; readonly secretToken: string; readonly allowedUpdates: readonly string[]; readonly dropPendingUpdates: boolean; readonly maxConnections: number }): Promise<{ readonly ok: boolean; readonly description: string }> {
    const r = await this.call("setWebhook", { url: o.url, secret_token: o.secretToken, allowed_updates: o.allowedUpdates, drop_pending_updates: o.dropPendingUpdates, max_connections: o.maxConnections });
    return { ok: r.ok && r.result === true, description: this.redact(o.secretToken.length > 0 ? r.description.split(o.secretToken).join("<redacted>") : r.description) };
  }

  public async deleteWebhook(dropPendingUpdates: boolean): Promise<{ readonly ok: boolean; readonly description: string }> {
    const r = await this.call("deleteWebhook", { drop_pending_updates: dropPendingUpdates });
    return { ok: r.ok && r.result === true, description: r.description };
  }

  public async answerCallbackQuery(callbackId: string, text: string | null): Promise<void> {
    await this.call("answerCallbackQuery", { callback_query_id: callbackId, ...(text === null ? {} : { text }) });
  }
}

/** Telegram Stars provider (XTR, empty provider token, one price, never a subscription period in this build). */
export class TelegramStarsProvider implements PaymentProvider {
  public readonly id = "telegram_stars" as const;

  public constructor(private readonly api: BotApi) {}

  public async createInvoiceLink(order: PaymentOrder): Promise<string> {
    const r = await this.api.call("createInvoiceLink", { ...starsInvoiceLinkParams(order), provider_token: "" });
    if (!r.ok || typeof r.result !== "string") throw new Error("createInvoiceLink failed: " + r.description);
    return r.result;
  }

  public async answerPreCheckout(queryId: string, decision: PreCheckoutDecision): Promise<void> {
    const r = await this.api.call("answerPreCheckoutQuery", decision.ok ? { pre_checkout_query_id: queryId, ok: true } : { pre_checkout_query_id: queryId, ok: false, error_message: decision.message });
    if (!r.ok) throw new Error("answerPreCheckoutQuery failed: " + r.description);
  }

  public async refund(telegramUserId: string, chargeId: string): Promise<void> {
    const r = await this.api.call("refundStarPayment", { user_id: Number(telegramUserId), telegram_payment_charge_id: chargeId });
    if (!r.ok) throw new Error("refundStarPayment failed: " + r.description);
  }
}
