import { timingSafeEqual } from "node:crypto";
import type http from "node:http";
import {
  FixedWindowLimiter, ServiceError, effectiveTier, generateCouponCode, grantState, lockedFlags, normalizeCouponCode, sessionTokenHash,
  type AdminActor, type AdminSessionRecord, type CouponRecord, type CouponTerms, type ProductService, type UserRecord
} from "@vie-mavi/product";
import { ADMIN_CSS, csrfField, esc, fmtDate, fmtDay, html, kv, layout, raw, reasonField, type Safe, type Viewer } from "./html.js";
import {
  JwksCache, OAuthError, githubAuthorizeUrl, githubExchange, randomToken, sha256hex, telegramAuthorizeUrl, telegramExchange, type FetchFn, type ProviderConfig
} from "./oauth.js";

/**
 * SPATIUM admin website (/admin). Server-rendered pages with no script; staff sign in with Telegram (OpenID
 * Connect) or a linked GitHub account. Controls:
 *  - session: 256-bit token in an HttpOnly, Secure, SameSite=Lax cookie; only its SHA-256 is stored; 30 min idle,
 *    8 h absolute; changes need a sign-in from the last 30 minutes (otherwise the user signs in again);
 *  - every POST needs the session's CSRF token and an Origin header equal to the admin origin;
 *  - roles are checked on every request from the database (support read-only, admin changes, owner flags/roles);
 *  - sign-in uses state + PKCE, bound to the starting browser by a cookie, single use, ten minutes;
 *  - strict CSP (no script, no frames), no-store, no referrer outside the origin; every change is audited.
 */
export interface AdminWebConfig {
  /** https origin of this service, e.g. https://spatium-mbym.onrender.com (redirect URIs are built from it). */
  readonly origin: string;
  readonly telegram: ProviderConfig | null;
  readonly github: ProviderConfig | null;
  /** false only for local HTTP tests: cookies lose Secure and the __Host- prefix. */
  readonly secureCookies: boolean;
}

export interface AdminWebDeps {
  readonly service: ProductService;
  readonly config: AdminWebConfig;
  readonly fetch: FetchFn;
  readonly clientIp: (req: http.IncomingMessage) => string;
  readonly log: (event: string, detail: Record<string, unknown>) => void;
  readonly now?: () => number;
  /** Shown on the System page. */
  readonly runtime: { readonly webhookIntake: string; readonly engineConfigured?: boolean };
}

export const ADMIN_IDLE_MS = 30 * 60_000;
export const ADMIN_ABSOLUTE_MS = 8 * 3_600_000;
export const ADMIN_STEP_UP_MS = 30 * 60_000;
const LOGIN_TTL_MS = 10 * 60_000;
const MAX_FORM_BYTES = 8192;

export const ADMIN_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self' https://oauth.telegram.org https://github.com; frame-ancestors 'none'; base-uri 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow"
};

/** Fixed messages for ?m= codes: nothing from the query string is reflected. */
const MESSAGES: Readonly<Record<string, { readonly kind: "ok" | "err"; readonly text: string }>> = {
  signed_out: { kind: "ok", text: "You are signed out." },
  signin_cancelled: { kind: "err", text: "Sign-in was cancelled." },
  signin_failed: { kind: "err", text: "Sign-in failed. Start again from this page." },
  signin_expired: { kind: "err", text: "That sign-in link expired or was already used. Start again." },
  not_staff: { kind: "err", text: "This account has no SPATIUM admin access." },
  github_not_linked: { kind: "err", text: "This GitHub account is not linked to a SPATIUM admin. Sign in with Telegram, then link GitHub on the Account page." },
  session_ended: { kind: "err", text: "Your session ended. Sign in again." },
  reauth: { kind: "err", text: "For changes, sign in again (sign-ins older than 30 minutes cannot make changes)." },
  provider_off: { kind: "err", text: "That sign-in method is not configured." },
  rate_limited: { kind: "err", text: "Too many attempts. Wait a minute and try again." },
  saved: { kind: "ok", text: "Saved." },
  flag_on: { kind: "ok", text: "Feature switched on." },
  flag_off: { kind: "ok", text: "Feature switched off." },
  flag_locked: { kind: "err", text: "That switch is locked by the deployment (release authorization). It cannot be turned on here." },
  granted: { kind: "ok", text: "Pro access granted." },
  revoked: { kind: "ok", text: "Grant revoked." },
  suspended: { kind: "ok", text: "User suspended; their sessions were ended." },
  reinstated: { kind: "ok", text: "User reinstated." },
  role_on: { kind: "ok", text: "Role granted." },
  role_off: { kind: "ok", text: "Role removed; that user's admin sessions were ended." },
  erased: { kind: "ok", text: "Personal data erased; the account is suspended." },
  coupon_created: { kind: "ok", text: "Coupon created." },
  coupon_updated: { kind: "ok", text: "Coupon updated. New terms apply to future redemptions; access already granted keeps its end date." },
  coupon_unchanged: { kind: "ok", text: "Nothing changed: the terms were already the same." },
  coupon_paused: { kind: "ok", text: "Coupon paused: nobody can redeem it until it is resumed. Access already granted is kept." },
  coupon_resumed: { kind: "ok", text: "Coupon resumed: it can be redeemed again within its terms." },
  below_redeemed: { kind: "err", text: "The maximum cannot be lower than the number of people who already redeemed the code." },
  invalid_window: { kind: "err", text: "The end date must be after the start date." },
  coupon_sent: { kind: "ok", text: "Code sent to the user through the bot." },
  send_coupons_off: { kind: "err", text: "Not sent: users cannot redeem codes while coupons.redemption.enabled is off." },
  send_user_unknown: { kind: "err", text: "Not sent: no user matches that id or @username." },
  send_user_ambiguous: { kind: "err", text: "Not sent: more than one user matches. Use the user id (usr_…) instead." },
  send_user_unreachable: { kind: "err", text: "Not sent: that user is suspended, has not started the bot, or has blocked it." },
  send_not_redeemable: { kind: "err", text: "Not sent: the code cannot be redeemed right now (paused, not started, expired or used up)." },
  send_already_redeemed: { kind: "err", text: "Not sent: that user already redeemed this code." },
  send_already_sent: { kind: "err", text: "Not sent again: this code was already sent to that user." },
  code_exists: { kind: "err", text: "A coupon with that code already exists." },
  github_linked: { kind: "ok", text: "GitHub account linked. You can now sign in with GitHub." },
  github_unlinked: { kind: "ok", text: "GitHub account unlinked." },
  github_taken: { kind: "err", text: "That GitHub account is linked to another SPATIUM user." },
  sessions_revoked: { kind: "ok", text: "Your other sessions were signed out." },
  scanner_venue_on: { kind: "ok", text: "Venue switched on: scanning resumes at the next tick (30 seconds)." },
  scanner_venue_off: { kind: "ok", text: "Venue switched off: nothing more is requested from it." },
  scanner_settings: { kind: "ok", text: "Scanner settings saved; they apply from the next tick." },
  scanner_unchanged: { kind: "ok", text: "Nothing changed." },
  forward_started: { kind: "ok", text: "Forward-shadow tracking starts at the next 00:00 UTC. The start can never be moved." },
  forward_already_set: { kind: "err", text: "Forward-shadow tracking was already started; its start cannot be moved." },
  forward_no_rights: { kind: "err", text: "Not started: no venue has an approved forward-research rights record yet (record the terms review first)." },
  invalid: { kind: "err", text: "Some fields are missing or invalid." },
  forbidden: { kind: "err", text: "Your role does not allow that." },
  conflict: { kind: "err", text: "Nothing changed (already in that state)." },
  not_found: { kind: "err", text: "Not found." },
  failed: { kind: "err", text: "That did not work. Try again." }
};

class Redirect { public constructor(public readonly location: string) {} }
class Bad { public constructor(public readonly code: string) {} }

interface Ctx {
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly url: URL;
  readonly requestId: string;
  readonly nowMs: number;
  readonly session: AdminSessionRecord | null;
  readonly token: string | null;
  readonly user: UserRecord | null;
}

const ROLE_ORDER = ["owner", "admin", "support"] as const;
const isStaffRole = (u: UserRecord): boolean => u.roles.some(r => r === "support" || r === "admin" || r === "owner");

export function createAdminWeb(deps: AdminWebDeps): (req: http.IncomingMessage, res: http.ServerResponse, url: URL, requestId: string) => Promise<void> {
  const { service, config } = deps;
  const now = deps.now ?? Date.now;
  const limiter = new FixedWindowLimiter({ auth: { perMinute: 10 }, page: { perMinute: 120 }, change: { perMinute: 30 } });
  const jwks = new JwksCache(deps.fetch);
  const sessionCookie = config.secureCookies ? "__Host-spatium_admin" : "spatium_admin";
  const bindingCookie = config.secureCookies ? "__Host-spatium_login" : "spatium_login";
  const cookieAttrs = (maxAgeSeconds: number): string => "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAgeSeconds + (config.secureCookies ? "; Secure" : "");
  const redirectUri = (p: "telegram" | "github"): string => config.origin + "/admin/auth/" + p + "/callback";
  const csrfOf = (token: string): string => sha256hex("csrf:" + token).slice(0, 43);

  const cookies = (req: http.IncomingMessage): Map<string, string> => {
    const m = new Map<string, string>();
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0) { const k = part.slice(0, i).trim(); if (!m.has(k)) m.set(k, part.slice(i + 1).trim()); }
    }
    return m;
  };

  const send = (res: http.ServerResponse, status: number, body: string, extra: Record<string, string | string[]> = {}): void => {
    res.writeHead(status, { ...ADMIN_HEADERS, "content-type": "text/html; charset=utf-8", "content-length": String(Buffer.byteLength(body)), ...extra });
    res.end(body);
  };
  const redirect = (res: http.ServerResponse, location: string, setCookies: string[] = []): void => {
    res.writeHead(303, { ...ADMIN_HEADERS, location, "content-length": "0", ...(setCookies.length > 0 ? { "set-cookie": setCookies } : {}) });
    res.end();
  };

  const viewerOf = (c: Ctx): Viewer | null => c.user === null || c.session === null ? null : { name: c.user.displayName, roles: c.user.roles, provider: c.session.provider };
  const page = (c: Ctx, title: string, active: string | null, body: Safe, status = 200): void => {
    const m = c.url.searchParams.get("m");
    send(c.res, status, layout({ title, active, viewer: viewerOf(c), csrf: c.token === null ? null : csrfOf(c.token), flash: m === null ? null : MESSAGES[m] ?? null, body, environment: service.config.environment }));
  };

  const actorOf = (c: Ctx): AdminActor => ({ user: c.user!, recentSignIn: c.session !== null && c.nowMs - c.session.createdAtMs <= ADMIN_STEP_UP_MS });
  const has = (c: Ctx, ...roles: string[]): boolean => c.user !== null && c.user.roles.some(r => roles.includes(r));
  const audit = (c: Ctx, action: string, entity: string, entityId: string | null, detail: Record<string, unknown> = {}): Promise<void> =>
    service.store.audit({ actorKind: "admin", actorId: c.user?.userId ?? null, action, entity, entityId, requestId: c.requestId, detail }, undefined, c.nowMs);

  // ---------------------------------------------------------------------------
  // Session resolution
  // ---------------------------------------------------------------------------
  const resolve = async (req: http.IncomingMessage, nowMs: number): Promise<{ session: AdminSessionRecord; token: string; user: UserRecord } | null> => {
    const token = cookies(req).get(sessionCookie);
    if (token === undefined || !/^[A-Za-z0-9_-]{43}$/u.test(token)) return null;
    const s = await service.admin.session(sessionTokenHash(token));
    if (s === null || s.revokedAtMs !== null || nowMs >= s.lastSeenAtMs + ADMIN_IDLE_MS || nowMs >= s.createdAtMs + ADMIN_ABSOLUTE_MS) return null;
    const user = await service.store.loadUser(s.userId);
    if (user === null || user.status !== "active" || !isStaffRole(user)) {
      await service.admin.revokeSession(s.tokenHash, "access_lost", nowMs);
      return null;
    }
    await service.admin.touchSession(s.tokenHash, nowMs);
    return { session: s, token, user };
  };

  const readForm = async (req: http.IncomingMessage): Promise<URLSearchParams> => {
    if (!/^application\/x-www-form-urlencoded(;\s*charset=utf-8)?$/iu.test(req.headers["content-type"] ?? "")) throw new Bad("invalid");
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const chunk of req) {
      n += (chunk as Buffer).length;
      if (n > MAX_FORM_BYTES) throw new Bad("invalid");
      chunks.push(chunk as Buffer);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  };

  const sameOrigin = (req: http.IncomingMessage): boolean => {
    const o = req.headers.origin;
    return typeof o === "string" && o === config.origin;
  };

  const csrfOk = (given: string | null, token: string): boolean => {
    if (given === null) return false;
    const a = Buffer.from(given), b = Buffer.from(csrfOf(token));
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const field = (f: URLSearchParams, name: string, min: number, max: number, pattern?: RegExp): string => {
    const v = (f.get(name) ?? "").trim();
    if (v.length < min || v.length > max || (pattern !== undefined && v.length > 0 && !pattern.test(v))) throw new Bad("invalid");
    return v;
  };
  const reasonOf = (f: URLSearchParams): string => field(f, "reason", 3, 200);
  /**
   * Coupon terms from the create or edit form. A date left as it was keeps the stored instant, so an unchanged form
   * changes nothing; a new start of today (or empty, on create) means now; a new end must be in the future.
   */
  const termsOf = (f: URLSearchParams, k: CouponRecord | null, nowMs: number): CouponTerms => {
    const promotion = field(f, "promotion", 1, 80);
    const days = Number(field(f, "days", 1, 3, /^\d{1,3}$/u));
    const maxRaw = field(f, "max", 0, 7, /^\d{1,7}$/u);
    const max = maxRaw === "" ? null : Number(maxRaw);
    const from = field(f, "from", k === null ? 0 : 10, 10, /^\d{4}-\d{2}-\d{2}$/u);
    const until = field(f, "until", 0, 10, /^\d{4}-\d{2}-\d{2}$/u);
    const note = field(f, "note", 0, 200);
    const today = fmtDay(nowMs);
    let fromMs: number;
    if (k !== null && from === fmtDay(k.validFromMs)) fromMs = k.validFromMs;
    else if (from === "" || from === today) fromMs = nowMs;
    else { fromMs = Date.parse(from + "T00:00:00Z"); if (!Number.isFinite(fromMs) || fromMs < nowMs) throw new Bad("invalid"); }
    let untilMs: number | null;
    if (until === "") untilMs = null;
    else if (k !== null && k.validUntilMs !== null && until === fmtDay(k.validUntilMs)) untilMs = k.validUntilMs;
    else { untilMs = Date.parse(until + "T23:59:59Z"); if (!Number.isFinite(untilMs) || untilMs <= nowMs) throw new Bad("invalid"); }
    if (!Number.isInteger(days) || days < 1 || days > 366 || (max !== null && (max < 1 || max > 1_000_000))) throw new Bad("invalid");
    if (untilMs !== null && untilMs <= fromMs) throw new Bad("invalid_window");
    return { promotion, proDays: days, maxRedemptions: max, validFromMs: fromMs, validUntilMs: untilMs, note: note === "" ? null : note };
  };

  // ---------------------------------------------------------------------------
  // Sign-in
  // ---------------------------------------------------------------------------
  const providerCfg = (p: "telegram" | "github"): ProviderConfig | null => (p === "telegram" ? config.telegram : config.github);

  const startSignIn = async (c: Ctx, p: "telegram" | "github", purpose: "login" | "link"): Promise<void> => {
    const cfg = providerCfg(p);
    if (cfg === null) throw new Redirect("/admin/login?m=provider_off");
    if (!limiter.check("auth", deps.clientIp(c.req), c.nowMs).allowed) throw new Redirect("/admin/login?m=rate_limited");
    const state = randomToken(32), verifier = randomToken(48), binding = randomToken(32);
    await service.admin.createLoginRequest({ stateHash: sha256hex(state), bindingHash: sha256hex(binding), provider: p, purpose, linkUserId: purpose === "link" ? c.user!.userId : null, codeVerifier: verifier, nowMs: c.nowMs, ttlMs: LOGIN_TTL_MS });
    const target = p === "telegram" ? telegramAuthorizeUrl(cfg, redirectUri(p), state, verifier) : githubAuthorizeUrl(cfg, redirectUri(p), state, verifier);
    redirect(c.res, target, [bindingCookie + "=" + binding + cookieAttrs(Math.floor(LOGIN_TTL_MS / 1000))]);
  };

  const refuseSignIn = async (c: Ctx, p: string, reason: string, userId: string | null, to: string): Promise<never> => {
    await service.store.audit({ actorKind: "admin", actorId: userId, action: "admin.sign_in_refused", entity: "admin_session", entityId: null, requestId: c.requestId, detail: { provider: p, reason } }, undefined, c.nowMs);
    deps.log("admin_sign_in_refused", { requestId: c.requestId, provider: p, reason });
    throw new Redirect(to);
  };

  const callback = async (c: Ctx, p: "telegram" | "github"): Promise<void> => {
    const cfg = providerCfg(p);
    if (cfg === null) throw new Redirect("/admin/login?m=provider_off");
    if (!limiter.check("auth", deps.clientIp(c.req), c.nowMs).allowed) throw new Redirect("/admin/login?m=rate_limited");
    const clear = bindingCookie + "=" + cookieAttrs(0);
    const q = c.url.searchParams;
    const state = q.get("state") ?? "", code = q.get("code") ?? "";
    if (q.get("error") !== null) { redirect(c.res, "/admin/login?m=signin_cancelled", [clear]); return; }
    if (!/^[A-Za-z0-9_-]{43}$/u.test(state) || code.length < 4 || code.length > 512 || !/^[\x21-\x7e]+$/u.test(code)) { redirect(c.res, "/admin/login?m=signin_failed", [clear]); return; }
    const pending = await service.admin.consumeLoginRequest(sha256hex(state), p, c.nowMs);
    const binding = cookies(c.req).get(bindingCookie) ?? "";
    if (pending === null) { redirect(c.res, "/admin/login?m=signin_expired", [clear]); return; }
    const bh = Buffer.from(sha256hex(binding)), ph = Buffer.from(pending.bindingHash);
    if (binding === "" || bh.length !== ph.length || !timingSafeEqual(bh, ph)) {
      // A sign-in finished in a different browser from the one that started it (e.g. a forwarded link): refused.
      await service.store.audit({ actorKind: "admin", actorId: null, action: "admin.sign_in_refused", entity: "admin_session", entityId: null, requestId: c.requestId, detail: { provider: p, reason: "browser_binding_mismatch" } }, undefined, c.nowMs);
      redirect(c.res, "/admin/login?m=signin_failed", [clear]);
      return;
    }
    let userId: string | null;
    let ghLogin: string | null = null;
    let ghId: string | null = null;
    try {
      if (p === "telegram") {
        const claims = await telegramExchange(deps.fetch, cfg, code, redirectUri(p), pending.codeVerifier, jwks, c.nowMs);
        userId = await service.store.userIdByTelegram(claims.telegramUserId);
      } else {
        const gh = await githubExchange(deps.fetch, cfg, code, redirectUri(p), pending.codeVerifier);
        ghId = gh.id;
        ghLogin = gh.login;
        userId = pending.purpose === "link" ? pending.linkUserId : await service.admin.userIdByIdentity("github", gh.id);
      }
    } catch (e) {
      const reason = e instanceof OAuthError ? e.code : "provider_error";
      deps.log("admin_sign_in_failed", { requestId: c.requestId, provider: p, reason });
      return refuseSignIn(c, p, reason, null, "/admin/login?m=signin_failed");
    }
    if (pending.purpose === "link") {
      // Linking needs the same signed-in admin who started it.
      if (c.user === null || c.user.userId !== pending.linkUserId || ghId === null) return refuseSignIn(c, p, "link_session_mismatch", pending.linkUserId, "/admin/login?m=session_ended");
      const r = await service.admin.linkIdentity({ provider: "github", subject: ghId, login: ghLogin, userId: c.user.userId, actorKind: "admin", actor: c.user.userId, requestId: c.requestId, nowMs: c.nowMs });
      redirect(c.res, "/admin/account?m=" + (r.ok ? "github_linked" : "github_taken"), [clear]);
      return;
    }
    if (userId === null) return refuseSignIn(c, p, p === "github" ? "github_not_linked" : "unknown_telegram_user", null, "/admin/login?m=" + (p === "github" ? "github_not_linked" : "not_staff"));
    const user = await service.store.loadUser(userId);
    if (user === null || user.status !== "active" || !isStaffRole(user)) return refuseSignIn(c, p, "not_staff", userId, "/admin/login?m=not_staff");
    if (c.session !== null) await service.admin.revokeSession(c.session.tokenHash, "replaced", c.nowMs);
    const token = randomToken(32);
    await service.admin.createSession(sessionTokenHash(token), user.userId, p, (c.req.headers["user-agent"] ?? "").slice(0, 200) || null, c.requestId, c.nowMs);
    redirect(c.res, "/admin", [clear, sessionCookie + "=" + token + cookieAttrs(Math.floor(ADMIN_ABSOLUTE_MS / 1000))]);
  };

  const loginPage = (c: Ctx): void => {
    const t = config.telegram !== null, g = config.github !== null;
    page(c, "Sign in", null, html`<div class="login card">
      <p>SPATIUM staff only. Sign in with the Telegram account that has an admin role, or with a GitHub account linked to it.</p>
      ${t ? html`<a class="btn primary" href="/admin/auth/telegram/start">Sign in with Telegram</a>` : ""}
      ${g ? html`<a class="btn" href="/admin/auth/github/start">Sign in with GitHub</a>` : ""}
      ${!t && !g ? html`<p class="note">No sign-in method is configured yet. See docs/ADMIN-PANEL.md.</p>` : ""}
      ${c.user !== null ? html`<p class="fine">You are signed in as ${c.user.displayName}. <a href="/admin">Back to the panel</a></p>` : ""}
      <p class="fine">A sign-in lasts at most 8 hours (30 minutes without activity). Changes need a sign-in from the last 30 minutes.</p></div>`);
  };

  // ---------------------------------------------------------------------------
  // Pages
  // ---------------------------------------------------------------------------
  const tierChip = (u: UserRecord, nowMs: number): Safe => effectiveTier({ status: u.status, roles: u.roles, grants: u.grants, subscriptions: u.subscriptions }, nowMs) === "pro" ? html`<span class="chip acc">Pro</span>` : html`<span class="chip">Free</span>`;
  const statusChip = (s: string): Safe => html`<span class="chip ${s === "active" ? "ok" : "bad"}">${s}</span>`;
  const staffRoles = (u: UserRecord): string => ROLE_ORDER.filter(r => u.roles.includes(r)).join(", ") || "user";
  const onOff = (on: boolean): Safe => html`<span class="chip ${on ? "ok" : ""}">${on ? "on" : "off"}</span>`;

  const overview = async (c: Ctx): Promise<void> => {
    const o = await service.admin.overview(c.nowMs);
    const flags = await service.flags();
    const delivery = await service.store.deliveryStatus(c.nowMs);
    const pub = await service.data.status();
    const stat = (label: string, v: number | string): Safe => html`<div class="stat"><b>${v}</b><span>${label}</span></div>`;
    const keyFlags = ["product.enabled", "registration.open", "telegram.delivery.enabled", "coupons.redemption.enabled", "market.publication.enabled", "signals.publication.enabled", "performance.publication.enabled", "payments.enabled"];
    page(c, "Overview", "/admin", html`
      <div class="stats">${stat("Users", o.users)}${stat("Active", o.activeUsers)}${stat("New (7 days)", o.newUsers7d)}${stat("Accepted terms", o.consented)}${stat("With Pro access", o.proUsers)}${stat("Suspended", o.suspendedUsers)}${stat("Active coupons", o.activeCoupons)}${stat("Redemptions (7 days)", o.redemptions7d)}</div>
      <div class="grid">
        <section class="card"><h2>Bot health</h2>${kv([["Delivery", onOff(flags.has("telegram.delivery.enabled"))], ["Pending updates", String(o.pendingUpdates)], ["Messages waiting", String(delivery.backlog)],
          ["Oldest waiting", delivery.oldestPendingAgeSeconds === null ? "—" : delivery.oldestPendingAgeSeconds + " s"], ["Failed for good (24 h)", String(delivery.deadLetters24h)]])}
          <p class="fine"><a href="/admin/system">System details</a></p></section>
        <section class="card"><h2>Features</h2>${kv(keyFlags.map(f => [f, onOff(flags.has(f))] as const))}<p class="fine"><a href="/admin/flags">Manage features</a></p></section>
        <section class="card"><h2>Publication</h2>${kv([["Latest publication", pub === null ? "Nothing published yet" : fmtDate(pub.publishedAt)], ["Data as of", pub === null ? "—" : fmtDate(pub.asOf)]])}
          <p class="fine">Signals, market data and reports appear in the bot and the Mini App only from production publications of exchange data.</p></section>
      </div>`);
  };

  const flagsPage = async (c: Ctx): Promise<void> => {
    const eff = await service.flags();
    const rows = await service.admin.flagRows();
    const locked = new Set(lockedFlags(service.config));
    const owner = has(c, "owner");
    page(c, "Features", "/admin/flags", html`
      <p class="fine">Switches take effect within seconds for the bot and the Mini App. Locked switches stay off until the deployment authorizes them (payments need the commercial release).${owner ? "" : " Only the owner can change switches."}</p>
      ${c.session !== null && !actorOf(c).recentSignIn && owner ? html`<p class="note">Your sign-in is older than 30 minutes. <a href="/admin/login?m=reauth">Sign in again</a> to make changes.</p>` : ""}
      ${service.contract.flags.map(f => {
        const r = rows.get(f.id);
        const on = eff.has(f.id);
        const isLocked = locked.has(f.id);
        return html`<section class="card"><h2 class="mono">${f.id} ${onOff(on)} ${isLocked ? html`<span class="chip warn">locked</span>` : ""}</h2>
          <p>${(f as { description?: string }).description ?? ""}</p>
          <p class="fine">Default: ${f.default ? "on" : "off"}${r === undefined ? " · never changed" : html` · last set ${r.enabled ? "on" : "off"} by ${r.updatedBy} on ${fmtDate(r.updatedAtMs)} (“${r.reason}”)`}</p>
          ${owner ? html`<form class="inline" method="post" action="/admin/flags/${f.id}">${csrfField(csrfOf(c.token!))}
            <input type="hidden" name="enabled" value="${on ? "off" : "on"}"><input name="reason" required minlength="3" maxlength="200" placeholder="Reason (audited)" aria-label="Reason for ${f.id}" autocomplete="off">
            <button class="btn ${on ? "danger" : "primary"} sm" type="submit"${raw(!on && isLocked ? " disabled" : "")}>${on ? "Switch off" : "Switch on"}</button></form>` : ""}</section>`;
      })}`);
  };

  const usersPage = async (c: Ctx): Promise<void> => {
    service.requireAdmin(actorOf(c), false);
    const qRaw = (c.url.searchParams.get("q") ?? "").trim().replace(/^@/u, "");
    const q = qRaw === "" ? null : /^[A-Za-z0-9_.-]{1,64}$/u.test(qRaw) ? qRaw : null;
    const after = c.url.searchParams.get("after");
    const cursor = after !== null && /^usr_[0-9a-f]{24}$/u.test(after) ? after : null;
    const rows = await service.store.searchUsers(q, 25, cursor);
    await audit(c, "admin.users.search", "user", null, { query: q === null ? null : "provided" });
    const users = (await Promise.all(rows.map(r => service.store.loadUser(r.userId)))).filter((u): u is UserRecord => u !== null);
    const showIds = has(c, "admin", "owner");
    page(c, "Users", "/admin/users", html`
      <form class="inline card" method="get" action="/admin/users" role="search"><input name="q" value="${qRaw}" maxlength="64" placeholder="User id, @username or Telegram id" aria-label="Search users"><button class="btn primary" type="submit">Search</button>${q !== null ? html`<a class="btn" href="/admin/users">Clear</a>` : ""}</form>
      <div class="card">${users.length === 0 ? html`<p class="muted">No users found.</p>` : html`<table><thead><tr><th>User</th><th>Telegram</th><th>Status</th><th>Access</th><th>Roles</th><th>Joined</th></tr></thead><tbody>
        ${users.map(u => html`<tr><td><a href="/admin/users/${u.userId}">${u.displayName}</a><div class="mono muted">${u.userId}</div></td>
          <td>${showIds && u.telegram !== null ? html`${u.telegram.username === null ? "" : "@" + u.telegram.username}<div class="mono muted">${u.telegram.telegramUserId}</div>` : "—"}</td>
          <td>${statusChip(u.status)}</td><td>${tierChip(u, c.nowMs)}</td><td>${staffRoles(u)}</td><td>${fmtDay(u.createdAtMs)}</td></tr>`)}</tbody></table>`}
        ${rows.length === 25 ? html`<div class="pager"><a class="btn" href="/admin/users?${new URLSearchParams({ ...(q === null ? {} : { q }), after: rows.at(-1)!.userId }).toString()}">Next page</a></div>` : ""}</div>`);
  };

  const userPage = async (c: Ctx, userId: string): Promise<void> => {
    service.requireAdmin(actorOf(c), false);
    const u = await service.store.loadUser(userId);
    if (u === null) throw new ServiceError("not_found", 404);
    await audit(c, "admin.users.get", "user", userId);
    const canChange = has(c, "admin", "owner");
    const owner = has(c, "owner");
    const csrf = csrfOf(c.token!);
    const identities = await service.admin.identities(userId);
    const self = u.userId === c.user!.userId;
    page(c, u.displayName, "/admin/users", html`
      <p><a href="/admin/users">← Users</a></p>
      <div class="grid">
        <section class="card"><h2>Profile</h2>${kv([["User id", html`<span class="mono">${u.userId}</span>`], ["Status", statusChip(u.status)], ["Access", tierChip(u, c.nowMs)], ["Roles", staffRoles(u)],
          ["Telegram", canChange && u.telegram !== null ? html`${u.telegram.username === null ? "" : "@" + u.telegram.username + " · "}<span class="mono">${u.telegram.telegramUserId}</span>` : u.telegram === null ? "—" : "hidden for support"],
          ["Bot chat", u.telegram === null ? "—" : u.telegram.chatId === null ? "not started" : u.telegram.botBlocked ? "blocked the bot" : "linked"],
          ["Accepted terms", u.consentVersion ?? "no"], ["Joined", fmtDate(u.createdAtMs)],
          ["GitHub (admin sign-in)", identities.length === 0 ? "—" : identities.map(i => (i.login ?? i.subject)).join(", ")]])}</section>
        <section class="card"><h2>Access grants</h2>${u.grants.length === 0 ? html`<p class="muted">No grants.</p>` : html`<table><thead><tr><th>Source</th><th>State</th><th>Ends</th><th></th></tr></thead><tbody>
          ${u.grants.map(g => html`<tr><td>${g.kind.replace(/_/gu, " ")}<div class="fine">${g.reason}</div></td><td>${grantState(g, c.nowMs)}</td><td>${g.endsAtMs === null ? "no end" : fmtDay(g.endsAtMs)}</td>
            <td>${canChange && grantState(g, c.nowMs) === "active" ? html`<form class="inline" method="post" action="/admin/grants/${g.grantId}/revoke">${csrfField(csrf)}<input type="hidden" name="user" value="${u.userId}"><input name="reason" required minlength="3" maxlength="200" placeholder="Reason" aria-label="Revoke reason" autocomplete="off"><button class="btn danger sm" type="submit">Revoke</button></form>` : ""}</td></tr>`)}</tbody></table>`}</section>
      </div>
      ${canChange ? html`<div class="grid">
        <section class="card"><h2>Grant Pro</h2><form class="stack" method="post" action="/admin/users/${u.userId}/grant">${csrfField(csrf)}
          <label for="ends">Ends (UTC date; empty = no end)</label><input id="ends" name="ends" type="date">${reasonField("grant-reason")}<button class="btn primary" type="submit">Grant Pro</button></form></section>
        ${self ? "" : html`<section class="card"><h2>${u.status === "active" ? "Suspend" : "Reinstate"}</h2><form class="stack" method="post" action="/admin/users/${u.userId}/${u.status === "active" ? "suspend" : "reinstate"}">${csrfField(csrf)}
          ${reasonField("status-reason")}<button class="btn ${u.status === "active" ? "danger" : "primary"}" type="submit">${u.status === "active" ? "Suspend user" : "Reinstate user"}</button></form>
          <p class="fine">Suspension ends the user's Mini App and admin sessions at once.</p></section>`}
      </div>` : html`<p class="fine">Support role: read-only.</p>`}
      ${owner && !self ? html`<div class="grid">
        <section class="card"><h2>Staff roles</h2>${(["admin", "support"] as const).map(role => {
          const holds = u.roles.includes(role);
          return html`<form class="inline" method="post" action="/admin/users/${u.userId}/roles">${csrfField(csrf)}<input type="hidden" name="role" value="${role}"><input type="hidden" name="on" value="${holds ? "off" : "on"}">
            <input name="reason" required minlength="3" maxlength="200" placeholder="Reason" aria-label="Reason for ${role} role" autocomplete="off"><button class="btn sm ${holds ? "danger" : ""}" type="submit">${holds ? "Remove " + role : "Make " + role}</button></form>`;
        })}<p class="fine">The owner role is not changed here.</p></section>
        ${u.roles.includes("owner") ? "" : html`<section class="card"><h2>Erase personal data</h2><form class="stack" method="post" action="/admin/users/${u.userId}/erase">${csrfField(csrf)}
          <label for="confirm">Type ERASE to confirm</label><input id="confirm" name="confirm" required pattern="ERASE" autocomplete="off">${reasonField("erase-reason")}<button class="btn danger" type="submit">Erase and suspend</button></form>
          <p class="fine">Removes the name, Telegram username, chat link, sessions, watchlists and unsent messages. Access and audit records keep only pseudonymous ids. Cannot be undone.</p></section>`}
      </div>` : ""}`);
  };

  /** State of a coupon now: paused, expired, scheduled, used up or active. */
  const couponState = (k: CouponRecord, nowMs: number): Safe => k.disabledAtMs !== null ? html`<span class="chip bad">paused</span>`
    : k.validUntilMs !== null && nowMs >= k.validUntilMs ? html`<span class="chip">expired</span>`
    : nowMs < k.validFromMs ? html`<span class="chip warn">scheduled</span>`
    : k.maxRedemptions !== null && k.redeemedCount >= k.maxRedemptions ? html`<span class="chip">used up</span>` : html`<span class="chip ok">active</span>`;

  /** The terms fields shared by the create and edit forms. Dates are UTC days: start at 00:00, end at 23:59:59. */
  const termsFields = (k: CouponRecord | null, nowMs: number): Safe => html`
    <label for="promotion">Promotion (what this code is for, shown to users who receive it)</label><input id="promotion" name="promotion" required maxlength="80" value="${k?.promotion ?? ""}" placeholder="e.g. Launch week, Partner X, Community AMA" autocomplete="off">
    <label for="days">Pro days per person (1–366)</label><input id="days" name="days" type="number" min="1" max="366" required value="${String(k?.proDays ?? 30)}">
    <label for="max">How many people can redeem it (empty = no limit)</label><input id="max" name="max" type="number" min="1" max="1000000" value="${k?.maxRedemptions === null || k === null ? "" : String(k.maxRedemptions)}">
    <label for="from">Usable from (UTC date${k === null ? ", empty = now" : ""})</label><input id="from" name="from" type="date" ${raw(k === null ? "" : "required")} value="${k === null ? "" : fmtDay(k.validFromMs)}" min="${k === null ? fmtDay(nowMs) : ""}">
    <label for="until">Usable until, end of that day (UTC date, empty = no end)</label><input id="until" name="until" type="date" value="${k?.validUntilMs === null || k === null ? "" : fmtDay(k.validUntilMs)}">
    <label for="note">Internal note (staff only)</label><input id="note" name="note" maxlength="200" value="${k?.note ?? ""}" autocomplete="off">`;

  const couponsPage = async (c: Ctx): Promise<void> => {
    service.requireAdmin(actorOf(c), false);
    const before = c.url.searchParams.get("before");
    const list = await service.admin.coupons(30, before !== null && /^cpn_[0-9a-f]{24}$/u.test(before) ? before : null);
    const flags = await service.flags();
    const canChange = has(c, "admin", "owner");
    page(c, "Coupons", "/admin/coupons", html`
      ${flags.has("coupons.redemption.enabled") ? "" : html`<p class="note">Users cannot redeem codes yet: the switch <span class="mono">coupons.redemption.enabled</span> is off (owner: <a href="/admin/flags">Features</a>).</p>`}
      <p class="fine">A coupon code is made for a promotion. Each person who redeems it gets SPATIUM Pro for the set number of days, once per person, while the code is usable and until its limit is reached. You can change the terms, pause or resume the code, and send it to a user through the bot. It never takes or discounts a payment. Users redeem in the Mini App (Account) or with /redeem CODE in the bot.</p>
      ${canChange ? html`<section class="card"><h2>New coupon code</h2><form class="stack" method="post" action="/admin/coupons">${csrfField(csrfOf(c.token!))}
        <label for="code">Code (empty = generate one, e.g. SPX-7KQ2-M9XD; cannot be changed later)</label><input id="code" name="code" maxlength="32" pattern="[A-Za-z0-9][A-Za-z0-9 _-]{2,30}[A-Za-z0-9]" autocomplete="off">
        ${termsFields(null, c.nowMs)}
        <button class="btn primary" type="submit">Create coupon</button></form></section>` : ""}
      <div class="card">${list.length === 0 ? html`<p class="muted">No coupons yet.</p>` : html`<table><thead><tr><th>Code</th><th>Promotion</th><th>Pro days</th><th>Used</th><th>Usable</th><th>State</th></tr></thead><tbody>
        ${list.map(k => html`<tr><td><a class="code" href="/admin/coupons/${k.couponId}">${k.code}</a></td><td>${k.promotion}${k.note === null ? "" : html`<div class="fine">${k.note}</div>`}</td><td>${k.proDays}</td>
          <td>${k.redeemedCount}${k.maxRedemptions === null ? "" : " / " + k.maxRedemptions}</td><td>${fmtDay(k.validFromMs)} → ${k.validUntilMs === null ? "no end" : fmtDay(k.validUntilMs)}</td><td>${couponState(k, c.nowMs)}</td></tr>`)}</tbody></table>`}
        ${list.length === 30 ? html`<div class="pager"><a class="btn" href="/admin/coupons?before=${list.at(-1)!.couponId}">Older coupons</a></div>` : ""}</div>`);
  };

  const couponPage = async (c: Ctx, couponId: string): Promise<void> => {
    service.requireAdmin(actorOf(c), false);
    const k = await service.admin.coupon(couponId);
    if (k === null) throw new ServiceError("not_found", 404);
    const reds = await service.admin.redemptions(couponId, 100);
    const canChange = has(c, "admin", "owner");
    const csrf = canChange ? csrfOf(c.token!) : "";
    page(c, "Coupon " + k.code, "/admin/coupons", html`<p><a href="/admin/coupons">← Coupons</a></p>
      <div class="grid"><section class="card"><h2>Terms</h2>${kv([["Code", html`<span class="code">${k.code}</span>`], ["State", couponState(k, c.nowMs)], ["Promotion", k.promotion], ["Pro days per person", String(k.proDays)],
        ["Redeemed", k.redeemedCount + (k.maxRedemptions === null ? " (no limit)" : " of " + k.maxRedemptions)],
        ["Usable from", fmtDate(k.validFromMs)], ["Usable until", k.validUntilMs === null ? "no end" : fmtDate(k.validUntilMs)], ["Internal note", k.note ?? "—"], ["Created", fmtDate(k.createdAtMs) + " by " + k.createdBy],
        ["Last edited", k.updatedAtMs === null ? "never" : fmtDate(k.updatedAtMs) + " by " + (k.updatedBy ?? "")],
        ["Paused", k.disabledAtMs === null ? "no" : fmtDate(k.disabledAtMs) + " by " + (k.disabledBy ?? "") + " (“" + (k.disableReason ?? "") + "”)"]])}</section>
      ${canChange ? html`<section class="card"><h2>Send to a user</h2><form class="stack" method="post" action="/admin/coupons/${k.couponId}/send">${csrfField(csrf)}
        <label for="user">User id (usr_…), Telegram id or @username</label><input id="user" name="user" required maxlength="65" pattern="@?[A-Za-z0-9_]{1,64}" autocomplete="off">
        <button class="btn primary" type="submit">Send code</button></form><p class="fine">The bot sends the code, the promotion and how to redeem it. The user must have started the bot. Each user receives a given code once.</p></section>` : ""}</div>
      ${canChange ? html`<div class="grid"><section class="card"><h2>Edit terms</h2><form class="stack" method="post" action="/admin/coupons/${k.couponId}">${csrfField(csrf)}
        ${termsFields(k, c.nowMs)}${reasonField("edit-reason")}
        <button class="btn primary" type="submit">Save terms</button></form><p class="fine">Changes apply to future redemptions. People who already redeemed keep their access and its end date. The maximum cannot go below ${String(k.redeemedCount)} (already redeemed).</p></section>
      <section class="card"><h2>${k.disabledAtMs === null ? "Pause" : "Resume"}</h2><form class="stack" method="post" action="/admin/coupons/${k.couponId}/${k.disabledAtMs === null ? "pause" : "resume"}">${csrfField(csrf)}${reasonField("pause-reason")}
        <button class="btn ${k.disabledAtMs === null ? "danger" : "primary"}" type="submit">${k.disabledAtMs === null ? "Pause coupon" : "Resume coupon"}</button></form>
        <p class="fine">${k.disabledAtMs === null ? "Stops new redemptions until resumed. Access already granted stays; revoke individual grants from the user page if needed." : "Lets people redeem the code again, within its terms."}</p></section></div>` : html`<p class="fine">Support role: read-only.</p>`}
      <div class="card"><h2>Redemptions</h2>${reds.length === 0 ? html`<p class="muted">Not redeemed yet.</p>` : html`<table><thead><tr><th>User</th><th>Redeemed</th><th>Access until</th></tr></thead><tbody>
        ${reds.map(r => html`<tr><td><a class="mono" href="/admin/users/${r.userId}">${r.userId}</a></td><td>${fmtDate(r.redeemedAtMs)}</td><td>${r.revokedAtMs !== null ? "revoked" : r.endsAtMs === null ? "—" : fmtDay(r.endsAtMs)}</td></tr>`)}</tbody></table>`}</div>`);
  };

  const auditPage = async (c: Ctx): Promise<void> => {
    const cur = c.url.searchParams.get("cursor");
    const p = await service.adminAudit(actorOf(c), { limit: "50", ...(cur !== null && /^\d{1,19}$/u.test(cur) ? { cursor: cur } : {}) });
    page(c, "Audit log", "/admin/audit", html`<div class="card"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th></tr></thead><tbody>
      ${p.items.map(a => html`<tr><td>${fmtDate(a["at"] as string)}</td><td class="mono">${a["actor"] as string}</td><td>${a["action"] as string}</td><td class="mono">${a["entity"] as string} ${(a["entityId"] as string | null) ?? ""}</td></tr>`)}</tbody></table>
      ${p.nextCursor !== null ? html`<div class="pager"><a class="btn" href="/admin/audit?cursor=${p.nextCursor}">Older entries</a></div>` : ""}</div>`);
  };

  const systemPage = async (c: Ctx): Promise<void> => {
    service.requireAdmin(actorOf(c), false);
    const settings = await service.store.runtimeSettings();
    const delivery = await service.store.deliveryStatus(c.nowMs);
    const due = await service.store.dueWork();
    const pub = await service.data.status();
    const locked = lockedFlags(service.config);
    const yes = (b: boolean): Safe => html`<span class="chip ${b ? "ok" : "bad"}">${b ? "yes" : "no"}</span>`;
    page(c, "System", "/admin/system", html`<div class="grid">
      <section class="card"><h2>Deployment</h2>${kv([["Environment", service.config.environment], ["Bot", service.config.botUsername === null ? "—" : "@" + service.config.botUsername],
        ["Mini App", service.config.miniAppUrl ?? "—"], ["Telegram intake", deps.runtime.webhookIntake === "edge" ? "Supabase Edge Function (stored, then this service is woken)" : "direct webhook"],
        ["Webhook secret registered", yes((settings.get("telegram_webhook_secret_sha256") ?? null) !== null)], ["Wake URL set", yes((settings.get("wake_url") ?? null) !== null)]])}</section>
      <section class="card"><h2>Release locks</h2>${kv([["Payments (commercial release)", service.config.commercialRelease === true ? html`<span class="chip warn">authorized</span>` : html`<span class="chip">locked</span>`],
        ["Publication", service.config.publicationRights ? html`<span class="chip ok">unlocked</span>` : html`<span class="chip">locked</span>`],
        ["Switches locked off", locked.length === 0 ? "none" : locked.join(", ")]])}<p class="fine">Locks are deployment settings (Render environment), not admin switches.</p></section>
      <section class="card"><h2>Queues</h2>${kv([["Telegram updates due", String(due.updates)], ["Bot messages due", String(due.messages)], ["Messages waiting", String(delivery.backlog)],
        ["Oldest waiting", delivery.oldestPendingAgeSeconds === null ? "—" : delivery.oldestPendingAgeSeconds + " s"], ["Failed for good (24 h)", String(delivery.deadLetters24h)]])}</section>
      <section class="card"><h2>Publication</h2>${kv([["Latest production publication", pub === null ? "Nothing published yet" : fmtDate(pub.publishedAt)], ["Data as of", pub === null ? "—" : fmtDate(pub.asOf)]])}</section>
    </div>`);
  };

  // ---------------------------------------------------------------------------
  // Market scanner
  // ---------------------------------------------------------------------------
  const SCAN_FIELDS = [
    { key: "min_quote_volume_24h", label: "Minimum 24 h volume for market selection (USDT)", pattern: /^\d{1,13}$/u },
    { key: "universe_size", label: "Markets per venue and product (top N)", pattern: /^\d{1,2}$/u },
    { key: "max_age_minutes", label: "Maximum 5m data age (minutes)", pattern: /^\d{1,2}$/u }
  ] as const;
  const VENUE_RE = /^\/admin\/scanner\/venues\/(binance|bybit)\/(spot|linear_perpetual)$/u;
  const SURGE_RULE_RE = /^\/admin\/scanner\/rules\/([a-z0-9_]{3,40})$/u;
  const str = (v: unknown): string => v === null || v === undefined ? "—" : v instanceof Date ? fmtDate(v.getTime()) : String(v);
  const usdt = (v: unknown): string => v === null || v === undefined ? "—" : Math.round(Number(v)).toLocaleString("en-US") + " USDT";
  const audienceChip = (a: unknown, ownerRiskAccepted: boolean): Safe => a === "public" ? html`<span class="chip ${ownerRiskAccepted ? "warn" : "ok"}">${ownerRiskAccepted ? "every user · owner-risk accepted" : "every user · provider-approved"}</span>` : a === "owner" ? html`<span class="chip warn">owner only</span>` : html`<span class="chip bad">nobody (no display rights)</span>`;

  const scannerPage = async (c: Ctx): Promise<void> => {
    service.requireAdmin(actorOf(c), false);
    const st = await service.admin.scanner();
    if (st === null) {
      page(c, "Market scanner", "/admin/scanner", html`<p class="note">The market scanner is not installed in this database yet (migration 016).</p>`);
      return;
    }
    const owner = has(c, "owner");
    const canChange = owner && actorOf(c).recentSignIn;
    const csrf = csrfOf(c.token!);
    const s = st.settings;
    const e = st.engine;
    const anyRights = st.venues.some(v => v["collection_rights"] === true && v["ticker_collection_rights"] === true);
    const anyOwnerRisk = st.venues.some(v => v["collection_owner_risk_accepted"] === true || v["display_owner_risk_accepted"] === true || v["ticker_owner_risk_accepted"] === true);
    page(c, "Market scanner", "/admin/scanner", html`
      ${anyOwnerRisk ? html`<p class="note">Owner operational-risk acceptance is active only for the scoped Binance/Bybit public REST Spot and linear-perpetual klines in Nigeria, plus 24-hour ticker metadata used solely for internal top-30 universe derivation. It enables kline collection, internal market selection and derived public alerts/signals for this test release; it is <strong>not provider approval, a licence or written provider consent</strong>. Provider terms remain pending and provider permission fields remain not assessed. Written clarification continues in parallel. Raw kline/ticker payloads are not republished.</p>` : ""}
      ${anyRights ? "" : html`<p class="note">At least one required data scope (kline collection or 24-hour ticker universe derivation) is unavailable, so market scanning is paused. Check the Market Data Rights register and the separate owner-risk decision status.</p>`}
      ${owner && !actorOf(c).recentSignIn ? html`<p class="note">Your sign-in is older than 30 minutes. <a href="/admin/login?m=reauth">Sign in again</a> to make changes.</p>` : ""}
      <div class="stats"><div class="stat"><b>${s["enabled"] === true ? "on" : "off"}</b><span>Scanner</span></div>
        <div class="stat"><b>${st.alerts.fannedOut24h}</b><span>Alerts sent (24 h)</span></div>
        <div class="stat"><b>${st.alerts.recipients24h}</b><span>Messages queued (24 h)</span></div>
        <div class="stat"><b>${st.alerts.pending}</b><span>Alerts waiting</span></div></div>
      ${st.alertTotals === null ? "" : html`<section class="card"><h2>All alerts to date</h2>
        <div class="stats"><div class="stat"><b>${st.alertTotals.alerts}</b><span>Market alerts</span></div>
          <div class="stat"><b>${st.alertTotals.delivered}</b><span>Messages delivered</span></div>
          <div class="stat"><b>${st.alertTotals.undelivered}</b><span>Messages not delivered</span></div>
          <div class="stat"><b>${st.alertTotals.symbols}</b><span>Coins</span></div></div>
        ${st.alertTotals.topSymbols.length === 0 ? "" : html`<p>${st.alertTotals.topSymbols.map((t, i) => html`${i === 0 ? "" : " · "}${t.symbol} ${t.alerts}`)}</p>`}
        <p class="fine">These counts are kept. Individual alert records are deleted after ${st.alertTotals.retention.hours} hours${st.alertTotals.retention.purgeEnabled ? "" : " (deletion is paused)"}; last clean-up ${str(st.alertTotals.retention.lastPurgeAt)}.</p></section>`}
      <section class="card"><h2>Venues</h2><table><thead><tr><th>Venue</th><th>Status</th><th>Rights</th><th>Coins</th><th>Last data</th><th>Surges (24 h)</th><th></th></tr></thead><tbody>
        ${st.venues.map(v => html`<tr><td>${str(v["venue"])} · ${str(v["product_type"])}</td>
          <td>${v["enabled"] === true ? html`<span class="chip ok">on</span>` : html`<span class="chip">off</span>`} ${str(v["status"])}${v["last_error"] === null ? "" : html`<div class="fine">${str(v["last_error"])} (${str(v["last_error_at"])})</div>`}</td>
          <td>
             ${v["collection_rights"] === true ? (v["collection_owner_risk_accepted"] === true ? html`<span class="chip warn">klines · owner-risk accepted</span>` : html`<span class="chip ok">klines · provider-approved</span>`) : html`<span class="chip bad">no kline collection</span>`}
             ${v["ticker_collection_rights"] === true ? (v["ticker_owner_risk_accepted"] === true ? html`<span class="chip warn">tickers · internal derivation · owner-risk accepted</span>` : html`<span class="chip ok">tickers · internal derivation · provider-approved</span>`) : html`<span class="chip bad">no ticker universe</span>`}
             ${audienceChip(v["alert_audience"], v["display_owner_risk_accepted"] === true)}
           </td>
          <td>${str(v["current_markets"])} current of ${str(v["active_markets"])}</td><td>${str(v["latest_window_end"])}</td><td>${str(v["surges_24h"])}</td>
          <td>${canChange ? html`<form class="inline" method="post" action="/admin/scanner/venues/${str(v["venue"])}/${str(v["product_type"])}">${csrfField(csrf)}<input type="hidden" name="enabled" value="${v["enabled"] === true ? "off" : "on"}"><input name="reason" required minlength="3" maxlength="200" placeholder="Reason" aria-label="Reason" autocomplete="off"><button class="btn sm ${v["enabled"] === true ? "danger" : "primary"}" type="submit">${v["enabled"] === true ? "Switch off" : "Switch on"}</button></form>` : ""}</td></tr>`)}
      </tbody></table><p class="fine">The ticker endpoint is used only for internal market-universe ranking. Public alerts contain derived event and signal information only. Owner-risk acceptance is shown separately from provider approval; public delivery does not mean the provider has approved raw-data redistribution or commercial use.</p></section>
      <div class="grid">
        <section class="card"><h2>Scanner and market universe</h2>${kv([["Markets", "top " + str(s["universe_size"]) + " USDT markets per venue/product"],
          ["Liquidity floor", usdt(s["min_quote_volume_24h"]) + " 24h quote turnover"], ["Maximum data age", str(s["max_age_minutes"]) + " minutes"],
          ["Last changed", str(s["updated_at"]) + " by " + str(s["updated_by"])]])}
          ${canChange ? html`<form class="stack" method="post" action="/admin/scanner/settings">${csrfField(csrf)}
            <label for="sc-enabled">Scanner</label><select id="sc-enabled" name="enabled"><option value="on"${raw(s["enabled"] === true ? " selected" : "")}>on</option><option value="off"${raw(s["enabled"] === true ? "" : " selected")}>off</option></select>
            ${SCAN_FIELDS.map(f => html`<label for="sc-${f.key}">${f.label}</label><input id="sc-${f.key}" name="${f.key}" value="${str(s[f.key])}" inputmode="decimal" autocomplete="off">`)}
            ${reasonField("sc-reason")}<button class="btn primary" type="submit">Save settings</button></form>` : ""}</section>
        <section class="card"><h2>Forward-shadow signals (S05)</h2>${kv([["Started", e === null || e["forward_start_at"] === null ? "not started" : str(e["forward_start_at"])],
          ["Daily candles", e === null ? "—" : str(e["daily_series_at_latest"]) + " of " + str(e["daily_series_total"]) + " series at " + str(e["daily_latest_open"])],
          ["Last run", e === null || e["last_run_status"] === null ? "never" : str(e["last_run_status"]) + " at " + str(e["last_run_started_at"])],
          ["Engine", deps.runtime.engineConfigured ? "configured" : html`<span class="chip bad">not configured</span> (SPATIUM_ENGINE_DB_USER / _PASSWORD)`],
          ["Due now", e !== null && e["due"] === true ? "yes" : "no"]])}
          <p class="fine">Signals are SHADOW / SIMULATED research output on closed daily candles; no order is ever placed. Costs are gross unless the deployment declares them.</p>
          ${canChange && e !== null && e["forward_start_at"] === null ? html`<form class="stack" method="post" action="/admin/scanner/forward/start">${csrfField(csrf)}
            <p class="fine">Starts at the next 00:00 UTC and can never be moved, so the record cannot be chosen with hindsight.</p>
            <label for="fw-confirm">Type START to confirm</label><input id="fw-confirm" name="confirm" required pattern="START" autocomplete="off">
            ${reasonField("fw-reason")}<button class="btn primary" type="submit">Start forward-shadow tracking</button></form>` : ""}</section>
      </div>
      <section class="card"><h2>Concurrent volume-surge profiles</h2>
        <p class="fine">Each profile runs independently. The baseline is compared with like-for-like turnover windows; missing or stale data cannot trigger an alert.</p>
        <div class="grid">
          ${st.rules.map(r => {
            const id = String(r["rule_id"]);
            const mode = String(r["baseline_mode"]);
            const minutes = Number(r["window_minutes"]);
            const windowLabel = minutes === 1440 ? "1 day" : minutes === 240 ? "4 hours" : minutes === 60 ? "1 hour" : minutes + " minutes";
            const baselineLabel = mode === "rolling_5m" ? "Rolling 5m bars over " + (Number(r["baseline_lookback_minutes"]) / 60) + " hours"
              : mode === "same_slot_daily" ? "Same UTC interval over " + str(r["baseline_lookback_days"]) + " days"
              : "Average of previous " + str(r["baseline_lookback_days"]) + " completed daily candles";
            const lookbackKey = mode === "rolling_5m" ? "lookback_minutes" : "lookback_days";
            const lookbackMin = mode === "rolling_5m" ? 120 : mode === "rolling_daily" ? 30 : id === "surge_4h_2w" ? 14 : id === "surge_30m_3d" || id === "surge_1h_1_3d" ? 7 : 7;
            const lookbackMax = mode === "rolling_5m" ? 720 : mode === "rolling_daily" ? 180 : id === "surge_4h_2w" ? 30 : id === "surge_30m_3d" || id === "surge_1h_1_3d" ? 14 : 30;
            const lookbackLabel = mode === "rolling_5m" ? "Baseline lookback (minutes; 120–720)" : mode === "rolling_daily" ? "Baseline lookback (days; 30–180)" : id === "surge_4h_2w" ? "Baseline lookback (days; 14–30)" : id === "surge_30m_3d" || id === "surge_1h_1_3d" ? "Baseline lookback (days; 7–14)" : "Baseline lookback (days; 7–30)";
            const lookbackValue = mode === "rolling_5m" ? r["baseline_lookback_minutes"] : r["baseline_lookback_days"];
            return html`<section class="card"><h3>${str(r["label"])}</h3>
              ${kv([["Comparison", windowLabel + " vs " + baselineLabel], ["Severity", "SURGE ≥" + str(r["alert_multiple"]) + "× through 5× · HIGH >5–15× · CRITICAL >15×"],
                ["Cooldown", str(r["cooldown_minutes"]) + " minutes"], ["Minimum baseline", usdt(r["min_baseline_turnover"])], ["Status", r["enabled"] === true ? "on" : "off"]])}
              ${canChange && minutes >= 30 ? html`<form class="stack" method="post" action="/admin/scanner/rules/${id}">${csrfField(csrf)}
                <label for="${id}-enabled">Profile</label><select id="${id}-enabled" name="enabled"><option value="on"${raw(r["enabled"] === true ? " selected" : "")}>on</option><option value="off"${raw(r["enabled"] === true ? "" : " selected")}>off</option></select>
                <label for="${id}-lookback">${lookbackLabel}</label><input id="${id}-lookback" name="${lookbackKey}" type="number" min="${lookbackMin}" max="${lookbackMax}" step="1" value="${str(lookbackValue)}" inputmode="numeric" autocomplete="off">
                <label for="${id}-alert">Surge trigger (1.5×–5×)</label><input id="${id}-alert" name="alert_multiple" type="number" min="1.5" max="5" step="0.1" value="${str(r["alert_multiple"])}" inputmode="decimal" autocomplete="off">
                <label for="${id}-cooldown">Cooldown (minutes)</label><input id="${id}-cooldown" name="cooldown_minutes" value="${str(r["cooldown_minutes"])}" inputmode="numeric" autocomplete="off">
                <label for="${id}-floor">Minimum baseline turnover (USDT)</label><input id="${id}-floor" name="min_baseline_turnover" value="${str(r["min_baseline_turnover"])}" inputmode="numeric" autocomplete="off">
                ${reasonField(id + "-reason")}<button class="btn primary" type="submit">Save profile</button></form>` : minutes < 30 ? html`<p class="fine" role="note">Five-minute candles are source data only. User-facing surge alerts start at 30 minutes; this profile cannot be enabled or edited for delivery.</p>` : ""}</section>`;
          })}
        </div>
      </section>
        ${canChange ? html`<section class="card"><h3>Add a custom volume-surge slot</h3>
          <p class="fine">Add another interval of at least 30 minutes, aligned to 5-minute candles (for example 2h or 12h). The new slot compares the same UTC interval against 7–30 previous days. The surge trigger is configurable (1.5×–5×); HIGH applies strictly above 5× through 15×, and CRITICAL applies above 15×. Five-minute candles remain source data only.</p>
          <form class="stack" method="post" action="/admin/scanner/rules/create">${csrfField(csrf)}
            <label for="new-rule-id">Profile ID</label><input id="new-rule-id" name="rule_id" required minlength="3" maxlength="40" pattern="[a-z0-9_]+" placeholder="surge_2h_3d" autocomplete="off">
            <label for="new-rule-label">Display label</label><input id="new-rule-label" name="label" required minlength="3" maxlength="80" placeholder="2h vs same UTC slot over 1–3d">
            <label for="new-rule-window">Current interval (minutes; 30–1435, divisible by 5)</label><input id="new-rule-window" name="window_minutes" required type="number" min="30" max="1435" step="5" value="120">
            <label for="new-rule-days">Historical baseline (days; 7–30)</label><input id="new-rule-days" name="baseline_days" required type="number" min="7" max="30" value="14">
            <label for="new-rule-alert">Surge trigger (1.5×–5×; default 3×)</label><input id="new-rule-alert" name="alert_multiple" required type="number" min="1.5" max="5" step="0.1" value="3">
                        <label for="new-rule-cooldown">Cooldown (minutes)</label><input id="new-rule-cooldown" name="cooldown_minutes" required type="number" min="5" max="10080" value="120">
            <label for="new-rule-floor">Minimum baseline turnover (USDT)</label><input id="new-rule-floor" name="min_baseline_turnover" required type="number" min="1" value="5000">
            ${reasonField("new-rule-reason")}<button class="btn primary" type="submit">Add profile</button></form></section>` : ""}
            <section class="card"><h2>Latest surges</h2>${st.surges.length === 0 ? html`<p class="muted">None yet.</p>` : html`<table><thead><tr><th>Detected</th><th>Market</th><th>Rule / interval</th><th>Turnover</th><th>Baseline</th><th>Multiple</th><th>Price</th></tr></thead><tbody>
        ${st.surges.map(x => html`<tr><td>${str(x["detected_at"])}</td><td>${str(x["symbol"])} <span class="fine">${str(x["venue"])} ${str(x["product_type"])}</span></td>
          <td>${str(x["rule_id"])} · ${Number(x["window_minutes"]) === 1440 ? "1d" : Number(x["window_minutes"]) === 240 ? "4h" : Number(x["window_minutes"]) === 60 ? "1h" : Number(x["window_minutes"]) + "m"}</td>
          <td>${usdt(x["window_turnover"])}</td><td>${usdt(x["baseline_turnover"])}</td>
          <td><span class="chip ${x["severity"] === "high" ? "bad" : "warn"}">${Number(x["multiple"]).toFixed(1)}×</span></td><td>${Number(x["price_change_pct"]).toFixed(2)}%</td></tr>`)}</tbody></table>`}</section>
      <section class="card"><h2>Problems and changes</h2>${st.log.length === 0 ? html`<p class="muted">Nothing recorded.</p>` : html`<table><thead><tr><th>When</th><th>Where</th><th>Event</th></tr></thead><tbody>
        ${st.log.map(l => html`<tr><td>${str(l["at"])}</td><td>${l["venue"] === null ? "scanner" : str(l["venue"]) + " " + str(l["product_type"])}</td><td><span class="chip ${l["level"] === "error" ? "bad" : l["level"] === "warn" ? "warn" : ""}">${str(l["level"])}</span> ${str(l["event"])}<div class="fine mono">${JSON.stringify(l["detail"]).slice(0, 200)}</div></td></tr>`)}</tbody></table>`}</section>`);
  };

  const accountPage = async (c: Ctx): Promise<void> => {
    const ids = await service.admin.identities(c.user!.userId);
    const gh = ids.find(i => i.provider === "github");
    const sessions = await service.admin.activeSessions(c.user!.userId, c.nowMs - ADMIN_IDLE_MS);
    const csrf = csrfOf(c.token!);
    page(c, "Account", "/admin/account", html`<div class="grid">
      <section class="card"><h2>You</h2>${kv([["Name", c.user!.displayName], ["Roles", staffRoles(c.user!)], ["Signed in with", c.session!.provider], ["Signed in at", fmtDate(c.session!.createdAtMs)],
        ["Can make changes", actorOf(c).recentSignIn ? "yes" : html`no — <a href="/admin/login?m=reauth">sign in again</a>`]])}</section>
      <section class="card"><h2>GitHub sign-in</h2>${gh === undefined ? html`<p class="muted">No GitHub account linked.</p>` : kv([["Account", gh.login ?? gh.subject], ["Linked", fmtDate(gh.linkedAtMs)]])}
        ${config.github === null ? html`<p class="fine">GitHub sign-in is not configured on this deployment.</p>` : html`<form class="inline" method="post" action="/admin/account/github/link">${csrfField(csrf)}<button class="btn primary" type="submit">${gh === undefined ? "Link GitHub account" : "Link a different GitHub account"}</button></form>`}
        ${gh === undefined ? "" : html`<form class="inline" method="post" action="/admin/account/github/unlink">${csrfField(csrf)}<button class="btn danger sm" type="submit">Unlink</button></form>`}</section>
      <section class="card"><h2>Active sessions</h2><table><thead><tr><th>Started</th><th>Via</th><th>Browser</th></tr></thead><tbody>
        ${sessions.map(s => html`<tr><td>${fmtDate(s.createdAtMs)}${s.tokenHash === c.session!.tokenHash ? html` <span class="chip acc">this one</span>` : ""}</td><td>${s.provider}</td><td class="fine">${s.userAgent ?? "—"}</td></tr>`)}</tbody></table>
        <form class="inline" method="post" action="/admin/account/sessions/revoke-others">${csrfField(csrf)}<button class="btn sm" type="submit">Sign out other sessions</button></form></section>
    </div>`);
  };

  // ---------------------------------------------------------------------------
  // Changes (POST)
  // ---------------------------------------------------------------------------
  const change = async (c: Ctx, path: string): Promise<string> => {
    const actor = actorOf(c);
    const f = await readForm(c.req);
    if (!csrfOk(f.get("_csrf"), c.token!)) throw new Bad("session_ended");
    if (path === "/admin/logout") {
      await service.admin.revokeSession(c.session!.tokenHash, "logout", c.nowMs);
      await audit(c, "admin.signed_out", "admin_session", c.session!.tokenHash.slice(0, 12));
      throw new Redirect("/admin/login?m=signed_out");
    }
    if (!limiter.check("change", c.user!.userId, c.nowMs).allowed) throw new Bad("rate_limited");
    let m: RegExpExecArray | null;
    if (path === "/admin/account/sessions/revoke-others") {
      await service.admin.revokeUserSessions(c.user!.userId, "signed_out_elsewhere", c.nowMs, c.session!.tokenHash);
      await audit(c, "admin.sessions_revoked", "user", c.user!.userId);
      return "/admin/account?m=sessions_revoked";
    }
    // Everything below changes data: a recent sign-in is required.
    if (!actor.recentSignIn) throw new Redirect("/admin/login?m=reauth");
    if (path === "/admin/account/github/link") {
      await startSignIn(c, "github", "link");
      return "";
    }
    if (path === "/admin/account/github/unlink") {
      const ok = await service.admin.unlinkIdentity("github", c.user!.userId, c.user!.userId, c.requestId, c.nowMs);
      return "/admin/account?m=" + (ok ? "github_unlinked" : "conflict");
    }
    if ((m = /^\/admin\/flags\/([a-z][a-z0-9_.]{2,63})$/u.exec(path)) !== null) {
      service.requireOwner(actor);
      const id = m[1]!;
      if (!service.contract.flags.some(x => x.id === id)) throw new ServiceError("not_found", 404);
      const on = field(f, "enabled", 2, 3, /^(on|off)$/u) === "on";
      const reason = reasonOf(f);
      if (on && lockedFlags(service.config).includes(id)) return "/admin/flags?m=flag_locked";
      await service.admin.setFlag(id, on, reason, c.user!.userId, c.requestId, c.nowMs);
      return "/admin/flags?m=" + (on ? "flag_on" : "flag_off");
    }
    if ((m = /^\/admin\/users\/(usr_[0-9a-f]{24})\/(grant|suspend|reinstate|roles|erase)$/u.exec(path)) !== null) {
      const userId = m[1]!, op = m[2]!;
      const back = "/admin/users/" + userId + "?m=";
      if (op === "grant") {
        const ends = field(f, "ends", 0, 10, /^\d{4}-\d{2}-\d{2}$/u);
        const endsMs = ends === "" ? null : Date.parse(ends + "T23:59:59Z");
        if (endsMs !== null && (!Number.isFinite(endsMs) || endsMs <= c.nowMs)) throw new Bad("invalid");
        await service.adminGrant(actor, userId, { tier: "pro", endsAt: endsMs === null ? null : new Date(endsMs).toISOString(), reason: reasonOf(f) }, c.requestId);
        return back + "granted";
      }
      if (op === "suspend" || op === "reinstate") {
        await service.adminSetStatus(actor, userId, op === "suspend" ? "suspended" : "active", reasonOf(f), c.requestId);
        if (op === "suspend") await service.admin.revokeUserSessions(userId, "suspended", c.nowMs);
        return back + (op === "suspend" ? "suspended" : "reinstated");
      }
      if (op === "roles") {
        service.requireOwner(actor);
        const role = field(f, "role", 5, 7, /^(admin|support)$/u) as "admin" | "support";
        const on = field(f, "on", 2, 3, /^(on|off)$/u) === "on";
        if (userId === c.user!.userId) throw new ServiceError("conflict", 409);
        const r = await service.admin.ownerSetRole({ ownerUserId: c.user!.userId, userId, role, on, reason: reasonOf(f), requestId: c.requestId, nowMs: c.nowMs });
        if (!r.ok) return back + (r.reason === "unknown_user" ? "not_found" : r.reason === "user_not_active" ? "invalid" : "forbidden");
        return back + (r.changed ? (on ? "role_on" : "role_off") : "conflict");
      }
      service.requireOwner(actor);
      if (field(f, "confirm", 5, 5) !== "ERASE") throw new Bad("invalid");
      const u = await service.store.loadUser(userId);
      if (u === null || u.telegram === null) throw new ServiceError("not_found", 404);
      const r = await service.store.eraseUser(u.telegram.telegramUserId, "admin:" + c.user!.userId, reasonOf(f), c.nowMs);
      if (!r.ok) return back + (r.reason === "already_erased" ? "conflict" : "forbidden");
      await service.admin.revokeUserSessions(userId, "erased", c.nowMs);
      return back + "erased";
    }
    if ((m = /^\/admin\/grants\/(gr_[0-9a-f]{24})\/revoke$/u.exec(path)) !== null) {
      const userId = field(f, "user", 28, 28, /^usr_[0-9a-f]{24}$/u);
      await service.adminRevokeGrant(actor, m[1]!, reasonOf(f), c.requestId);
      return "/admin/users/" + userId + "?m=revoked";
    }
    if (path === "/admin/scanner/settings") {
      service.requireOwner(actor);
      const cur = await service.admin.scanner();
      if (cur === null) throw new ServiceError("not_found", 404);
      if (f.has("high_multiple") || f.has("critical_multiple")) throw new Bad("invalid");
      const changes: Record<string, number | boolean> = {};
      const enabled = field(f, "enabled", 2, 3, /^(on|off)$/u) === "on";
      if (enabled !== (cur.settings["enabled"] === true)) changes["enabled"] = enabled;
      for (const x of SCAN_FIELDS) {
        const v = field(f, x.key, 1, 16, x.pattern);
        if (Number(v) !== Number(cur.settings[x.key])) changes[x.key] = Number(v);
      }
      const reason = reasonOf(f);
      if (Object.keys(changes).length === 0) return "/admin/scanner?m=scanner_unchanged";
      try { await service.admin.updateScanSettings(changes, reason, c.user!.userId, c.requestId, c.nowMs); }
      catch (e) { if (["23514", "22023", "22P02", "22003"].includes((e as { code?: string }).code ?? "")) throw new Bad("invalid"); throw e; }
      return "/admin/scanner?m=scanner_settings";
    }
    if (path === "/admin/scanner/rules/create") {
      service.requireOwner(actor);
      const ruleId = field(f, "rule_id", 3, 40, /^[a-z0-9_]{3,40}$/u);
      const label = field(f, "label", 3, 80);
      const windowMinutes = Number(field(f, "window_minutes", 2, 4, /^\d{2,4}$/u));
      const baselineDays = Number(field(f, "baseline_days", 1, 2, /^(?:[7-9]|1\d|2\d|30)$/u));
      const alertMultiple = Number(field(f, "alert_multiple", 1, 6, /^\d{1,3}(?:\.\d{1,2})?$/u));
      if (f.has("high_multiple") || f.has("critical_multiple") || alertMultiple < 1.5 || alertMultiple > 5) throw new Bad("invalid");
      const highMultiple = 5;
      const cooldownMinutes = Number(field(f, "cooldown_minutes", 1, 5, /^\d{1,5}$/u));
      const minBaselineTurnover = Number(field(f, "min_baseline_turnover", 1, 12, /^\d{1,12}$/u));
      if (windowMinutes < 30 || windowMinutes > 1435 || windowMinutes % 5 !== 0) throw new Bad("invalid");
      const reason = reasonOf(f);
      try { await service.admin.createScanSurgeRule({ ruleId, label, windowMinutes, baselineDays, alertMultiple, highMultiple, cooldownMinutes, minBaselineTurnover }, reason, c.user!.userId, c.requestId, c.nowMs); }
      catch (e) { if (["23514", "22023", "22P02", "22003", "23505"].includes((e as { code?: string }).code ?? "")) throw new Bad("invalid"); throw e; }
      return "/admin/scanner?m=surge_rule_created";
    }
    if ((m = SURGE_RULE_RE.exec(path)) !== null) {
      service.requireOwner(actor);
      const cur = await service.admin.scanner();
      if (cur === null) throw new ServiceError("not_found", 404);
      const rule = cur.rules.find(x => x["rule_id"] === m![1]);
      if (rule === undefined) throw new ServiceError("not_found", 404);
      if (f.has("high_multiple") || f.has("critical_multiple")) throw new Bad("invalid");
      const mode = String(rule["baseline_mode"]);
      const lookbackKey = mode === "rolling_5m" ? "lookback_minutes" : "lookback_days";
      const lookbackPattern = mode === "rolling_5m" ? /^\d{3}$/u
        : mode === "rolling_daily" || m[1] === "surge_1d_4w" ? /^(?:[3-9]\d|1[0-7]\d|180)$/u
        : m[1] === "surge_4h_2w" ? /^(?:1[4-9]|2\d|30)$/u
        : m[1] === "surge_30m_3d" || m[1] === "surge_1h_1_3d" ? /^(?:[7-9]|1[0-4])$/u
        : /^(?:[7-9]|1\d|2\d|30)$/u;
      const changes: Record<string, number | boolean> = {};
      const enabled = field(f, "enabled", 2, 3, /^(on|off)$/u) === "on";
      if (Number(rule["window_minutes"]) < 30) throw new Bad("invalid");
      if (enabled !== (rule["enabled"] === true)) changes["enabled"] = enabled;
      const lookback = Number(field(f, lookbackKey, 1, 4, lookbackPattern));
      const oldLookback = Number(mode === "rolling_5m" ? rule["baseline_lookback_minutes"] : rule["baseline_lookback_days"]);
      if (lookback !== oldLookback) changes[lookbackKey] = lookback;
      for (const key of ["alert_multiple", "cooldown_minutes", "min_baseline_turnover"] as const) {
        const pattern = key === "alert_multiple" ? /^\d{1,3}(\.\d{1,2})?$/u : /^\d{1,8}$/u;
        const value = Number(field(f, key, 1, 16, pattern));
        if (key === "alert_multiple" && (value < 1.5 || value > 5)) throw new Bad("invalid");
        if (value !== Number(rule[key])) changes[key] = value;
      }
      const reason = reasonOf(f);
      if (Object.keys(changes).length === 0) return "/admin/scanner?m=scanner_unchanged";
      try { await service.admin.updateScanSurgeRule(m[1]!, changes, reason, c.user!.userId, c.requestId, c.nowMs); }
      catch (e) { if (["23514", "22023", "22P02", "22003"].includes((e as { code?: string }).code ?? "")) throw new Bad("invalid"); throw e; }
      return "/admin/scanner?m=surge_rule_updated";
    }
    if ((m = VENUE_RE.exec(path)) !== null) {
      service.requireOwner(actor);
      const on = field(f, "enabled", 2, 3, /^(on|off)$/u) === "on";
      await service.admin.setScanVenue(m[1]!, m[2]!, on, reasonOf(f), c.user!.userId, c.requestId, c.nowMs);
      return "/admin/scanner?m=" + (on ? "scanner_venue_on" : "scanner_venue_off");
    }
    if (path === "/admin/scanner/forward/start") {
      service.requireOwner(actor);
      if (field(f, "confirm", 5, 5) !== "START") throw new Bad("invalid");
      const r = await service.admin.startForward(reasonOf(f), c.user!.userId, c.requestId, c.nowMs);
      return "/admin/scanner?m=" + (r.started ? "forward_started" : r.reason === "already_set" ? "forward_already_set" : "forward_no_rights");
    }
    if (path === "/admin/coupons") {
      service.requireAdmin(actor, true);
      const rawCode = field(f, "code", 0, 32);
      const code = rawCode === "" ? generateCouponCode() : normalizeCouponCode(rawCode);
      if (code === null) throw new Bad("invalid");
      const t = termsOf(f, null, c.nowMs);
      const r = await service.admin.createCoupon({ code, ...t, actorUserId: c.user!.userId, requestId: c.requestId, nowMs: c.nowMs });
      return r.ok ? "/admin/coupons/" + r.couponId + "?m=coupon_created" : "/admin/coupons?m=code_exists";
    }
    if ((m = /^\/admin\/coupons\/(cpn_[0-9a-f]{24})(?:\/(pause|resume|send))?$/u.exec(path)) !== null) {
      service.requireAdmin(actor, true);
      const couponId = m[1]!, op = m[2] ?? "edit";
      const back = "/admin/coupons/" + couponId + "?m=";
      if (op === "send") {
        const r = await service.sendCouponToUser(actor, couponId, field(f, "user", 1, 65, /^@?[A-Za-z0-9_]{1,64}$/u), c.requestId);
        if (r.ok) return back + "coupon_sent";
        if (r.reason === "not_found") throw new ServiceError("not_found", 404);
        return back + (r.reason === "coupon_paused" || r.reason === "coupon_not_started" || r.reason === "coupon_expired" || r.reason === "coupon_exhausted" ? "send_not_redeemable" : "send_" + r.reason);
      }
      if (op === "pause" || op === "resume") {
        const ok = await service.admin.setCouponPaused(couponId, op === "pause", reasonOf(f), c.user!.userId, c.requestId, c.nowMs);
        return back + (ok ? (op === "pause" ? "coupon_paused" : "coupon_resumed") : "conflict");
      }
      const k = await service.admin.coupon(couponId);
      if (k === null) throw new ServiceError("not_found", 404);
      const t = termsOf(f, k, c.nowMs);
      const r = await service.admin.updateCoupon(couponId, t, reasonOf(f), c.user!.userId, c.requestId, c.nowMs);
      if (!r.ok) { if (r.reason === "not_found") throw new ServiceError("not_found", 404); return back + r.reason; }
      return back + (r.changed.length === 0 ? "coupon_unchanged" : "coupon_updated");
    }
    throw new ServiceError("not_found", 404);
  };

  // ---------------------------------------------------------------------------
  // Router
  // ---------------------------------------------------------------------------
  return async (req, res, url, requestId) => {
    const nowMs = now();
    const method = req.method ?? "GET";
    const path = url.pathname.length > 6 ? url.pathname.replace(/\/+$/u, "") : url.pathname.replace(/\/$/u, "");
    if (path === "/admin/assets/admin.css") {
      if (method !== "GET" && method !== "HEAD") { send(res, 405, "", { allow: "GET" }); return; }
      res.writeHead(200, { ...ADMIN_HEADERS, "content-type": "text/css; charset=utf-8", "content-length": String(Buffer.byteLength(ADMIN_CSS)), "cache-control": "public, max-age=3600" });
      res.end(method === "HEAD" ? undefined : ADMIN_CSS);
      return;
    }
    const resolved = await resolve(req, nowMs);
    const c: Ctx = { req, res, url, requestId, nowMs, session: resolved?.session ?? null, token: resolved?.token ?? null, user: resolved?.user ?? null };
    try {
      const auth = /^\/admin\/auth\/(telegram|github)\/(start|callback)$/u.exec(path);
      if (auth !== null) {
        if (method !== "GET") { send(res, 405, "", { allow: "GET" }); return; }
        if (auth[2] === "start") await startSignIn(c, auth[1] as "telegram" | "github", "login");
        else await callback(c, auth[1] as "telegram" | "github");
        return;
      }
      if (path === "/admin/login") {
        if (method !== "GET") { send(res, 405, "", { allow: "GET" }); return; }
        loginPage(c);
        return;
      }
      if (method === "POST") {
        if (!sameOrigin(req)) { send(res, 403, "Forbidden"); return; }
        if (c.user === null) { redirect(res, "/admin/login?m=session_ended"); return; }
        try {
          const to = await change(c, path);
          if (to !== "") redirect(res, to);
        } catch (e) {
          if (e instanceof Redirect) throw e;
          const back = path.match(/^\/admin\/(users\/usr_[0-9a-f]{24}|coupons\/cpn_[0-9a-f]{24}|coupons|flags|account|scanner)/u)?.[0] ?? "/admin";
          const code = e instanceof Bad ? e.code : e instanceof ServiceError ? (e.status === 403 ? "forbidden" : e.status === 404 ? "not_found" : e.status === 409 ? "conflict" : e.code === "step_up_required" ? "reauth" : "failed") : null;
          if (code === null) throw e;
          if (code === "reauth") throw new Redirect("/admin/login?m=reauth");
          redirect(res, (back.startsWith("/admin") ? back : "/admin/" + back) + "?m=" + code);
        }
        return;
      }
      if (method !== "GET" && method !== "HEAD") { send(res, 405, "", { allow: "GET, POST" }); return; }
      if (c.user === null) { redirect(res, "/admin/login" + (cookies(req).has(sessionCookie) ? "?m=session_ended" : "")); return; }
      if (!limiter.check("page", c.user.userId, nowMs).allowed) { send(res, 429, "Too many requests", { "retry-after": "60" }); return; }
      let m: RegExpExecArray | null;
      if (path === "/admin") await overview(c);
      else if (path === "/admin/flags") await flagsPage(c);
      else if (path === "/admin/users") await usersPage(c);
      else if ((m = /^\/admin\/users\/(usr_[0-9a-f]{24})$/u.exec(path)) !== null) await userPage(c, m[1]!);
      else if (path === "/admin/coupons") await couponsPage(c);
      else if ((m = /^\/admin\/coupons\/(cpn_[0-9a-f]{24})$/u.exec(path)) !== null) await couponPage(c, m[1]!);
      else if (path === "/admin/audit") await auditPage(c);
      else if (path === "/admin/system") await systemPage(c);
      else if (path === "/admin/scanner") await scannerPage(c);
      else if (path === "/admin/account") await accountPage(c);
      else page(c, "Not found", null, html`<p>That page does not exist. <a href="/admin">Overview</a></p>`, 404);
    } catch (e) {
      if (e instanceof Redirect) { redirect(res, e.location); return; }
      if (e instanceof ServiceError && !res.headersSent) {
        const status = e.status === 401 ? 403 : e.status;
        page(c, status === 404 ? "Not found" : "Not allowed", null, html`<p>${status === 404 ? "That item does not exist." : "Your role does not allow this page."} <a href="/admin">Overview</a></p>`, status);
        return;
      }
      deps.log("admin_web_error", { requestId, error: (e instanceof Error ? e.name + ": " + e.message : String(e)).slice(0, 300) });
      if (!res.headersSent) send(res, 500, "<!DOCTYPE html><title>Error</title><p>Something went wrong. Reference: " + esc(requestId) + "</p>");
    }
  };
}
