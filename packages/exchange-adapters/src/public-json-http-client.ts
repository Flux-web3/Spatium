import { PublicRestError } from "./public-rest-error.js";
import { assertPublicMarketDataRequest } from "./public-endpoint-guard.js";

export interface PublicHttpResponseInfo {
  readonly origin: string;
  readonly path: string;
  readonly status: number;
  readonly headers: Headers;
  readonly receivedAtMs: number;
}

export interface PublicJsonHttpClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly now?: () => number;
  /** Returns a value in [0, 1). Injected for deterministic backoff tests. */
  readonly random?: () => number;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly baseRetryDelayMs?: number;
  readonly maxRetryAfterMs?: number;
  /** Responses larger than this are rejected rather than buffered unbounded. */
  readonly maxResponseBytes?: number;
  /**
   * HTTP statuses that indicate an IP ban or access block (Binance 418,
   * Bybit 403). The origin is placed in a cooldown and is not contacted again
   * until it expires.
   */
  readonly banStatusCodes?: readonly number[];
  readonly banCooldownMs?: number;
  /** Observer for rate-limit headers (e.g. X-MBX-USED-WEIGHT-1M). */
  readonly onResponse?: (info: PublicHttpResponseInfo) => void;
}

const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(field + " must be a positive safe integer.");
  }
  return value;
}

function nonNegativeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(field + " must be a non-negative safe integer.");
  }
  return value;
}

export function validatePublicHttpsBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PublicRestError({
      kind: "invalid_base_url",
      url: value,
      message: "Public API base URL must be a valid HTTPS URL."
    });
  }

  if (
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    url.pathname !== "/"
  ) {
    throw new PublicRestError({
      kind: "invalid_base_url",
      url: value,
      message: "Public API base URL must be an HTTPS origin without credentials, path, query or fragment."
    });
  }

  return url.origin;
}

export function retryAfterMilliseconds(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.ceil(seconds * 1000);
  }

  const dateMilliseconds = Date.parse(trimmed);
  if (!Number.isFinite(dateMilliseconds)) return null;
  return Math.max(0, dateMilliseconds - nowMs);
}

/**
 * Small GET-only JSON client for public market data.
 *
 * It deliberately has no request-body, API-key, signature or trading methods.
 * Retries are bounded, use full jitter, and are never applied to ban responses
 * (418/403) or other permanent 4xx responses. Response bodies are size-capped
 * and body-read failures surface as typed errors.
 */
export class PublicJsonHttpClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryAfterMs: number;
  private readonly maxResponseBytes: number;
  private readonly banStatusCodes: ReadonlySet<number>;
  private readonly banCooldownMs: number;
  private readonly onResponse: ((info: PublicHttpResponseInfo) => void) | undefined;
  private readonly bannedUntil = new Map<string, number>();

  public constructor(options: PublicJsonHttpClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? (milliseconds =>
      new Promise(resolve => setTimeout(resolve, milliseconds))
    );
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.timeoutMs = positiveInteger(options.timeoutMs ?? 8_000, "timeoutMs");
    this.maxAttempts = positiveInteger(options.maxAttempts ?? 3, "maxAttempts");
    this.baseRetryDelayMs = nonNegativeInteger(options.baseRetryDelayMs ?? 250, "baseRetryDelayMs");
    this.maxRetryAfterMs = nonNegativeInteger(options.maxRetryAfterMs ?? 15_000, "maxRetryAfterMs");
    this.maxResponseBytes = positiveInteger(options.maxResponseBytes ?? 16 * 1024 * 1024, "maxResponseBytes");
    // 451: restricted location. Like a ban, it is never retried and the origin enters a cooldown.
    this.banStatusCodes = new Set(options.banStatusCodes ?? [418, 403, 451]);
    this.banCooldownMs = positiveInteger(options.banCooldownMs ?? 30 * 60_000, "banCooldownMs");
    this.onResponse = options.onResponse;
  }

  /** Milliseconds remaining in a ban cooldown for the origin, or 0. */
  public banRemainingMs(baseUrl: string): number {
    const origin = validatePublicHttpsBaseUrl(baseUrl);
    const until = this.bannedUntil.get(origin);
    if (until === undefined) return 0;
    return Math.max(0, until - this.now());
  }

  public async getJson(
    baseUrl: string,
    path: string,
    query: Readonly<Record<string, string>> = {}
  ): Promise<unknown> {
    const origin = validatePublicHttpsBaseUrl(baseUrl);
    const url = new URL(path, origin);
    if (url.origin !== origin || url.protocol !== "https:") {
      throw new PublicRestError({
        kind: "invalid_base_url",
        url: url.toString(),
        message: "Request path must remain on the configured public HTTPS origin."
      });
    }

    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
    assertPublicMarketDataRequest(url);

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const bannedFor = this.banRemainingMs(origin);
      if (bannedFor > 0) {
        throw new PublicRestError({
          kind: "circuit_open",
          url: url.toString(),
          message: "Origin is in a ban/access-block cooldown for another " + bannedFor + " ms; request not sent."
        });
      }

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          headers: { accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs)
        });
      } catch (error) {
        if (attempt >= this.maxAttempts) {
          throw new PublicRestError({
            kind: "network",
            url: url.toString(),
            message: "Public request failed after " + attempt + " attempt(s): " + errorMessage(error)
          });
        }
        await this.sleep(this.backoffMilliseconds(attempt));
        continue;
      }

      this.onResponse?.({
        origin,
        path: url.pathname,
        status: response.status,
        headers: response.headers,
        receivedAtMs: this.now()
      });

      let body: string;
      try {
        body = await this.readBoundedBody(response, url.toString());
      } catch (error) {
        if (error instanceof PublicRestError && error.kind === "response_too_large") throw error;
        if (attempt >= this.maxAttempts) {
          throw new PublicRestError({
            kind: "network",
            url: url.toString(),
            status: response.status,
            message: "Public response body could not be read after " + attempt + " attempt(s): " + errorMessage(error)
          });
        }
        await this.sleep(this.backoffMilliseconds(attempt));
        continue;
      }

      if (!response.ok) {
        if (this.banStatusCodes.has(response.status)) {
          const retryAfter = retryAfterMilliseconds(response.headers.get("retry-after"), this.now());
          this.bannedUntil.set(origin, this.now() + Math.max(retryAfter ?? 0, this.banCooldownMs));
          throw new PublicRestError({
            kind: "access_blocked",
            url: url.toString(),
            status: response.status,
            responseBody: body.slice(0, 2_000),
            message: "Public endpoint returned HTTP " + response.status +
              " (IP ban or access block); origin placed in cooldown and not retried."
          });
        }

        if (RETRYABLE_STATUS_CODES.has(response.status) && attempt < this.maxAttempts) {
          const retryAfter = retryAfterMilliseconds(response.headers.get("retry-after"), this.now());
          const delay = retryAfter ?? this.backoffMilliseconds(attempt);

          if (delay > this.maxRetryAfterMs) {
            throw new PublicRestError({
              kind: "http_status",
              url: url.toString(),
              status: response.status,
              responseBody: body.slice(0, 2_000),
              message: "Server requested a retry delay beyond the configured safety cap."
            });
          }

          await this.sleep(delay);
          continue;
        }

        throw new PublicRestError({
          kind: "http_status",
          url: url.toString(),
          status: response.status,
          responseBody: body.slice(0, 2_000),
          message: "Public endpoint returned HTTP " + response.status + "."
        });
      }

      try {
        return JSON.parse(body) as unknown;
      } catch (error) {
        throw new PublicRestError({
          kind: "invalid_json",
          url: url.toString(),
          status: response.status,
          responseBody: body.slice(0, 2_000),
          message: "Public endpoint returned invalid JSON: " + errorMessage(error)
        });
      }
    }

    // Unreachable: every loop iteration returns, throws or continues within budget.
    throw new PublicRestError({
      kind: "network",
      url: url.toString(),
      message: "Public request exhausted its retry budget."
    });
  }

  private async readBoundedBody(response: Response, url: string): Promise<string> {
    const declared = response.headers.get("content-length");
    if (declared !== null && /^\d+$/u.test(declared) && Number(declared) > this.maxResponseBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new PublicRestError({
        kind: "response_too_large",
        url,
        status: response.status,
        message: "Declared response size " + declared + " exceeds the " + this.maxResponseBytes + " byte limit."
      });
    }

    if (response.body === null) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > this.maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PublicRestError({
          kind: "response_too_large",
          url,
          status: response.status,
          message: "Response exceeded the " + this.maxResponseBytes + " byte limit."
        });
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(merged);
  }

  /** Exponential backoff with full jitter, capped at maxRetryAfterMs. */
  private backoffMilliseconds(attempt: number): number {
    const ceiling = Math.min(this.baseRetryDelayMs * (2 ** (attempt - 1)), this.maxRetryAfterMs);
    return Math.floor(this.random() * (ceiling + 1));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
