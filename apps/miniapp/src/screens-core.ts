/** Onboarding, home, market, signals, signal detail, performance, reports and methodology screens. */
import { must, type Result } from "./api.js";
import { emptyNote, hasFeature, sectionHead, shadowBanner, type Ctx, type Me, type ScreenDef } from "./app.js";
import { avatar, icon, mark, type IconName } from "./icons.js";
import { NOT_ADVICE, SHADOW, arr, dateOnly, dateTime, num, obj, outcomeLabel, pctText, periodLabel, productLabel, rateText, statusLabel, str, venueLabel } from "./format.js";
import { href } from "./router.js";
import { h, type VNode } from "./vdom.js";

type R = Readonly<Record<string, unknown>>;
const tz = (ctx: Ctx): string => ctx.local["tz"] ?? "UTC";

// ---------------------------------------------------------------------------
// Onboarding (/welcome): disclaimer and consent
// ---------------------------------------------------------------------------
export const onboarding: ScreenDef<{ me: Me | null }> = {
  id: "onboarding",
  title: "Welcome to SPATIUM",
  load: async ctx => ({ me: ctx.me }),
  isEmpty: () => false,
  empty: () => h("div", null),
  view: ({ me }, ctx) => h("div", { class: "stack welcome" },
    h("div", { class: "welcome-hero", "aria-hidden": "true" },
      h("span", { class: "orbit-ring r1" }), h("span", { class: "orbit-ring r2" }), mark("mark xxl")),
    h("p", { class: "lead" }, "SPATIUM publishes rule-based crypto signals for Binance and Bybit spot and linear perpetual markets, and tracks how each one would have played out."),
    h("div", { class: "card disclaimer", role: "note" },
      h("h2", null, "Before you continue"),
      h("ul", { class: "points" },
        point("signals", "Signals are informational only. They are not financial advice or a recommendation to trade."),
        point("flask", "All performance is SHADOW / SIMULATED: hypothetical outcomes computed from published rules. No trades are executed and no live trading results are shown."),
        point("alert", "Simulated results have limitations, including costs, slippage and data gaps, and do not predict future results."),
        point("key", "SPATIUM never asks for exchange keys, never places orders and never holds funds."))),
    me !== null && me.consented
      ? h("div", { class: "stack" }, h("p", { class: "ok" }, icon("check", "icon xs"), " You have accepted version " + me.consentVersion + " of the disclaimer."), h("a", { class: "btn primary block-btn", href: href("/") }, "Open dashboard"))
      : h("div", { class: "cta-dock" }, h("button", { class: "btn primary block-btn", type: "button", id: "consent-accept", disabled: ctx.busy, onclick: () => ctx.act<R>("Thanks — you're all set.", () => ctx.api.send("POST", "/consent", {}), d => { ctx.setMe(d as unknown as Me); ctx.navigate("/"); }) }, "I understand and accept")),
    h("p", { class: "fine center" }, NOT_ADVICE))
};

function point(i: IconName, text: string): VNode {
  return h("li", null, h("span", { class: "point-icon", "aria-hidden": "true" }, icon(i, "icon sm")), h("span", null, text));
}

// ---------------------------------------------------------------------------
// Shared signal rendering
// ---------------------------------------------------------------------------
export function dirPill(direction: unknown): VNode {
  const short = direction === "short";
  const t = str(direction).toUpperCase();
  return h("span", { class: "dir " + (short ? "short" : "long") }, t === "" ? null : icon(short ? "down" : "up", "icon xs"), t || "—");
}

export function statusBadge(status: unknown): VNode {
  return h("span", { class: "status s-" + str(status) }, h("span", { class: "dot", "aria-hidden": "true" }), statusLabel(status));
}

export function signalRow(s: R): VNode {
  const id = str(s["publicId"]);
  return h("li", { class: "row sig" },
    h("a", { class: "row-link", href: href("/signals/" + id), "data-signal": id },
      avatar(str(s["symbol"])),
      h("span", { class: "row-main" },
        h("span", { class: "sym" }, h("strong", null, str(s["symbol"])), " ", h("span", { class: "chip" }, productLabel(s["productType"]))),
        h("span", { class: "muted meta" }, venueLabel(s["venue"]) + " · " + str(s["timeframe"]))),
      h("span", { class: "row-side stacked" },
        dirPill(s["direction"]),
        h("span", { class: "side-sub" }, statusBadge(s["status"]),
          s["delayed"] === true ? h("span", { class: "chip warn", title: "Free access: active signals are shown after a delay" }, icon("clock", "icon xs"), "Delayed") : null))));
}

const signedClass = (v: unknown): string => (typeof v === "string" && Number(v) < 0 ? "neg" : typeof v === "string" && Number(v) > 0 ? "pos" : "flat");

// ---------------------------------------------------------------------------
// Home (/)
// ---------------------------------------------------------------------------
interface HomeData { readonly market: Result<R>; readonly active: Result<R>; readonly perf: Result<R> }
const section = <T>(r: Result<T>): T | null => (r.ok ? r.data : null);

export const home: ScreenDef<HomeData> = {
  id: "home",
  title: "Dashboard",
  async load(ctx) {
    const [market, active, perf] = await Promise.all([ctx.api.get<R>("/market/overview"), ctx.api.get<R>("/signals", { view: "active", limit: "5" }), ctx.api.get<R>("/performance/summary")]);
    // If every section failed the same way (offline, session ended), surface that as the screen state.
    if (!market.ok && !active.ok && !perf.ok) must(market);
    return { market, active, perf };
  },
  isEmpty: d => arr(section(d.market)?.["instruments"]).length === 0 && arr(section(d.active)?.["items"]).length === 0 && arr(section(d.perf)?.["periods"]).length === 0,
  empty: (_d, ctx) => h("div", { class: "stack" }, shadowBanner(), emptyNote("Scanner is preparing coverage", "No scanner instruments are currently available. Signals and reports will appear only after they are produced from eligible market data."), sectionHead("Explore"), moreGrid()),
  view(d, ctx) {
    const market = section(d.market), active = section(d.active), perf = section(d.perf);
    const periods = arr(perf?.["periods"]);
    const p0 = periods[0];
    const scanner = obj(market?.["scanner"]);
    const scannerState = str(scanner["state"]);
    return h("div", { class: "stack" },
      shadowBanner(),
      h("div", { class: "tiles" },
        h("a", { class: "tile hero", href: href("/performance") },
          h("span", { class: "hero-orbit", "aria-hidden": "true" }, h("span", null), h("span", null)),
          h("span", { class: "tile-k" }, p0 !== undefined ? periodLabel(p0["kind"]) + " net (sim.)" : "Performance"),
          h("span", { class: "tile-v " + (d.perf.ok && p0 !== undefined ? signedClass(p0["netReturnPct"]) : "flat") }, d.perf.ok ? (p0 !== undefined ? pctText(p0["netReturnPct"]) : "—") : "—"),
          h("span", { class: "hero-foot" }, d.perf.ok ? (p0 !== undefined && str(p0["label"]) !== "" ? str(p0["label"]) + " · hypothetical" : "Hypothetical outcomes") : "Performance data is currently unavailable", icon("chevron", "icon xs"))),
        h("a", { class: "tile", href: href("/signals") }, h("span", { class: "tile-icon" }, icon("signals", "icon sm")), h("span", { class: "tile-k" }, "Active signals"), h("span", { class: "tile-v", "data-metric": "active-count" }, active === null ? "—" : String(arr(active["items"]).length) + (active["nextCursor"] !== null ? "+" : ""))),
        h("a", { class: "tile", href: href("/market") }, h("span", { class: "tile-icon" }, icon("market", "icon sm")), h("span", { class: "tile-k" }, "Instruments"), h("span", { class: "tile-v" }, market === null ? "—" : String(arr(market["instruments"]).length)))),
      market === null ? h("p", { class: "muted" }, "Scanner coverage is currently unavailable.")
        : h("div", { class: "card stack" },
          h("h2", null, "Scanner coverage"),
          h("p", null, String(num(scanner["eligibleInstruments"]) ?? arr(market["instruments"]).length) + " eligible instruments across supported spot and perpetual markets."),
          h("p", { class: "muted" }, "Last successful collection: " + (scanner["lastSuccessfulCollectionAt"] === null ? "not yet recorded" : dateTime(scanner["lastSuccessfulCollectionAt"], tz(ctx))) + " · status: " + (scannerState || "unknown"))),
      sectionHead("Latest active signals", { path: "/signals", label: "See all" }),
      active === null ? h("p", { class: "muted" }, "Active signals are currently unavailable.")
        : arr(active["items"]).length === 0 ? h("p", { class: "muted" }, "No active signals right now.")
          : h("ul", { class: "list cards" }, arr(active["items"]).map(signalRow)),
      active !== null && active["realTime"] === false ? h("p", { class: "callout" }, icon("clock", "icon sm"), h("span", null, "Free access: active signals appear after a delay. ", h("a", { href: href("/account") }, "Your access"))) : null,
      sectionHead("Explore"),
      moreGrid(),
      h("p", { class: "fine" }, NOT_ADVICE));
  }
};

function moreGrid(): VNode {
  const items: [string, string, IconName, string][] = [["/market", "Market", "market", "Coverage"], ["/watchlists", "Watchlists", "watchlists", "Your lists"], ["/fundamentals", "Fundamentals", "reports", "Event context"], ["/methodology", "Methodology", "methodology", "How it works"]];
  return h("nav", { class: "more", "aria-label": "More" }, items.map(([p, t, i, sub]) => h("a", { class: "more-item", href: href(p) },
    h("span", { class: "more-icon" }, icon(i, "icon sm")), h("span", { class: "more-text" }, h("span", { class: "more-title" }, t), h("span", { class: "more-sub" }, sub)))));
}

// ---------------------------------------------------------------------------
// Market (/market)
// ---------------------------------------------------------------------------
export const market: ScreenDef<R> = {
  id: "market",
  title: "Market",
  load: async ctx => must(await ctx.api.get<R>("/market/overview")),
  isEmpty: d => arr(d["instruments"]).length === 0,
  empty: () => h("div", { class: "stack" }, shadowBanner(), emptyNote("Scanner catalogue unavailable", "The market catalogue is independent of published signals. If this persists, scanner coverage may be paused or unavailable.")),
  view: (d, ctx) => {
    const all = arr(d["instruments"]);
    const query = String(ctx.local["marketSearch"] ?? "").trim().toLowerCase();
    const venue = String(ctx.local["marketVenue"] ?? "");
    const product = String(ctx.local["marketProduct"] ?? "");
    const coverage = String(ctx.local["marketCoverage"] ?? "");
    const sort = String(ctx.local["marketSort"] ?? "symbol");
    const filtered = all.filter(i =>
      (query === "" || str(i["symbol"]).toLowerCase().includes(query)) &&
      (venue === "" || str(i["venue"]) === venue) &&
      (product === "" || str(i["productType"]) === product) &&
      (coverage === "" || (coverage === "ready"
        ? ["complete", "scanner_ready"].includes(str(i["dataQuality"]))
        : str(i["dataQuality"]) !== "complete" && str(i["dataQuality"]) !== "scanner_ready"))
    );
    const rows = [...filtered].sort((x,y) => {
      if (sort === "venue") return venueLabel(x["venue"]).localeCompare(venueLabel(y["venue"])) || str(x["symbol"]).localeCompare(str(y["symbol"]));
      if (sort === "product") return productLabel(x["productType"]).localeCompare(productLabel(y["productType"])) || str(x["symbol"]).localeCompare(str(y["symbol"]));
      return str(x["symbol"]).localeCompare(str(y["symbol"]));
    });
    const priceFeed = obj(d["priceFeed"]);
    const priceAsOf = str(priceFeed["asOf"]);
    const priceCount = all.filter(i => i["priceStatus"] === "live").length;
    const priceCell = (i: R): VNode => {
      const raw = str(i["lastPrice"]);
      const n = Number(raw);
      const price = raw !== "" && Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: 8 }) : "—";
      return h("span", { class: "market-price" },
        h("strong", null, price),
        h("span", { class: "muted meta " + (Number(i["change24h"]) < 0 ? "neg" : "pos") }, i["change24h"] === null || i["change24h"] === undefined ? (i["priceType"] === "mark" ? "Mark · 24h n/a" : "Price unavailable") : pctText(i["change24h"]) + " · 24h"));
    };
    return h("div", { class: "stack" },
      shadowBanner(),
      h("div", { class: "market-live-head" },
        h("div", null,
          h("p", { class: "muted meta-line" }, icon("signals", "icon xs"), priceCount + " of " + all.length + " instruments priced · " + (priceAsOf === "" ? "feed unavailable" : "updated " + dateTime(priceAsOf, tz(ctx)))),
          h("p", { class: "fine" }, "Live exchange ticker snapshots · refresh to fetch the latest prices. Signal performance remains SHADOW / SIMULATED.")),
        h("button", { class: "btn small", type: "button", onclick: () => ctx.reload() }, icon("clock", "icon xs"), "Refresh")),
      priceFeed["binancePerpetualState"] !== "live"
        ? h("p", { class: "callout" }, icon("alert", "icon sm"), h("span", null, "Binance Perpetual prices are unavailable. Binance's official Futures endpoint returned a location-eligibility restriction from the current access region. Binance Spot and both Bybit markets remain available; SPATIUM does not route around exchange location controls."))
        : priceCount === 0 ? h("p", { class: "callout" }, icon("alert", "icon sm"), h("span", null, "Live price feeds are temporarily unavailable. Instrument discovery and scanner status remain available.")) : null,
      h("p", { class: "muted meta-line" }, icon("clock", "icon xs"), "Scanner data as of " + dateTime(d["asOf"], tz(ctx)) + " · " + str(d["dataClass"])),
      h("label", { class: "field", for: "market-search" }, h("span", null, "Search instruments"),
        h("input", { id: "market-search", type: "search", placeholder: "Search by symbol", value: String(ctx.local["marketSearch"] ?? ""), oninput: (e: Event) => ctx.setLocal({ marketSearch: (e.target as HTMLInputElement).value }) })),
      h("div", { class: "filters" },
        select("market-venue", "Exchange", venue, [["", "All exchanges"], ["binance", "Binance"], ["bybit", "Bybit"]], v => ctx.setLocal({ marketVenue: v || null })),
        select("market-product", "Market type", product, [["", "All markets"], ["spot", "Spot"], ["linear_perpetual", "Perpetual"]], v => ctx.setLocal({ marketProduct: v || null })),
        select("market-coverage", "Scanner status", coverage, [["", "All statuses"], ["ready", "Ready"], ["degraded", "Needs attention"]], v => ctx.setLocal({ marketCoverage: v || null })),
        select("market-sort", "Sort by", sort, [["symbol", "Symbol A–Z"], ["venue", "Exchange"], ["product", "Market type"]], v => ctx.setLocal({ marketSort: v }))),
      h("p", { class: "muted meta-line", role: "status" }, "Showing " + rows.length + " of " + all.length + " instruments"),
      rows.length === 0 ? emptyNote("No matching instruments", "Change or clear your search and filters to see more of the scanner catalogue.") :
        h("ul", { class: "list cards", "aria-label": "Instruments" }, rows.map(i => h("li", { class: "row inst" },
          avatar(str(i["symbol"])),
          h("span", { class: "row-main" },
            h("span", { class: "sym" }, h("strong", null, str(i["symbol"])), " ", h("span", { class: "chip" }, productLabel(i["productType"]))),
            h("span", { class: "muted meta" }, venueLabel(i["venue"]) + (str(i["lastIssuedAt"]) === "" ? " · scanner monitored" : " · last signal " + dateOnly(i["lastIssuedAt"])))),
          h("span", { class: "row-side stacked" },
            priceCell(i),
            h("span", { class: "count" }, h("strong", null, String(num(i["active"]) ?? 0)), " active"),
            h("span", { class: i["dataQuality"] === "complete" || i["dataQuality"] === "scanner_ready" ? "chip ok" : "chip warn" }, str(i["dataQuality"])))))))
  }
};

// ---------------------------------------------------------------------------
// Signals (/signals): active/history tabs, filters, keyset pagination
// ---------------------------------------------------------------------------
export const signals: ScreenDef<R> = {
  id: "signals",
  title: "Signals",
  load: async ctx => must(await ctx.api.get<R>("/signals", { view: ctx.local["view"] ?? "active", venue: ctx.local["venue"], productType: ctx.local["productType"], outcome: ctx.local["view"] === "history" ? ctx.local["outcome"] : undefined, cursor: ctx.local["cursor"], limit: "20" })),
  isEmpty: d => arr(d["items"]).length === 0,
  empty: (d, ctx) => h("div", { class: "stack" }, signalControls(ctx), shadowBanner(), emptyNote(ctx.local["view"] === "history" ? "No signals match" : "No active signals", ctx.local["view"] === "history" ? "Try clearing the filters." : "The scanner is monitoring eligible markets. Signals appear only when a strategy qualifies on completed market data; no placeholder signals are created." + (d["realTime"] === false ? " With free access they appear after a delay." : ""))),
  view: (d, ctx) => h("div", { class: "stack" },
    signalControls(ctx),
    shadowBanner(),
    h("ul", { class: "list cards" }, arr(d["items"]).map(signalRow)),
    h("div", { class: "pager" },
      ctx.local["cursor"] !== undefined ? h("button", { class: "btn", type: "button", onclick: () => ctx.setLocal({ cursor: null }, true) }, "First page") : null,
      typeof d["nextCursor"] === "string" ? h("button", { class: "btn", type: "button", id: "signals-next", onclick: () => ctx.setLocal({ cursor: d["nextCursor"] as string }, true) }, "Next page") : null),
    d["realTime"] === false ? h("p", { class: "callout" }, icon("clock", "icon sm"), h("span", null, "Free access: active signals appear after a delay.")) : null)
};

function select(id: string, label: string, value: string, options: readonly [string, string][], onChange: (v: string) => void): VNode {
  return h("label", { class: "field", for: id }, h("span", null, label),
    h("select", { id, onchange: (e: Event) => onChange((e.target as HTMLSelectElement).value) }, options.map(([v, t]) => h("option", { value: v, selected: v === value }, t))));
}

function signalControls(ctx: Ctx): VNode {
  const view = ctx.local["view"] ?? "active";
  const tab = (v: string, t: string): VNode => h("button", { class: view === v ? "tab active" : "tab", type: "button", role: "tab", "aria-selected": view === v ? "true" : "false", id: "tab-" + v, onclick: () => ctx.setLocal({ view: v, cursor: null, outcome: null }, true) }, t);
  return h("div", { class: "stack" },
    h("div", { class: "tabs seg", role: "tablist", "aria-label": "Signal view" }, tab("active", "Active"), tab("history", "History")),
    h("div", { class: "filters" },
      select("f-venue", "Venue", ctx.local["venue"] ?? "", [["", "All"], ["binance", "Binance"], ["bybit", "Bybit"]], v => ctx.setLocal({ venue: v || null, cursor: null }, true)),
      select("f-product", "Market", ctx.local["productType"] ?? "", [["", "All"], ["spot", "Spot"], ["linear_perpetual", "Perp"]], v => ctx.setLocal({ productType: v || null, cursor: null }, true)),
      view === "history" ? select("f-outcome", "Outcome", ctx.local["outcome"] ?? "", [["", "All"], ["win", "Win"], ["loss", "Loss"], ["breakeven", "Breakeven"], ["not_filled", "Not filled"]], v => ctx.setLocal({ outcome: v || null, cursor: null }, true)) : null));
}

// ---------------------------------------------------------------------------
// Signal detail (/signals/:publicId)
// ---------------------------------------------------------------------------
interface DetailData { readonly detail: R; readonly lifecycle: Result<R> }
export const signalDetail: ScreenDef<DetailData> = {
  id: "signal_detail",
  title: "Signal",
  async load(ctx, route) {
    const id = route.params["publicId"] ?? "";
    const [detail, lifecycle] = await Promise.all([ctx.api.get<R>("/signals/" + id), ctx.api.get<R>("/signals/" + id + "/lifecycle")]);
    return { detail: must(detail), lifecycle };
  },
  isEmpty: d => str(obj(d.detail["signal"])["publicId"]) === "",
  empty: () => emptyNote("Signal unavailable", "This signal is not in the current publication."),
  view(d, ctx) {
    const s = obj(d.detail["signal"]);
    const outcome = d.detail["outcome"] === null ? null : obj(d.detail["outcome"]);
    const ev = obj(d.detail["evidence"]);
    const entry = d.detail["entryZone"] === null ? null : obj(d.detail["entryZone"]);
    const kv = (k: string, v: string): VNode => h("div", { class: "kv" }, h("dt", null, k), h("dd", null, v));
    const targets = arr<string>(d.detail["targets"]);
    return h("div", { class: "stack" },
      shadowBanner(str(d.detail["label"]) || SHADOW),
      h("div", { class: "card instrument" },
        h("div", { class: "inst-head" },
          avatar(str(s["symbol"]), "lg"),
          h("div", { class: "inst-title" },
            h("h2", null, str(s["symbol"]) + " ", h("span", { class: "chip" }, productLabel(s["productType"]))),
            h("p", { class: "muted" }, venueLabel(s["venue"]) + " · " + str(s["timeframe"]) + " · " + str(s["strategy"]) + " " + str(s["strategyVersion"]))),
          h("div", { class: "inst-badges" }, dirPill(s["direction"]), statusBadge(s["status"]))),
        ladder(entry === null ? null : str(entry["low"]), entry === null ? null : str(entry["high"]), str(d.detail["stopLoss"]), targets, s["direction"] === "short"),
        h("dl", { class: "kvs" },
          kv("Status", statusLabel(s["status"])),
          kv("Issued", dateTime(s["issuedAt"], tz(ctx))),
          kv("Entry reference", entry === null ? "—" : str(entry["low"]) === str(entry["high"]) ? str(entry["low"]) : str(entry["low"]) + " – " + str(entry["high"])),
          kv("Stop-loss", str(d.detail["stopLoss"]) || "—"),
          kv("Targets", targets.length === 0 ? "Rule-based exit (no fixed target)" : targets.join(", ")),
          kv("Invalidation", str(obj(d.detail["invalidation"])["description"]))),
        s["delayed"] === true ? h("p", { class: "fine" }, "Shown with the free-access delay.") : null),
      outcome === null ? null : h("div", { class: "card" },
        h("h2", null, "Hypothetical outcome"),
        h("div", { class: "stats" },
          stat("Net (sim.)", pctText(outcome["netReturnPct"]), signedClass(outcome["netReturnPct"])),
          stat("Gross (sim.)", pctText(outcome["grossReturnPct"]), signedClass(outcome["grossReturnPct"])),
          stat("R multiple", str(outcome["rMultiple"]) || "—", signedClass(outcome["rMultiple"]))),
        h("dl", { class: "kvs" },
          kv("Result", outcomeLabel(s["outcome"])),
          kv("Net return (simulated)", pctText(outcome["netReturnPct"])),
          kv("Gross return (simulated)", pctText(outcome["grossReturnPct"])),
          kv("R multiple", str(outcome["rMultiple"]) || "—"),
          kv("Exit reason", str(outcome["exitReason"]) || "—"),
          kv("Resolved", dateTime(outcome["resolvedAt"], tz(ctx))),
          kv("Cost coverage", str(outcome["costScenario"])))),
      h("div", { class: "card" },
        h("h2", null, "Lifecycle"),
        !d.lifecycle.ok ? h("p", { class: "muted" }, "Lifecycle is unavailable right now.")
          : h("ol", { class: "timeline" }, arr(d.lifecycle.data["events"]).map((e, i, all) => h("li", { class: i === all.length - 1 ? "last" : null },
            h("span", { class: "tl-dot", "aria-hidden": "true" }),
            h("div", { class: "tl-body" },
              h("strong", null, cap(str(e["type"]).replace(/_/gu, " "))), h("span", { class: "muted tl-time" }, dateTime(e["at"], tz(ctx))),
              Object.keys(obj(e["fields"])).length === 0 ? null : h("div", { class: "tl-fields mono" }, Object.entries(obj(e["fields"])).map(([k, v]) => k + ": " + String(v)).join(" · ")))))),
        d.lifecycle.ok ? h("p", { class: "fine" }, str(d.lifecycle.data["note"])) : null),
      h("div", { class: "card" },
        h("h2", null, "Evidence"),
        h("dl", { class: "kvs" }, kv("Data class", str(ev["dataClass"])), kv("Net completeness", str(ev["coverage"])), kv("Fill model", str(ev["fillModel"])), kv("Config", str(ev["snapshotRef"])),
          kv("Flags", arr<string>(ev["flags"]).length === 0 ? "none" : arr<string>(ev["flags"]).join(", ")))),
      h("p", { class: "fine" }, str(d.detail["disclaimer"]) || NOT_ADVICE),
      h("a", { class: "btn block-btn", href: href("/signals") }, "All signals"));
  }
};

const cap = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);

function stat(k: string, v: string, tone: string): VNode {
  return h("div", { class: "stat" }, h("span", { class: "stat-v " + tone }, v), h("span", { class: "stat-k" }, k));
}

/**
 * Price ladder: stop, entry zone and targets placed on one axis so the
 * risk/reward geometry reads at a glance. Positions come from the published
 * levels; nothing is re-computed and no current price is shown.
 */
function ladder(low: string | null, high: string | null, stop: string, targets: readonly string[], short: boolean): VNode | null {
  const lo = Number(low), hi = Number(high), st = Number(stop);
  if (low === null || !Number.isFinite(lo) || !Number.isFinite(hi) || stop === "" || !Number.isFinite(st)) return null;
  const tg = targets.map(Number).filter(Number.isFinite);
  const all = [lo, hi, st, ...tg];
  let min = Math.min(...all), max = Math.max(...all);
  if (tg.length === 0) { const span = Math.abs((lo + hi) / 2 - st); if (short) min -= span; else max += span; }
  const pad = (max - min) * 0.08 || 1;
  min -= pad; max += pad;
  // Lower prices on the left; a short simply has its stop on the right.
  const at = (v: number): string => (((v - min) / (max - min)) * 100).toFixed(2) + "%";
  const zone = (a: number, b: number, cls: string): VNode => h("span", { class: "lz " + cls, style: { left: at(Math.min(a, b)), width: (((Math.abs(b - a)) / (max - min)) * 100).toFixed(2) + "%" } });
  const mid = (lo + hi) / 2;
  const far = tg.length === 0 ? null : (short ? Math.min(...tg) : Math.max(...tg));
  const marker = (v: number, cls: string, label: string, value: string): VNode => {
    const pct = ((v - min) / (max - min)) * 100;
    const edge = pct < 18 ? " edge-l" : pct > 82 ? " edge-r" : "";
    return h("span", { class: "lm " + cls + edge, style: { left: at(v) } }, h("span", { class: "lm-tick" }), h("span", { class: "lm-label" }, h("span", null, label), h("strong", null, value)));
  };
  return h("figure", { class: "ladder", "aria-label": "Price levels: stop " + stop + ", entry " + (lo === hi ? String(low) : low + " to " + String(high)) + (tg.length === 0 ? ", rule-based exit" : ", targets " + targets.join(", ")) },
    h("div", { class: tg.length === 0 ? "ladder-track" : "ladder-track has-targets", "aria-hidden": "true" },
      zone(st, mid, "risk"),
      far === null ? h("span", { class: "lz reward open " + (short ? "to-left" : "to-right"), style: short ? { left: "0%", width: at(mid) } : { left: at(mid), right: "0%" } }) : zone(mid, far, "reward"),
      lo !== hi ? zone(lo, hi, "entry") : null,
      marker(st, "stop", "Stop", stop),
      marker(mid, "entry", "Entry", lo === hi ? String(low) : low + "–" + String(high)),
      ...tg.map((t, i) => marker(t, "target", "T" + String(i + 1), targets[i] ?? String(t)))),
    h("figcaption", { class: "fine" }, tg.length === 0 ? "Stop and entry reference · exit is rule-based (no fixed target)" : "Stop, entry reference and targets"));
}

// ---------------------------------------------------------------------------
// Performance (/performance): period summary chart + breakdowns
// ---------------------------------------------------------------------------
interface PerfData { readonly summary: R; readonly breakdown: Result<R> }
export const performance: ScreenDef<PerfData> = {
  id: "performance",
  title: "Performance",
  async load(ctx) {
    const [summary, breakdown] = await Promise.all([ctx.api.get<R>("/performance/summary"), ctx.api.get<R>("/performance/breakdown", { by: ctx.local["by"] ?? "strategy" })]);
    return { summary: must(summary), breakdown };
  },
  isEmpty: d => arr(d.summary["periods"]).length === 0,
  empty: () => h("div", { class: "stack" }, shadowBanner(), emptyNote("No performance yet", "Period results appear once SPATIUM publishes its first report.")),
  view(d, ctx) {
    const periods = arr(d.summary["periods"]);
    const max = Math.max(0.01, ...periods.map(p => Math.abs(Number(p["netReturnPct"] ?? 0)) || 0));
    const by = ctx.local["by"] ?? "strategy";
    return h("div", { class: "stack" },
      shadowBanner(str(d.summary["label"]) || SHADOW),
      h("figure", { class: "card chart", "aria-labelledby": "chart-cap" },
        h("div", { class: "chart-head" }, h("h2", null, "Net return by period"), h("span", { class: "chip sim" }, "Simulated")),
        h("figcaption", { id: "chart-cap", class: "visually-hidden" }, "Net return by period (simulated) — " + SHADOW),
        h("ul", { class: "bars" }, periods.map(p => {
          const v = Number(p["netReturnPct"]);
          const w = Number.isFinite(v) ? (Math.abs(v) / max) * 50 : 0;
          const neg = Number.isFinite(v) && v < 0;
          return h("li", { class: "bar-row" },
            h("span", { class: "bar-k" }, h("strong", null, periodLabel(p["kind"])), " " + str(p["label"]) + (p["partial"] === true ? " (partial)" : "")),
            h("span", { class: "bar-v " + (neg ? "neg" : Number.isFinite(v) && v > 0 ? "pos" : "flat") }, pctText(p["netReturnPct"])),
            h("span", { class: "bar-track", "aria-hidden": "true" }, h("span", { class: "bar-axis" }), h("span", { class: neg ? "bar neg" : "bar pos", style: neg ? { right: "50%", width: w.toFixed(2) + "%" } : { left: "50%", width: w.toFixed(2) + "%" } })),
            h("span", { class: "bar-meta muted" }, "DD " + pctText(p["maxDrawdownPct"]) + " · " + String(num(p["trades"]) ?? 0) + " trades · " + str(p["sampleAdequacy"])));
        }))),
      h("div", { class: "card" },
        h("h2", null, "Breakdown"),
        h("div", { class: "tabs seg", role: "tablist", "aria-label": "Breakdown by" }, ([["strategy", "Strategy"], ["instrument", "Instrument"], ["venue", "Venue"], ["productType", "Market"]] as const).map(([k, t]) =>
          h("button", { class: by === k ? "tab active" : "tab", type: "button", role: "tab", "aria-selected": by === k ? "true" : "false", onclick: () => ctx.setLocal({ by: k }, true) }, t))),
        !d.breakdown.ok ? h("div", { class: "notice" }, h("p", null, "Breakdown unavailable right now."))
          : arr(d.breakdown.data["rows"]).length === 0 ? h("p", { class: "muted" }, "No resolved signals yet.")
            : h("table", { class: "table" }, h("thead", null, h("tr", null, h("th", { scope: "col" }, "Group"), h("th", { scope: "col" }, "Trades"), h("th", { scope: "col" }, "Win rate"), h("th", { scope: "col" }, "Net exp. (sim.)"))),
              h("tbody", null, arr(d.breakdown.data["rows"]).map(r => h("tr", null, h("th", { scope: "row" }, str(r["key"])), h("td", { class: "num" }, String(num(r["trades"]) ?? 0)), h("td", { class: "num" }, rateText(r["winRate"], false)), h("td", { class: "num " + signedClass(r["netExpectancyPct"]) }, pctText(r["netExpectancyPct"]))))))),
      h("p", { class: "fine" }, "Sample adequacy and partial periods are shown as published. " + NOT_ADVICE));
  }
};

// ---------------------------------------------------------------------------
// Reports (/reports, /reports/:kind, /reports/:kind/:label)
// ---------------------------------------------------------------------------
interface ReportsData { readonly kind: string; readonly page: R | null; readonly one: R | null }
const KINDS: readonly [string, string][] = [["daily", "Daily"], ["iso_week", "Weekly"], ["month", "Monthly"], ["quarter", "Quarterly"], ["year", "Yearly"]];
export const reports: ScreenDef<ReportsData> = {
  id: "reports",
  title: "Reports",
  async load(ctx, route) {
    const kind = route.params["kind"] ?? ctx.local["kind"] ?? "daily";
    if (route.params["label"] !== undefined) return { kind, page: null, one: must(await ctx.api.get<R>("/reports/" + kind + "/" + route.params["label"])) };
    return { kind, page: must(await ctx.api.get<R>("/reports", { kind, cursor: ctx.local["cursor"], limit: "12" })), one: null };
  },
  isEmpty: d => d.one === null && arr(d.page?.["items"]).length === 0,
  empty: (d, ctx) => h("div", { class: "stack" }, kindTabs(d.kind, ctx), shadowBanner(), emptyNote("No " + periodLabel(d.kind).toLowerCase() + " reports yet", "Reports appear after evidence-backed simulated outcomes are available for the period. SPATIUM does not create placeholder reports or performance figures.")),
  view(d, ctx) {
    if (d.one !== null) return reportCard(d.one, true);
    return h("div", { class: "stack" },
      kindTabs(d.kind, ctx), shadowBanner(),
      arr(d.page?.["items"]).map(r => reportCard(r, false)),
      h("div", { class: "pager" },
        ctx.local["cursor"] !== undefined ? h("button", { class: "btn", type: "button", onclick: () => ctx.setLocal({ cursor: null }, true) }, "Latest") : null,
        typeof d.page?.["nextCursor"] === "string" ? h("button", { class: "btn", type: "button", onclick: () => ctx.setLocal({ cursor: d.page!["nextCursor"] as string }, true) }, "Older") : null));
  }
};

function kindTabs(kind: string, ctx: Ctx): VNode {
  return h("div", { class: "tabs scroll", role: "tablist", "aria-label": "Report period" }, KINDS.map(([k, t]) =>
    h("button", { class: kind === k ? "tab active" : "tab", type: "button", role: "tab", "aria-selected": kind === k ? "true" : "false", onclick: () => { ctx.setLocal({ kind: k, cursor: null }, false); ctx.navigate("/reports/" + k); } }, t)));
}

function reportCard(r: R, full: boolean): VNode {
  const m = obj(r["metrics"]);
  const kv = (k: string, v: string): VNode => h("div", { class: "kv" }, h("dt", null, k), h("dd", null, v));
  const net = m["netReturnSum"] === null || m["netReturnSum"] === undefined ? null : String(Number(m["netReturnSum"]) * 100);
  return h("article", { class: "card report", "data-report": str(r["snapshotId"]) },
    h("div", { class: "report-head" },
      h("span", { class: "report-icon", "aria-hidden": "true" }, icon("calendar", "icon sm")),
      h("div", { class: "report-title" },
        h("h2", null, h("a", { href: href("/reports/" + str(r["kind"]) + "/" + str(r["label"])) }, periodLabel(r["kind"]) + " " + str(r["label"]))),
        h("p", { class: "muted" }, dateOnly(r["periodStart"]) + " → " + dateOnly(r["periodEnd"]) + " · revision " + String(num(r["revision"]) ?? 1) + " · " + str(r["dataClass"]))),
      r["partial"] === true ? h("span", { class: "chip warn" }, "Partial period") : null),
    h("p", { class: "shadow-label compact" }, str(r["dataLabel"]) || SHADOW),
    h("div", { class: "stats" },
      stat("Net sum (sim.)", pctText(net), signedClass(net)),
      stat("Win rate", rateText(m["winRate"], true), "flat"),
      stat("Completed", String(num(m["completed"]) ?? 0), "flat")),
    h("dl", { class: "kvs" },
      kv("Open", String(num(m["open"]) ?? 0)),
      kv("Wins / losses", String(num(m["wins"]) ?? 0) + " / " + String(num(m["losses"]) ?? 0)),
      kv("Sample adequacy", str(m["sampleAdequacy"]) || "—"), kv("Net completeness", str(m["netCompleteness"]) || "—")),
    full ? h("div", null, h("h3", null, "Limitations"), h("ul", { class: "limits" }, arr<string>(r["limitations"]).map(l => h("li", null, String(l)))), h("p", { class: "fine mono" }, "Snapshot " + str(r["snapshotId"]) + " · " + str(r["snapshotHash"]).slice(0, 16))) : null);
}

// ---------------------------------------------------------------------------
// Methodology (/methodology)
// ---------------------------------------------------------------------------
export const methodology: ScreenDef<R> = {
  id: "methodology",
  title: "Methodology",
  load: async ctx => must(await ctx.api.get<R>("/methodology")),
  isEmpty: d => arr(d["sections"]).length === 0,
  empty: () => h("div", { class: "stack" }, shadowBanner(), emptyNote("Methodology not published", "The methodology document is published with the first publication.")),
  view: d => h("div", { class: "stack" },
    shadowBanner(),
    arr(d["sections"]).map((s, i) => h("section", { class: "card method" }, h("span", { class: "method-n", "aria-hidden": "true" }, String(i + 1).padStart(2, "0")), h("h2", null, str(s["title"])), h("p", { class: "prose" }, str(s["body"])))),
    Object.keys(obj(d["versions"])).length === 0 ? null : h("p", { class: "fine mono" }, Object.entries(obj(d["versions"])).map(([k, v]) => k + " " + String(v)).join(" · ")),
    h("p", { class: "fine" }, NOT_ADVICE))
};

export { hasFeature };
