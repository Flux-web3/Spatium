import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Server-side validation of Telegram Mini App `initData` (official procedure,
 * https://core.telegram.org/bots/webapps, "Validating data received via the Mini App"):
 *
 *   secret_key       = HMAC-SHA256(key = "WebAppData", message = bot_token)
 *   data_check_string = every received field except `hash`, sorted by key, "key=value" joined by "\n"
 *   valid            <=> hex(HMAC-SHA256(key = secret_key, message = data_check_string)) == hash
 *
 * This is the ONLY module in the repository permitted to compute an HMAC (see the
 * secret guard in test/worker/scope-and-secrets.test.mjs): it verifies Telegram's
 * signature with SPATIUM's own bot token, which is held in the runtime secret store
 * and is never logged, returned or persisted. It never signs exchange requests.
 *
 * Only the raw initData string is accepted. `initDataUnsafe` is never trusted:
 * nothing in this module, or any caller, reads it.
 */
export const INIT_DATA_MAX_BYTES = 4096;
export const DEFAULT_MAX_AGE_SECONDS = 300;
export const DEFAULT_FUTURE_SKEW_SECONDS = 30;

export interface TelegramUser {
  readonly telegramUserId: string;
  readonly firstName: string;
  readonly lastName: string | null;
  readonly username: string | null;
  readonly languageCode: string | null;
  readonly isPremium: boolean;
}

export interface VerifiedInitData {
  readonly ok: true;
  readonly user: TelegramUser;
  readonly authDate: number;
  readonly queryId: string | null;
  /** Untrusted navigation parameter (e.g. a screen id); never used for authorization. */
  readonly startParam: string | null;
  readonly chatType: string | null;
}

export type InitDataRefusal =
  | "too_large" | "malformed" | "duplicate_key" | "missing_hash" | "bad_hash_format" | "signature_mismatch"
  | "missing_auth_date" | "stale" | "future_dated" | "missing_user" | "invalid_user" | "bot_user" | "no_bot_token";

export interface InitDataFailure { readonly ok: false; readonly reason: InitDataRefusal }

export interface InitDataOptions {
  readonly nowSeconds: number;
  readonly maxAgeSeconds?: number;
  readonly futureSkewSeconds?: number;
}

const HEX64 = /^[0-9a-f]{64}$/u;
const BOT_TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/u;

/** Derive the Mini App secret key from the bot token. Exposed for test signing only. */
export function webAppSecretKey(botToken: string): Buffer {
  return createHmac("sha256", "WebAppData").update(botToken, "utf8").digest();
}

/** Build the data-check-string from decoded pairs (hash excluded). */
export function dataCheckString(pairs: ReadonlyMap<string, string>): string {
  return [...pairs.entries()].filter(([k]) => k !== "hash").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => k + "=" + v).join("\n");
}

/** Strict parse: URL-encoded pairs, no duplicate keys, bounded size. */
export function parseInitData(raw: string): ReadonlyMap<string, string> | InitDataFailure {
  if (typeof raw !== "string" || raw.length === 0) return { ok: false, reason: "malformed" };
  if (Buffer.byteLength(raw, "utf8") > INIT_DATA_MAX_BYTES) return { ok: false, reason: "too_large" };
  const pairs = new Map<string, string>();
  for (const part of raw.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return { ok: false, reason: "malformed" };
    let key: string, value: string;
    try {
      key = decodeURIComponent(part.slice(0, eq).replace(/\+/gu, " "));
      value = decodeURIComponent(part.slice(eq + 1).replace(/\+/gu, " "));
    } catch {
      return { ok: false, reason: "malformed" };
    }
    if (pairs.has(key)) return { ok: false, reason: "duplicate_key" };
    pairs.set(key, value);
  }
  return pairs;
}

function parseUser(json: string): TelegramUser | "invalid_user" | "bot_user" {
  let u: unknown;
  try { u = JSON.parse(json); } catch { return "invalid_user"; }
  if (u === null || typeof u !== "object" || Array.isArray(u)) return "invalid_user";
  const o = u as Record<string, unknown>;
  const id = o["id"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return "invalid_user";
  if (o["is_bot"] === true) return "bot_user";
  const first = o["first_name"];
  if (typeof first !== "string" || first.length === 0 || first.length > 256) return "invalid_user";
  const opt = (k: string, max: number): string | null => { const v = o[k]; return typeof v === "string" && v.length > 0 && v.length <= max ? v : null; };
  return { telegramUserId: String(id), firstName: first, lastName: opt("last_name", 256), username: opt("username", 64), languageCode: opt("language_code", 16), isPremium: o["is_premium"] === true };
}

/** Validate raw initData. Fail closed on every irregularity; the comparison is constant time over the decoded digest bytes. */
export function verifyInitData(raw: string, botToken: string | null, options: InitDataOptions): VerifiedInitData | InitDataFailure {
  if (botToken === null || !BOT_TOKEN.test(botToken)) return { ok: false, reason: "no_bot_token" };
  const parsed = parseInitData(raw);
  if (!(parsed instanceof Map)) return parsed as InitDataFailure;
  const hash = parsed.get("hash");
  if (hash === undefined) return { ok: false, reason: "missing_hash" };
  if (!HEX64.test(hash)) return { ok: false, reason: "bad_hash_format" };
  const expected = createHmac("sha256", webAppSecretKey(botToken)).update(dataCheckString(parsed), "utf8").digest();
  const given = Buffer.from(hash, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "signature_mismatch" };
  const authRaw = parsed.get("auth_date");
  if (authRaw === undefined || !/^\d{1,12}$/u.test(authRaw)) return { ok: false, reason: "missing_auth_date" };
  const authDate = Number(authRaw);
  const maxAge = options.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  const skew = options.futureSkewSeconds ?? DEFAULT_FUTURE_SKEW_SECONDS;
  if (authDate > options.nowSeconds + skew) return { ok: false, reason: "future_dated" };
  if (options.nowSeconds - authDate > maxAge) return { ok: false, reason: "stale" };
  const userRaw = parsed.get("user");
  if (userRaw === undefined) return { ok: false, reason: "missing_user" };
  const user = parseUser(userRaw);
  if (user === "invalid_user" || user === "bot_user") return { ok: false, reason: user };
  return { ok: true, user, authDate, queryId: parsed.get("query_id") ?? null, startParam: parsed.get("start_param") ?? null, chatType: parsed.get("chat_type") ?? null };
}

/**
 * Sign initData the way Telegram does. For tests and local fixtures only; production
 * initData always comes from the Telegram client.
 */
export function signInitDataForTest(fields: Readonly<Record<string, string>>, botToken: string): string {
  const pairs = new Map(Object.entries(fields));
  const hash = createHmac("sha256", webAppSecretKey(botToken)).update(dataCheckString(pairs), "utf8").digest("hex");
  return [...pairs.entries(), ["hash", hash] as const].map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&");
}
