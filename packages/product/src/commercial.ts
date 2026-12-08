/**
 * SPATIUM commercial terms (VIE-007/VIE-009): types, contract validation and the
 * rules the product runtime executes. Pure and I/O free.
 *
 * Proposed terms are never authorized functionality: every operation that
 * would start a trial, select an offer or produce an invoice refuses unless
 * the terms are authorized AND the commercial flags are on. All amounts are
 * integer Stars (XTR has no fractional unit) and are computed exactly.
 *
 * Owner decision (Stage 10, 7 December 2026): commercial automation (trials,
 * introductory offers, one-time Stars invoices and payment collection) is NOT
 * disabled; recurring Telegram Stars subscriptions ARE disabled "for now".
 * RECURRING_SUBSCRIPTIONS_ENABLED is a code constant, so no flag, environment
 * variable or contract edit can sell a recurring subscription in this build.
 */
export const RECURRING_SUBSCRIPTIONS_ENABLED = false as const;
export const RECURRING_PERIOD_SECONDS = 2_592_000;
export const RECURRING_MAX_STARS = 10_000;
const DAY_SECONDS = 86_400;

export type OfferRouteId = "trial_path" | "no_trial_path";
export type TrialState = "eligible" | "active" | "expired" | "waived" | "revoked" | "ineligible";
export type TelegramAcceptance = "documented_limits_respected" | "within_documented_stars_limits" | "unverified_pending_test_environment" | "verified_in_test_environment";

export interface Entitlement { readonly unit: "seconds" | "utc_calendar_months"; readonly amount: number }
export interface ApprovalRef { readonly approvedBy: string; readonly approvedAt: string; readonly evidenceRef: string }

export interface CommercialPlan {
  readonly id: string;
  readonly billingMonths: number;
  readonly monthlyRateStars: number;
  readonly totalStars: number;
  readonly delivery: "recurring_subscription" | "one_time_invoice";
  readonly subscriptionPeriodSeconds: number | null;
  readonly entitlement: Entitlement;
  readonly renewal: "telegram_recurring_30_day" | "manual_one_time_invoice";
  readonly telegramAcceptance: TelegramAcceptance;
  readonly verificationEvidence: string | null;
}

export interface OfferRoute {
  readonly id: OfferRouteId;
  readonly trialDays: number;
  readonly firstMonthlyDiscountPercent: number;
  readonly firstMonthlyPriceStars: number;
  readonly eligibility: string;
}

export interface CommercialTerms {
  readonly status: "proposed" | "authorized";
  /** Whether recurring subscription plans may be sold. Must be "disabled" while RECURRING_SUBSCRIPTIONS_ENABLED is false. */
  readonly recurringSubscriptions?: { readonly status: "enabled" | "disabled"; readonly reason: string };
  readonly authorization: ApprovalRef | null;
  readonly currency: string;
  readonly plans: readonly CommercialPlan[];
  readonly offers: {
    readonly appliesToPlans: readonly string[];
    readonly oneRoutePerTelegramUser: boolean;
    readonly routeSelectionFinal: boolean;
    readonly stacking: string;
    readonly routes: readonly OfferRoute[];
    readonly firstMonthDelivery: {
      readonly type: string;
      readonly entitlement: Entitlement;
      readonly followUp: { readonly plan: string; readonly type: string; readonly priceStars: number; readonly requiresSecondPurchase: boolean };
      readonly disclosure: string;
      readonly disclosureRequiredBeforeInvoice: boolean;
    };
  };
  readonly trial: {
    readonly grantKind: string;
    readonly tier: string;
    readonly durationSeconds: number;
    readonly states: readonly string[];
    readonly terminal: readonly string[];
    readonly transitions: readonly { readonly from: string; readonly to: string; readonly trigger: string }[];
    readonly automaticActivation: boolean;
    readonly requiresFlags: readonly string[];
  };
}

export const COMMERCIAL_FLAG = "commercial.automation.enabled";
export const COMMERCIAL_ACCEPTANCE = ["AC-COM-01", "AC-COM-02", "AC-COM-03", "AC-COM-04", "AC-COM-05", "AC-COM-06", "AC-COM-07"] as const;
const TRIAL_STATES: readonly TrialState[] = ["eligible", "active", "expired", "waived", "revoked", "ineligible"];

const isPosInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** Exact integer discount: base x (100 - pct) / 100, or null if the result is not a whole number of Stars. */
export function discountedStars(base: number, percent: number): number | null {
  if (!isPosInt(base) || !Number.isInteger(percent) || percent <= 0 || percent >= 100) return null;
  const scaled = base * (100 - percent);
  return scaled % 100 === 0 ? scaled / 100 : null;
}

/** End of an entitlement that starts at startMs. Calendar months are added in UTC and clamped to the month's last day. */
export function entitlementEndMs(startMs: number, e: Entitlement): number {
  if (!Number.isSafeInteger(startMs) || !isPosInt(e.amount)) throw new Error("invalid entitlement");
  if (e.unit === "seconds") return startMs + e.amount * 1000;
  const d = new Date(startMs);
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + e.amount;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d.getUTCDate(), lastDay), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

/** Half-open validity: granted at end - 1 ms, denied at end. */
export function withinEntitlement(startMs: number, endMs: number, nowMs: number): boolean {
  return nowMs >= startMs && nowMs < endMs;
}

// ---------------------------------------------------------------------------
// Contract validation
// ---------------------------------------------------------------------------
export function validateCommercialTerms(t: CommercialTerms | undefined, ctx: { readonly flags: ReadonlyMap<string, { readonly default: boolean; readonly authorization: string }>; readonly tiers: ReadonlyMap<string, { readonly paid: boolean }>; readonly acceptanceIds: ReadonlySet<string> }): string[] {
  const p: string[] = [];
  const need = (ok: boolean, m: string): void => { if (!ok) p.push(m); };
  if (t === undefined || t === null || typeof t !== "object") return ["subscription.commercialTerms is required"];
  need(t.status === "proposed" || t.status === "authorized", "commercial terms status must be proposed or authorized");
  need(t.status !== "authorized" || (t.authorization !== null && typeof t.authorization === "object"), "authorized commercial terms need an attributable authorization record");
  need(t.status === "authorized" || t.authorization === null, "proposed commercial terms must not carry an authorization record");
  need(t.currency === "XTR", "commercial terms must be priced in XTR (Telegram Stars)");
  need(t.recurringSubscriptions !== undefined && (t.recurringSubscriptions.status === "disabled" || RECURRING_SUBSCRIPTIONS_ENABLED),
    "recurringSubscriptions.status must be disabled: recurring Stars subscriptions are disabled in this build by owner decision");

  const plans = new Map((t.plans ?? []).map(x => [x.id, x]));
  need(plans.size === (t.plans ?? []).length, "duplicate commercial plan id");
  const monthly = plans.get("monthly");
  need(monthly !== undefined, "a monthly plan is required");
  need((t.plans ?? []).filter(x => x.delivery === "recurring_subscription").length <= 1, "at most one plan may renew natively");
  for (const x of t.plans ?? []) {
    const id = "plan " + x.id;
    need(isPosInt(x.billingMonths) && isPosInt(x.monthlyRateStars) && isPosInt(x.totalStars), id + ": months, rate and total must be positive integers");
    need(x.totalStars === x.monthlyRateStars * x.billingMonths, id + ": total " + x.totalStars + " != " + x.monthlyRateStars + " x " + x.billingMonths);
    if (x.delivery === "recurring_subscription") {
      need(x.billingMonths === 1, id + ": recurring Stars subscriptions are monthly (30-day) only");
      need(x.subscriptionPeriodSeconds === RECURRING_PERIOD_SECONDS, id + ": recurring period must be " + RECURRING_PERIOD_SECONDS + " s");
      need(x.totalStars <= RECURRING_MAX_STARS, id + ": recurring price must not exceed " + RECURRING_MAX_STARS + " Stars");
      need(x.renewal === "telegram_recurring_30_day", id + ": recurring plan must renew natively every 30 days");
      need(x.entitlement?.unit === "seconds" && x.entitlement.amount === RECURRING_PERIOD_SECONDS, id + ": recurring entitlement must equal the 30-day period");
    } else if (x.delivery === "one_time_invoice") {
      need(x.subscriptionPeriodSeconds === null, id + ": one-time invoices have no subscription period");
      need(x.renewal === "manual_one_time_invoice", id + ": one-time plans renew manually");
      need(x.entitlement?.unit === "utc_calendar_months" && x.entitlement.amount === x.billingMonths, id + ": entitlement must equal the billed months");
    } else {
      p.push(id + ": unknown delivery " + String(x.delivery));
    }
    if (x.telegramAcceptance === "verified_in_test_environment") need(typeof x.verificationEvidence === "string" && x.verificationEvidence.length > 0, id + ": verified acceptance needs test-environment evidence");
    else need(x.verificationEvidence === null, id + ": verification evidence present but acceptance is not marked verified");
    // No one-time XTR invoice maximum is documented; above the documented 10 000 Stars limits acceptance must be proven first.
    if (x.delivery === "one_time_invoice" && x.totalStars > RECURRING_MAX_STARS) {
      need(x.telegramAcceptance === "unverified_pending_test_environment" || x.telegramAcceptance === "verified_in_test_environment",
        id + ": a " + x.totalStars + " Stars one-time invoice must stay unverified until tested in Telegram's test environment");
    }
  }

  const o = t.offers;
  need(o !== undefined && o !== null, "offers are required");
  if (o !== undefined && o !== null) {
    need(o.appliesToPlans?.length === 1 && o.appliesToPlans[0] === "monthly", "introductory offers apply to the monthly plan only");
    need(o.oneRoutePerTelegramUser === true && o.routeSelectionFinal === true, "one final promotional route per Telegram user is required");
    need(o.stacking === "not_allowed", "offer stacking must be not_allowed");
    const routes = new Map((o.routes ?? []).map(r => [r.id, r]));
    need(routes.size === 2 && routes.has("trial_path") && routes.has("no_trial_path"), "routes must be exactly trial_path and no_trial_path");
    for (const r of o.routes ?? []) {
      const expected = monthly === undefined ? null : discountedStars(monthly.totalStars, r.firstMonthlyDiscountPercent);
      need(expected !== null && r.firstMonthlyPriceStars === expected, "route " + r.id + ": first monthly price " + r.firstMonthlyPriceStars + " != exact " + r.firstMonthlyDiscountPercent + "% discount of " + String(monthly?.totalStars) + " (" + String(expected) + ")");
    }
    const tp = routes.get("trial_path"), np = routes.get("no_trial_path");
    need(tp === undefined || (isPosInt(tp.trialDays) && tp.trialDays * DAY_SECONDS === t.trial?.durationSeconds), "trial_path trialDays must match the trial duration");
    need(np === undefined || np.trialDays === 0, "no_trial_path must not include a trial");
    const f = o.firstMonthDelivery;
    need(f?.type === "one_time_invoice", "discounted first month must be a one-time invoice (a recurring price cannot change between periods)");
    need(f?.entitlement?.unit === "seconds" && f.entitlement.amount === RECURRING_PERIOD_SECONDS, "discounted first month must grant exactly 30 days");
    need(f?.followUp?.plan === "monthly" && f.followUp.type === "recurring_subscription" && f.followUp.priceStars === monthly?.totalStars && f.followUp.requiresSecondPurchase === true,
      "first month must be followed by a separate full-price monthly recurring offer that requires a second purchase");
    need(typeof f?.disclosure === "string" && /second purchase/iu.test(f.disclosure) && f.disclosureRequiredBeforeInvoice === true, "the second-purchase requirement must be disclosed before the invoice");
  }

  const tr = t.trial;
  need(tr !== undefined && tr !== null, "trial terms are required");
  if (tr !== undefined && tr !== null) {
    need(tr.grantKind === "trial", "the trial must be a time-limited entitlement grant");
    need(ctx.tiers.get(tr.tier)?.paid === true, "the trial must grant a known paid tier");
    need(isPosInt(tr.durationSeconds) && tr.durationSeconds % DAY_SECONDS === 0, "trial duration must be whole days");
    for (const s of TRIAL_STATES) need(tr.states?.includes(s), "trial state " + s + " is required");
    for (const s of ["expired", "waived", "revoked", "ineligible"]) need(tr.terminal?.includes(s), "trial state " + s + " must be terminal");
    const states = new Set(tr.states ?? []);
    for (const x of tr.transitions ?? []) {
      need(states.has(x.from) && states.has(x.to), "trial transition " + x.from + "->" + x.to + " uses an unknown state");
      need(!(tr.terminal ?? []).includes(x.from), "trial transition leaves terminal state " + x.from);
      need(x.to !== "eligible", "no transition may restore trial eligibility (one trial per user, ever)");
    }
    need((tr.transitions ?? []).some(x => x.from === "eligible" && x.to === "active"), "trial transition eligible->active is required");
    need((tr.transitions ?? []).some(x => x.from === "active" && x.to === "expired"), "trial transition active->expired is required");
    need(tr.automaticActivation === false || t.status === "authorized", "automatic trial activation must stay disabled until commercial terms are authorized");
    need(tr.requiresFlags?.includes(COMMERCIAL_FLAG) && tr.requiresFlags.includes("product.enabled"), "trials must require product.enabled and " + COMMERCIAL_FLAG);
    for (const fl of tr.requiresFlags ?? []) need(ctx.flags.has(fl), "trial requires unknown flag " + fl);
  }
  const cf = ctx.flags.get(COMMERCIAL_FLAG);
  need(cf !== undefined && cf.authorization === "payments" && (cf.default === false || t.status === "authorized"),
    "flag " + COMMERCIAL_FLAG + " must exist, need the payments (commercial activation) authorization, and default to false unless the commercial terms are authorized");
  for (const id of COMMERCIAL_ACCEPTANCE) need(ctx.acceptanceIds.has(id), "commercial acceptance criterion " + id + " is required");
  return p;
}

// ---------------------------------------------------------------------------
// Reference rules (what Stage 10 must implement; used by tests and readiness)
// ---------------------------------------------------------------------------
export interface CommercialHistory {
  readonly trial: { readonly state: TrialState; readonly startedAtMs: number | null; readonly endsAtMs: number | null };
  readonly route: OfferRouteId | null;
  readonly firstMonthlyPurchased: boolean;
  readonly paidSubscriptions: number;
}
export interface ActivationContext { readonly nowMs: number; readonly flags: ReadonlySet<string> }
export type Refusal = { readonly ok: false; readonly reason: string };

export const NEW_USER: CommercialHistory = { trial: { state: "eligible", startedAtMs: null, endsAtMs: null }, route: null, firstMonthlyPurchased: false, paidSubscriptions: 0 };

/** Commercial automation needs authorized terms, every trial flag, and payments for anything that invoices. */
export function commercialRefusal(t: CommercialTerms, ctx: ActivationContext, invoicing: boolean): Refusal | null {
  if (t.status !== "authorized" || t.authorization === null) return { ok: false, reason: "commercial_terms_not_authorized" };
  for (const f of t.trial.requiresFlags) if (!ctx.flags.has(f)) return { ok: false, reason: "flag_disabled:" + f };
  if (invoicing && !ctx.flags.has("payments.enabled")) return { ok: false, reason: "flag_disabled:payments.enabled" };
  return null;
}

/** Trial state at an instant: an active trial becomes expired exactly at its end. */
export function effectiveTrialState(h: CommercialHistory, nowMs: number): TrialState {
  if (h.trial.state === "active" && h.trial.endsAtMs !== null && nowMs >= h.trial.endsAtMs) return "expired";
  return h.trial.state;
}

export function startTrial(t: CommercialTerms, h: CommercialHistory, ctx: ActivationContext):
  { readonly ok: true; readonly history: CommercialHistory; readonly grant: { readonly kind: "trial"; readonly tier: string; readonly startsAtMs: number; readonly endsAtMs: number } } | Refusal {
  const refused = commercialRefusal(t, ctx, false);
  if (refused !== null) return refused;
  if (!t.trial.automaticActivation) return { ok: false, reason: "automatic_trial_activation_disabled" };
  if (h.trial.state !== "eligible" || h.route !== null || h.paidSubscriptions > 0) return { ok: false, reason: "trial_not_eligible" };
  const endsAtMs = ctx.nowMs + t.trial.durationSeconds * 1000;
  return { ok: true, history: { ...h, trial: { state: "active", startedAtMs: ctx.nowMs, endsAtMs }, route: "trial_path" },
    grant: { kind: "trial", tier: t.trial.tier, startsAtMs: ctx.nowMs, endsAtMs } };
}

export function waiveTrial(t: CommercialTerms, h: CommercialHistory, ctx: ActivationContext): { readonly ok: true; readonly history: CommercialHistory } | Refusal {
  const refused = commercialRefusal(t, ctx, false);
  if (refused !== null) return refused;
  if (h.trial.state !== "eligible" || h.route !== null || h.paidSubscriptions > 0) return { ok: false, reason: "route_not_selectable" };
  return { ok: true, history: { ...h, trial: { ...h.trial, state: "waived" }, route: "no_trial_path" } };
}

export interface InvoiceQuote {
  readonly ok: true;
  readonly kind: "first_month_offer" | "plan";
  readonly planId: string;
  readonly amountStars: number;
  readonly currency: "XTR";
  readonly recurring: boolean;
  readonly subscriptionPeriodSeconds: number | null;
  readonly entitlement: Entitlement;
  readonly disclosure: string | null;
  readonly route: OfferRouteId | null;
  /** Whether the follow-up purchase named in the disclosure can be bought today. */
  readonly continuation: { readonly planId: string; readonly available: boolean; readonly alternatives: readonly string[] } | null;
}

/** Plans that may be offered now: recurring plans only if recurring subscriptions are enabled; unverified plans never. */
export function sellablePlanIds(t: CommercialTerms): string[] {
  return t.plans.filter(x => (x.delivery !== "recurring_subscription" || recurringEnabled(t)) && x.telegramAcceptance !== "unverified_pending_test_environment").map(x => x.id);
}

export function recurringEnabled(t: CommercialTerms): boolean {
  return RECURRING_SUBSCRIPTIONS_ENABLED && t.recurringSubscriptions?.status === "enabled";
}

/** Disclosure shown before the first-month invoice: never implies that the subscription converts automatically or is available when it is not. */
export function firstMonthDisclosure(t: CommercialTerms): string {
  const base = t.offers.firstMonthDelivery.disclosure;
  if (recurringEnabled(t)) return base;
  // The contract text names the recurring follow-up; while it is not sold, say so instead of implying it can be bought.
  const head = base.split(/\s+To continue\b/u)[0]!.trim();
  const alternatives = sellablePlanIds(t).filter(id => id !== "monthly");
  return head + " To continue after 30 days you must make a second purchase. The monthly subscription is not currently offered" +
    (alternatives.length > 0 ? "; the " + alternatives.join(" and ") + " plan" + (alternatives.length > 1 ? "s are" : " is") + " available as a one-time purchase instead." : ".");
}

/** The discounted first month for this user's route, if still eligible. */
export function firstMonthOffer(t: CommercialTerms, h: CommercialHistory, ctx: ActivationContext): InvoiceQuote | Refusal {
  const refused = commercialRefusal(t, ctx, true);
  if (refused !== null) return refused;
  if (h.route === null) return { ok: false, reason: "no_route_selected" };
  if (h.firstMonthlyPurchased || h.paidSubscriptions > 0) return { ok: false, reason: "offer_already_used" };
  if (h.route === "trial_path" && effectiveTrialState(h, ctx.nowMs) !== "expired") return { ok: false, reason: "trial_not_completed" };
  const route = t.offers.routes.find(r => r.id === h.route);
  const monthly = t.plans.find(x => x.id === "monthly");
  if (route === undefined || monthly === undefined) return { ok: false, reason: "offer_not_defined" };
  const amount = discountedStars(monthly.totalStars, route.firstMonthlyDiscountPercent);
  if (amount === null || amount !== route.firstMonthlyPriceStars) return { ok: false, reason: "offer_price_inconsistent" };
  return { ok: true, kind: "first_month_offer", planId: "monthly", amountStars: amount, currency: "XTR", recurring: false, subscriptionPeriodSeconds: null,
    entitlement: t.offers.firstMonthDelivery.entitlement, disclosure: firstMonthDisclosure(t), route: route.id,
    continuation: { planId: "monthly", available: recurringEnabled(t), alternatives: sellablePlanIds(t).filter(id => id !== "monthly") } };
}

/** A full-price plan invoice. Plans whose Telegram acceptance is unverified are withheld. */
export function planInvoice(t: CommercialTerms, planId: string, ctx: ActivationContext): InvoiceQuote | Refusal {
  const refused = commercialRefusal(t, ctx, true);
  if (refused !== null) return refused;
  const x = t.plans.find(pl => pl.id === planId);
  if (x === undefined) return { ok: false, reason: "unknown_plan" };
  if (x.telegramAcceptance === "unverified_pending_test_environment") return { ok: false, reason: "plan_unverified_in_telegram_test_environment" };
  const recurring = x.delivery === "recurring_subscription";
  if (recurring && !recurringEnabled(t)) return { ok: false, reason: "recurring_subscriptions_disabled" };
  return { ok: true, kind: "plan", planId: x.id, amountStars: x.totalStars, currency: "XTR", recurring, subscriptionPeriodSeconds: recurring ? x.subscriptionPeriodSeconds : null,
    entitlement: x.entitlement, disclosure: null, route: null, continuation: null };
}
