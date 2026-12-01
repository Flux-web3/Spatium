import { PublicRestError } from "./public-rest-error.js";

export interface PublicJsonHttpClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly baseRetryDelayMs?: number;
  readonly maxRetryAfterMs?: number;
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

function retryAfterMilliseconds(value: string | null): number | null {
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
  return Math.max(0, dateMilliseconds - Date.now());
}

/**
 * Small GET-only JSON client for public market metadata.
 *
 * It deliberately has no request-body, API-key, signature or trading methods.
 * Retries are bounded and never applied to 418/IP-ban or other permanent 4xx
 * responses. The caller owns endpoint-specific pacing beyond this safeguard.
 */
export class PublicJsonHttpClient {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryAfterMs: number;

  public constructor(options: PublicJsonHttpClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? (milliseconds =>
      new Promise(resolve => setTimeout(resolve, milliseconds))
    );
    this.timeoutMs = positiveInteger(options.timeoutMs ?? 8_000, "timeoutMs");
    this.maxAttempts = positiveInteger(options.maxAttempts ?? 3, "maxAttempts");
    this.baseRetryDelayMs = nonNegativeInteger(options.baseRetryDelayMs ?? 250, "baseRetryDelayMs");
    this.maxRetryAfterMs = nonNegativeInteger(options.maxRetryAfterMs ?? 15_000, "maxRetryAfterMs");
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

    let lastNetworkError: unknown = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      let response: Response;

      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          headers: { accept: "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs)
        });
      } catch (error) {
        lastNetworkError = error;
        if (attempt >= this.maxAttempts) {
          throw new PublicRestError({
            kind: "network",
            url: url.toString(),
            message: "Public metadata request failed after " + attempt + " attempt(s): " +
              (error instanceof Error ? error.message : "unknown network error")
          });
        }

        await this.sleep(this.backoffMilliseconds(attempt));
        continue;
      }

      const body = await response.text();

      if (!response.ok) {
        if (RETRYABLE_STATUS_CODES.has(response.status) && attempt < this.maxAttempts) {
          const retryAfter = retryAfterMilliseconds(response.headers.get("retry-after"));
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
          message: "Public metadata endpoint returned HTTP " + response.status + "."
        });
      }

      try {
        return JSON.parse(body) as unknown;
      } catch (error) {
        throw new PublicRestError({
          kind: "invalid_json",
          url: url.toString(),
          responseBody: body.slice(0, 2_000),
          message: "Public metadata endpoint returned invalid JSON: " +
            (error instanceof Error ? error.message : "parse error")
        });
      }
    }

    throw new PublicRestError({
      kind: "network",
      url: url.toString(),
      message: "Public metadata request exhausted its retry budget.",
      responseBody: lastNetworkError instanceof Error ? lastNetworkError.message : null
    });
  }

  private backoffMilliseconds(attempt: number): number {
    return Math.min(this.baseRetryDelayMs * (2 ** (attempt - 1)), this.maxRetryAfterMs);
  }
}
