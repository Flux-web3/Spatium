import assert from "node:assert/strict";
import test from "node:test";

import {
  NEW_USER, ORDER_ID_PATTERN, RECURRING_SUBSCRIPTIONS_ENABLED, FakePaymentProvider, decidePreCheckout, effectiveFeatures, effectiveFlags, effectiveTier,
  entitled, entitlementEndMs, featureMap, firstMonthDisclosure, firstMonthOffer, flagDefs, grantActive, grantState, loadProductContract, matchPayment,
  orderFromQuote, planInvoice, recurringEnabled, sellablePlanIds, startTrial, starsInvoiceLinkParams, waiveTrial
} from "../../packages/product/dist/index.js";

const contract = loadProductContract();
const terms = contract.subscription.commercialTerms;
const features = featureMap(contract);
const T0 = Date.UTC(2027, 0, 31, 12, 0, 0);
const DAY = 86_400_000;
const ALL_FLAGS = new Set(contract.flags.map(f => f.id));
const ctx = (nowMs = T0, flags = ALL_FLAGS) => ({ nowMs, flags });
const user = (over = {}) => ({ status: "active", roles: ["user"], grants: [], subscriptions: [], ...over });
const grant = (over = {}) => ({ grantId: "gr_x", kind: "purchase", tier: "pro", startsAtMs: T0, endsAtMs: T0 + 30 * DAY, revokedAtMs: null, ...over });

// ---------------------------------------------------------------------------
// AC-ACC-01: default-deny feature matrix (independent expectation vs implementation)
// ---------------------------------------------------------------------------
test("[P-ACC-01] AC-ACC-01: every feature x tier x status x flag x data-gate combination matches the entitlement rule", () => {
  let n = 0;
  const flagIds = contract.flags.map(f => f.id);
  const flagSets = [new Set(), ALL_FLAGS, ...flagIds.map(off => new Set(flagIds.filter(f => f !== off)))];
  for (const [id, f] of features) {
    for (const tier of ["free", "pro"]) for (const status of ["active", "suspended"]) for (const flags of flagSets) for (const rights of [true, false]) {
      const u = user({ status, grants: tier === "pro" ? [grant()] : [] });
      const expected = status === "active" && f.requiresFlags.every(x => flags.has(x)) && f.tiers.includes(tier) && (f.dataGate !== "publication_rights" || rights);
      assert.equal(entitled(features, flags, { publicationRights: rights }, u, id, T0 + DAY).ok, expected, [id, tier, status, [...flags].join(","), rights].join(" "));
      n++;
    }
  }
  assert.ok(n > 500, "matrix size " + n);
  assert.deepEqual(entitled(features, ALL_FLAGS, { publicationRights: true }, user(), "no.such.feature", T0), { ok: false, reason: "feature_unknown" });
});

test("[P-ACC-02] flags: an unreadable flag store turns everything off; contract defaults leave the product off", () => {
  assert.equal(effectiveFlags(flagDefs(contract), null).size, 0);
  const defaults = effectiveFlags(flagDefs(contract), new Map());
  assert.deepEqual([...defaults].sort(), ["commercial.automation.enabled", "payments.enabled"]);
  assert.equal(defaults.has("product.enabled"), false);
  assert.deepEqual(effectiveFeatures(features, defaults, { publicationRights: true }, user({ grants: [grant()] }), T0 + DAY), [], "no feature is reachable with default flags");
  const override = effectiveFlags(flagDefs(contract), new Map([["payments.enabled", false], ["product.enabled", true]]));
  assert.equal(override.has("payments.enabled"), false);
  assert.equal(override.has("product.enabled"), true);
});

test("[P-ACC-03] AC-ACC-03 / AC-COM-06: entitlement boundaries are exact and half-open; revocation is immediate", () => {
  const g = grant();
  assert.equal(grantActive(g, T0 - 1), false);
  assert.equal(grantActive(g, T0), true);
  assert.equal(grantActive(g, g.endsAtMs - 1), true);
  assert.equal(grantActive(g, g.endsAtMs), false);
  assert.equal(grantState(g, g.endsAtMs), "expired");
  const r = grant({ revokedAtMs: T0 + DAY });
  assert.equal(grantActive(r, T0 + DAY - 1), true);
  assert.equal(grantActive(r, T0 + DAY), false);
  assert.equal(grantState(r, T0 + DAY), "revoked");
  assert.equal(effectiveTier(user({ grants: [g] }), g.endsAtMs - 1), "pro");
  assert.equal(effectiveTier(user({ grants: [g] }), g.endsAtMs), "free");
  assert.equal(effectiveTier(user({ status: "suspended", grants: [g] }), T0 + 1), "free", "suspension removes paid access");
  // Calendar months clamp to the month's last day; seconds are exact.
  assert.equal(new Date(entitlementEndMs(Date.UTC(2027, 0, 31, 12), { unit: "utc_calendar_months", amount: 1 })).toISOString(), "2027-02-28T12:00:00.000Z");
  assert.equal(new Date(entitlementEndMs(Date.UTC(2027, 10, 30, 12), { unit: "utc_calendar_months", amount: 3 })).toISOString(), "2028-02-29T12:00:00.000Z");
  assert.equal(entitlementEndMs(T0, { unit: "seconds", amount: 2_592_000 }), T0 + 30 * DAY);
  const trial = startTrial(terms, NEW_USER, ctx());
  assert.equal(trial.grant.endsAtMs - trial.grant.startsAtMs, 14 * DAY);
});

// ---------------------------------------------------------------------------
// Commercial terms as tracked (owner-authorized; recurring disabled; annual withheld)
// ---------------------------------------------------------------------------
test("[P-COM-01] recurring subscriptions are disabled in code and by the tracked terms; only quarterly is sold at full price", () => {
  assert.equal(RECURRING_SUBSCRIPTIONS_ENABLED, false);
  assert.equal(recurringEnabled(terms), false);
  assert.equal(recurringEnabled({ ...terms, recurringSubscriptions: { status: "enabled", reason: "x" } }), false, "the code constant wins over configuration");
  assert.deepEqual(sellablePlanIds(terms), ["quarterly"]);
  assert.deepEqual(planInvoice(terms, "monthly", ctx()), { ok: false, reason: "recurring_subscriptions_disabled" });
  assert.deepEqual(planInvoice(terms, "annual", ctx()), { ok: false, reason: "plan_unverified_in_telegram_test_environment" });
  assert.deepEqual(planInvoice(terms, "lifetime", ctx()), { ok: false, reason: "unknown_plan" });
  const q = planInvoice(terms, "quarterly", ctx());
  assert.equal(q.ok, true);
  assert.deepEqual([q.amountStars, q.currency, q.recurring, q.subscriptionPeriodSeconds], [7500, "XTR", false, null]);
  assert.deepEqual(q.entitlement, { unit: "utc_calendar_months", amount: 3 });
});

test("[P-COM-02] AC-COM-01/02/03: trial and no-trial routes are exclusive and price the first month exactly", () => {
  const t = startTrial(terms, NEW_USER, ctx());
  assert.equal(t.ok, true);
  assert.equal(t.history.route, "trial_path");
  assert.deepEqual(startTrial(terms, t.history, ctx()), { ok: false, reason: "trial_not_eligible" }, "one trial, ever");
  assert.deepEqual(waiveTrial(terms, t.history, ctx()), { ok: false, reason: "route_not_selectable" }, "routes never stack");
  assert.deepEqual(firstMonthOffer(terms, t.history, ctx(T0 + 14 * DAY - 1)), { ok: false, reason: "trial_not_completed" });
  const afterTrial = firstMonthOffer(terms, t.history, ctx(T0 + 14 * DAY));
  assert.deepEqual([afterTrial.ok, afterTrial.amountStars, afterTrial.route, afterTrial.recurring], [true, 2250, "trial_path", false]);
  const w = waiveTrial(terms, NEW_USER, ctx());
  assert.equal(w.ok, true);
  assert.deepEqual(startTrial(terms, w.history, ctx()), { ok: false, reason: "trial_not_eligible" });
  const noTrial = firstMonthOffer(terms, w.history, ctx());
  assert.deepEqual([noTrial.amountStars, noTrial.route, noTrial.entitlement.amount], [1500, "no_trial_path", 2_592_000]);
  assert.deepEqual(firstMonthOffer(terms, { ...w.history, firstMonthlyPurchased: true }, ctx()), { ok: false, reason: "offer_already_used" });
  assert.deepEqual(firstMonthOffer(terms, NEW_USER, ctx()), { ok: false, reason: "no_route_selected" });
});

test("[P-COM-03] the first-month disclosure never implies the disabled subscription can be bought or converts automatically", () => {
  const d = firstMonthDisclosure(terms);
  assert.match(d, /one-time purchase/u);
  assert.match(d, /does not renew/u);
  assert.match(d, /second purchase/u);
  assert.match(d, /monthly subscription is not currently offered/u);
  assert.match(d, /quarterly plan is available as a one-time purchase instead/u);
  assert.doesNotMatch(d, /renews every 30 days|automatic/iu);
  const o = firstMonthOffer(terms, waiveTrial(terms, NEW_USER, ctx()).history, ctx());
  assert.equal(o.disclosure, d);
  assert.deepEqual(o.continuation, { planId: "monthly", available: false, alternatives: ["quarterly"] });
});

test("[P-COM-04] AC-COM-07: nothing commercial happens without the flags, and invoices need payments.enabled", () => {
  const noCommercial = new Set(["product.enabled", "payments.enabled"]);
  assert.deepEqual(startTrial(terms, NEW_USER, ctx(T0, noCommercial)), { ok: false, reason: "flag_disabled:commercial.automation.enabled" });
  assert.deepEqual(startTrial(terms, NEW_USER, ctx(T0, new Set(["commercial.automation.enabled"]))), { ok: false, reason: "flag_disabled:product.enabled" });
  assert.deepEqual(planInvoice(terms, "quarterly", ctx(T0, new Set(["product.enabled", "commercial.automation.enabled"]))), { ok: false, reason: "flag_disabled:payments.enabled" });
  const proposed = { ...terms, status: "proposed", authorization: null };
  assert.deepEqual(planInvoice(proposed, "quarterly", ctx()), { ok: false, reason: "commercial_terms_not_authorized" });
});

// ---------------------------------------------------------------------------
// Payments (AC-COM-04, AC-COM-05, AC-PAY-02, AC-PAY-04)
// ---------------------------------------------------------------------------
const quote = planInvoice(terms, "quarterly", ctx());
const order = (over = {}) => ({ ...orderFromQuote(quote, { userId: "usr_a", telegramUserId: "777", nowMs: T0, provider: "fake_provider" }), ...over });

test("[P-PAY-01] AC-COM-04/05: a one-time XTR invoice with exactly one price, the contract amount and no subscription period", () => {
  const o = order();
  assert.match(o.orderId, ORDER_ID_PATTERN);
  assert.equal(o.expiresAtMs - o.createdAtMs, 1_800_000);
  const p = starsInvoiceLinkParams(o);
  assert.equal(p.currency, "XTR");
  assert.equal(p.prices.length, 1);
  assert.equal(p.prices[0].amount, 7500);
  assert.equal(p.payload, o.orderId);
  assert.equal("subscription_period" in p, false);
  assert.ok(p.title.length >= 1 && p.title.length <= 32);
  assert.ok(p.description.length >= 1 && p.description.length <= 255);
  assert.match(p.description, /does not renew/u);
  const fm = firstMonthOffer(terms, waiveTrial(terms, NEW_USER, ctx()).history, ctx());
  const fmo = orderFromQuote(fm, { userId: "usr_a", telegramUserId: "777", nowMs: T0, provider: "fake_provider" });
  const fp = starsInvoiceLinkParams(fmo);
  assert.equal(fp.prices[0].amount, 1500);
  assert.match(fp.description, /second purchase/u);
  assert.throws(() => orderFromQuote({ ...quote, recurring: true }, { userId: "u", telegramUserId: "1", nowMs: T0, provider: "fake_provider" }), /recurring/u);
  assert.throws(() => starsInvoiceLinkParams({ ...o, recurring: true }), /recurring/u);
  assert.throws(() => orderFromQuote({ ...quote, amountStars: 7500.5 }, { userId: "u", telegramUserId: "1", nowMs: T0, provider: "fake_provider" }), /positive integer/u);
});

test("[P-PAY-02] AC-PAY-02/04: pre-checkout re-validates everything; payments off declines every query", () => {
  const o = order();
  const q = (over = {}) => ({ id: "pcq", fromTelegramUserId: "777", currency: "XTR", totalAmount: 7500, invoicePayload: o.orderId, ...over });
  assert.deepEqual(decidePreCheckout(q(), o, T0 + 1, true), { ok: true });
  const reason = (...a) => decidePreCheckout(...a).reason;
  assert.equal(reason(q(), o, T0 + 1, false), "payments_disabled");
  assert.equal(reason(q({ invoicePayload: "ord_bad" }), o, T0 + 1, true), "order_unknown");
  assert.equal(reason(q(), null, T0 + 1, true), "order_unknown");
  assert.equal(reason(q(), { ...o, state: "paid" }, T0 + 1, true), "order_not_pending");
  assert.equal(reason(q(), o, o.expiresAtMs, true), "order_expired");
  assert.equal(reason(q({ currency: "USD" }), o, T0 + 1, true), "currency_mismatch");
  assert.equal(reason(q({ totalAmount: 7499 }), o, T0 + 1, true), "amount_mismatch");
  assert.equal(reason(q({ fromTelegramUserId: "778" }), o, T0 + 1, true), "payer_mismatch");
  assert.equal(reason(q(), { ...o, recurring: true }, T0 + 1, true), "recurring_subscriptions_disabled");
  for (const d of [decidePreCheckout(q({ totalAmount: 1 }), o, T0, true), decidePreCheckout(q(), o, T0, false)]) assert.ok(d.message.length > 0 && d.message.length <= 255);
});

test("[P-PAY-03] AC-PAY-04: entitlement only for a successful_payment that matches the stored order exactly", () => {
  const o = order();
  const pay = (over = {}) => ({ fromTelegramUserId: "777", currency: "XTR", totalAmount: 7500, invoicePayload: o.orderId, telegramPaymentChargeId: "ch_1", providerPaymentChargeId: null, isRecurring: false, subscriptionExpirationDate: null, ...over });
  assert.equal(matchPayment(pay(), o).ok, true);
  assert.equal(matchPayment(pay(), { ...o, state: "expired" }).ok, true, "Telegram confirmed payment of an expired order is honoured");
  for (const [p, ord, reason] of [[pay(), null, "order_unknown"], [pay({ currency: "XTR2" }), o, "currency_mismatch"], [pay({ totalAmount: 7501 }), o, "amount_mismatch"],
    [pay({ fromTelegramUserId: "1" }), o, "payer_mismatch"], [pay({ isRecurring: true }), o, "recurring_not_sold"], [pay(), { ...o, state: "paid" }, "order_not_pending"], [pay(), { ...o, state: "refunded" }, "order_not_pending"]]) {
    assert.deepEqual(matchPayment(p, ord), { ok: false, reason, flag: true });
  }
});

test("[P-PAY-04] the fake provider exists only in the test environment", async () => {
  assert.throws(() => new FakePaymentProvider("production"), /test-only/u);
  assert.throws(() => new FakePaymentProvider("telegram_test"), /test-only/u);
  const f = new FakePaymentProvider("test");
  const url = await f.createInvoiceLink(order());
  assert.match(url, /^https:\/\/t\.me\/\$fake_invoice_ord_/u);
  assert.equal(f.calls[0].op, "createInvoiceLink");
});
