/**
 * API client for /api/app/v1. The session token lives in memory only (never
 * localStorage, sessionStorage or cookies), so closing the Mini App ends it.
 * Every failure is classified into a UI state; raw server text is not shown.
 */
export type Failure =
  | { readonly kind: "offline" }
  | { readonly kind: "unauthorized"; readonly code: string }
  | { readonly kind: "forbidden"; readonly code: string; readonly detail: string | null }
  | { readonly kind: "not_found" }
  | { readonly kind: "rate_limited"; readonly retryAfterSeconds: number }
  | { readonly kind: "unavailable"; readonly code: string }
  | { readonly kind: "error"; readonly status: number; readonly code: string; readonly requestId: string | null; readonly detail?: string | null };

export type Result<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly failure: Failure };

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

export const API_BASE = "/api/app/v1";

export class ApiError extends Error {
  public constructor(public readonly failure: Failure) { super(failure.kind); }
}

export class ApiClient {
  private token: string | null = null;

  public constructor(private readonly fetchImpl: FetchLike, private readonly base = API_BASE) {}

  public get signedIn(): boolean { return this.token !== null; }

  public signOutLocally(): void { this.token = null; }

  /** Exchange the raw Telegram initData for an opaque session token. */
  public async createSession(initData: string): Promise<Result<{ token: string; expiresAt: string; user: Record<string, unknown> }>> {
    const r = await this.request<{ token: string; expiresAt: string; user: Record<string, unknown> }>("POST", "/session", { initData }, false);
    if (r.ok) this.token = r.data.token;
    return r;
  }

  public get<T>(path: string, query?: Readonly<Record<string, string | null | undefined>>): Promise<Result<T>> {
    const qs = query === undefined ? "" : new URLSearchParams(Object.entries(query).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== "")).toString();
    return this.request<T>("GET", path + (qs === "" ? "" : "?" + qs), undefined, true);
  }

  public send<T>(method: "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<Result<T>> {
    return this.request<T>(method, path, body, true);
  }

  private async request<T>(method: string, path: string, body: unknown, auth: boolean): Promise<Result<T>> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (auth) {
      if (this.token === null) return { ok: false, failure: { kind: "unauthorized", code: "no_session" } };
      headers["authorization"] = "Bearer " + this.token;
    }
    const init: { method: string; headers: Record<string, string>; body?: string } = { method, headers };
    if (body !== undefined) { headers["content-type"] = "application/json"; init.body = JSON.stringify(body); }
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await this.fetchImpl(this.base + path, init);
    } catch {
      return { ok: false, failure: { kind: "offline" } };
    }
    let json: Record<string, unknown> | null = null;
    try {
      const text = await res.text();
      json = text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>);
    } catch {
      json = null;
    }
    if (res.status >= 200 && res.status < 300) return { ok: true, data: (json ?? {}) as T };
    const code = typeof json?.["error"] === "string" ? (json["error"] as string) : "http_" + res.status;
    const detail = typeof json?.["detail"] === "string" ? (json["detail"] as string) : null;
    if (res.status === 401) {
      if (code !== "step_up_required") this.token = null;
      return { ok: false, failure: { kind: "unauthorized", code } };
    }
    if (res.status === 403) return { ok: false, failure: { kind: "forbidden", code, detail } };
    if (res.status === 404) return { ok: false, failure: { kind: "not_found" } };
    if (res.status === 429) return { ok: false, failure: { kind: "rate_limited", retryAfterSeconds: Number(res.headers.get("retry-after") ?? "5") || 5 } };
    if (res.status === 503) return { ok: false, failure: { kind: "unavailable", code } };
    return { ok: false, failure: { kind: "error", status: res.status, code, requestId: typeof json?.["requestId"] === "string" ? (json["requestId"] as string) : null, detail } };
  }
}

/** Unwrap or throw (screen loaders throw ApiError; the screen runner turns it into a state). */
export function must<T>(r: Result<T>): T {
  if (!r.ok) throw new ApiError(r.failure);
  return r.data;
}
