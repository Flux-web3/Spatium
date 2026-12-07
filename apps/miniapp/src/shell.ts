/** App shell (pure): content, toast region and bottom navigation. */
import { failureMessage } from "./app.js";
import type { Failure } from "./api.js";
import type { Route } from "./router.js";
import { href } from "./router.js";
import { NAV } from "./screens.js";
import { h, type VNode } from "./vdom.js";

export function shell(route: Route, content: VNode, toast: string | null, showNav: boolean): VNode {
  return h("div", { class: "app" },
    h("main", { id: "main", class: "content" }, content),
    h("div", { class: "toast", role: "status", "aria-live": "polite" }, toast ?? ""),
    showNav ? h("nav", { class: "tabbar", "aria-label": "Main" }, NAV.map(n => h("a", { class: n.screens.includes(route.screen) ? "tabbar-item active" : "tabbar-item", href: href(n.path), "aria-current": n.screens.includes(route.screen) ? "page" : null }, n.label))) : null);
}

/** Shown when the page is opened outside Telegram or the session cannot be created. */
export function fatal(kind: "outside_telegram" | "session", failure: Failure | null): VNode {
  if (kind === "outside_telegram") {
    return h("section", { class: "screen", "data-screen": "boot", "data-state": "error", "data-error": "outside_telegram" },
      h("h1", { class: "screen-title" }, "Open SPATIUM in Telegram"),
      h("div", { class: "notice", role: "alert" }, h("p", null, "This Mini App works only inside Telegram, where Telegram signs you in. Open the SPATIUM bot and tap “Open app”.")));
  }
  const m = failure === null ? { title: "Could not sign in", body: "Close and reopen the Mini App." } : failureMessage(failure);
  return h("section", { class: "screen", "data-screen": "boot", "data-state": failure?.kind === "offline" ? "offline" : "error", "data-error": failure?.kind ?? "session" },
    h("h1", { class: "screen-title" }, "SPATIUM"),
    h("div", { class: "notice", role: "alert" }, h("h2", null, m.title), h("p", null, m.body)));
}
