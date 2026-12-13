/**
 * Fundamentals (/fundamentals): rights-filtered fundamental events and honest source coverage (ADR 0016).
 * Context only: nothing here is a signal, a forecast or a claim that an event moved a price.
 */
import { must } from "./api.js";
import { emptyNote, sectionHead, type ScreenDef } from "./app.js";
import { icon } from "./icons.js";
import { NOT_ADVICE, arr, dateTime, str } from "./format.js";
import { h, type VNode } from "./vdom.js";

type R = Readonly<Record<string, unknown>>;
interface FundamentalsData { readonly events: R; readonly coverage: R }

export const FUNDAMENTALS_NOTICE = "Context, not a signal. A matching event does not mean it caused a price move, and no direction is inferred.";

export const fundamentals: ScreenDef<FundamentalsData> = {
  id: "fundamentals",
  title: "Fundamentals",
  load: async ctx => {
    const [events, coverage] = await Promise.all([ctx.api.get<R>("/fundamentals/events?limit=30"), ctx.api.get<R>("/fundamentals/coverage")]);
    return { events: must(events), coverage: must(coverage) };
  },
  isEmpty: d => arr(d.events["items"]).length === 0,
  empty: (d, ctx) => h("div", { class: "stack" }, notice(), coverageNote(d.coverage),
    coverageList(d.coverage, ctx.local["tz"] ?? "UTC"), h("p", { class: "fine" }, NOT_ADVICE)),
  view: (d, ctx) => {
    const tz = ctx.local["tz"] ?? "UTC";
    return h("div", { class: "stack" },
      notice(),
      h("ul", { class: "list cards" }, arr(d.events["items"]).map(e => eventRow(e, tz))),
      sectionHead("Source coverage"),
      coverageList(d.coverage, tz),
      h("p", { class: "fine" }, NOT_ADVICE));
  }
};

function notice(): VNode {
  return h("p", { class: "callout", role: "note" }, icon("alert", "icon sm"), h("span", null, FUNDAMENTALS_NOTICE));
}

/** The empty state never reads as "no news": it says why nothing can be shown. */
export function coverageNote(coverage: R): VNode {
  if (coverage["provisioned"] !== true) return emptyNote("Fundamentals not available yet", "The fundamentals service has not been set up on this deployment. Nothing is shown until it is.");
  const displayable = Number(coverage["displayableSources"] ?? 0);
  if (displayable === 0) return emptyNote("No approved sources yet", "No source has recorded terms that permit showing its content here, so no events are shown. This is a coverage gap, not a quiet market.");
  return emptyNote("No recent events", "Approved sources have published nothing that can be shown right now.");
}

function coverageList(coverage: R, tz: string): VNode | null {
  const sources = arr(coverage["sources"]);
  if (sources.length === 0) return null;
  return h("ul", { class: "list" }, sources.map(s => {
    const shown = s["enabled"] === true && s["displayRefusal"] === null;
    return h("li", { class: "row" },
      h("span", null, str(s["displayName"])),
      h("span", { class: shown ? "badge ok" : "badge muted" }, shown ? "Shown" : s["enabled"] === true ? "Not permitted to show" : "Not enabled"),
      s["lastSuccessAt"] === null || s["lastSuccessAt"] === undefined ? null : h("span", { class: "fine" }, "Last update " + dateTime(s["lastSuccessAt"], tz)));
  }));
}

function eventRow(e: R, tz: string): VNode {
  const sources = arr(e["sources"]);
  const assets = arr(e["assets"]);
  return h("li", { class: "card" },
    h("div", { class: "row" }, h("span", { class: "badge" }, str(e["category"]).replace(/_/gu, " ").toLowerCase()), h("span", { class: "badge muted" }, str(e["status"]).replace(/_/gu, " ").toLowerCase())),
    h("h3", null, str(e["title"])),
    e["summary"] === null || e["summary"] === undefined ? null : h("p", { class: "prose" }, str(e["summary"])),
    h("dl", { class: "facts" },
      e["eventOccurredAt"] === null || e["eventOccurredAt"] === undefined ? null : fact("Occurs", dateTime(e["eventOccurredAt"], tz)),
      e["firstPublishedAt"] === null || e["firstPublishedAt"] === undefined ? null : fact("Published", dateTime(e["firstPublishedAt"], tz)),
      fact("First seen", dateTime(e["firstSeenAt"], tz)),
      fact("Confidence", str(e["sourceConfidence"]).toLowerCase())),
    assets.length === 0 ? null : h("p", { class: "fine" }, "Assets: " + assets.map(a => str(a["symbol"])).join(", ")),
    h("p", { class: "fine" }, "Source: " + sources.map(s => str(s["attribution"]) !== "" ? str(s["attribution"]) : str(s["displayName"])).join("; ")));
}

function fact(k: string, v: string): VNode {
  return h("div", null, h("dt", null, k), h("dd", null, v));
}
