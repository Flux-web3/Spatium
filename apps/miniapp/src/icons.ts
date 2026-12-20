/**
 * Brand mark and icon set (inline SVG built through the vdom, so no network
 * requests and nothing for the CSP to allow). Icons are 24×24 outline glyphs
 * drawn with `currentColor`; every icon is decorative (aria-hidden) and is
 * always paired with a visible text label.
 */
import { h, type VNode } from "./vdom.js";

/** Each entry is an SVG path, or a circle written as "c cx cy r". */
const ICONS = {
  home: ["M3.5 10.2 12 3.5l8.5 6.7V19a1.5 1.5 0 0 1-1.5 1.5h-4.2v-6.1H9.2v6.1H5A1.5 1.5 0 0 1 3.5 19z"],
  signals: ["M2.5 12h4l2.7-7.5 5.6 15 2.7-7.5h4"],
  performance: ["M3 20.5h18", "M4.5 16.5l5-5.5 3.5 3.5 6.5-7.5", "M14.5 7h5v5"],
  reports: ["M6.5 3h7.8L19 7.7V19.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 19.5v-15A1.5 1.5 0 0 1 6.5 3z", "M14 3v5h5", "M8.5 13h7", "M8.5 16.8h5"],
  account: ["c 12 8.2 3.7", "M4.5 20.5c1.3-3.8 4.2-5.8 7.5-5.8s6.2 2 7.5 5.8"],
  market: ["M7 3.5v3", "M7 17.5v3", "M4.5 6.5h5v11h-5z", "M17 3.5v6", "M17 15.5v5", "M14.5 9.5h5v6h-5z"],
  watchlists: ["M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z", "c 12 12 2.8"],
  settings: ["M4 7h9", "M17 7h3", "M4 12h3", "M11 12h9", "M4 17h11", "M19 17h1", "c 15 7 2", "c 9 12 2", "c 17 17 2"],
  methodology: ["M3.5 5.5A1.5 1.5 0 0 1 5 4h5a2 2 0 0 1 2 2v14a2 2 0 0 0-2-2H3.5z", "M20.5 5.5A1.5 1.5 0 0 0 19 4h-5a2 2 0 0 0-2 2v14a2 2 0 0 1 2-2h6.5z"],
  admin: ["M12 3l7.5 2.8v5.7c0 4.4-3.1 8.2-7.5 9.5-4.4-1.3-7.5-5.1-7.5-9.5V5.8z", "M9 12l2 2 4-4"],
  up: ["M7 17 17 7", "M9.5 7H17v7.5"],
  down: ["M7 7l10 10", "M17 9.5V17H9.5"],
  chevron: ["M9.5 6l6 6-6 6"],
  star: ["M12 3.2l2.6 5.5 6 .8-4.4 4.2 1.1 6-5.3-2.9-5.3 2.9 1.1-6L3.4 9.5l6-.8z"],
  lock: ["M6 10.5h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1z", "M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7"],
  clock: ["c 12 12 8.5", "M12 7.5V12l3 2"],
  offline: ["M3 3l18 18", "M8.5 16.4a5 5 0 0 1 7 0", "M5.2 12.9a9.7 9.7 0 0 1 4.3-2.4", "M14.6 10.6a9.7 9.7 0 0 1 4.2 2.3", "M2 9.3a14.5 14.5 0 0 1 4.4-2.7", "M11 5.6a14.4 14.4 0 0 1 11 3.7", "M12 20h.01"],
  alert: ["M12 3.5 2.5 20h19z", "M12 10v4.5", "M12 17.3h.01"],
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  shield: ["M12 3l7.5 2.8v5.7c0 4.4-3.1 8.2-7.5 9.5-4.4-1.3-7.5-5.1-7.5-9.5V5.8z"],
  flask: ["M9 3.5h6", "M10 3.5v5.8L4.8 18.2A1.8 1.8 0 0 0 6.4 21h11.2a1.8 1.8 0 0 0 1.6-2.8L14 9.3V3.5", "M7.5 15h9"],
  key: ["c 8 15 4", "M11 12l9-9", "M16.5 6.5l2.5 2.5"],
  bell: ["M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2H4.5z", "M10 20.5a2 2 0 0 0 4 0"],
  calendar: ["M4.5 6h15a1 1 0 0 1 1 1v12.5a1 1 0 0 1-1 1h-15a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z", "M3.5 10.5h17", "M8 3.5v4", "M16 3.5v4"],
  gift: ["M4 9.5h16v3H4z", "M5.5 12.5h13v8h-13z", "M12 9.5v11", "M12 9.5c-1.5-3.5-5.5-4-5.5-1.5S12 9.5 12 9.5zm0 0c1.5-3.5 5.5-4 5.5-1.5S12 9.5 12 9.5z"],
  logout: ["M14 4.5h4.5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H14", "M10 16.5 14.5 12 10 7.5", "M14.5 12H3.5"]
} as const;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName, cls = "icon"): VNode {
  return h("svg", { class: cls, viewBox: "0 0 24 24", width: "24", height: "24", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true", focusable: "false" },
    ICONS[name].map(d => {
      if (d.startsWith("c ")) { const [, cx, cy, r] = d.split(" "); return h("circle", { cx: cx!, cy: cy!, r: r! }); }
      return h("path", { d });
    }));
}

let markSeq = 0;
/**
 * The SPATIUM mark: two offset glass planes (deep blue behind, teal in front)
 * locked together by an amber core. Gradient ids are unique per instance so
 * several marks can share a page.
 */
export function mark(cls = "mark"): VNode {
  const id = "mk" + String(++markSeq);
  const grad = (gid: string, a: string, b: string, x2 = "1", y2 = "1"): VNode =>
    h("linearGradient", { id: id + gid, x1: "0", y1: "0", x2, y2 },
      h("stop", { offset: "0", class: a }), h("stop", { offset: "1", class: b }));
  return h("svg", { class: cls, viewBox: "0 0 48 48", width: "48", height: "48", "aria-hidden": "true", focusable: "false" },
    h("defs", null,
      grad("b", "mk-s-back1", "mk-s-back2"),
      grad("f", "mk-s-front1", "mk-s-front2", "1", "0.4"),
      grad("c", "mk-s-core1", "mk-s-core2", "0.6", "1")),
    h("path", { class: "mk-back", d: "M5 15.5 25 5.5v24L5 39.5Z", fill: "url(#" + id + "b)" }),
    h("path", { class: "mk-front", d: "M23 18.5 43 8.5v24L23 42.5Z", fill: "url(#" + id + "f)" }),
    h("path", { class: "mk-core", d: "M16.5 22.2 30.5 15.2v12.6L16.5 34.8Z", fill: "url(#" + id + "c)" }),
    h("path", { class: "mk-glint", d: "M5 15.5 25 5.5v3L5 18.5Z" }));
}

/** Wordmark lock-up used in the top bar and on the welcome screen. */
export function brand(size: "sm" | "lg" = "sm"): VNode {
  return h("span", { class: "brand brand-" + size },
    mark(),
    h("span", { class: "wordmark" }, "SPATIUM"));
}

const QUOTES = /(USDT|USDC|FDUSD|BUSD|USD|BTC|ETH)$/u;
/** Base asset for an instrument avatar ("ETHUSDT" → "ETH"); falls back to the first letters. */
export function baseAsset(symbol: string): string {
  const s = symbol.toUpperCase();
  const base = s.length > 4 && QUOTES.test(s) ? s.replace(QUOTES, "") : s;
  return (base === "" ? s : base).slice(0, 4);
}

/** Deterministic hue slot (0–7) so each asset keeps the same colour everywhere. */
export function hueOf(key: string): number {
  let x = 2166136261;
  for (let i = 0; i < key.length; i++) { x ^= key.charCodeAt(i); x = Math.imul(x, 16777619); }
  return (x >>> 0) % 8;
}

export function avatar(symbol: string, size: "md" | "lg" = "md"): VNode {
  const b = baseAsset(symbol);
  return h("span", { class: "avatar av-" + String(hueOf(b)) + (size === "lg" ? " lg" : "") + (b.length > 3 ? " long" : ""), "aria-hidden": "true" }, b);
}
