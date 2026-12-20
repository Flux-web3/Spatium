/** Watchlists, settings and the profile/access screens (plans, trial and Stars purchases appear only once payments are released). */
import { must, type Result } from "./api.js";
import { emptyNote, isThemePref, shadowBanner, type Ctx, type Me, type ScreenDef, type ThemePref } from "./app.js";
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
  empty: (d, ctx) => h("div", { class: "stack" }, shadowBanner(), emptyNote("No watchlists yet", "Create a watchlist to follow instruments. You can limit volume alerts to your selected watchlists in your profile settings."), editor(d, ctx, null)),
  view: (d, ctx) => {
    const items = arr(d.lists["items"]);
    const editing = ctx.local["edit"] ?? null;
    return h("div", { class: "stack" },
      shadowBanner(),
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
  const search = String(ctx.local["watchlistSearch"] ?? "").trim().toLowerCase();
  const venue = String(ctx.local["watchlistVenue"] ?? "");
  const product = String(ctx.local["watchlistProduct"] ?? "");
  const visible = d.instruments.filter(i =>
    (search === "" || str(i["symbol"]).toLowerCase().includes(search)) &&
    (venue === "" || str(i["venue"]) === venue) &&
    (product === "" || str(i["productType"]) === product)
  );
  const submit = (e: Event): void => {
    e.preventDefault();
    const form = e.target as HTMLFormElement;
    const name = (form.elements.namedItem("wl-name") as HTMLInputElement).value.trim();
    const picked = d.instruments.filter(i => (form.elements.namedItem("i:" + instKey(i)) as HTMLInputElement | null)?.checked === true)
      .map(i => ({ venue: str(i["venue"]), productType: str(i["productType"]), symbol: str(i["symbol"]) }));
    const body = { name, instruments: picked };
    ctx.act(current === null ? "Watchlist created." : "Watchlist saved.",
      () => (current === null ? ctx.api.send("POST", "/watchlists", body) : ctx.api.send("PUT", "/watchlists/" + str(current["watchlistId"]), body)),
      () => { ctx.setLocal({ edit: null, watchlistSearch: null, watchlistVenue: null, watchlistProduct: null }, true); });
  };
  return h("form", { class: "card form", onsubmit: submit, "aria-label": current === null ? "New watchlist" : "Edit watchlist" },
    h("h2", null, current === null ? "New watchlist" : "Edit " + str(current["name"])),
    h("label", { class: "field", for: "wl-name" }, h("span", null, "Name"), h("input", { id: "wl-name", name: "wl-name", required: true, maxlength: "40", pattern: "[\\p{L}\\p{N} _.\\-]+", placeholder: "e.g. Core watchlist", value: str(current?.["name"]) })),
    h("p", { class: "muted fine" }, "Up to 50 instruments per watchlist · maximum 10 watchlists."),
    h("label", { class: "field", for: "watchlist-search" }, h("span", null, "Find instruments"),
      h("input", { id: "watchlist-search", type: "search", placeholder: "Search by symbol", value: String(ctx.local["watchlistSearch"] ?? ""), oninput: (e: Event) => ctx.setLocal({ watchlistSearch: (e.target as HTMLInputElement).value }) })),
    h("div", { class: "filters" },
      h("label", { class: "field", for: "watchlist-venue" }, h("span", null, "Exchange"),
        h("select", { id: "watchlist-venue", onchange: (e: Event) => ctx.setLocal({ watchlistVenue: (e.target as HTMLSelectElement).value || null }) },
          [["", "All exchanges"], ["binance", "Binance"], ["bybit", "Bybit"]].map(([v,t]) => h("option", { value: v, selected: v === venue }, t)))),
      h("label", { class: "field", for: "watchlist-product" }, h("span", null, "Market type"),
        h("select", { id: "watchlist-product", onchange: (e: Event) => ctx.setLocal({ watchlistProduct: (e.target as HTMLSelectElement).value || null }) },
          [["", "All markets"], ["spot", "Spot"], ["linear_perpetual", "Perpetual"]].map(([v,t]) => h("option", { value: v, selected: v === product }, t))))),
    h("p", { class: "muted meta-line", role: "status" }, "Showing " + visible.length + " of " + d.instruments.length + " instruments · " + selected.size + " selected"),
    d.instruments.length === 0 ? h("p", { class: "muted" }, "The scanner catalogue is currently unavailable. Try again when market coverage is restored.")
      : visible.length === 0 ? emptyNote("No matching instruments", "Change or clear your search and filters.")
      : h("fieldset", { class: "checks" }, h("legend", null, "Select instruments"), visible.map(i => h("label", { class: "check" },
        h("input", { type: "checkbox", name: "i:" + instKey(i), checked: selected.has(instKey(i)), disabled: !selected.has(instKey(i)) && selected.size >= 50 }), " " + instLabel(i)))),
    selected.size >= 50 ? h("p", { class: "fine" }, "You have reached the 50-instrument limit. Remove an instrument before adding another.") : null,
    h("div", { class: "pager" },
      h("button", { class: "btn primary", type: "submit", disabled: ctx.busy }, current === null ? "Create" : "Save"),
      current !== null ? h("button", { class: "btn", type: "button", onclick: () => ctx.setLocal({ edit: null, watchlistSearch: null, watchlistVenue: null, watchlistProduct: null }) }, "Cancel") : null));
}

// ---------------------------------------------------------------------------
// Settings (/settings)
// ---------------------------------------------------------------------------
const THEMES: readonly (readonly [ThemePref, string])[] = [["system", "System"], ["light", "Light"], ["dark", "Dark"]];
const themeOf = (v: string): ThemePref => (isThemePref(v) ? v : "system");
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
    const availableWindows = arr(p["availableVolumeProfiles"]).map(v => num(obj(v)["windowMinutes"])).filter((v): v is number => v !== null && v >= 30);
    const targetWindows = [...new Set([30, 60, 240, 1440, ...availableWindows])].sort((a,b) => a-b);
    const target = (windowMinutes: number): R => {
      const saved = arr(a["volumeTargets"]).map(obj).find(t => num(t["windowMinutes"]) === windowMinutes);
      if (saved !== undefined) return saved;
      const profile = arr(p["availableVolumeProfiles"]).map(obj).find(t => num(t["windowMinutes"]) === windowMinutes);
      return { enabled: false, minMultiple: num(profile?.["alertMultiple"]) ?? 3, minTurnoverUsdt: 0,
        minBaselineSamples: num(profile?.["minBaselineSamples"]) ?? 3, scope: "all",
        cooldownMinutes: num(profile?.["cooldownMinutes"]) ?? 60 };
    };
    const submit = (e: Event): void => {
      e.preventDefault();
      const f = (e.target as HTMLFormElement).elements;
      const checked = (n: string): boolean => (f.namedItem(n) as HTMLInputElement).checked;
      const val = (n: string): string => (f.namedItem(n) as HTMLInputElement | HTMLSelectElement).value;
      const q = checked("quiet-on") ? { start: Number(val("quiet-start")), end: Number(val("quiet-end")) } : null;
      if (q !== null && q.start === q.end) { ctx.act("", async () => ({ ok: false, failure: { kind: "error", status: 400, code: "quiet_hours_empty", requestId: null } } as Result<unknown>)); return; }
      const volumeTargets = targetWindows.map(windowMinutes => ({
        windowMinutes, enabled: checked("v-on-" + windowMinutes),
        minMultiple: Number(val("v-multiple-" + windowMinutes)),
        minTurnoverUsdt: Number(val("v-turnover-" + windowMinutes)),
        minBaselineSamples: Number(val("v-samples-" + windowMinutes)),
        scope: val("v-scope-" + windowMinutes),
        cooldownMinutes: Number(val("v-cooldown-" + windowMinutes))
      }));
      ctx.act("Settings saved.", () => ctx.api.send("PUT", "/preferences", {
        alerts: { signalLifecycle: checked("a-signals"), reports: checked("a-reports"), volumeSurges: checked("a-volume"), watchlistOnly: checked("a-watch"), quietHoursUtc: q, volumeTargets, maxVolumeAlertsPerHour: Number(val("v-max-hour")) },
        display: { timezone: val("d-tz"), compact: checked("d-compact"), theme: themeOf(val("d-theme")) }
      }), () => { ctx.setLocal({ tz: val("d-tz") }, true); });
    };
    const toggle = (id: string, label: string, on: boolean, hint?: string): VNode => h("label", { class: "check switch", for: id },
      h("span", { class: "check-text" }, h("span", { class: "check-label" }, label), hint === undefined ? null : h("span", { class: "muted block" }, hint)),
      h("input", { type: "checkbox", role: "switch", id, name: id, checked: on }));
    return h("form", { class: "stack form", onsubmit: submit },
      shadowBanner(),
      h("fieldset", { class: "card" }, h("legend", null, icon("alert", "icon sm"), "Personal volume targets"),
        h("p", { class: "muted" }, "These rules only filter alerts sent to you. They do not change the shared scanner. You can add a personal target for any enabled scanner interval; the scanner's baseline method and lookback remain shared."),
        h("label", { class: "field", for: "v-max-hour" }, h("span", null, "Maximum volume alerts per hour (1–100)"),
          h("input", { id: "v-max-hour", name: "v-max-hour", type: "number", min: "1", max: "100", step: "1", required: true, value: String(num(a["maxVolumeAlertsPerHour"]) ?? 20) })),
        targetWindows.map(windowMinutes => {
          const t = target(windowMinutes);
          const profile = arr(p["availableVolumeProfiles"]).map(obj).find(v => num(v["windowMinutes"]) === windowMinutes);
          const label = windowMinutes < 60 ? windowMinutes + " minutes" : windowMinutes === 60 ? "1 hour" : windowMinutes === 240 ? "4 hours" : windowMinutes === 1440 ? "1 day" : windowMinutes % 60 === 0 ? (windowMinutes / 60) + " hours" : windowMinutes + " minutes";
          return h("div", { class: "card stack volume-target" },
            h("p", { class: "muted" }, str(profile?.["label"]) || "Scanner interval " + label + " · " + str(profile?.["baselineMode"])),
            toggle("v-on-" + windowMinutes, label + " window", t["enabled"] !== false, "Alert only when this scanner window meets your threshold."),
            h("div", { class: "filters" },
              h("label", { class: "field", for: "v-multiple-" + windowMinutes }, h("span", null, "Minimum surge (×)"),
                h("input", { id: "v-multiple-" + windowMinutes, name: "v-multiple-" + windowMinutes, type: "number", min: "1.5", max: "20", step: "0.1", required: true, value: String(num(t["minMultiple"]) ?? 2) })),
              h("label", { class: "field", for: "v-cooldown-" + windowMinutes }, h("span", null, "Cooldown (minutes)"),
                h("input", { id: "v-cooldown-" + windowMinutes, name: "v-cooldown-" + windowMinutes, type: "number", min: "0", max: "1440", step: "5", required: true, value: String(num(t["cooldownMinutes"]) ?? 60) })),
              h("label", { class: "field", for: "v-turnover-" + windowMinutes }, h("span", null, "Minimum turnover (USDT)"),
                h("input", { id: "v-turnover-" + windowMinutes, name: "v-turnover-" + windowMinutes, type: "number", min: "0", step: "100", required: true, value: String(num(t["minTurnoverUsdt"]) ?? 0) })),
              h("label", { class: "field", for: "v-samples-" + windowMinutes }, h("span", null, "Minimum baseline samples"),
                h("input", { id: "v-samples-" + windowMinutes, name: "v-samples-" + windowMinutes, type: "number", min: "1", max: "1000", step: "1", required: true, value: String(num(t["minBaselineSamples"]) ?? 3) })),
              h("label", { class: "field", for: "v-scope-" + windowMinutes }, h("span", null, "Alert coverage"),
                h("select", { id: "v-scope-" + windowMinutes, name: "v-scope-" + windowMinutes },
                  h("option", { value: "all", selected: t["scope"] !== "watchlists" }, "All scanned markets"),
                  h("option", { value: "watchlists", selected: t["scope"] === "watchlists" }, "Only my watchlists")))));
        })),
      h("fieldset", { class: "card" }, h("legend", null, icon("bell", "icon sm"), "Alerts in the bot chat"),
        toggle("a-signals", "Signal lifecycle alerts", a["signalLifecycle"] === true, "New, entered, stopped and exited signals."),
        toggle("a-volume", "Volume-surge alerts", a["volumeSurges"] !== false, "Alerts compare each enabled scanner interval with its own historical baseline. Configure the available window thresholds above."),
        toggle("a-reports", "Report alerts", a["reports"] === true, "Daily, weekly, monthly, quarterly and yearly reports."),
        toggle("a-watch", "Only for my watchlists", a["watchlistOnly"] === true),
        toggle("quiet-on", "Quiet hours (UTC)", quiet !== null, "Non-urgent alerts wait until quiet hours end."),
        h("div", { class: "filters" },
          h("label", { class: "field", for: "quiet-start" }, h("span", null, "From"), h("select", { id: "quiet-start", name: "quiet-start" }, hours.map(x => h("option", { value: String(x), selected: x === (num(quiet?.["start"]) ?? 22) }, String(x).padStart(2, "0") + ":00")))),
          h("label", { class: "field", for: "quiet-end" }, h("span", null, "To"), h("select", { id: "quiet-end", name: "quiet-end" }, hours.map(x => h("option", { value: String(x), selected: x === (num(quiet?.["end"]) ?? 7) }, String(x).padStart(2, "0") + ":00")))))),
      h("fieldset", { class: "card" }, h("legend", null, icon("settings", "icon sm"), "Display"),
        h("label", { class: "field", for: "d-tz" }, h("span", null, "Time zone"), h("select", { id: "d-tz", name: "d-tz" }, (TIMEZONES.includes(str(d["timezone"])) ? TIMEZONES : [str(d["timezone"]), ...TIMEZONES]).map(z => h("option", { value: z, selected: z === str(d["timezone"]) }, z)))),
        h("div", { class: "field" }, h("span", { id: "d-theme-label" }, "Appearance"),
          h("div", { class: "theme-picker", role: "radiogroup", "aria-labelledby": "d-theme-label" }, THEMES.map(([v, label]) => {
            const on = (ctx.theme ?? themeOf(str(d["theme"]))) === v;
            return h("label", { class: on ? "theme-opt on" : "theme-opt", for: "d-theme-" + v },
              h("input", { type: "radio", id: "d-theme-" + v, name: "d-theme", value: v, checked: on, onchange: () => ctx.setTheme?.(v) }),
              h("span", { class: "theme-swatch t-" + v, "aria-hidden": "true" }, h("span", null), h("span", null), h("span", null)),
              h("span", { class: "theme-name" }, label));
          })),
          h("span", { class: "muted" }, "System follows your Telegram theme.")),
        toggle("d-compact", "Compact lists", d["compact"] === true)),
      h("button", { class: "btn primary block-btn", type: "submit", id: "settings-save", disabled: ctx.busy }, "Save"),
      h("p", { class: "fine" }, "You can also stop all alerts from the bot with /stop."));
  }
};

// ---------------------------------------------------------------------------
// Profile and access (/account): tier, access history, coupon codes and — only once payments are released —
// trial, plans and one-time Stars purchases. While payments are locked no price, plan, trial or payment
// wording is shown at all.
// ---------------------------------------------------------------------------
interface AccountData { readonly me: Me | null; readonly access: R; readonly plans: Result<R> | null }
const paymentsOpen = (a: R): boolean => a["paymentsEnabled"] === true && a["commercialEnabled"] === true;
export const profileAccess: ScreenDef<AccountData> = {
  id: "profile_access",
  title: "Account",
  async load(ctx) {
    const access = must(await ctx.api.get<R>("/access"));
    return { me: ctx.me, access, plans: paymentsOpen(access) ? await ctx.api.get<R>("/access/plans") : null };
  },
  isEmpty: () => false,
  empty: () => h("div", null),
  view(d, ctx) {
    const a = d.access;
    const canBuy = paymentsOpen(a) && d.plans !== null;
    const kv = (k: string, v: string): VNode => h("div", { class: "kv" }, h("dt", null, k), h("dd", null, v));
    const pro = str(a["tier"]) === "pro";
    return h("div", { class: "stack" },
      shadowBanner(),
      h("div", { class: "card profile" },
        h("div", { class: "profile-head" },
          h("span", { class: "profile-avatar", "aria-hidden": "true" }, (d.me?.displayName ?? "S").trim().charAt(0).toUpperCase() || "S"),
          h("div", { class: "profile-name" }, h("h2", null, d.me?.displayName ?? "Your account"), h("span", { class: pro ? "tier pro" : "tier" }, pro ? "PRO" : "FREE"))),
        h("dl", { class: "kvs" },
          kv("Access", pro ? "Pro" : "Free"),
          kv("Pro until", a["proUntil"] === null ? (pro ? "No end date" : "—") : dateTime(a["proUntil"], ctx.local["tz"] ?? "UTC")),
          canBuy ? kv("Trial", trialText(obj(a["trial"]))) : null,
          kv("Roles", (d.me?.roles ?? []).join(", ") || "user"))),
      h("div", { class: "card stack" }, h("h2", null, "Your preferences"), h("p", { class: "muted" }, "Manage volume-surge alerts, signal notifications, quiet hours and display settings."), h("a", { class: "btn block-btn", href: href("/settings") }, icon("settings", "icon sm"), " Settings"), h("a", { class: "btn block-btn", href: href("/watchlists") }, icon("watchlists", "icon sm"), " Manage watchlists")),
      a["couponsEnabled"] === true ? redeemForm(ctx) : null,
      canBuy ? commerce(d, ctx) : null,
      arr(a["grants"]).length === 0 ? null : h("div", { class: "card" }, h("h2", null, "Access history"),
        h("ul", { class: "list" }, arr(a["grants"]).map(g => h("li", { class: "row" }, h("span", { class: "row-main" }, grantLabel(g) + " · " + str(g["state"])), h("span", { class: "row-side muted" }, dateOnly(g["startsAt"]) + " → " + (g["endsAt"] === null ? "open" : dateOnly(g["endsAt"]))))))),
      h("button", { class: "btn quiet block-btn", type: "button", id: "logout", onclick: () => ctx.act("Signed out.", () => ctx.api.send("DELETE", "/session"), () => { ctx.api.signOutLocally(); ctx.navigate("/welcome"); }) }, "Sign out of this Mini App"));
  }
};

function grantLabel(g: R): string {
  const s = str(g["source"]);
  if (s === "promotional_grant") return "Promotional access";
  if (s === "trial") return "Trial";
  return s.replace(/_/gu, " ");
}

/** Coupon codes give Pro for a fixed number of days; no payment is involved. */
function redeemForm(ctx: Ctx): VNode {
  const submit = (e: Event): void => {
    e.preventDefault();
    const input = (e.target as HTMLFormElement).elements.namedItem("coupon-code") as HTMLInputElement;
    const code = input.value.trim();
    ctx.act<R>("", () => ctx.api.send("POST", "/access/coupons", { code }), r => {
      input.value = "";
      ctx.setLocal({ redeemed: "Code accepted: Pro for " + String(num(r["proDays"]) ?? 0) + " days." }, true);
    });
  };
  const done = ctx.local["redeemed"] ?? null;
  return h("form", { class: "card form", onsubmit: submit, "aria-labelledby": "redeem-title" },
    h("h2", { id: "redeem-title" }, icon("gift", "icon sm"), "Redeem a code"),
    done === null ? null : h("p", { class: "callout ok", role: "status" }, done),
    h("label", { class: "field", for: "coupon-code" }, h("span", null, "Code"),
      h("input", { id: "coupon-code", name: "coupon-code", required: true, minlength: "4", maxlength: "40", autocomplete: "off", autocapitalize: "characters", spellcheck: "false", pattern: "[A-Za-z0-9 _\\-]+" })),
    h("button", { class: "btn primary", type: "submit", id: "redeem-submit", disabled: ctx.busy }, "Redeem"));
}

/** Trial, offers, plans and payments — rendered only when payments are released. */
function commerce(d: AccountData, ctx: Ctx): VNode {
  const a = d.access;
  const trial = obj(a["trial"]);
  const offer = a["offer"] === null ? null : obj(a["offer"]);
  const plansRes = d.plans;
  const plans = plansRes !== null && plansRes.ok ? arr(plansRes.data["plans"]) : [];
  const confirm = ctx.local["confirm"] ?? null;
  return h("div", { class: "stack" },
    h("p", { class: "fine", id: "recurring-note" }, str(obj(a["recurringSubscriptions"])["note"]) || ""),
    str(trial["state"]) === "eligible" && a["route"] === null ? h("div", { class: "card promo" },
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
    offer !== null && offer["available"] === true ? purchaseCard(ctx, "first_month", "Introductory first month", num(offer["priceStars"]), str(offer["disclosure"]), str(offer["continuation"]), confirm) : null,
    h("section", { class: "plans", "aria-labelledby": "plans-title" },
      h("div", { class: "section-head" }, h("h2", { id: "plans-title" }, "SPATIUM Pro plans")),
      plansRes === null || !plansRes.ok ? h("p", { class: "muted" }, "Plans are unavailable right now.")
        : h("ul", { class: "plan-list" }, plans.map(p => {
          const live = p["available"] === true;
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
    arr(a["orders"]).length === 0 ? null : h("div", { class: "card" }, h("h2", null, "Payments"),
      h("ul", { class: "list" }, arr(a["orders"]).map(o => h("li", { class: "row" }, h("span", { class: "row-main" }, str(o["planId"]) + " · " + stars(o["amountStars"])), h("span", { class: "row-side muted" }, str(o["state"]).replace(/_/gu, " ")))))),
    h("p", { class: "fine" }, "Payments are made in Telegram Stars through Telegram. For payment questions use /paysupport in the bot."));
}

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
