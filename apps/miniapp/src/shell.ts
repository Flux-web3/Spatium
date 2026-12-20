/** App shell (pure): brand bar, content, toast region and bottom navigation. */
import { failureMessage } from "./app.js";
import type { Failure } from "./api.js";
import { brand, icon, mark } from "./icons.js";
import type { Route } from "./router.js";
import { href } from "./router.js";
import { NAV } from "./screens.js";
import { h, type VNode } from "./vdom.js";

/** `tier` is presentational only (from the session's user record); access is decided by the server. */
export function shell(route: Route, content: VNode, toast: string | null, showNav: boolean, tier: string | null = null, enter = false): VNode {
  return h("div", { class: showNav ? "app" : "app bare" },
    showNav ? h("header", { class: "topbar" },
      h("a", { class: "topbar-brand", href: href("/"), "aria-label": "SPATIUM home" }, brand("sm")),
      tier === null ? null : h("a", { class: tier === "pro" ? "tier pro" : "tier", href: href("/account") }, tier === "pro" ? "PRO" : "FREE")) : null,
    h("main", { id: "main", class: enter ? "content enter" : "content" }, content),
    h("div", { class: "toast", role: "status", "aria-live": "polite" }, toast ?? ""),
    showNav ? h("nav", { class: "tabbar", "aria-label": "Main" }, NAV.map(n => {
      const on = n.screens.includes(route.screen);
      return h("a", { class: on ? "tabbar-item active" : "tabbar-item", href: href(n.path), "aria-current": on ? "page" : null },
        h("span", { class: "tabbar-icon" }, icon(n.icon)), h("span", { class: "tabbar-label" }, n.label));
    })) : null);
}

/** Shown when the page is opened outside Telegram or the session cannot be created. */
export function fatal(kind: "outside_telegram" | "session", failure: Failure | null): VNode {
  if (kind === "outside_telegram") {
    return h("section", { class: "screen boot", "data-screen": "boot", "data-state": "error", "data-error": "outside_telegram" },
      h("div", { class: "boot-mark", "aria-hidden": "true" }, mark("mark xl")),
      h("h1", { class: "screen-title" }, "Open SPATIUM in Telegram"),
      h("div", { class: "notice", role: "alert" }, h("p", null, "This Mini App works only inside Telegram, where Telegram signs you in. Open the SPATIUM bot and tap “Open app”.")));
  }
  const m = failure === null ? { title: "Could not sign in", body: "Close and reopen the Mini App." } : failureMessage(failure);
  return h("section", { class: "screen boot", "data-screen": "boot", "data-state": failure?.kind === "offline" ? "offline" : "error", "data-error": failure?.kind ?? "session" },
    h("div", { class: "boot-mark", "aria-hidden": "true" }, mark("mark xl")),
    h("h1", { class: "screen-title" }, "SPATIUM"),
    h("div", { class: "notice", role: "alert" }, h("h2", null, m.title), h("p", null, m.body)));
}

/**
 * Splash while the session is created: the two planes slide together, the
 * amber core lands, the wordmark resolves, then an indeterminate progress line.
 * The same structure is pre-rendered in index.html so there is no blank frame
 * before JavaScript runs.
 */
export function splash(): VNode {
  return h("section", { class: "screen boot splash", "data-screen": "boot", "data-state": "loading", "aria-busy": "true" },
    h("div", { class: "splash-glow", "aria-hidden": "true" }),
    h("div", { class: "boot-mark", "aria-hidden": "true" }, mark("mark xl")),
    h("p", { class: "splash-word", "aria-hidden": "true" }, "SPATIUM"),
    // Provisional descriptor, not an approved tagline: replace once brand copy is signed off.
    h("p", { class: "splash-tag" }, "Crypto market intelligence"),
    h("div", { class: "splash-bar", "aria-hidden": "true" }, h("span", null)),
    h("p", { class: "visually-hidden", role: "status" }, "Signing in…"));
}
