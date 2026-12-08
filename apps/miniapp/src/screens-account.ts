/** Watchlists, settings and the profile/access (plans, trial, Stars purchase) screens. */
import { must, type Result } from "./api.js";
import { emptyNote, type Ctx, type Me, type ScreenDef } from "./app.js";
import { arr, dateOnly, dateTime, num, obj, productLabel, stars, str, venueLabel } from "./format.js";
import { icon } from "./icons.js";
import { href } from "./router.js";
import { h, type VNode } from "./vdom.js";

type R = Readonly<Record<string, unknown>>;
const instKey = (i: R): string => str(i["venue"]) + ":" + str(i["productType"]) + ":" + str(i["symbol"]);
const instLabel = (i: R): string => str(i["symbol"]) + " " + productLabel(i["productType"]) + " · " + venueLabel(i["venue"]);

// ---------------------------------------------------------------------------
// Watchlists (/watchlists)
// ---------------------------------------------------------------------------
interface WatchData { readonly lists: R; readonly instruments: readonly R[] }
export const watchlists: ScreenDef<WatchData> = {
  id: "watchlists",
  title: "Watchlists",
  async load(ctx) {
    const [lists, inst] = await Promise.all([ctx.api.get<R>("/watchlists"), ctx.api.get<R>("/market/instruments")]);
    return { lists: must(lists), instruments: inst.ok ? arr(inst.data["instruments"]) : [] };
  },
  isEmpty: d => arr(d.lists["items"]).length === 0,
  empty: (d, ctx) => h("div", { class: "stack" }, emptyNote("No watchlists yet", "Create a watchlist to follow instruments. In Settings you can limit alerts to your watchlists."), editor(d, ctx, null)),
  view: (d, ctx) => {
    const items = arr(d.lists["items"]);
    const editing = ctx.local["edit"] ?? null;
    return h("div", { class: "stack" },
      h("ul", { class: "list cards" }, items.map(w => h("li", { class: "row" },
        h("span", { class: "more-icon", "aria-hidden": "true" }, icon("watchlists", "icon sm")),
        h("div", { class: "row-main" }, h("strong", null, str(w["name"])), h("div", { class: "muted" }, arr(w["instruments"]).length === 0 ? "No instruments" : arr(w["instruments"]).map(instLabel).join(", "))),
        h("div", { class: "row-side" },
          h("button", { class: "btn small", type: "button", onclick: () => ctx.setLocal({ edit: str(w["watchlistId"]) }) }, "Edit"),
          h("button", { class: "btn small danger", type: "button", "data-delete": str(w["watchlistId"]), disabled: ctx.busy,
            onclick: () => ctx.act("Watchlist deleted.", () => ctx.api.send("DELETE", "/watchlists/" + str(w["watchlistId"])), () => ctx.reload()) }, "Delete"))))),
      items.length < (num(d.lists["max"]) ?? 10) || editing !== null ? editor(d, ctx, editing === null ? null : items.find(w => w["watchlistId"] === editing) ?? null) : h("p", { class: "muted" }, "You have reached the maximum number of watchlists."));
  }
};

function editor(d: WatchData, ctx: Ctx, current: R | null): VNode {
  const selected = new Set(arr(current?.["instruments"]).map(instKey));
  const submit = (e: Event): void => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const name = (form.elements.namedItem("wl-name") as HTMLInputElement).value.trim();
    const picked = d.instruments.filter(i => (form.elements.namedItem("i:" + instKey(i)) as HTMLInputElement | null)?.checked === true)
      .map(i => ({ venue: str(i["venue"]), productType: str(i["productType"]), symbol: str(i["symbol"]) }));
    const body = { name, instruments: picked };
    ctx.act(current === null ? "Watchlist created." : "Watchlist saved.",
      () => (current === null ? ctx.api.send("POST", "/watchlists", body) : ctx.api.send("PUT", "/watchlists/" + str(current["watchlistId"]), body)),
      () => { ctx.setLocal({ edit: null }, true); });
  };
  return h("form", { class: "card form", onsubmit: submit, "aria-label": current === null ? "New watchlist" : "Edit watchlist" },
    h("h2", null, current === null ? "New watchlist" : "Edit " + str(current["name"])),
    h("label", { class: "field", for: "wl-name" }, h("span", null, "Name"), h("input", { id: "wl-name", name: "wl-name", required: true, maxlength: "40", pattern: "[\\p{L}\\p{N} _.\\-]+", value: str(current?.["name"]) })),
    d.instruments.length === 0 ? h("p", { class: "muted" }, "No instruments are published yet.")
      : h("fieldset", { class: "checks" }, h("legend", null, "Instruments"), d.instruments.map(i => h("label", { class: "check" },
        h("input", { type: "checkbox", name: "i:" + instKey(i), checked: selected.has(instKey(i)) }), " " + instLabel(i)))),
    h("div", { class: "pager" },
      h("button", { class: "btn primary", type: "submit", disabled: ctx.busy }, current === null ? "Create" : "Save"),
      current !== null ? h("button", { class: "btn", type: "button", onclick: () => ctx.setLocal({ edit: null }) }, "Cancel") : null));
}

// ---------------------------------------------------------------------------
// Settings (/settings)
// ---------------------------------------------------------------------------
const TIMEZONES = ["UTC", "Europe/London", "Europe/Berlin", "Europe/Istanbul", "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore", "Asia/Tokyo", "Australia/Sydney", "America/New_York", "America/Chicago", "America/Los_Angeles", "America/Sao_Paulo"];
export const settings: ScreenDef<R> = {
  id: "settings",
  title: "Settings",
  load: async ctx => must(await ctx.api.get<R>("/preferences")),
  isEmpty: () => false,
  empty: () => h("div", null),
  view(p, ctx) {
    const a = obj(p["alerts"]), d = obj(p["display"]);
    const quiet = a["quietHoursUtc"] === null ? null : obj(a["quietHoursUtc"]);
    const hours = Array.from({ length: 24 }, (_, i) => i);
    const submit = (e: Event): void => {
      e.preventDefault();
      const f = (e.target as HTMLFormElement).elements;
      const checked = (n: string): boolean => (f.namedItem(n) as HTMLInputElement).checked;
      const val = (n: string): string => (f.namedItem(n) as HTMLInputElement | HTMLSelectElement).value;
      const q = checked("quiet-on") ? { start: Number(val("quiet-start")), end: Number(val("quiet-end")) } : null;
      if (q !== null && q.start === q.end) { ctx.act("", async () => ({ ok: false, failure: { kind: "error", status: 400, code: "quiet_hours_empty", requestId: null } } as Result<unknown>)); return; }
      ctx.act("Settings saved.", () => ctx.api.send("PUT", "/preferences", {
        alerts: { signalLifecycle: checked("a-signals"), reports: checked("a-reports"), watchlistOnly: checked("a-watch"), quietHoursUtc: q },
        display: { timezone: val("d-tz"), compact: checked("d-compact") }
      }), () => { ctx.setLocal({ tz: val("d-tz") }, true); });
    };
    const toggle = (id: string, label: string, on: boolean, hint?: string): VNode => h("label", { class: "check switch", for: id },
      h("span", { class: "check-text" }, h("span", { class: "check-label" }, label), hint === undefined ? null : h("span", { class: "muted block" }, hint)),
      h("input", { type: "checkbox", role: "switch", id, name: id, checked: on }));
    return h("form", { class: "stack form", onsubmit: submit },
      h("fieldset", { class: "card" }, h("legend", null, icon("bell", "icon sm"), "Alerts in the bot chat"),
        toggle("a-signals", "Signal lifecycle alerts", a["signalLifecycle"] === true, "New, entered, stopped and exited signals."),
        toggle("a-reports", "Report alerts", a["reports"] === true, "Daily, weekly, monthly, quarterly and yearly reports."),
        toggle("a-watch", "Only for my watchlists", a["watchlistOnly"] === true),
        toggle("quiet-on", "Quiet hours (UTC)", quiet !== null, "Non-urgent alerts wait until quiet hours end."),
        h("div", { class: "filters" },
          h("label", { class: "field", for: "quiet-start" }, h("span", null, "From"), h("select", { id: "quiet-start", name: "quiet-start" }, hours.map(x => h("option", { value: String(x), selected: x === (num(quiet?.["start"]) ?? 22) }, String(x).padStart(2, "0") + ":00")))),
          h("label", { class: "field", for: "quiet-end" }, h("span", null, "To"), h("select", { id: "quiet-end", name: "quiet-end" }, hours.map(x => h("option", { value: String(x), selected: x === (num(quiet?.["end"]) ?? 7) }, String(x).padStart(2, "0") + ":00")))))),
      h("fieldset", { class: "card" }, h("legend", null, icon("settings", "icon sm"), "Display"),
        h("label", { class: "field", for: "d-tz" }, h("span", null, "Time zone"), h("select", { id: "d-tz", name: "d-tz" }, (TIMEZONES.includes(str(d["timezone"])) ? TIMEZONES : [str(d["timezone"]), ...TIMEZONES]).map(z => h("option", { value: z, selected: z === str(d["timezone"]) }, z)))),
        toggle("d-compact", "Compact lists", d["compact"] === true)),
      h("button", { class: "btn primary block-btn", type: "submit", id: "settings-save", disabled: ctx.busy }, "Save"),
      h("p", { class: "fine" }, "You can also stop all alerts from the bot with /stop."));
  }
};

// ---------------------------------------------------------------------------
// Profile and access (/account): tier, trial, plans, one-time Stars purchases
// ---------------------------------------------------------------------------
interface AccountData { readonly me: Me | null; readonly access: R; readonly plans: Result<R> }
export const profileAccess: ScreenDef<AccountData> = {
  id: "profile_access",
  title: "Account",
  async load(ctx) {
    const [access, plans] = await Promise.all([ctx.api.get<R>("/access"), ctx.api.get<R>("/access/plans")]);
    return { me: ctx.me, access: must(access), plans };
  },
  isEmpty: () => false,
  empty: () => h("div", null),
  view(d, ctx) {
    const a = d.access;
    const trial = obj(a["trial"]);
    const offer = a["offer"] === null ? null : obj(a["offer"]);
    const plans = d.plans.ok ? arr(d.plans.data["plans"]) : [];
    const confirm = ctx.local["confirm"] ?? null;
    const kv = (k: string, v: string): VNode => h("div", { class: "kv" }, h("dt", null, k), h("dd", null, v));
    const canBuy = a["paymentsEnabled"] === true && a["commercialEnabled"] === true;
    return h("div", { class: "stack" },
      h("div", { class: "card profile" },
        h("div", { class: "profile-head" },
          h("span", { class: "profile-avatar", "aria-hidden": "true" }, (d.me?.displayName ?? "S").trim().charAt(0).toUpperCase() || "S"),
          h("div", { class: "profile-name" }, h("h2", null, d.me?.displayName ?? "Your account"), h("span", { class: str(a["tier"]) === "pro" ? "tier pro" : "tier" }, str(a["tier"]) === "pro" ? "PRO" : "FREE"))),
        h("dl", { class: "kvs" },
          kv("Plan", str(a["tier"]) === "pro" ? "Pro" : "Free"),
          kv("Pro until", a["proUntil"] === null ? (str(a["tier"]) === "pro" ? "No end date" : "—") : dateTime(a["proUntil"], ctx.local["tz"] ?? "UTC")),
          kv("Trial", trialText(trial)),
          kv("Roles", (d.me?.roles ?? []).join(", ") || "user"))),
      h("p", { class: "fine", id: "recurring-note" }, str(obj(a["recurringSubscriptions"])["note"]) || ""),
      !canBuy ? h("p", { class: "callout" }, icon("lock", "icon sm"), h("span", null, "Purchases are not available right now.")) : null,
      // Trial (14 days) — only when not started and the user has not chosen the no-trial route.
      canBuy && str(trial["state"]) === "eligible" && a["route"] === null ? h("div", { class: "card promo" },
        h("span", { class: "promo-badge" }, icon("gift", "icon xs"), "14-day trial"),
        h("h2", null, "Try Pro free for 14 days"),
        h("p", null, "No payment is taken. When the trial ends you return to the free plan unless you buy. After the trial you can buy your first month at 25% off (2,250 Stars) once."),
        h("div", { class: "pager col" },
          h("button", { class: "btn primary", type: "button", id: "trial-start", disabled: ctx.busy, onclick: () => ctx.act("Your 14-day trial has started.", () => ctx.api.send("POST", "/access/trial", {}), () => ctx.reload()) }, "Start free trial"),
          h("button", { class: "btn", type: "button", id: "trial-waive", disabled: ctx.busy, onclick: () => ctx.setLocal({ confirm: "waive" }) }, "Skip trial — 50% off first month"))) : null,
      confirm === "waive" ? h("div", { class: "card confirm", role: "dialog", "aria-labelledby": "waive-title" },
        h("h2", { id: "waive-title" }, "Skip the free trial?"),
        h("p", null, "You give up the 14-day trial for good. In return you can buy your first month of Pro once for 1,500 Stars (50% off). The two offers cannot be combined."),
        h("div", { class: "pager" },
          h("button", { class: "btn primary", type: "button", id: "waive-confirm", disabled: ctx.busy, onclick: () => ctx.act("Trial skipped. Your 50% first-month offer is ready.", () => ctx.api.send("POST", "/access/trial/waive", {}), () => ctx.setLocal({ confirm: null }, true)) }, "Skip trial"),
          h("button", { class: "btn", type: "button", onclick: () => ctx.setLocal({ confirm: null }) }, "Cancel"))) : null,
      canBuy && offer !== null && offer["available"] === true ? purchaseCard(ctx, "first_month", "Introductory first month", num(offer["priceStars"]), str(offer["disclosure"]), str(offer["continuation"]), confirm) : null,
      h("section", { class: "plans", "aria-labelledby": "plans-title" },
        h("div", { class: "section-head" }, h("h2", { id: "plans-title" }, "SPATIUM Pro plans")),
        !d.plans.ok ? h("p", { class: "muted" }, "Plans are unavailable right now.")
          : h("ul", { class: "plan-list" }, plans.map(p => {
            const live = p["available"] === true && canBuy;
            return h("li", { class: live ? "plan" : "plan off" },
              h("div", { class: "plan-main" },
                h("span", { class: "plan-name" }, str(p["label"])),
                h("span", { class: "plan-price" }, icon("star", "icon star"), stars(p["priceStars"])),
                h("span", { class: "plan-terms muted" }, String(num(p["billingMonths"]) ?? 1) + " month" + (num(p["billingMonths"]) === 1 ? "" : "s") + " · " + (p["delivery"] === "recurring_subscription" ? "monthly subscription — not offered at this time" : "one-time, does not renew"))),
              h("div", { class: "plan-side" }, live
                ? h("button", { class: "btn small primary", type: "button", "data-plan": str(p["planId"]), onclick: () => ctx.setLocal({ confirm: "plan:" + str(p["planId"]) }) }, "Buy")
                : h("span", { class: "chip" }, planReason(p))));
          }))),
      ...plans.filter(p => confirm === "plan:" + str(p["planId"])).map(p => purchaseCard(ctx, str(p["planId"]), str(p["label"]), num(p["priceStars"]),
        "One-time payment of " + stars(p["priceStars"]) + " for " + String(num(p["billingMonths"]) ?? 1) + " months of SPATIUM Pro. It does not renew automatically; access ends at the end of the period unless you buy again.", "", "plan:" + str(p["planId"]))),
      arr(a["grants"]).length === 0 ? null : h("div", { class: "card" }, h("h2", null, "Access history"),
        h("ul", { class: "list" }, arr(a["grants"]).map(g => h("li", { class: "row" }, h("span", { class: "row-main" }, str(g["source"]).replace(/_/gu, " ") + " · " + str(g["state"])), h("span", { class: "row-side muted" }, dateOnly(g["startsAt"]) + " → " + (g["endsAt"] === null ? "open" : dateOnly(g["endsAt"]))))))),
      arr(a["orders"]).length === 0 ? null : h("div", { class: "card" }, h("h2", null, "Payments"),
        h("ul", { class: "list" }, arr(a["orders"]).map(o => h("li", { class: "row" }, h("span", { class: "row-main" }, str(o["planId"]) + " · " + stars(o["amountStars"])), h("span", { class: "row-side muted" }, str(o["state"]).replace(/_/gu, " ")))))),
      h("p", { class: "fine" }, "Payments are made in Telegram Stars through Telegram. For payment questions use /paysupport in the bot."),
      h("button", { class: "btn quiet block-btn", type: "button", id: "logout", onclick: () => ctx.act("Signed out.", () => ctx.api.send("DELETE", "/session"), () => { ctx.api.signOutLocally(); ctx.navigate("/welcome"); }) }, "Sign out of this Mini App"));
  }
};

function trialText(t: R): string {
  const s = str(t["state"]);
  if (s === "active") return "Active until " + dateOnly(t["endsAt"]);
  if (s === "expired") return "Used (ended " + dateOnly(t["endsAt"]) + ")";
  if (s === "waived") return "Skipped (no-trial offer chosen)";
  if (s === "revoked") return "Ended early";
  if (s === "ineligible") return "Not available";
  return "Available";
}

function planReason(p: R): string {
  const r = str(p["reason"]);
  if (r.includes("evidence") || r.includes("unverified") || r.includes("annual")) return "Coming later";
  if (r.includes("recurring")) return "Not offered";
  if (r.includes("payments")) return "Unavailable";
  return "Unavailable";
}

/** The disclosure is shown and confirmed before any invoice exists (AC-COM-05). */
function purchaseCard(ctx: Ctx, planId: string, title: string, price: number | null, disclosure: string, continuation: string, confirm: string | null): VNode {
  const key = planId === "first_month" ? "offer" : "plan:" + planId;
  if (confirm !== key) {
    return h("div", { class: "card promo" }, h("span", { class: "promo-badge" }, icon("gift", "icon xs"), "Introductory offer"), h("h2", null, title),
      h("p", { class: "plan-price lg" }, icon("star", "icon star"), stars(price), h("span", { class: "muted" }, " · one-time")),
      h("button", { class: "btn primary block-btn", type: "button", id: "offer-review", onclick: () => ctx.setLocal({ confirm: key }) }, "Review offer"));
  }
  const pay = (): void => ctx.act<R>("", () => ctx.api.send("POST", "/access/invoices", planId === "first_month" ? { planId: "monthly", offer: "first_month" } : { planId }), async inv => {
    const status = await ctx.tg.openInvoice(str(inv["invoiceUrl"]));
    ctx.tg.haptic(status === "paid" ? "success" : status === "cancelled" ? "warning" : "error");
    ctx.setLocal({ confirm: null, payment: status }, true);
  });
  return h("div", { class: "card confirm", role: "dialog", "aria-labelledby": "pay-title", "data-confirm": key },
    h("span", { class: "confirm-icon", "aria-hidden": "true" }, icon("star", "icon star")),
    h("h2", { id: "pay-title" }, title + " — " + stars(price)),
    h("p", { class: "disclosure", id: "pay-disclosure" }, disclosure),
    continuation === "" ? null : h("p", { class: "muted" }, continuation),
    h("p", { class: "fine" }, "Payment is in Telegram Stars. Access is granted after Telegram confirms the payment. " + "Purchases do not renew automatically."),
    h("div", { class: "pager col" },
      h("button", { class: "btn primary", type: "button", id: "pay-confirm", disabled: ctx.busy, onclick: pay }, "Pay " + stars(price)),
      h("button", { class: "btn", type: "button", onclick: () => ctx.setLocal({ confirm: null }) }, "Cancel")));
}

export { href };
