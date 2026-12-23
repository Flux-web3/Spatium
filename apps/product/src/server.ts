import { timingSafeEqual } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  FixedWindowLimiter, QUERY_ALLOWLISTS, RequestValidationError, SHADOW_DISCLOSURE, ServiceError, matchEndpoint, newRequestId, parseCouponRedeem, parseEmpty, parseInvoiceRequest,
  parsePreferences, parseSessionCreate, parseStrictJson, parseWatchlistUpsert, strictQuery, type Authenticated, type EndpointDef, type ProductService
} from "@vie-mavi/product";

/**
 * SPATIUM product HTTP surface: the Mini App API (/api/app/v1, contract-driven),
 * the Telegram webhook (/telegram/webhook, secret header, store-then-ack) and
 * the static Mini App bundle. Default-deny: a path that is not in the contract
 * or the bundle is a 404; a method not in the contract is a 405.
 */
export const API_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cache-control": "no-store",
  "x-vie-record-class": "SHADOW-SIMULATED"
};

/** The Mini App runs inside Telegram clients (web clients embed it in an iframe), so frame-ancestors names Telegram Web only. */
export const MINIAPP_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors https://web.telegram.org https://webk.telegram.org https://webz.telegram.org",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()"
};

const MIME: Readonly<Record<string, string>> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json" };
const MAX_WEBHOOK_BYTES = 65_536;

export interface StaticAsset { readonly body: Buffer; readonly type: string; readonly immutable: boolean }

/** Load the built bundle once into an allowlisted map (no filesystem path is ever derived from a request). */
export function loadStaticBundle(dir: string | null): ReadonlyMap<string, StaticAsset> {
  const out = new Map<string, StaticAsset>();
  if (dir === null) return out;
  const walk = (d: string, prefix: string): void => {
    for (const name of readdirSync(d)) {
      const full = path.join(d, name);
      if (statSync(full).isDirectory()) walk(full, prefix + name + "/");
      else {
        const type = MIME[path.extname(name)];
        if (type !== undefined) out.set("/" + prefix + name, { body: readFileSync(full), type, immutable: prefix.startsWith("assets/") });
      }
    }
  };
  walk(dir, "");
  const index = out.get("/index.html");
  if (index !== undefined) out.set("/", index);
  return out;
}

export interface ServerDeps {
  readonly service: ProductService;
  readonly limiter: FixedWindowLimiter;
  readonly webhookSecret: string | null;
  readonly bundle: ReadonlyMap<string, StaticAsset>;
  readonly trustProxy: boolean;
  /** Trusted proxies in front of the server (SPATIUM_TRUST_PROXY_HOPS, default 1): the client is that many entries from the right of X-Forwarded-For. */
  readonly proxyHops?: number;
  readonly onUpdateStored?: () => void;
  /** Admin website handler (/admin); absent = /admin is a 404. */
  readonly adminWeb?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL, requestId: string) => Promise<void>;
  readonly log: (event: string, detail: Record<string, unknown>) => void;
  readonly now?: () => number;
  /**
   * Schema gate (schema-gate.ts). While it is not ready, every route returns 503, and the contract health
   * endpoint (Render's health check path) returns 503 with the gate's reason code. /livez always answers 200 so
   * that process liveness stays observable. The production runtime always supplies it.
   */
  readonly readiness?: { ready(): boolean; state(): { readonly status: string; readonly reason: string | null } };
  /** Commit of the running image (deployedCommit); sent with every health response. */
  readonly commit?: string | null;
}

/** Header that names the running commit. The migrate guard requires it before 046 (scripts/release/migrate-guard.mjs). */
export const COMMIT_HEADER = "x-spatium-commit";

/** Render sets RENDER_GIT_COMMIT for every deploy (render.com/docs/environment-variables). Anything else is ignored. */
export function deployedCommit(env: Readonly<Record<string, string | undefined>>): string | null {
  const c = env.RENDER_GIT_COMMIT ?? "";
  return /^[0-9a-f]{40}$/u.test(c) ? c : null;
}

function secretEquals(given: string | undefined, expected: string | null): boolean {
  if (expected === null || given === undefined) return false;
  const a = Buffer.from(given, "utf8"), b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) throw new RequestValidationError("body_too_large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The client address: with trusted proxies, the entry that many places from the right of X-Forwarded-For. */
export function clientIpOf(deps: Pick<ServerDeps, "trustProxy" | "proxyHops">): (req: http.IncomingMessage) => string {
  return req => {
    if (deps.trustProxy) {
      const fwd = req.headers["x-forwarded-for"];
      // The leftmost entries are client-supplied and spoofable; each trusted proxy appends the address it saw.
      const chain = (Array.isArray(fwd) ? fwd.join(",") : fwd ?? "").split(",").map(x => x.trim()).filter(x => x !== "");
      const client = chain[chain.length - (deps.proxyHops ?? 1)];
      if (client !== undefined) return client;
    }
    return req.socket.remoteAddress ?? "unknown";
  };
}

export function createProductServer(deps: ServerDeps): http.Server {
  const { service, limiter, log } = deps;
  const now = deps.now ?? Date.now;
  const endpoints = service.contract.endpoints;
  const healthPath = endpoints.find(e => e.id === "health")?.path ?? "/api/app/v1/health";

  const send = (res: http.ServerResponse, status: number, body: string | Buffer, type: string, headers: Readonly<Record<string, string>>, head: boolean, extra: Record<string, string> = {}): void => {
    res.writeHead(status, { ...headers, "content-type": type, "content-length": String(Buffer.byteLength(body)), ...extra });
    res.end(head ? undefined : body);
  };
  const json = (res: http.ServerResponse, status: number, payload: unknown, head = false, extra: Record<string, string> = {}): void =>
    send(res, status, JSON.stringify(payload), "application/json; charset=utf-8", API_HEADERS, head, extra);

  const clientIp = clientIpOf(deps);

  const bearer = (req: http.IncomingMessage): string | null => {
    const h = req.headers.authorization;
    if (h === undefined) return null;
    const m = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(h);
    return m === null ? null : m[1]!;
  };

  const body = async (req: http.IncomingMessage, e: EndpointDef): Promise<unknown> => {
    const raw = await readBody(req, 16_384);
    if (e.request === null) {
      if (raw.length > 0) throw new RequestValidationError("unexpected_body");
      return null;
    }
    if (!/^application\/json(;\s*charset=utf-8)?$/iu.test(req.headers["content-type"] ?? "")) throw new RequestValidationError("content_type_must_be_json");
    return parseStrictJson(raw);
  };

  const rate = (res: http.ServerResponse, cls: string, key: string): boolean => {
    const d = limiter.check(cls, key, now());
    if (!d.allowed) {
      json(res, 429, { error: "rate_limited", requestId: newRequestId() }, false, { "retry-after": String(d.retryAfterSeconds) });
      return false;
    }
    return true;
  };

  const dispatch = async (e: EndpointDef, params: Readonly<Record<string, string>>, q: Readonly<Record<string, string>>, b: unknown, a: Authenticated | null, requestId: string): Promise<{ status: number; payload: unknown }> => {
    const u = a?.user!;
    const ok = (payload: unknown, status = 200): { status: number; payload: unknown } => ({ status, payload });
    switch (e.id) {
      case "session.create": return ok(await service.createSession(parseSessionCreate(b).initData), 201);
      case "session.delete": await service.logout(a!); return ok({}, 200);
      case "me.get": return ok(await service.me(u));
      case "market.overview": return ok(await service.market(u));
      case "market.instruments": return ok(await service.instruments(u));
      case "signals.list": return ok(await service.signals(u, q));
      case "signals.get": return ok(await service.signal(u, params["publicId"]!));
      case "signals.lifecycle": return ok(await service.lifecycle(u, params["publicId"]!));
      case "performance.summary": return ok(await service.performance(u));
      case "performance.breakdown": return ok(await service.breakdown(u, q["by"]));
      case "reports.list": return ok(await service.reports(u, q));
      case "reports.get": return ok(await service.report(u, params["kind"]!, params["label"]!));
      case "methodology.get": return ok(await service.methodology(u));
      case "fundamentals.events": return ok(await service.fundamentalEvents(u, q));
      case "fundamentals.event": return ok(await service.fundamentalEvent(u, params["eventId"]!));
      case "fundamentals.coverage": return ok(await service.fundamentalCoverage(u));
      case "surges.recent": return ok(await service.surges(u));
      case "surges.explanation": return ok(await service.surgeExplanation(u, params["surgeEventId"]!));
      case "assets.detail": return ok(await service.assetDetail(u, params["symbol"]!));
      case "watchlists.list": return ok(await service.watchlists(u));
      case "watchlists.create": return ok(await service.createWatchlist(u, parseWatchlistUpsert(b)), 201);
      case "watchlists.update": return ok(await service.updateWatchlist(u, params["watchlistId"]!, parseWatchlistUpsert(b)));
      case "watchlists.delete": await service.deleteWatchlist(u, params["watchlistId"]!); return ok({});
      case "preferences.get": return ok(await service.preferences(u));
      case "preferences.update": return ok(await service.savePreferences(u, parsePreferences(b)));
      case "access.get": return ok(await service.access(u));
      case "access.plans": return ok(await service.plans(u));
      case "access.invoice": return ok(await service.createInvoice(u, parseInvoiceRequest(b)), 201);
      case "access.trial.start": parseEmpty(b); return ok(await service.startTrial(u), 201);
      case "access.trial.waive": parseEmpty(b); return ok(await service.waiveTrial(u));
      case "access.coupon.redeem": {
        const r = await service.redeemCoupon(u, parseCouponRedeem(b).code);
        if (!r.ok) throw new ServiceError(r.reason === "coupons_disabled" ? "feature_disabled" : "coupon_refused", r.reason === "coupons_disabled" ? 403 : 422, r.reason);
        return ok({ proDays: r.proDays, endsAt: r.endsAt, access: await service.access((await service.store.loadUser(u.userId))!) });
      }
      case "consent.accept": parseEmpty(b); await service.acceptConsent(u); return ok(await service.me((await service.store.loadUser(u.userId))!));
      default: throw new ServiceError("not_found", 404);
    }
  };

  const handleWebhook = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const given = req.headers["x-telegram-bot-api-secret-token"];
    if (!secretEquals(Array.isArray(given) ? given[0] : given, deps.webhookSecret)) {
      json(res, 401, { error: "unauthorized", requestId: newRequestId() });
      return;
    }
    if (!rate(res, "webhook", "global")) return;
    let update: unknown;
    try {
      update = JSON.parse(await readBody(req, MAX_WEBHOOK_BYTES));
    } catch {
      json(res, 400, { error: "invalid_request", requestId: newRequestId() });
      return;
    }
    const id = (update as { update_id?: unknown } | null)?.update_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) {
      json(res, 400, { error: "invalid_request", requestId: newRequestId() });
      return;
    }
    // Store first, then acknowledge: a crash after the insert is recovered by the processor; a replay is a no-op (AC-BOT-01).
    const inserted = await service.store.storeUpdate(id, update, now());
    if (inserted) deps.onUpdateStored?.();
    json(res, 200, {});
  };

  return http.createServer((req, res) => {
    const requestId = newRequestId();
    const started = now();
    const method = req.method ?? "GET";
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      json(res, 400, { error: "invalid_request", requestId });
      return;
    }
    const finish = (status: number, endpoint: string): void => log("request", { requestId, method, endpoint, status, ms: now() - started });
    if (url.pathname === "/livez") {
      json(res, 200, { status: "alive" }, method === "HEAD");
      return;
    }
    if (deps.readiness !== undefined && !deps.readiness.ready()) {
      const st = deps.readiness.state();
      if (url.pathname === healthPath) json(res, 503, { status: "not_ready", gate: st.status, reason: st.reason }, method === "HEAD", { "retry-after": "15" });
      else json(res, 503, { error: "service_unavailable", requestId }, method === "HEAD", { "retry-after": "15" });
      finish(503, url.pathname === healthPath ? "health.not_ready" : "not_ready");
      return;
    }
    void (async () => {
      try {
        if (url.pathname === "/telegram/webhook") {
          // Edge intake (free hosting): Telegram posts to the Supabase Edge Function; this route does not exist.
          if (deps.webhookSecret === null) { json(res, 404, { error: "not_found", requestId }); finish(404, "telegram.webhook.disabled"); return; }
          if (method !== "POST") { json(res, 405, { error: "method_not_allowed", requestId }, false, { allow: "POST" }); return; }
          await handleWebhook(req, res);
          finish(res.statusCode, "telegram.webhook");
          return;
        }
        if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
          if (deps.adminWeb === undefined) { json(res, 404, { error: "not_found", requestId }); return; }
          await deps.adminWeb(req, res, url, requestId);
          finish(res.statusCode, "admin_web");
          return;
        }
        if (!url.pathname.startsWith("/api/")) {
          const asset = (method === "GET" || method === "HEAD") ? deps.bundle.get(url.pathname) : undefined;
          if (asset === undefined) { json(res, 404, { error: "not_found", requestId }); return; }
          send(res, 200, asset.body, asset.type, MINIAPP_HEADERS, method === "HEAD", { "cache-control": asset.immutable ? "public, max-age=31536000, immutable" : "no-cache" });
          return;
        }
        const m = matchEndpoint(endpoints, method === "HEAD" ? "GET" : method, url.pathname);
        if (m === null) { json(res, 404, { error: "not_found", requestId }); finish(404, "unknown"); return; }
        if (m === "method_not_allowed") { json(res, 405, { error: "method_not_allowed", requestId }); finish(405, "unknown"); return; }
        const e = m.endpoint;
        const q = strictQuery(url.searchParams, QUERY_ALLOWLISTS[e.id] ?? {});
        if (e.id === "health") {
          json(res, 200, { status: "ok", label: SHADOW_DISCLOSURE }, false, deps.commit ? { [COMMIT_HEADER]: deps.commit } : {});
          return;
        }
        let a: Authenticated | null = null;
        if (e.auth === "telegram_init_data") {
          if (!rate(res, "auth", clientIp(req))) { finish(429, e.id); return; }
        } else if (e.auth === "session" || e.auth === "session_step_up") {
          a = await service.authenticate(bearer(req));
          if (!rate(res, e.rateLimit, a.user.userId)) { finish(429, e.id); return; }
          if (!e.roles?.some(r => a!.user.roles.includes(r as never))) throw new ServiceError("forbidden_role", 403);
        }
        const b = await body(req, e);
        const r = await dispatch(e, m.params, q, b, a, requestId);
        json(res, r.status, r.payload, method === "HEAD");
        finish(r.status, e.id);
      } catch (err) {
        if (err instanceof ServiceError) {
          json(res, err.status, { error: err.code, ...(err.detail !== null && err.status < 500 ? { detail: err.detail } : {}), requestId });
          finish(err.status, "error:" + err.code);
        } else if (err instanceof RequestValidationError) {
          json(res, 400, { error: "invalid_request", detail: err.detail, requestId });
          finish(400, "invalid_request");
        } else {
          log("internal_error", { requestId, error: (err instanceof Error ? err.name + ": " + err.message : String(err)).replace(/\d{5,15}:[A-Za-z0-9_-]{30,64}/gu, "<redacted>").slice(0, 300) });
          if (!res.headersSent) json(res, 500, { error: "internal_error", requestId });
          finish(500, "internal_error");
        }
      }
    })();
  });
}
