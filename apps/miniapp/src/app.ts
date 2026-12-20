/**
 * Screen runtime: every screen goes through the same five states the product
 * contract requires (loading, ready, empty, error, offline). A feature the
 * user is not entitled to renders as a locked error state that links to the
 * Account screen; the server remains the only authority on access.
 */
import { ApiError, type ApiClient, type Failure, type Result } from "./api.js";
import { SHADOW } from "./format.js";
import type { Route, ScreenId } from "./router.js";
import { href } from "./router.js";
import type { TelegramBridge } from "./telegram.js";
import { icon, mark, type IconName } from "./icons.js";
import { h, type VNode } from "./vdom.js";

export interface Me {
  readonly userId: string; readonly displayName: string | null; readonly roles: readonly string[]; readonly status: string; readonly tier: string;
  readonly features: readonly string[]; readonly flags: Readonly<Record<string, boolean>>; readonly consented: boolean; readonly consentVersion: string;
}

export interface Ctx {
  readonly api: ApiClient;
  readonly tg: TelegramBridge;
  readonly me: Me | null;
  /** Per-screen UI state (tabs, filters, cursors, open dialogs); strings only so it can be compared and reset. */
  readonly local: Readonly<Record<string, string>>;
  setLocal(patch: Readonly<Record<string, string | null>>, reload?: boolean): void;
  navigate(path: string): void;
  reload(): void;
  /** Run a mutation; on success show `done` and call `after`, on failure show a classified message. */
  act<T>(done: string, fn: () => Promise<Result<T>>, after?: (data: T) => void): void;
  setMe(me: Me): void;
  readonly busy: boolean;
  /** Appearance currently in effect ("system" follows Telegram); `setTheme` previews it instantly. */
  readonly theme?: ThemePref;
  setTheme?(pref: ThemePref): void;
}

export type ThemePref = "system" | "light" | "dark";
export const isThemePref = (v: unknown): v is ThemePref => v === "system" || v === "light" || v === "dark";

export interface ScreenDef<D> {
  readonly id: ScreenId;
  readonly title: string;
  load(ctx: Ctx, route: Route): Promise<D>;
  isEmpty(d: D, ctx: Ctx, route: Route): boolean;
  view(d: D, ctx: Ctx, route: Route): VNode;
  empty(d: D, ctx: Ctx, route: Route): VNode;
}

export type ScreenState<D> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly data: D }
  | { readonly status: "empty"; readonly data: D }
  | { readonly status: "error"; readonly failure: Failure }
  | { readonly status: "offline" };

export async function runScreen<D>(def: ScreenDef<D>, ctx: Ctx, route: Route, online: () => boolean): Promise<ScreenState<D>> {
  if (!online()) return { status: "offline" };
  try {
    const data = await def.load(ctx, route);
    return def.isEmpty(data, ctx, route) ? { status: "empty", data } : { status: "ready", data };
  } catch (e) {
    if (e instanceof ApiError) return e.failure.kind === "offline" ? { status: "offline" } : { status: "error", failure: e.failure };
    return { status: "error", failure: { kind: "error", status: 0, code: "client_error", requestId: null } };
  }
}

/** Why a coupon code was refused (the API's detail), in the same words as the bot's /redeem. */
const COUPON_REFUSALS: Readonly<Record<string, string>> = {
  unknown_code: "That code is not valid. Check it and try again.",
  coupon_disabled: "That code is paused right now. Try again later.",
  coupon_not_started: "That code is not active yet.",
  coupon_expired: "That code has expired.",
  coupon_exhausted: "That code has been fully used.",
  already_redeemed: "You have already used this code.",
  too_many_attempts: "Too many attempts. Try again in an hour."
};

export function failureMessage(f: Failure): { readonly title: string; readonly body: string; readonly locked: boolean } {
  switch (f.kind) {
    case "offline": return { title: "You are offline", body: "Check your connection and try again.", locked: false };
    case "unauthorized": return f.code === "step_up_required"
      ? { title: "Confirmation needed", body: "Close and reopen the Mini App from the bot, then try again.", locked: false }
      : { title: "Session ended", body: "Close and reopen the Mini App from the bot to continue.", locked: false };
    case "forbidden":
      if (f.code === "consent_required") return { title: "Consent required", body: "Accept the disclaimer to see signal content.", locked: true };
      if (f.code === "user_suspended") return { title: "Account suspended", body: "Contact support from the bot with /support.", locked: false };
      if (f.code === "forbidden_role") return { title: "Not available", body: "This area is for SPATIUM staff only.", locked: false };
      if (f.code === "feature_disabled") return f.detail !== null && f.detail.includes("publication")
        ? { title: "Nothing published yet", body: "SPATIUM has not published this yet. It appears here as soon as it is published.", locked: false }
        : { title: "Not available yet", body: "This feature is switched off at the moment.", locked: false };
      if (f.code === "registration_closed") return { title: "Registration closed", body: "New accounts are not being accepted right now.", locked: false };
      return { title: "Feature unavailable", body: "This capability is not available under the current access policy.", locked: true };
    case "not_found": return { title: "Not found", body: "This item is not in the current publication.", locked: false };
    case "rate_limited": return { title: "Too many requests", body: "Wait " + f.retryAfterSeconds + " s and try again.", locked: false };
    case "unavailable": return { title: "Service unavailable", body: f.code === "payments_disabled" ? "This is not available right now." : "SPATIUM is not available right now. Try again later.", locked: false };
    case "error":
      if (f.code === "coupon_refused") return { title: "Code not accepted", body: COUPON_REFUSALS[f.detail ?? ""] ?? "That code cannot be used. Check it and try again.", locked: false };
      return { title: "Something went wrong", body: "Try again." + (f.requestId !== null ? " Reference: " + f.requestId : ""), locked: false };
  }
}

/** The simulation label: amber, with the hatch motif that marks simulated data everywhere in the app. */
export function shadowBanner(text: string = SHADOW): VNode {
  return h("p", { class: "shadow-label", role: "note" }, text);
}

/** Round icon badge at the top of notices (error, offline, locked, empty). */
function noticeIcon(name: IconName | "mark", tone: string): VNode {
  return h("span", { class: "notice-icon " + tone, "aria-hidden": "true" }, name === "mark" ? mark("mark") : icon(name));
}

export function sectionHead(title: string, link?: { readonly path: string; readonly label: string }): VNode {
  return h("div", { class: "section-head" }, h("h2", null, title), link === undefined ? null : h("a", { class: "see-all", href: href(link.path) }, link.label, icon("chevron", "icon xs")));
}

export function stateView<D>(def: ScreenDef<D>, state: ScreenState<D>, ctx: Ctx, route: Route): VNode {
  const head = h("h1", { class: "screen-title", id: "screen-title", tabindex: "-1" }, def.title);
  switch (state.status) {
    case "loading":
      return h("section", { class: "screen", "data-screen": def.id, "data-state": "loading", "aria-busy": "true", "aria-labelledby": "screen-title" },
        head, h("div", { class: "skeleton", role: "status", "aria-live": "polite" }, h("span", { class: "visually-hidden" }, "Loading…"),
          h("div", { class: "sk-block" }), h("div", { class: "sk-row" }, h("div", { class: "sk-dot" }), h("div", { class: "sk-lines" }, h("div", { class: "sk-line" }), h("div", { class: "sk-line short" }))),
          h("div", { class: "sk-row" }, h("div", { class: "sk-dot" }), h("div", { class: "sk-lines" }, h("div", { class: "sk-line" }), h("div", { class: "sk-line short" })))));
    case "offline":
      return h("section", { class: "screen", "data-screen": def.id, "data-state": "offline", "aria-labelledby": "screen-title" },
        head, h("div", { class: "notice", role: "alert" }, noticeIcon("offline", "neutral"), h("h2", null, "You are offline"), h("p", null, "SPATIUM needs a connection to load current data. Nothing here is cached."),
          h("button", { class: "btn primary", type: "button", onclick: () => ctx.reload() }, "Try again")));
    case "error": {
      const m = failureMessage(state.failure);
      return h("section", { class: "screen", "data-screen": def.id, "data-state": "error", "data-error": state.failure.kind, "aria-labelledby": "screen-title" },
        head, h("div", { class: m.locked ? "notice locked" : "notice", role: "alert" }, noticeIcon(m.locked ? "lock" : "alert", m.locked ? "accent" : "danger"), h("h2", null, m.title), h("p", null, m.body),
          m.locked && state.failure.kind === "forbidden" && state.failure.code === "consent_required" ? h("a", { class: "btn primary", href: href("/welcome") }, "Review disclaimer")
            : m.locked ? h("a", { class: "btn primary", href: href("/account") }, "Your access") : h("button", { class: "btn primary", type: "button", onclick: () => ctx.reload() }, "Try again")));
    }
    case "empty":
      return h("section", { class: "screen", "data-screen": def.id, "data-state": "empty", "aria-labelledby": "screen-title" }, head, def.empty(state.data, ctx, route));
    case "ready":
      return h("section", { class: "screen", "data-screen": def.id, "data-state": "ready", "aria-labelledby": "screen-title" }, head, def.view(state.data, ctx, route));
  }
}

export const hasFeature = (me: Me | null, f: string): boolean => me !== null && me.features.includes(f);

export function emptyNote(title: string, body: string, action?: VNode): VNode {
  return h("div", { class: "notice empty" }, noticeIcon("mark", "brand"), h("h2", null, title), h("p", null, body), action ?? null);
}
