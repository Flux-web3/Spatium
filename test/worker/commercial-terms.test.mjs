import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { validateProductContract } from "../../apps/worker/dist/readiness/contract.js";
import {
  COMMERCIAL_FLAG, NEW_USER, RECURRING_MAX_STARS, RECURRING_PERIOD_SECONDS, discountedStars, effectiveTrialState, entitlementEndMs,
  firstMonthOffer, planInvoice, startTrial, waiveTrial, withinEntitlement
} from "../../packages/product/dist/commercial.js";
import { evaluateReadiness } from "../../apps/worker/dist/readiness/engine.js";
import { environmentCapabilities, fixtureEvidence, repositoryEvidence } from "../../apps/worker/dist/readiness/evidence.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const contract = () => JSON.parse(readFileSync(path.join(ROOT, "config/spatium-product-contract.v1.json"), "utf8"));
const terms = () => contract().subscription.commercialTerms;
const DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 31, 12, 0, 0);
const ALL_FLAGS = new Set(["product.enabled", COMMERCIAL_FLAG, "payments.enabled"]);
const APPROVAL = { approvedBy: "fixture-owner", approvedAt: "2027-01-01T00:00:00Z", evidenceRef: "fixture://commercial-authorization" };
/** Authorized terms with a fixture approval (the tracked terms are owner-authorized; fixtures keep tests independent of that record). */
const authorized = (mutate = () => {}) => { const t = terms(); t.status = "authorized"; t.authorization = APPROVAL; t.trial.automaticActivation = true; mutate(t); return t; };
/** The pre-authorization state: proposed terms, no record, no automatic activation. */
const proposed = (mutate = () => {}) => { const t = terms(); t.status = "proposed"; t.authorization = null; t.trial.automaticActivation = false; mutate(t); return t; };
/** A whole contract in the pre-authorization state (commercial flags off, Stars provider disabled). */
const proposedContract = () => { const c = contract(); c.subscription.commercialTerms = proposed(); for (const f of c.flags) f.default = false; c.paymentProviders.find(p => p.id === "telegram_stars").status = "disabled"; return c; };
const ctx = (nowMs = T0, flags = ALL_FLAGS) => ({ nowMs, flags });

// ---------------------------------------------------------------------------
// The tracked terms (AC-COM-01..07)
// ---------------------------------------------------------------------------
test("[C01] the tracked commercial terms are owner-authorized, exact, within Telegram's documented limits, and exclude recurring subscriptions", () => {
  const c = contract();
  assert.deepEqual(validateProductContract(c), []);
  const t = c.subscription.commercialTerms;
  assert.equal(t.status, "authorized");
  assert.equal(t.authorization.approvedBy, "owner");
  assert.match(t.authorization.evidenceRef, /only disable subscription for now/u);
  assert.equal(t.recurringSubscriptions.status, "disabled");
  assert.equal(t.currency, "XTR");
  const plans = Object.fromEntries(t.plans.map(p => [p.id, p]));
  assert.deepEqual([plans.monthly.totalStars, plans.quarterly.totalStars, plans.annual.totalStars], [3000, 7500, 24000]);
  assert.deepEqual([plans.monthly.monthlyRateStars, plans.quarterly.monthlyRateStars, plans.annual.monthlyRateStars], [3000, 2500, 2000]);
  assert.equal(plans.monthly.delivery, "recurring_subscription");
  assert.equal(plans.monthly.subscriptionPeriodSeconds, RECURRING_PERIOD_SECONDS);
  assert.ok(plans.monthly.totalStars <= RECURRING_MAX_STARS);
  for (const id of ["quarterly", "annual"]) {
    assert.equal(plans[id].delivery, "one_time_invoice");
    assert.equal(plans[id].renewal, "manual_one_time_invoice");
  }
  assert.equal(plans.annual.telegramAcceptance, "unverified_pending_test_environment", "24 000 Stars is unverified until tested");
  assert.equal(plans.annual.verificationEvidence, null);
  const routes = Object.fromEntries(t.offers.routes.map(r => [r.id, r]));
  assert.deepEqual([routes.trial_path.trialDays, routes.trial_path.firstMonthlyPriceStars], [14, 2250]);
  assert.deepEqual([routes.no_trial_path.trialDays, routes.no_trial_path.firstMonthlyPriceStars], [0, 1500]);
  assert.equal(t.offers.stacking, "not_allowed");
  assert.equal(t.offers.firstMonthDelivery.type, "one_time_invoice");
  assert.equal(t.offers.firstMonthDelivery.followUp.requiresSecondPurchase, true);
  assert.match(t.offers.firstMonthDelivery.disclosure, /second purchase/iu);
  assert.equal(t.trial.durationSeconds, 14 * 86_400);
  assert.equal(t.trial.automaticActivation, true);
  const flag = c.flags.find(f => f.id === COMMERCIAL_FLAG);
  assert.deepEqual([flag.default, flag.authorization], [false, "payments"], "commercial terms may be authorized while commercial release remains disabled");
  assert.equal(c.flags.find(f => f.id === "subscriptions.recurring.enabled").default, false);
  for (const n of [1, 2, 3, 4, 5, 6, 7]) assert.ok(c.acceptance.some(a => a.id === "AC-COM-0" + n && a.area === "commercial"));
});

const mutations = [
  ["first monthly price not equal to the exact discount", t => { t.offers.routes[0].firstMonthlyPriceStars = 2200; }, /exact 25% discount/u],
  ["fractional discount percentage", t => { t.offers.routes[0].firstMonthlyDiscountPercent = 12.5; t.offers.routes[0].firstMonthlyPriceStars = 2625; }, /exact 12\.5% discount .*\(null\)/u],
  ["discount on a base that yields fractional Stars", t => { const m = t.plans.find(p => p.id === "monthly"); m.monthlyRateStars = 2999; m.totalStars = 2999; t.offers.firstMonthDelivery.followUp.priceStars = 2999; }, /exact 25% discount of 2999 \(null\)/u],
  ["plan total != rate x months", t => { t.plans.find(p => p.id === "quarterly").totalStars = 7000; }, /total 7000 != 2500 x 3/u],
  ["recurring price above 10 000 Stars", t => { const m = t.plans.find(p => p.id === "monthly"); m.monthlyRateStars = 12000; m.totalStars = 12000; }, /must not exceed 10000/u],
  ["recurring period other than 30 days", t => { t.plans.find(p => p.id === "monthly").subscriptionPeriodSeconds = 86_400; }, /recurring period/u],
  ["quarterly plan sold as native recurring", t => { const q = t.plans.find(p => p.id === "quarterly"); q.delivery = "recurring_subscription"; q.subscriptionPeriodSeconds = RECURRING_PERIOD_SECONDS; q.renewal = "telegram_recurring_30_day"; }, /monthly \(30-day\) only|at most one plan/u],
  ["one-time plan entitlement shorter than billed", t => { t.plans.find(p => p.id === "annual").entitlement.amount = 11; }, /entitlement must equal the billed months/u],
  ["annual marked verified without evidence", t => { t.plans.find(p => p.id === "annual").telegramAcceptance = "verified_in_test_environment"; }, /needs test-environment evidence/u],
  ["annual above documented limits marked acceptable", t => { t.plans.find(p => p.id === "annual").telegramAcceptance = "within_documented_stars_limits"; }, /must stay unverified/u],
  ["offers applied to quarterly", t => { t.offers.appliesToPlans = ["monthly", "quarterly"]; }, /monthly plan only/u],
  ["stacking allowed", t => { t.offers.stacking = "allowed"; }, /stacking/u],
  ["more than one route per user", t => { t.offers.oneRoutePerTelegramUser = false; }, /one final promotional route/u],
  ["a third route", t => { t.offers.routes.push({ ...t.offers.routes[1], id: "bonus_path" }); }, /exactly trial_path and no_trial_path/u],
  ["no-trial route with a trial", t => { t.offers.routes.find(r => r.id === "no_trial_path").trialDays = 7; }, /must not include a trial/u],
  ["trial days not matching duration", t => { t.offers.routes.find(r => r.id === "trial_path").trialDays = 30; }, /trialDays must match/u],
  ["discounted first month as recurring", t => { t.offers.firstMonthDelivery.type = "recurring_subscription"; }, /one-time invoice/u],
  ["follow-up without a second purchase", t => { t.offers.firstMonthDelivery.followUp.requiresSecondPurchase = false; }, /second purchase/u],
  ["missing renewal disclosure", t => { t.offers.firstMonthDelivery.disclosure = "Enjoy!"; }, /disclosed before the invoice/u],
  ["automatic trial activation while proposed", t => { t.status = "proposed"; t.authorization = null; t.trial.automaticActivation = true; }, /automatic trial activation/u],
  ["trial not behind the commercial flag", t => { t.trial.requiresFlags = ["product.enabled"]; }, /commercial\.automation\.enabled/u],
  ["transition out of a terminal trial state", t => { t.trial.transitions.push({ from: "expired", to: "active", trigger: "x" }); }, /terminal state expired/u],
  ["transition restoring eligibility", t => { t.trial.transitions.push({ from: "active", to: "eligible", trigger: "x" }); }, /restore trial eligibility/u],
  ["trial granting the free tier", t => { t.trial.tier = "free"; }, /paid tier/u],
  ["authorized without an authorization record", t => { t.authorization = null; }, /attributable authorization record/u],
  ["proposed with an authorization record", t => { t.status = "proposed"; }, /must not carry an authorization record/u],
  ["recurring subscriptions enabled", t => { t.recurringSubscriptions.status = "enabled"; }, /recurringSubscriptions\.status must be disabled/u],
  ["recurring subscriptions status missing", t => { delete t.recurringSubscriptions; }, /recurringSubscriptions\.status must be disabled/u],
  ["non-XTR currency", t => { t.currency = "USD"; }, /XTR/u]
];
for (const [name, mutate, pattern] of mutations) {
  test("[C02] commercial validation rejects: " + name, () => {
    const c = contract();
    mutate(c.subscription.commercialTerms);
    const problems = validateProductContract(c);
    assert.ok(problems.some(p => pattern.test(p)), name + " -> " + JSON.stringify(problems));
  });
}

test("[C03] contract-level commercial requirements: flag and acceptance criteria", () => {
  let c = contract();
  c.flags = c.flags.filter(f => f.id !== COMMERCIAL_FLAG);
  assert.ok(validateProductContract(c).some(p => /flag commercial\.automation\.enabled must exist/u.test(p)));
  c = contract();
  c.flags.find(f => f.id === COMMERCIAL_FLAG).authorization = "deployment";
  assert.ok(validateProductContract(c).some(p => /payments \(commercial activation\)/u.test(p)));
  c = contract();
  c.acceptance = c.acceptance.filter(a => a.id !== "AC-COM-05");
  for (const k of c.components) k.acceptance = k.acceptance.filter(a => a !== "AC-COM-05");
  assert.ok(validateProductContract(c).some(p => /AC-COM-05 is required/u.test(p)));
  c = contract();
  delete c.subscription.commercialTerms;
  assert.ok(validateProductContract(c).some(p => /commercialTerms is required/u.test(p)));
});

// ---------------------------------------------------------------------------
// Reference rules: arithmetic and entitlement expiry
// ---------------------------------------------------------------------------
test("[C04] discounts are exact integers or refused", () => {
  assert.equal(discountedStars(3000, 25), 2250);
  assert.equal(discountedStars(3000, 50), 1500);
  assert.equal(discountedStars(3000, 33), 2010);
  assert.equal(discountedStars(2999, 25), null, "2249.25 Stars is not payable");
  for (const bad of [0, 100, -5, 12.5]) assert.equal(discountedStars(3000, bad), null);
  assert.equal(discountedStars(0, 25), null);
});

test("[C05] entitlement expiry: seconds, UTC calendar months with end-of-month clamping, half-open boundary", () => {
  const thirty = entitlementEndMs(T0, { unit: "seconds", amount: RECURRING_PERIOD_SECONDS });
  assert.equal(thirty - T0, 30 * DAY);
  assert.equal(entitlementEndMs(T0, { unit: "utc_calendar_months", amount: 1 }), Date.UTC(2027, 1, 28, 12), "31 Jan + 1 month clamps to 28 Feb");
  assert.equal(entitlementEndMs(T0, { unit: "utc_calendar_months", amount: 3 }), Date.UTC(2027, 3, 30, 12), "31 Jan + 3 months clamps to 30 Apr");
  assert.equal(entitlementEndMs(T0, { unit: "utc_calendar_months", amount: 12 }), Date.UTC(2028, 0, 31, 12));
  assert.equal(entitlementEndMs(Date.UTC(2027, 10, 30), { unit: "utc_calendar_months", amount: 3 }), Date.UTC(2028, 1, 29), "leap-year clamp");
  assert.equal(entitlementEndMs(Date.UTC(2027, 11, 15), { unit: "utc_calendar_months", amount: 1 }), Date.UTC(2028, 0, 15), "year rollover");
  assert.equal(withinEntitlement(T0, thirty, thirty - 1), true);
  assert.equal(withinEntitlement(T0, thirty, thirty), false, "no grace period");
  assert.equal(withinEntitlement(T0, thirty, T0 - 1), false);
  assert.throws(() => entitlementEndMs(T0, { unit: "seconds", amount: 0 }), /invalid/u);
});

// ---------------------------------------------------------------------------
// Reference rules: proposed terms are not functionality
// ---------------------------------------------------------------------------
test("[C06] while terms are proposed every commercial operation refuses, even with every flag on", () => {
  const t = proposed();
  assert.deepEqual(validateProductContract(proposedContract()), [], "the pre-authorization contract shape stays valid");
  for (const r of [startTrial(t, NEW_USER, ctx()), waiveTrial(t, NEW_USER, ctx()), firstMonthOffer(t, { ...NEW_USER, route: "no_trial_path" }, ctx()), planInvoice(t, "monthly", ctx())]) {
    assert.deepEqual(r, { ok: false, reason: "commercial_terms_not_authorized" });
  }
});

test("[C07] authorized terms still need every flag; automatic activation stays an explicit switch", () => {
  assert.deepEqual(startTrial(authorized(), NEW_USER, ctx(T0, new Set(["product.enabled"]))), { ok: false, reason: "flag_disabled:" + COMMERCIAL_FLAG });
  assert.deepEqual(firstMonthOffer(authorized(), { ...NEW_USER, route: "no_trial_path" }, ctx(T0, new Set(["product.enabled", COMMERCIAL_FLAG]))), { ok: false, reason: "flag_disabled:payments.enabled" });
  assert.deepEqual(startTrial(authorized(t => { t.trial.automaticActivation = false; }), NEW_USER, ctx()), { ok: false, reason: "automatic_trial_activation_disabled" });
});

// ---------------------------------------------------------------------------
// Reference rules: eligibility, exclusivity, invoice totals (authorized fixture terms only)
// ---------------------------------------------------------------------------
test("[C08] trial route: 14-day grant, expiry exactly at the end, then 2,250 Stars one-time first month with disclosure", () => {
  const t = authorized();
  const s = startTrial(t, NEW_USER, ctx());
  assert.equal(s.ok, true);
  assert.deepEqual(s.grant, { kind: "trial", tier: "pro", startsAtMs: T0, endsAtMs: T0 + 14 * DAY });
  const h = s.history;
  assert.equal(effectiveTrialState(h, T0 + 14 * DAY - 1), "active");
  assert.equal(effectiveTrialState(h, T0 + 14 * DAY), "expired");
  assert.deepEqual(firstMonthOffer(t, h, ctx(T0 + 14 * DAY - 1)), { ok: false, reason: "trial_not_completed" });
  const q = firstMonthOffer(t, h, ctx(T0 + 14 * DAY));
  assert.equal(q.ok, true);
  assert.deepEqual([q.amountStars, q.currency, q.recurring, q.subscriptionPeriodSeconds, q.route], [2250, "XTR", false, null, "trial_path"]);
  assert.deepEqual(q.entitlement, { unit: "seconds", amount: RECURRING_PERIOD_SECONDS });
  assert.match(q.disclosure, /second purchase/iu);
});

test("[C09] no-trial route: waiving is final and yields 1,500 Stars one-time first month", () => {
  const t = authorized();
  const w = waiveTrial(t, NEW_USER, ctx());
  assert.equal(w.ok, true);
  assert.equal(w.history.trial.state, "waived");
  assert.equal(w.history.route, "no_trial_path");
  const q = firstMonthOffer(t, w.history, ctx());
  assert.deepEqual([q.ok, q.amountStars, q.recurring, q.route], [true, 1500, false, "no_trial_path"]);
});

test("[C10] one route per user: routes are mutually exclusive, not stackable and never repeatable", () => {
  const t = authorized();
  const trial = startTrial(t, NEW_USER, ctx()).history;
  const waived = waiveTrial(t, NEW_USER, ctx()).history;
  assert.deepEqual(waiveTrial(t, trial, ctx()), { ok: false, reason: "route_not_selectable" }, "trial then waive");
  assert.deepEqual(startTrial(t, waived, ctx()), { ok: false, reason: "trial_not_eligible" }, "waive then trial");
  assert.deepEqual(startTrial(t, trial, ctx()), { ok: false, reason: "trial_not_eligible" }, "second trial");
  const used = { ...waived, firstMonthlyPurchased: true };
  assert.deepEqual(firstMonthOffer(t, used, ctx()), { ok: false, reason: "offer_already_used" }, "repeat discount");
  assert.deepEqual(firstMonthOffer(t, NEW_USER, ctx()), { ok: false, reason: "no_route_selected" });
  const paid = { ...NEW_USER, paidSubscriptions: 1 };
  assert.deepEqual(startTrial(t, paid, ctx()), { ok: false, reason: "trial_not_eligible" }, "paid users are ineligible");
  assert.deepEqual(waiveTrial(t, paid, ctx()), { ok: false, reason: "route_not_selectable" });
  for (const st of ["expired", "waived", "revoked", "ineligible"]) {
    assert.deepEqual(startTrial(t, { ...NEW_USER, trial: { state: st, startedAtMs: null, endsAtMs: null } }, ctx()), { ok: false, reason: "trial_not_eligible" }, st);
  }
});

test("[C11] plan invoices: monthly recurring not sold (owner instruction), quarterly one-time, annual withheld until test-environment evidence", () => {
  const t = authorized();
  // Owner instruction 2026-12-07 ("only disable subscription for now"): the 30-day recurring plan is refused in code.
  assert.deepEqual(planInvoice(t, "monthly", ctx()), { ok: false, reason: "recurring_subscriptions_disabled" });
  assert.equal(t.plans.find(p => p.id === "monthly").subscriptionPeriodSeconds, RECURRING_PERIOD_SECONDS, "the documented period stays in the terms");
  const q = planInvoice(t, "quarterly", ctx());
  assert.deepEqual([q.amountStars, q.recurring, q.subscriptionPeriodSeconds, q.entitlement.amount], [7500, false, null, 3]);
  assert.deepEqual(planInvoice(t, "annual", ctx()), { ok: false, reason: "plan_unverified_in_telegram_test_environment" });
  assert.deepEqual(planInvoice(t, "lifetime", ctx()), { ok: false, reason: "unknown_plan" });
  const verified = authorized(x => { const a = x.plans.find(p => p.id === "annual"); a.telegramAcceptance = "verified_in_test_environment"; a.verificationEvidence = "fixture://test-env-invoice"; });
  assert.equal(planInvoice(verified, "annual", ctx()).amountStars, 24000);
  // An inconsistent route price is refused at quote time too.
  const broken = authorized(x => { x.offers.routes.find(r => r.id === "no_trial_path").firstMonthlyPriceStars = 1000; });
  assert.deepEqual(firstMonthOffer(broken, { ...NEW_USER, route: "no_trial_path" }, ctx()), { ok: false, reason: "offer_price_inconsistent" });
});

// ---------------------------------------------------------------------------
// Readiness: commercial terms only matter once payments are enabled or authorized
// ---------------------------------------------------------------------------
test("[C12] readiness: commercial automation counts as payments; proposed terms and the unverified annual plan block payments", () => {
  assert.equal(environmentCapabilities({ SPATIUM_COMMERCIAL_AUTOMATION_ENABLED: "true" }).payments.enabled, true);
  assert.equal(environmentCapabilities({ SPATIUM_COMMERCIAL_AUTOMATION_ENABLED: "false" }).payments.enabled, false);
  const tracked = { ...fixtureEvidence("qualified", repositoryEvidence({ root: ROOT, env: {} })), origin: "database", mode: "database" };
  const e = { ...tracked, product: { ...tracked.product, contract: { ...tracked.product.contract, subscription: { ...tracked.product.contract.subscription, commercialTerms: proposed() } } } };
  const nowMs = Date.UTC(2027, 5, 1, 12);
  assert.equal(evaluateReadiness(tracked, { nowMs }).releaseReady, true, "authorized terms alone (payments capability neither enabled nor authorized) raise no blocker");
  assert.equal(evaluateReadiness(e, { nowMs }).releaseReady, true, "payments off: no commercial blocker");
  const a = e.authorization;
  const withPayments = { ...e, authorization: { ...a, authorizations: { ...a.authorizations, payments: a.authorizations.collection } } };
  const r = evaluateReadiness(withPayments, { nowMs });
  const byCode = new Map(r.blockers.map(b => [b.code, b]));
  assert.equal(byCode.get("commercial_terms_not_authorized")?.critical, true);
  assert.equal(byCode.get("commercial_terms_not_authorized")?.gate, "release_authorization");
  assert.equal(byCode.get("plan_annual_unverified_in_telegram_test_environment")?.kind, "evidence_missing");
  assert.equal(byCode.has("plan_monthly_unverified_in_telegram_test_environment"), false);
  assert.equal(r.releaseReady, false);
  // The tracked owner-authorized terms clear the terms blocker, but the withheld annual plan stays unverified.
  const trackedWithPayments = { ...tracked, authorization: withPayments.authorization };
  const t2 = new Map(evaluateReadiness(trackedWithPayments, { nowMs }).blockers.map(b => [b.code, b]));
  assert.equal(t2.has("commercial_terms_not_authorized"), false);
  assert.equal(t2.get("plan_annual_unverified_in_telegram_test_environment")?.kind, "evidence_missing");
  const c = e.product.contract;
  const authorizedContract = { ...c, subscription: { ...c.subscription, commercialTerms: authorized(t => { t.trial.automaticActivation = false; const x = t.plans.find(p => p.id === "annual"); x.telegramAcceptance = "verified_in_test_environment"; x.verificationEvidence = "fixture://test-env-invoice"; }) } };
  const ok = evaluateReadiness({ ...withPayments, product: { ...withPayments.product, contract: authorizedContract } }, { nowMs });
  assert.deepEqual(ok.blockers.filter(b => /commercial|plan_/u.test(b.code)), []);
});
