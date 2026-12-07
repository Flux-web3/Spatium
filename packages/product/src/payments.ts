import { randomBytes } from "node:crypto";
import type { InvoiceQuote } from "./commercial.js";

/**
 * Payment orders and Telegram Stars mechanics (https://core.telegram.org/bots/payments-stars,
 * Bot API 10.5): digital goods sold inside Telegram are priced in XTR; an invoice carries
 * exactly one LabeledPrice; pre_checkout_query must be answered within 10 s; goods are
 * delivered only after a `successful_payment` update; `telegram_payment_charge_id` is stored
 * for refunds (refundStarPayment). Recurring subscriptions (createInvoiceLink with
 * subscription_period = 2592000) are disabled in this build (RECURRING_SUBSCRIPTIONS_ENABLED).
 *
 * No crypto checkout or any other provider is offered inside Telegram.
 */
export const STARS_CURRENCY = "XTR";
export const ORDER_TTL_SECONDS = 1800;
export const PRE_CHECKOUT_DEADLINE_SECONDS = 10;
export const ORDER_ID_PATTERN = /^ord_[0-9a-f]{32}$/u;

export type OrderState = "created" | "pending_payment" | "paid" | "expired" | "declined" | "refunded" | "flagged";

export interface PaymentOrder {
  readonly orderId: string;
  readonly userId: string;
  readonly telegramUserId: string;
  readonly kind: InvoiceQuote["kind"];
  readonly planId: string;
  readonly route: string | null;
  readonly amountStars: number;
  readonly currency: "XTR";
  readonly recurring: boolean;
  readonly state: OrderState;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly provider: "telegram_stars" | "fake_provider";
}

export function newOrderId(): string {
  return "ord_" + randomBytes(16).toString("hex");
}

export function orderFromQuote(q: InvoiceQuote, o: { readonly userId: string; readonly telegramUserId: string; readonly nowMs: number; readonly provider: PaymentOrder["provider"]; readonly orderId?: string }): PaymentOrder {
  if (q.recurring) throw new Error("recurring subscriptions are disabled in this build");
  if (!Number.isSafeInteger(q.amountStars) || q.amountStars <= 0) throw new Error("invoice amount must be a positive integer of Stars");
  return { orderId: o.orderId ?? newOrderId(), userId: o.userId, telegramUserId: o.telegramUserId, kind: q.kind, planId: q.planId, route: q.route, amountStars: q.amountStars,
    currency: "XTR", recurring: false, state: "pending_payment", createdAtMs: o.nowMs, expiresAtMs: o.nowMs + ORDER_TTL_SECONDS * 1000, provider: o.provider };
}

const PLAN_TITLES: Readonly<Record<string, string>> = { monthly: "SPATIUM Pro — 30 days", quarterly: "SPATIUM Pro — 3 months", annual: "SPATIUM Pro — 12 months" };
const PLAN_DESCRIPTIONS: Readonly<Record<string, string>> = {
  monthly: "30 days of SPATIUM Pro: real-time crypto signals, alerts and analytics. One-time purchase; does not renew. Informational only, not financial advice.",
  quarterly: "3 months of SPATIUM Pro: real-time crypto signals, alerts and analytics. One-time purchase; does not renew. Informational only, not financial advice.",
  annual: "12 months of SPATIUM Pro: real-time crypto signals, alerts and analytics. One-time purchase; does not renew. Informational only, not financial advice."
};
const FIRST_MONTH_DESCRIPTION = "First 30 days of SPATIUM Pro at the introductory price. One-time purchase; does not renew. Continuing needs a second purchase. Not financial advice.";

/** Parameters for Bot API createInvoiceLink (one-time XTR invoice; one price, no subscription period). Title 1-32 and description 1-255 characters. */
export function starsInvoiceLinkParams(order: PaymentOrder): Record<string, unknown> {
  if (order.recurring) throw new Error("recurring subscriptions are disabled in this build");
  const title = order.kind === "first_month_offer" ? "SPATIUM Pro — first 30 days" : PLAN_TITLES[order.planId] ?? "SPATIUM Pro";
  const description = order.kind === "first_month_offer" ? FIRST_MONTH_DESCRIPTION : PLAN_DESCRIPTIONS[order.planId] ?? "SPATIUM Pro access. One-time purchase; does not renew.";
  return { title: title.slice(0, 32), description: description.slice(0, 255), payload: order.orderId, currency: STARS_CURRENCY, prices: [{ label: title.slice(0, 32), amount: order.amountStars }] };
}

export interface PreCheckoutQuery { readonly id: string; readonly fromTelegramUserId: string; readonly currency: string; readonly totalAmount: number; readonly invoicePayload: string }

export type PreCheckoutDecision = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly message: string };

/** Re-validate the order at pre-checkout: state, expiry, amount, currency and payer. Anything else is declined. */
export function decidePreCheckout(q: PreCheckoutQuery, order: PaymentOrder | null, nowMs: number, paymentsOn: boolean): PreCheckoutDecision {
  const no = (reason: string, message: string): PreCheckoutDecision => ({ ok: false, reason, message });
  if (!paymentsOn) return no("payments_disabled", "Purchases are not available right now.");
  if (!ORDER_ID_PATTERN.test(q.invoicePayload) || order === null) return no("order_unknown", "This invoice is no longer valid.");
  if (order.state !== "pending_payment") return no("order_not_pending", "This invoice is no longer valid.");
  if (nowMs >= order.expiresAtMs) return no("order_expired", "This invoice has expired. Please request a new one.");
  if (q.currency !== STARS_CURRENCY || order.currency !== STARS_CURRENCY) return no("currency_mismatch", "This invoice is no longer valid.");
  if (q.totalAmount !== order.amountStars) return no("amount_mismatch", "This invoice is no longer valid.");
  if (q.fromTelegramUserId !== order.telegramUserId) return no("payer_mismatch", "This invoice belongs to another account.");
  if (order.recurring) return no("recurring_subscriptions_disabled", "Subscriptions are not available right now.");
  return { ok: true };
}

export interface SuccessfulPayment {
  readonly fromTelegramUserId: string;
  readonly currency: string;
  readonly totalAmount: number;
  readonly invoicePayload: string;
  readonly telegramPaymentChargeId: string;
  readonly providerPaymentChargeId: string | null;
  readonly isRecurring: boolean;
  readonly subscriptionExpirationDate: number | null;
}

export type PaymentMatch =
  | { readonly ok: true; readonly order: PaymentOrder }
  | { readonly ok: false; readonly reason: "order_unknown" | "amount_mismatch" | "currency_mismatch" | "payer_mismatch" | "recurring_not_sold" | "order_not_pending"; readonly flag: true };

/** Goods are granted only when a successful_payment matches the stored order exactly. Mismatches grant nothing and are flagged for review. */
export function matchPayment(p: SuccessfulPayment, order: PaymentOrder | null): PaymentMatch {
  if (order === null) return { ok: false, reason: "order_unknown", flag: true };
  if (p.currency !== STARS_CURRENCY) return { ok: false, reason: "currency_mismatch", flag: true };
  if (p.totalAmount !== order.amountStars) return { ok: false, reason: "amount_mismatch", flag: true };
  if (p.fromTelegramUserId !== order.telegramUserId) return { ok: false, reason: "payer_mismatch", flag: true };
  if (p.isRecurring || order.recurring) return { ok: false, reason: "recurring_not_sold", flag: true };
  // An expired order that was still paid is honoured (Telegram confirmed it), but a paid/refunded/flagged order is not paid twice.
  if (order.state !== "pending_payment" && order.state !== "expired") return { ok: false, reason: "order_not_pending", flag: true };
  return { ok: true, order };
}

/** Provider abstraction: Telegram Stars in production and Telegram's test environment; a fake provider in tests only. */
export interface PaymentProvider {
  readonly id: PaymentOrder["provider"];
  createInvoiceLink(order: PaymentOrder): Promise<string>;
  answerPreCheckout(queryId: string, decision: PreCheckoutDecision): Promise<void>;
  refund(telegramUserId: string, telegramPaymentChargeId: string): Promise<void>;
}

/** Test-only provider: deterministic links, records calls; refuses construction outside the test environment. */
export class FakePaymentProvider implements PaymentProvider {
  public readonly id = "fake_provider" as const;
  public readonly calls: { readonly op: string; readonly args: readonly unknown[] }[] = [];
  public constructor(environment: string) {
    if (environment !== "test") throw new Error("fake_provider is test-only");
  }
  public async createInvoiceLink(order: PaymentOrder): Promise<string> {
    this.calls.push({ op: "createInvoiceLink", args: [starsInvoiceLinkParams(order)] });
    return "https://t.me/$fake_invoice_" + order.orderId;
  }
  public async answerPreCheckout(queryId: string, decision: PreCheckoutDecision): Promise<void> {
    this.calls.push({ op: "answerPreCheckoutQuery", args: [queryId, decision] });
  }
  public async refund(telegramUserId: string, chargeId: string): Promise<void> {
    this.calls.push({ op: "refundStarPayment", args: [telegramUserId, chargeId] });
  }
}
