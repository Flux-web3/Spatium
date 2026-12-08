import { createHash, createPublicKey, randomBytes, verify as verifySignature, type KeyObject } from "node:crypto";

/**
 * Sign-in providers for the admin website: Telegram ("Log In with Telegram", OpenID Connect authorization code
 * flow with PKCE) and GitHub (OAuth app, authorization code flow with PKCE). Both are server-side redirects; no
 * provider script runs on the admin pages. Provider tokens are used once and never stored.
 *
 * Telegram: https://core.telegram.org/bots/telegram-login (authorization https://oauth.telegram.org/auth, token
 * https://oauth.telegram.org/token with client_secret_basic, ID token signed with the keys at
 * https://oauth.telegram.org/.well-known/jwks.json, iss https://oauth.telegram.org, aud = the bot id, the Telegram
 * user id in the `id` claim of the profile scope).
 */
export type FetchFn = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface ProviderConfig { readonly clientId: string; readonly clientSecret: string }

export class OAuthError extends Error {
  public constructor(public readonly code: string) {
    super(code);
    this.name = "OAuthError";
  }
}

export const TELEGRAM_ISSUER = "https://oauth.telegram.org";
export const TELEGRAM_AUTH_URL = "https://oauth.telegram.org/auth";
export const TELEGRAM_TOKEN_URL = "https://oauth.telegram.org/token";
export const TELEGRAM_JWKS_URL = "https://oauth.telegram.org/.well-known/jwks.json";
export const GITHUB_AUTH_URL = "https://github.com/login/oauth/authorize";
export const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const GITHUB_USER_URL = "https://api.github.com/user";

const b64url = (b: Buffer): string => b.toString("base64url");
export const sha256hex = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

/** A random URL-safe value of `bytes` bytes (state, PKCE verifier, browser binding). */
export function randomToken(bytes = 32): string {
  return b64url(randomBytes(bytes));
}

export function pkceChallenge(verifier: string): string {
  return b64url(createHash("sha256").update(verifier, "ascii").digest());
}

export function telegramAuthorizeUrl(c: ProviderConfig, redirectUri: string, state: string, verifier: string): string {
  const u = new URL(TELEGRAM_AUTH_URL);
  u.search = new URLSearchParams({ client_id: c.clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid profile", state, code_challenge: pkceChallenge(verifier), code_challenge_method: "S256" }).toString();
  return u.href;
}

export function githubAuthorizeUrl(c: ProviderConfig, redirectUri: string, state: string, verifier: string): string {
  const u = new URL(GITHUB_AUTH_URL);
  // No scope: only the public profile (id, login) is read. allow_signup=false: no new GitHub accounts from here.
  u.search = new URLSearchParams({ client_id: c.clientId, redirect_uri: redirectUri, state, allow_signup: "false", code_challenge: pkceChallenge(verifier), code_challenge_method: "S256" }).toString();
  return u.href;
}

async function postForm(fetchFn: FetchFn, url: string, form: Record<string, string>, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const r = await fetchFn(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", ...headers }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(10_000) });
  const body = await r.json().catch(() => null);
  if (!r.ok || body === null || typeof body !== "object") throw new OAuthError("token_exchange_failed");
  return body as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Telegram: code → ID token → verified claims
// ---------------------------------------------------------------------------
interface Jwk { readonly kty?: string; readonly kid?: string; readonly alg?: string; readonly use?: string; readonly [k: string]: unknown }

/** JWKS cache (one hour). A token whose kid is unknown triggers one refresh. */
export class JwksCache {
  private keys: readonly Jwk[] = [];
  private fetchedAtMs = 0;

  public constructor(private readonly fetchFn: FetchFn, private readonly url: string = TELEGRAM_JWKS_URL, private readonly ttlMs = 3_600_000) {}

  public async key(kid: string | undefined, nowMs: number): Promise<Jwk> {
    const find = (): Jwk | undefined => this.keys.find(k => (kid === undefined ? this.keys.length === 1 : k.kid === kid));
    if (nowMs - this.fetchedAtMs < this.ttlMs) {
      const k = find();
      if (k !== undefined) return k;
    }
    const r = await this.fetchFn(this.url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
    const body = (await r.json().catch(() => null)) as { keys?: unknown } | null;
    if (!r.ok || body === null || !Array.isArray(body.keys)) throw new OAuthError("jwks_unavailable");
    this.keys = body.keys.filter((k): k is Jwk => typeof k === "object" && k !== null);
    this.fetchedAtMs = nowMs;
    const k = find();
    if (k === undefined) throw new OAuthError("jwks_key_not_found");
    return k;
  }
}

export interface TelegramClaims { readonly telegramUserId: string; readonly name: string | null; readonly username: string | null }

const ALGS: Readonly<Record<string, { readonly hash: string | null; readonly dsa?: "ieee-p1363"; readonly kty: string }>> = {
  RS256: { hash: "sha256", kty: "RSA" },
  ES256: { hash: "sha256", dsa: "ieee-p1363", kty: "EC" },
  ES256K: { hash: "sha256", dsa: "ieee-p1363", kty: "EC" },
  EdDSA: { hash: null, kty: "OKP" }
};

/**
 * Verify a Telegram ID token: signature (RS256, ES256, ES256K or EdDSA, key from the JWKS by kid), iss, aud (the
 * bot id), exp and iat (60 s skew), and the numeric Telegram user id in `id`.
 */
export async function verifyTelegramIdToken(idToken: string, clientId: string, jwks: JwksCache, nowMs: number): Promise<TelegramClaims> {
  const parts = idToken.split(".");
  if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/u.test(p))) throw new OAuthError("id_token_malformed");
  let header: Record<string, unknown>, claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
    claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new OAuthError("id_token_malformed");
  }
  const alg = typeof header["alg"] === "string" ? ALGS[header["alg"]] : undefined;
  if (alg === undefined) throw new OAuthError("id_token_alg_unsupported");
  const jwk = await jwks.key(typeof header["kid"] === "string" ? header["kid"] : undefined, nowMs);
  if (jwk.kty !== alg.kty || (jwk.alg !== undefined && jwk.alg !== header["alg"])) throw new OAuthError("id_token_key_mismatch");
  let key: KeyObject;
  try {
    // The JWK shape is validated by createPublicKey itself; the type is only widened for it.
    key = createPublicKey({ key: jwk as never, format: "jwk" });
  } catch {
    throw new OAuthError("id_token_key_invalid");
  }
  const data = Buffer.from(parts[0] + "." + parts[1], "ascii");
  const sig = Buffer.from(parts[2]!, "base64url");
  const ok = alg.dsa !== undefined ? verifySignature(alg.hash, data, { key, dsaEncoding: alg.dsa }, sig) : verifySignature(alg.hash, data, key, sig);
  if (!ok) throw new OAuthError("id_token_signature_invalid");
  if (claims["iss"] !== TELEGRAM_ISSUER) throw new OAuthError("id_token_issuer_invalid");
  const aud = claims["aud"];
  if (!(aud === clientId || (Array.isArray(aud) && aud.includes(clientId)) || aud === Number(clientId))) throw new OAuthError("id_token_audience_invalid");
  const now = Math.floor(nowMs / 1000);
  if (typeof claims["exp"] !== "number" || claims["exp"] < now - 60) throw new OAuthError("id_token_expired");
  if (typeof claims["iat"] !== "number" || claims["iat"] > now + 60) throw new OAuthError("id_token_not_yet_valid");
  const id = claims["id"];
  const idStr = typeof id === "number" && Number.isSafeInteger(id) ? String(id) : typeof id === "string" ? id : "";
  if (!/^[1-9]\d{0,15}$/u.test(idStr)) throw new OAuthError("telegram_id_claim_missing");
  const s = (v: unknown, max: number): string | null => (typeof v === "string" && v.length > 0 ? v.slice(0, max) : null);
  return { telegramUserId: idStr, name: s(claims["name"], 128), username: s(claims["preferred_username"], 64) };
}

export async function telegramExchange(fetchFn: FetchFn, c: ProviderConfig, code: string, redirectUri: string, verifier: string, jwks: JwksCache, nowMs: number): Promise<TelegramClaims> {
  const body = await postForm(fetchFn, TELEGRAM_TOKEN_URL, { grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: c.clientId, code_verifier: verifier },
    { authorization: "Basic " + Buffer.from(c.clientId + ":" + c.clientSecret, "utf8").toString("base64") });
  if (typeof body["id_token"] !== "string") throw new OAuthError("id_token_missing");
  return verifyTelegramIdToken(body["id_token"], c.clientId, jwks, nowMs);
}

// ---------------------------------------------------------------------------
// GitHub: code → access token → /user (id, login); the token is dropped afterwards
// ---------------------------------------------------------------------------
export interface GitHubUser { readonly id: string; readonly login: string }

export async function githubExchange(fetchFn: FetchFn, c: ProviderConfig, code: string, redirectUri: string, verifier: string): Promise<GitHubUser> {
  const body = await postForm(fetchFn, GITHUB_TOKEN_URL, { client_id: c.clientId, client_secret: c.clientSecret, code, redirect_uri: redirectUri, code_verifier: verifier }, {});
  const token = body["access_token"];
  if (typeof token !== "string" || token.length < 10 || token.length > 512) throw new OAuthError("token_exchange_failed");
  const r = await fetchFn(GITHUB_USER_URL, { headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json", "user-agent": "spatium-admin", "x-github-api-version": "2022-11-28" }, signal: AbortSignal.timeout(10_000) });
  const u = (await r.json().catch(() => null)) as { id?: unknown; login?: unknown } | null;
  if (!r.ok || u === null || typeof u.id !== "number" || !Number.isSafeInteger(u.id) || u.id <= 0 || typeof u.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/u.test(u.login)) {
    throw new OAuthError("github_user_unavailable");
  }
  return { id: String(u.id), login: u.login };
}
