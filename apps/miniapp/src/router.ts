/**
 * Hash routing. The bot opens screens with web_app URLs of the form
 * `<miniAppUrl>#/<route>`; Telegram may append its launch parameters to the
 * hash after a `?` (telegram-web-app.js parses that form), so the route is the
 * part before the first `?`. Unknown routes fall back to home.
 */
export type ScreenId = "onboarding" | "home" | "market" | "signals" | "signal_detail" | "performance" | "reports" | "watchlists" | "settings" | "profile_access" | "methodology" | "fundamentals" | "surges" | "surge_detail" | "asset_detail";

export interface Route { readonly screen: ScreenId; readonly params: Readonly<Record<string, string>>; readonly path: string }

/** The 15 contract screens and their routes (config/spatium-product-contract.v1.json → screens). */
export const SCREEN_ROUTES: Readonly<Record<ScreenId, string>> = {
  onboarding: "/welcome", home: "/", market: "/market", signals: "/signals", signal_detail: "/signals/:publicId", performance: "/performance",
  reports: "/reports", watchlists: "/watchlists", settings: "/settings", profile_access: "/account", methodology: "/methodology",
  fundamentals: "/fundamentals", surges: "/surges", surge_detail: "/surges/:surgeEventId", asset_detail: "/assets/:symbol"
};

const PATTERNS: readonly { screen: ScreenId; re: RegExp; keys: readonly string[] }[] = [
  { screen: "onboarding", re: /^\/welcome$/u, keys: [] },
  { screen: "home", re: /^\/$/u, keys: [] },
  { screen: "market", re: /^\/market$/u, keys: [] },
  { screen: "signals", re: /^\/signals$/u, keys: [] },
  { screen: "signal_detail", re: /^\/signals\/(sg_[0-9a-f]{24})$/u, keys: ["publicId"] },
  { screen: "performance", re: /^\/performance$/u, keys: [] },
  { screen: "reports", re: /^\/reports$/u, keys: [] },
  { screen: "reports", re: /^\/reports\/(daily|iso_week|month|quarter|year)$/u, keys: ["kind"] },
  { screen: "reports", re: /^\/reports\/(daily|iso_week|month|quarter|year)\/([0-9A-Za-z-]{4,16})$/u, keys: ["kind", "label"] },
  { screen: "watchlists", re: /^\/watchlists$/u, keys: [] },
  { screen: "settings", re: /^\/settings$/u, keys: [] },
  { screen: "profile_access", re: /^\/account$/u, keys: [] },
  { screen: "methodology", re: /^\/methodology$/u, keys: [] },
  { screen: "fundamentals", re: /^\/fundamentals$/u, keys: [] },
  { screen: "surges", re: /^\/surges$/u, keys: [] },
  { screen: "surge_detail", re: /^\/surges\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u, keys: ["surgeEventId"] },
  { screen: "asset_detail", re: /^\/assets\/([A-Z0-9]{2,24})$/u, keys: ["symbol"] }
];

export function routePath(hash: string): string {
  let p = hash.replace(/^#/u, "");
  const q = p.indexOf("?");
  if (q >= 0) p = p.slice(0, q);
  if (p === "" || !p.startsWith("/")) return "/";
  return p.length > 1 ? p.replace(/\/+$/u, "") : p;
}

export function parseRoute(hash: string): Route {
  const path = routePath(hash);
  for (const p of PATTERNS) {
    const m = p.re.exec(path);
    if (m !== null) {
      const params: Record<string, string> = {};
      p.keys.forEach((k, i) => { params[k] = m[i + 1]!; });
      return { screen: p.screen, params, path };
    }
  }
  return { screen: "home", params: {}, path: "/" };
}

/** startapp parameter (t.me/<bot>?startapp=...) → route. Same vocabulary as the bot's deep links. */
export function routeForStartParam(p: string | null): string | null {
  if (p === null) return null;
  const fixed: Readonly<Record<string, string>> = { signals: "/signals", market: "/market", performance: "/performance", reports: "/reports", watchlists: "/watchlists", settings: "/settings", account: "/account", plan: "/account", methodology: "/methodology", fundamentals: "/fundamentals", surges: "/surges" };
  if (fixed[p] !== undefined) return fixed[p]!;
  if (/^sg_[0-9a-f]{24}$/u.test(p)) return "/signals/" + p;
  const report = /^report-(daily|iso_week|month|quarter|year)$/u.exec(p);
  if (report !== null) return "/reports/" + report[1]!;
  return null;
}

export const href = (path: string): string => "#" + path;
