import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { DASHBOARD_CSS, DASHBOARD_HTML, DASHBOARD_JS } from "./dashboard.js";
import { MAX_PAGE_SIZE, type Cursor, type PublicationReader, type SignalFilters } from "./reader.js";

/**
 * Read-only VIE Bot Performance API + dashboard.
 *
 * - GET/HEAD only. Any other method → 405. There are no write, admin,
 *   settings, order, position or exchange endpoints.
 * - Every /api route except /api/v1/health requires an authorised viewer
 *   (fail closed: no authenticator configured → every request is denied).
 * - Strict query validation (unknown parameters rejected), bounded page
 *   sizes, keyset pagination, per-client rate limits, security headers,
 *   generic error bodies (no internals).
 * - Data comes only from precomputed sanitized publication views.
 */
export const SHADOW_BANNER = "SHADOW / SIMULATED — NOT LIVE TRADING PERFORMANCE";

export interface Authenticator {
  readonly kind: string;
  verify(token: string): Promise<boolean>;
}

/** Production authenticator: viewer grants in PostgreSQL (hash-only, expiring, revocable). */
export function databaseAuthenticator(reader: PublicationReader): Authenticator {
  return { kind: "database_viewer_grants", verify: token => reader.verifyToken(token) };
}

/** Local/test authenticator. Refused in production by configuration. */
export function staticTestAuthenticator(expected: string): Authenticator {
  const want = createHash("sha256").update(expected).digest();
  return {
    kind: "static_test_token",
    verify: async token => timingSafeEqual(createHash("sha256").update(token).digest(), want)
  };
}

/** No authenticator: every protected request is denied. */
export const DENY_ALL: Authenticator = { kind: "deny_all", verify: async () => false };

export interface RateLimiterOptions {
  readonly windowMs: number;
  readonly maxRequests: number;
  readonly now?: () => number;
}

/** Fixed-window counter per client key, bounded memory. */
export class RateLimiter {
  private readonly hits = new Map<string, { windowStart: number; count: number }>();
  private readonly now: () => number;

  public constructor(private readonly options: RateLimiterOptions) {
    this.now = options.now ?? Date.now;
  }

  public allow(key: string): boolean {
    const now = this.now();
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (now - v.windowStart >= this.options.windowMs) this.hits.delete(k);
    }
    const entry = this.hits.get(key);
    if (entry === undefined || now - entry.windowStart >= this.options.windowMs) {
      this.hits.set(key, { windowStart: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.options.maxRequests;
  }
}

export interface ServerOptions {
  readonly reader: PublicationReader;
  readonly authenticator: Authenticator;
  readonly rateLimiter: RateLimiter;
  readonly log?: (event: string, detail: Record<string, unknown>) => void;
}

class HttpError extends Error {
  public constructor(public readonly status: number, public readonly code: string) {
    super(code);
  }
}

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "interest-cohort=(), camera=(), microphone=(), geolocation=()",
  "x-vie-record-class": "SHADOW-SIMULATED"
};

const KINDS = new Set(["daily", "iso_week", "month", "quarter", "year"]);
const LABEL_BY_KIND: Readonly<Record<string, RegExp>> = {
  daily: /^\d{4}-\d{2}-\d{2}$/, iso_week: /^\d{4}-W\d{2}$/, month: /^\d{4}-\d{2}$/, quarter: /^\d{4}-Q[1-4]$/, year: /^\d{4}$/
};
const FILTER_PATTERNS: Readonly<Record<keyof SignalFilters, RegExp>> = {
  strategy: /^[A-Z0-9][A-Z0-9-]{0,31}$/,
  venue: /^(binance|bybit)$/,
  symbol: /^[A-Z0-9]{2,30}$/,
  product: /^(spot|linear_perpetual)$/,
  timeframe: /^(1m|5m|15m|1h|4h|1d)$/,
  outcome: /^(win|loss|breakeven|open|not_filled|closed_net_unavailable)$/
};

function allowOnly(params: URLSearchParams, allowed: readonly string[]): void {
  const seen = new Set<string>();
  for (const key of params.keys()) {
    if (!allowed.includes(key)) throw new HttpError(400, "unknown_parameter");
    if (seen.has(key)) throw new HttpError(400, "duplicate_parameter");
    seen.add(key);
  }
}

function pageSize(params: URLSearchParams): number {
  const raw = params.get("limit");
  if (raw === null) return 25;
  if (!/^\d{1,3}$/.test(raw)) throw new HttpError(400, "invalid_limit");
  const n = Number(raw);
  if (n < 1 || n > MAX_PAGE_SIZE) throw new HttpError(400, "invalid_limit");
  return n;
}

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.id]), "utf8").toString("base64url");
}

function decodeCursor(raw: string | null, idPattern: RegExp): Cursor | null {
  if (raw === null) return null;
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(raw)) throw new HttpError(400, "invalid_cursor");
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") throw new Error("shape");
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(parsed[0]) || Number.isNaN(Date.parse(parsed[0])) || !idPattern.test(parsed[1])) throw new Error("value");
    return { at: parsed[0], id: parsed[1] };
  } catch {
    throw new HttpError(400, "invalid_cursor");
  }
}

function bearer(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer ([A-Za-z0-9._~+/=-]{16,256})$/.exec(header);
  return match === null ? null : match[1]!;
}

function clientKey(req: http.IncomingMessage): string {
  return req.socket.remoteAddress ?? "unknown";
}

export function createPublicationServer(options: ServerOptions): http.Server {
  const { reader, authenticator, rateLimiter } = options;
  const log = options.log ?? (() => undefined);

  const send = (res: http.ServerResponse, status: number, body: string, contentType: string, extra: Record<string, string> = {}, head = false): void => {
    res.writeHead(status, { ...SECURITY_HEADERS, "content-type": contentType, "content-length": String(Buffer.byteLength(body)), ...extra });
    res.end(head ? undefined : body);
  };
  const json = (res: http.ServerResponse, status: number, payload: unknown, head: boolean, cache = "no-store"): void => {
    send(res, status, JSON.stringify(payload), "application/json; charset=utf-8", { "cache-control": cache }, head);
  };

  const withLabel = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const status = await reader.status();
    return { label: SHADOW_BANNER, publicationMode: status?.mode ?? null, ...payload };
  };

  const api = async (url: URL): Promise<{ payload: Record<string, unknown>; cache?: string }> => {
    const path = url.pathname;
    const params = url.searchParams;
    if (path === "/api/v1/overview") {
      allowOnly(params, []);
      const status = await reader.status();
      if (status === null) return { payload: await withLabel({ status: "no_publication" }) };
      return { payload: await withLabel({ status: "published", publication: status, latestReports: await reader.latestReports() }) };
    }
    if (path === "/api/v1/reports") {
      allowOnly(params, ["kind", "limit", "cursor"]);
      const kind = params.get("kind") ?? "month";
      if (!KINDS.has(kind)) throw new HttpError(400, "invalid_kind");
      const limit = pageSize(params);
      const items = await reader.listReports(kind, limit, decodeCursor(params.get("cursor"), /^rp_[0-9a-f]{24}$/));
      const last = items.at(-1);
      const next = items.length === limit && last !== undefined ? encodeCursor({ at: String(last["periodStart"]), id: String(last["snapshotPublicId"]) }) : null;
      return { payload: await withLabel({ kind, items, nextCursor: next }) };
    }
    const reportMatch = /^\/api\/v1\/reports\/([a-z_]{4,8})\/([0-9A-Z-]{4,10})$/.exec(path);
    if (reportMatch !== null) {
      allowOnly(params, []);
      const [, kind, label] = reportMatch as unknown as [string, string, string];
      if (!KINDS.has(kind) || !LABEL_BY_KIND[kind]!.test(label)) throw new HttpError(400, "invalid_period");
      const report = await reader.report(kind, label);
      if (report === null) throw new HttpError(404, "not_found");
      // Snapshots are immutable per publication; allow short private caching.
      return { payload: await withLabel({ report }), cache: report["partial"] === true ? "no-store" : "private, max-age=300" };
    }
    if (path === "/api/v1/signals") {
      allowOnly(params, ["strategy", "venue", "symbol", "product", "timeframe", "outcome", "limit", "cursor"]);
      const filters: Record<string, string> = {};
      for (const key of Object.keys(FILTER_PATTERNS) as (keyof SignalFilters)[]) {
        const value = params.get(key);
        if (value === null) continue;
        if (!FILTER_PATTERNS[key].test(value)) throw new HttpError(400, "invalid_filter");
        filters[key] = value;
      }
      const limit = pageSize(params);
      const items = await reader.listSignals(filters, limit, decodeCursor(params.get("cursor"), /^sg_[0-9a-f]{24}$/));
      const last = items.at(-1);
      const next = items.length === limit && last !== undefined ? encodeCursor({ at: String(last["issuedAt"]), id: String(last["publicId"]) }) : null;
      return { payload: await withLabel({ filters, items, nextCursor: next }) };
    }
    const signalMatch = /^\/api\/v1\/signals\/(sg_[0-9a-f]{24})$/.exec(path);
    if (signalMatch !== null) {
      allowOnly(params, []);
      const signal = await reader.signal(signalMatch[1]!);
      if (signal === null) throw new HttpError(404, "not_found");
      return { payload: await withLabel({ signal }) };
    }
    if (path === "/api/v1/methodology") {
      allowOnly(params, []);
      return { payload: await withLabel({ methodology: await reader.methodology() }) };
    }
    if (path === "/api/v1/data-quality") {
      allowOnly(params, []);
      return { payload: await withLabel({ dataQuality: await reader.dataQuality() }) };
    }
    throw new HttpError(404, "not_found");
  };

  return http.createServer((req, res) => {
    const method = req.method ?? "GET";
    const head = method === "HEAD";
    void (async () => {
      try {
        if (method !== "GET" && method !== "HEAD") {
          send(res, 405, JSON.stringify({ error: "method_not_allowed" }), "application/json; charset=utf-8", { allow: "GET, HEAD", "cache-control": "no-store" });
          return;
        }
        const rawUrl = req.url ?? "/";
        if (rawUrl.length > 2048) throw new HttpError(414, "uri_too_long");
        const url = new URL(rawUrl, "http://localhost");
        if (url.pathname === "/" || url.pathname === "/index.html") return send(res, 200, DASHBOARD_HTML, "text/html; charset=utf-8", { "cache-control": "no-cache" }, head);
        if (url.pathname === "/assets/dashboard.js") return send(res, 200, DASHBOARD_JS, "text/javascript; charset=utf-8", { "cache-control": "no-cache" }, head);
        if (url.pathname === "/assets/dashboard.css") return send(res, 200, DASHBOARD_CSS, "text/css; charset=utf-8", { "cache-control": "no-cache" }, head);
        if (url.pathname === "/api/v1/health") return json(res, 200, { status: "ok", label: SHADOW_BANNER }, head);
        if (!url.pathname.startsWith("/api/")) throw new HttpError(404, "not_found");
        if (!rateLimiter.allow(clientKey(req))) {
          send(res, 429, JSON.stringify({ error: "rate_limited" }), "application/json; charset=utf-8", { "retry-after": "60", "cache-control": "no-store" }, head);
          return;
        }
        const token = bearer(req);
        if (token === null || !(await authenticator.verify(token))) {
          log("viewer_denied", { path: url.pathname, authenticator: authenticator.kind });
          send(res, 401, JSON.stringify({ error: "unauthorized" }), "application/json; charset=utf-8", { "www-authenticate": "Bearer", "cache-control": "no-store" }, head);
          return;
        }
        const { payload, cache } = await api(url);
        json(res, 200, payload, head, cache ?? "no-store");
      } catch (error) {
        if (error instanceof HttpError) {
          json(res, error.status, { error: error.code }, head);
          return;
        }
        log("request_failed", { error: error instanceof Error ? error.name : "unknown" });
        json(res, 500, { error: "internal_error" }, head);
      }
    })();
  });
}
