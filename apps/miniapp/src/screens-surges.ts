/**
 * Volume dashboard (/surges) and surge explanation (/surges/:surgeEventId), Build 20.
 * Each venue is measured against its own baseline; nothing is pooled. A surge with no established
 * fundamental driver is shown as unexplained, never as "no news", and no context is presented as a cause.
 */
import { must } from "./api.js";
import { emptyNote, sectionHead, type ScreenDef } from "./app.js";
import { icon } from "./icons.js";
import { NOT_ADVICE, arr, dateTime, num, obj, productLabel, str, venueLabel } from "./format.js";
import { h, type VNode } from "./vdom.js";

type R = Readonly<Record<string, unknown>>;

export const SURGE_NOTICE = "Volume observations, not signals. Each venue is compared with its own baseline. Context never means an event caused the move, and no direction is inferred.";

/** Same wording as the bot's CONTEXT_LABELS (packages/product/src/surge-feed.ts); a parity test keeps them equal. */
export const CONTEXT_TEXT: Readonly<Record<string, string>> = {
  no_driver_established: "No fundamental driver established",
  context_available: "Fundamental context available (not a cause)",
  not_checked: "Not checked against fundamental events",
};

const tfLabel = (m: number): string => (m % 60 === 0 ? m / 60 + "h" : m + "m");
const multipleText = (v: unknown): string => { const n = num(v); return n === null ? "—" : n.toFixed(1) + "×"; };

function notice(): VNode {
  return h("p", { class: "callout", role: "note" }, icon("alert", "icon sm"), h("span", null, SURGE_NOTICE));
}

function freshnessLine(d: R, tz: string): VNode {
  const f = obj(d["freshness"]);
  const state = str(f["scannerState"]);
  const badge = state === "collecting" ? "badge ok" : "badge muted";
  return h("p", { class: "fine" },
    h("span", { class: badge }, state === "collecting" ? "Scanner live" : state === "stale" ? "Scanner data stale" : "Scanner unavailable"),
    " Last collection " + (f["scannerLastCollectionAt"] ? dateTime(f["scannerLastCollectionAt"], tz) : "—")
    + " · latest surge " + (f["latestSurgeAt"] ? dateTime(f["latestSurgeAt"], tz) : "none in 48 h"));
}

function groupCard(g: R, ctx: { navigate(p: string): void }, tz: string, contextVisible: boolean): VNode {
  const sev = str(g["severity"]);
  const ctxKey = str(g["fundamentalContext"]);
  return h("li", { class: "card" },
    h("div", { class: "row" },
      h("span", { class: sev === "high" ? "badge warn" : "badge" }, sev === "high" ? "High" : "Surge"),
      h("h3", null, str(g["symbol"]) + " " + productLabel(g["productType"])),
      h("span", { class: "fine" }, dateTime(g["lastWindowEnd"], tz))),
    h("ul", { class: "list" }, arr(g["timeframes"]).map(t => h("li", { class: "row" },
      h("span", { class: "badge muted" }, tfLabel(Number(t["windowMinutes"]))),
      h("span", null, arr(t["venues"]).map(v => venueLabel(v["venue"]) + " " + multipleText(v["multiple"])).join(" · "))))),
    contextVisible && CONTEXT_TEXT[ctxKey] !== undefined ? h("p", { class: "fine" }, CONTEXT_TEXT[ctxKey]) : null,
    h("div", { class: "row" },
      h("button", { class: "btn small", type: "button", onclick: () => ctx.navigate("/assets/" + encodeURIComponent(str(g["symbol"]))) }, "Asset"),
      contextVisible ? h("button", { class: "btn small", type: "button", onclick: () => ctx.navigate("/surges/" + str(g["primaryEventId"])) }, "Explanation") : null));
}

export const surges: ScreenDef<R> = {
  id: "surges",
  title: "Volume surges",
  load: async ctx => must(await ctx.api.get<R>("/surges")),
  isEmpty: d => arr(d["groups"]).length === 0,
  empty: (d, ctx) => h("div", { class: "stack" }, notice(), freshnessLine(d, ctx.local["tz"] ?? "UTC"),
    d["provisioned"] === false
      ? emptyNote("Volume feed not available yet", "The surge feed has not been set up on this deployment.")
      : emptyNote("No public surges in the last 48 hours", "Nothing crossed a scanner threshold on markets whose data may be shown to everyone."),
    h("p", { class: "fine" }, NOT_ADVICE)),
  view: (d, ctx) => {
    const tz = ctx.local["tz"] ?? "UTC";
    return h("div", { class: "stack" }, notice(), freshnessLine(d, tz),
      h("ul", { class: "list cards" }, arr(d["groups"]).map(g => groupCard(g, ctx, tz, d["contextVisible"] === true))),
      h("p", { class: "fine" }, "Alert thresholds are personal: change them in Settings."),
      h("p", { class: "fine" }, NOT_ADVICE));
  }
};

export const EXPLANATION_TITLES: Readonly<Record<string, string>> = {
  EVENT_CONTEXT_CONFIRMED: "Verified event context",
  POSSIBLE_EXPLANATION: "Possible context",
  NO_DRIVER_ESTABLISHED: "No driver established",
  NOT_INVESTIGATED: "Not checked yet",
};
const SCOPE_TEXT: Readonly<Record<string, string>> = {
  ASSET_SPECIFIC: "Only this instrument surged in this window.",
  CROSS_VENUE_ASSET: "The same instrument surged on other venues too.",
  EXCHANGE_SPECIFIC: "Many instruments surged on the same venue.",
  MARKET_WIDE: "Many instruments surged across venues (market-wide).",
  UNDETERMINED: "Market scope could not be determined.",
};

export const surgeDetail: ScreenDef<R> = {
  id: "surge_detail",
  title: "Surge explanation",
  load: async (ctx, route) => must(await ctx.api.get<R>("/surges/" + encodeURIComponent(route.params["surgeEventId"] ?? "") + "/explanation")),
  isEmpty: d => d["investigated"] !== true,
  empty: d => {
    const e = obj(d["explanation"]);
    return h("div", { class: "stack" }, notice(),
      d["provisioned"] === false
        ? emptyNote("Surge context not available yet", "Fundamental context has not been set up on this deployment.")
        : emptyNote(EXPLANATION_TITLES["NOT_INVESTIGATED"]!, str(e["statement"]) || "This surge has not been checked against fundamental events."),
      h("p", { class: "fine" }, NOT_ADVICE));
  },
  view: (d, ctx) => {
    const tz = ctx.local["tz"] ?? "UTC";
    const e = obj(d["explanation"]);
    const move = obj(e["move"]);
    const events = arr(d["events"]);
    return h("div", { class: "stack" }, notice(),
      h("div", { class: "card" },
        h("h2", null, str(d["symbol"]) + " " + productLabel(d["productType"]) + " · " + venueLabel(d["venue"])),
        h("p", { class: "fine" }, tfLabel(Number(d["windowMinutes"])) + " window ending " + dateTime(d["windowEnd"], tz) + " · " + multipleText(Number(d["multiple"])) + " its own baseline")),
      h("div", { class: "card" },
        h("h3", null, EXPLANATION_TITLES[str(e["status"])] ?? "Context"),
        h("p", { class: "prose" }, str(e["statement"])),
        h("p", { class: "fine" }, SCOPE_TEXT[str(move["scope"])] ?? "")),
      events.length === 0 ? null : sectionHead("Events considered"),
      events.length === 0 ? null : h("ul", { class: "list cards" }, events.map(ev => h("li", { class: "card" },
        h("div", { class: "row" }, h("span", { class: "badge" }, str(ev["category"]).replace(/_/gu, " ").toLowerCase()),
          h("span", { class: "badge muted" }, str(ev["tier"]).replace(/_/gu, " ").toLowerCase())),
        h("h3", null, str(ev["title"])),
        h("p", { class: "fine" }, "First seen " + dateTime(ev["firstSeenAt"], tz) + (ev["firstPublishedAt"] ? " · published " + dateTime(ev["firstPublishedAt"], tz) : ""))))),
      Number(d["hiddenEventCount"] ?? 0) > 0 ? h("p", { class: "fine" }, d["hiddenEventCount"] + " further event(s) cannot be shown under their sources' terms; they are not used as explanations.") : null,
      h("p", { class: "fine" }, "Causality: not established. Direction: not inferred."),
      h("p", { class: "fine" }, NOT_ADVICE));
  }
};

const pctMove = (v: unknown): string => { const n = num(v); return n === null ? "—" : (n > 0 ? "+" : "") + n.toFixed(2) + "%"; };

/** Asset detail (/assets/:symbol), B27. Same driver vocabulary as the feed and the Telegram alerts. */
export const assetDetail: ScreenDef<R> = {
  id: "asset_detail",
  title: "Asset",
  load: async (ctx, route) => must(await ctx.api.get<R>("/assets/" + encodeURIComponent(route.params["symbol"] ?? ""))),
  isEmpty: d => arr(d["venues"]).length === 0 && Number(d["surgeCount"] ?? 0) === 0,
  empty: d => h("div", { class: "stack" }, notice(),
    d["provisioned"] === false
      ? emptyNote("Asset data not available yet", "The surge feed has not been set up on this deployment.")
      : emptyNote("Nothing to show for " + str(d["symbol"]), "This symbol is not collected on a public market, or had no surge in the last 48 hours."),
    h("p", { class: "fine" }, NOT_ADVICE)),
  view: (d, ctx) => {
    const tz = ctx.local["tz"] ?? "UTC";
    const driver = obj(d["driver"]);
    const explanationId = str(driver["explanationEventId"]);
    return h("div", { class: "stack" }, notice(),
      h("div", { class: "card" },
        h("h2", null, str(d["symbol"])),
        h("p", { class: "fine" }, arr(d["venues"]).map(v => venueLabel(v["venue"]) + " " + productLabel(v["productType"])).join(" · ") || "Not collected on a public market"),
        str(driver["label"]) === "" ? null : h("p", null, h("span", { class: "badge muted" }, str(driver["label"]))),
        explanationId === "" ? null : h("button", { class: "btn small", type: "button", onclick: () => ctx.navigate("/surges/" + explanationId) }, "Explanation")),
      arr(d["latestByVenue"]).length === 0 ? null : sectionHead("Latest surge per exchange"),
      arr(d["latestByVenue"]).length === 0 ? null : h("ul", { class: "list cards" }, arr(d["latestByVenue"]).map(v => h("li", { class: "card row" },
        h("span", { class: "badge muted" }, tfLabel(Number(v["windowMinutes"]))),
        h("span", null, venueLabel(v["venue"]) + " " + productLabel(v["productType"]) + " · " + multipleText(v["multiple"]) + " its own baseline · price move " + pctMove(v["priceChangePct"])),
        h("span", { class: "fine" }, dateTime(v["windowEnd"], tz))))),
      sectionHead("Surge history (48 h)"),
      arr(d["surgeHistory"]).length === 0 ? h("p", { class: "fine" }, "No public surges in the last 48 hours.")
        : h("ul", { class: "list cards" }, arr(d["surgeHistory"]).map(g => groupCard(g, ctx, tz, d["contextVisible"] === true))),
      ...arr<string>(d["notes"]).map(n => h("p", { class: "fine" }, n)),
      h("p", { class: "fine" }, "Causality: not established. Direction: not inferred."),
      h("p", { class: "fine" }, NOT_ADVICE));
  }
};
