/** Onboarding, home, market, signals, signal detail, performance, reports and methodology screens. */
import { must, type Result } from "./api.js";
import { emptyNote, hasFeature, shadowBanner, type Ctx, type Me, type ScreenDef } from "./app.js";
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
  view: ({ me }, ctx) => h("div", { class: "stack" },
    h("p", { class: "lead" }, "SPATIUM publishes rule-based crypto signals for Binance and Bybit spot and linear perpetual markets, and tracks how each one would have played out."),
    h("div", { class: "card disclaimer", role: "note" },
      h("h2", null, "Before you continue"),
      h("ul", null,
        h("li", null, "Signals are informational only. They are not financial advice or a recommendation to trade."),
        h("li", null, "All performance is SHADOW / SIMULATED: hypothetical outcomes computed from published rules. No trades are executed and no live trading results are shown."),
        h("li", null, "Simulated results have limitations, including costs, slippage and data gaps, and do not predict future results."),
        h("li", null, "SPATIUM never asks for exchange keys, never places orders and never holds funds."))),
    me !== null && me.consented
      ? h("div", { class: "stack" }, h("p", { class: "ok" }, "You have accepted version " + me.consentVersion + " of the disclaimer."), h("a", { class: "btn primary", href: href("/") }, "Open dashboard"))
      : h("button", { class: "btn primary", type: "button", id: "consent-accept", disabled: ctx.busy, onclick: () => ctx.act<R>("Thanks — you're all set.", () => ctx.api.send("POST", "/consent", {}), d => { ctx.setMe(d as unknown as Me); ctx.navigate("/"); }) }, "I understand and accept"),
    h("p", { class: "fine" }, NOT_ADVICE))
};

// ---------------------------------------------------------------------------
// Shared signal rendering
// ---------------------------------------------------------------------------
export function signalRow(s: R): VNode {
  const id = str(s["publicId"]);
  return h("li", { class: "row" },
    h("a", { class: "row-link", href: href("/signals/" + id), "data-signal": id },
      h("span", { class: "row-main" }, h("strong", null, str(s["symbol"])), " ", h("span", { class: "chip" }, productLabel(s["productType"])), " ", h("span", { class: "muted" }, venueLabel(s["venue"]) + " · " + str(s["timeframe"]))),
      h("span", { class: "row-side" },
        h("span", { class: "dir " + (s["direction"] === "short" ? "short" : "long") }, str(s["direction"]).toUpperCase() || "—"),
        h("span", { class: "status s-" + str(s["status"]) }, statusLabel(s["status"])),
        s["delayed"] === true ? h("span", { class: "chip warn", title: "Free plan: active signals are shown after a delay" }, "Delayed") : null)));
}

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
  empty: (_d, ctx) => h("div", { class: "stack" }, shadowBanner(), emptyNote("Nothing published yet", "SPATIUM has not published signals or reports yet. Alerts will arrive in the bot chat when they do."), moreGrid(ctx.me)),
  view(d, ctx) {
    const market = section(d.market), active = section(d.active), perf = section(d.perf);
    const periods = arr(perf?.["periods"]);
    return h("div", { class: "stack" },
      shadowBanner(),
      h("div", { class: "tiles" },
        h("a", { class: "tile", href: href("/signals") }, h("span", { class: "tile-k" }, "Active signals"), h("span", { class: "tile-v", "data-metric": "active-count" }, active === null ? "—" : String(arr(active["items"]).length) + (active["nextCursor"] !== null ? "+" : ""))),
        h("a", { class: "tile", href: href("/market") }, h("span", { class: "tile-k" }, "Instruments"), h("span", { class: "tile-v" }, market === null ? "—" : String(arr(market["instruments"]).length))),
        h("a", { class: "tile", href: href("/performance") }, h("span", { class: "tile-k" }, periods[0] !== undefined ? periodLabel(periods[0]["kind"]) + " net (sim.)" : "Performance"),
          h("span", { class: "tile-v" }, d.perf.ok ? (periods[0] !== undefined ? pctText(periods[0]["netReturnPct"]) : "—") : "Pro"))),
      h("h2", null, "Latest active signals"),
      active === null ? h("p", { class: "muted" }, "Not available on your plan.")
        : arr(active["items"]).length === 0 ? h("p", { class: "muted" }, "No active signals right now.")
          : h("ul", { class: "list" }, arr(active["items"]).map(signalRow)),
      active !== null && active["realTime"] === false ? h("p", { class: "fine" }, "Free plan: active signals appear after a delay. ", h("a", { href: href("/account") }, "See Pro")) : null,
      moreGrid(ctx.me),
      h("p", { class: "fine" }, NOT_ADVICE));
  }
};

function moreGrid(me: Me | null): VNode {
  const items: [string, string][] = [["/market", "Market"], ["/watchlists", "Watchlists"], ["/settings", "Settings"], ["/methodology", "Methodology"]];
  if (me !== null && me.roles.some(r => r === "support" || r === "admin" || r === "owner")) items.push(["/admin", "Admin"]);
  return h("nav", { class: "more", "aria-label": "More" }, items.map(([p, t]) => h("a", { class: "more-item", href: href(p) }, t)));
}

// ---------------------------------------------------------------------------
// Market (/market)
// ---------------------------------------------------------------------------
export const market: ScreenDef<R> = {
  id: "market",
  title: "Market",
  load: async ctx => must(await ctx.api.get<R>("/market/overview")),
  isEmpty: d => arr(d["instruments"]).length === 0,
  empty: () => h("div", { class: "stack" }, shadowBanner(), emptyNote("No instruments yet", "Instruments appear here once SPATIUM publishes signals for them.")),
  view: (d, ctx) => h("div", { class: "stack" },
    shadowBanner(),
    h("p", { class: "muted" }, "As of " + dateTime(d["asOf"], tz(ctx)) + " · data class: " + str(d["dataClass"])),
    d["pricesAvailable"] === false ? h("p", { class: "fine" }, "Live prices are not shown: market-data publication is not enabled.") : null,
    h("table", { class: "table" },
      h("caption", { class: "visually-hidden" }, "Instruments"),
      h("thead", null, h("tr", null, h("th", { scope: "col" }, "Instrument"), h("th", { scope: "col" }, "Active"), h("th", { scope: "col" }, "Last signal"), h("th", { scope: "col" }, "Data"))),
      h("tbody", null, arr(d["instruments"]).map(i => h("tr", null,
        h("th", { scope: "row" }, str(i["symbol"]), " ", h("span", { class: "chip" }, productLabel(i["productType"])), h("div", { class: "muted" }, venueLabel(i["venue"]))),
        h("td", null, String(num(i["active"]) ?? 0)),
        h("td", null, dateOnly(i["lastIssuedAt"])),
        h("td", null, h("span", { class: i["dataQuality"] === "complete" ? "chip ok" : "chip warn" }, str(i["dataQuality"]))))))))
};

// ---------------------------------------------------------------------------
// Signals (/signals): active/history tabs, filters, keyset pagination
// ---------------------------------------------------------------------------
export const signals: ScreenDef<R> = {
  id: "signals",
  title: "Signals",
  load: async ctx => must(await ctx.api.get<R>("/signals", { view: ctx.local["view"] ?? "active", venue: ctx.local["venue"], productType: ctx.local["productType"], outcome: ctx.local["view"] === "history" ? ctx.local["outcome"] : undefined, cursor: ctx.local["cursor"], limit: "20" })),
  isEmpty: d => arr(d["items"]).length === 0,
  empty: (d, ctx) => h("div", { class: "stack" }, signalControls(ctx), emptyNote(ctx.local["view"] === "history" ? "No signals match" : "No active signals", ctx.local["view"] === "history" ? "Try clearing the filters." : "Active signals will appear here and in the bot chat." + (d["realTime"] === false ? " On the free plan they appear after a delay." : ""))),
  view: (d, ctx) => h("div", { class: "stack" },
    signalControls(ctx),
    shadowBanner(),
    h("ul", { class: "list" }, arr(d["items"]).map(signalRow)),
    h("div", { class: "pager" },
      ctx.local["cursor"] !== undefined ? h("button", { class: "btn", type: "button", onclick: () => ctx.setLocal({ cursor: null }, true) }, "First page") : null,
      typeof d["nextCursor"] === "string" ? h("button", { class: "btn", type: "button", id: "signals-next", onclick: () => ctx.setLocal({ cursor: d["nextCursor"] as string }, true) }, "Next page") : null),
    d["realTime"] === false ? h("p", { class: "fine" }, "Free plan: active signals appear after a delay.") : null)
};

function select(id: string, label: string, value: string, options: readonly [string, string][], onChange: (v: string) => void): VNode {
  return h("label", { class: "field", for: id }, h("span", null, label),
    h("select", { id, onchange: (e: Event) => onChange((e.target as HTMLSelectElement).value) }, options.map(([v, t]) => h("option", { value: v, selected: v === value }, t))));
}

function signalControls(ctx: Ctx): VNode {
  const view = ctx.local["view"] ?? "active";
  const tab = (v: string, t: string): VNode => h("button", { class: view === v ? "tab active" : "tab", type: "button", role: "tab", "aria-selected": view === v ? "true" : "false", id: "tab-" + v, onclick: () => ctx.setLocal({ view: v, cursor: null, outcome: null }, true) }, t);
  return h("div", { class: "stack" },
    h("div", { class: "tabs", role: "tablist", "aria-label": "Signal view" }, tab("active", "Active"), tab("history", "History")),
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
    return h("div", { class: "stack" },
      h("p", { class: "shadow-label", role: "note" }, str(d.detail["label"]) || SHADOW),
      h("div", { class: "card" },
        h("h2", null, str(s["symbol"]) + " ", h("span", { class: "chip" }, productLabel(s["productType"])), " ", h("span", { class: "dir " + (s["direction"] === "short" ? "short" : "long") }, str(s["direction"]).toUpperCase())),
        h("p", { class: "muted" }, venueLabel(s["venue"]) + " · " + str(s["timeframe"]) + " · " + str(s["strategy"]) + " " + str(s["strategyVersion"])),
        h("dl", { class: "kvs" },
          kv("Status", statusLabel(s["status"])),
          kv("Issued", dateTime(s["issuedAt"], tz(ctx))),
          kv("Entry reference", entry === null ? "—" : str(entry["low"]) === str(entry["high"]) ? str(entry["low"]) : str(entry["low"]) + " – " + str(entry["high"])),
          kv("Stop-loss", str(d.detail["stopLoss"]) || "—"),
          kv("Targets", arr<string>(d.detail["targets"]).length === 0 ? "Rule-based exit (no fixed target)" : arr<string>(d.detail["targets"]).join(", ")),
          kv("Invalidation", str(obj(d.detail["invalidation"])["description"]))),
        s["delayed"] === true ? h("p", { class: "fine" }, "Shown with the free-plan delay.") : null),
      outcome === null ? null : h("div", { class: "card" },
        h("h2", null, "Hypothetical outcome"),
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
        !d.lifecycle.ok ? h("p", { class: "muted" }, d.lifecycle.failure.kind === "forbidden" ? "Lifecycle detail is part of SPATIUM Pro." : "Lifecycle is unavailable right now.")
          : h("ol", { class: "timeline" }, arr(d.lifecycle.data["events"]).map(e => h("li", null,
            h("strong", null, str(e["type"]).replace(/_/gu, " ")), " ", h("span", { class: "muted" }, dateTime(e["at"], tz(ctx))),
            Object.keys(obj(e["fields"])).length === 0 ? null : h("div", { class: "muted" }, Object.entries(obj(e["fields"])).map(([k, v]) => k + ": " + String(v)).join(" · "))))),
        d.lifecycle.ok ? h("p", { class: "fine" }, str(d.lifecycle.data["note"])) : null),
      h("div", { class: "card" },
        h("h2", null, "Evidence"),
        h("dl", { class: "kvs" }, kv("Data class", str(ev["dataClass"])), kv("Net completeness", str(ev["coverage"])), kv("Fill model", str(ev["fillModel"])), kv("Config", str(ev["snapshotRef"])),
          kv("Flags", arr<string>(ev["flags"]).length === 0 ? "none" : arr<string>(ev["flags"]).join(", ")))),
      h("p", { class: "fine" }, str(d.detail["disclaimer"]) || NOT_ADVICE),
      h("a", { class: "btn", href: href("/signals") }, "All signals"));
  }
};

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
      h("p", { class: "shadow-label", role: "note" }, str(d.summary["label"]) || SHADOW),
      h("figure", { class: "card chart", "aria-labelledby": "chart-cap" },
        h("figcaption", { id: "chart-cap" }, "Net return by period (simulated) — " + SHADOW),
        h("ul", { class: "bars" }, periods.map(p => {
          const v = Number(p["netReturnPct"]);
          const w = Number.isFinite(v) ? Math.round((Math.abs(v) / max) * 100) : 0;
          return h("li", { class: "bar-row" },
            h("span", { class: "bar-k" }, periodLabel(p["kind"]) + " " + str(p["label"]) + (p["partial"] === true ? " (partial)" : "")),
            h("span", { class: "bar-track", "aria-hidden": "true" }, h("span", { class: Number.isFinite(v) && v < 0 ? "bar neg" : "bar pos", style: { width: w + "%" } })),
            h("span", { class: "bar-v" }, pctText(p["netReturnPct"]), h("span", { class: "muted" }, " · DD " + pctText(p["maxDrawdownPct"]) + " · " + String(num(p["trades"]) ?? 0) + " trades · " + str(p["sampleAdequacy"]))));
        }))),
      h("div", { class: "card" },
        h("h2", null, "Breakdown"),
        h("div", { class: "tabs", role: "tablist", "aria-label": "Breakdown by" }, ([["strategy", "Strategy"], ["instrument", "Instrument"], ["venue", "Venue"], ["productType", "Market"]] as const).map(([k, t]) =>
          h("button", { class: by === k ? "tab active" : "tab", type: "button", role: "tab", "aria-selected": by === k ? "true" : "false", onclick: () => ctx.setLocal({ by: k }, true) }, t))),
        !d.breakdown.ok ? h("div", { class: "notice locked" }, h("p", null, d.breakdown.failure.kind === "forbidden" ? "Breakdowns are part of SPATIUM Pro." : "Breakdown unavailable right now."), d.breakdown.failure.kind === "forbidden" ? h("a", { class: "btn", href: href("/account") }, "See plans") : null)
          : arr(d.breakdown.data["rows"]).length === 0 ? h("p", { class: "muted" }, "No resolved signals yet.")
            : h("table", { class: "table" }, h("thead", null, h("tr", null, h("th", { scope: "col" }, "Group"), h("th", { scope: "col" }, "Trades"), h("th", { scope: "col" }, "Win rate"), h("th", { scope: "col" }, "Net exp. (sim.)"))),
              h("tbody", null, arr(d.breakdown.data["rows"]).map(r => h("tr", null, h("th", { scope: "row" }, str(r["key"])), h("td", null, String(num(r["trades"]) ?? 0)), h("td", null, rateText(r["winRate"], false)), h("td", null, pctText(r["netExpectancyPct"]))))))),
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
  empty: (d, ctx) => h("div", { class: "stack" }, kindTabs(d.kind, ctx), emptyNote("No " + periodLabel(d.kind).toLowerCase() + " reports yet", "Reports are published after each period closes.")),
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
  return h("article", { class: "card report", "data-report": str(r["snapshotId"]) },
    h("h2", null, h("a", { href: href("/reports/" + str(r["kind"]) + "/" + str(r["label"])) }, periodLabel(r["kind"]) + " " + str(r["label"])), r["partial"] === true ? h("span", { class: "chip warn" }, "Partial period") : null),
    h("p", { class: "muted" }, dateOnly(r["periodStart"]) + " → " + dateOnly(r["periodEnd"]) + " · revision " + String(num(r["revision"]) ?? 1) + " · " + str(r["dataClass"])),
    h("p", { class: "shadow-label" }, str(r["dataLabel"]) || SHADOW),
    h("dl", { class: "kvs" },
      kv("Completed", String(num(m["completed"]) ?? 0)), kv("Open", String(num(m["open"]) ?? 0)),
      kv("Wins / losses", String(num(m["wins"]) ?? 0) + " / " + String(num(m["losses"]) ?? 0)),
      kv("Win rate", rateText(m["winRate"], true)), kv("Net return sum (sim.)", pctText(m["netReturnSum"] === null || m["netReturnSum"] === undefined ? null : String(Number(m["netReturnSum"]) * 100))),
      kv("Sample adequacy", str(m["sampleAdequacy"]) || "—"), kv("Net completeness", str(m["netCompleteness"]) || "—")),
    full ? h("div", null, h("h3", null, "Limitations"), h("ul", null, arr<string>(r["limitations"]).map(l => h("li", null, String(l)))), h("p", { class: "fine mono" }, "Snapshot " + str(r["snapshotId"]) + " · " + str(r["snapshotHash"]).slice(0, 16))) : null);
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
    arr(d["sections"]).map(s => h("section", { class: "card" }, h("h2", null, str(s["title"])), h("p", { class: "prose" }, str(s["body"])))),
    Object.keys(obj(d["versions"])).length === 0 ? null : h("p", { class: "fine mono" }, Object.entries(obj(d["versions"])).map(([k, v]) => k + " " + String(v)).join(" · ")),
    h("p", { class: "fine" }, NOT_ADVICE))
};

export { hasFeature };
