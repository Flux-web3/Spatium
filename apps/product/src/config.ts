import { readFileSync } from "node:fs";
import type { ProductConfig } from "@vie-mavi/product";

/**
 * SPATIUM product runtime configuration. Disabled by default: the process
 * refuses to start unless SPATIUM_PRODUCT_ENABLED=true, which is a deployment
 * decision the owner authorizes separately. Secrets (bot token, webhook
 * secret) are read from *_FILE paths or the environment and are never
 * logged, returned or written anywhere.
 */
export type Env = Readonly<Record<string, string | undefined>>;

export class ProductConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ProductConfigError";
  }
}

export interface RuntimeConfig {
  readonly product: ProductConfig;
  readonly databaseUrl: string;
  readonly sslMode: "disable" | "require" | "verify-full";
  /** PEM root certificate for verify-full (VIE_DATABASE_SSL_ROOT_CERT_PATH), e.g. the Supabase root CA. */
  readonly sslRootCertificate: string | undefined;
  readonly host: string;
  readonly port: number;
  readonly webhookSecret: string | null;
  /**
   * Where Telegram delivers updates. "edge" (free hosting): a Supabase Edge Function stores them through
   * public.spatium_telegram_intake and this server's /telegram/webhook is disabled; the operator CLI generates
   * the secret at webhook-set and only its hash is stored. "direct": this server receives them with
   * SPATIUM_WEBHOOK_SECRET.
   */
  readonly webhookIntake: "edge" | "direct";
  /** The Edge Function URL registered with Telegram in edge mode (SPATIUM_WEBHOOK_URL). */
  readonly webhookUrl: string | null;
  readonly staticDir: string | null;
  readonly loops: { readonly updates: boolean; readonly delivery: boolean; readonly fanOut: boolean; readonly sweep: boolean };
  /**
   * Forward-shadow engine (S05 on the scanner's daily candles, then the rights-gated publication), started as a
   * child process under its own login (a vie_engine member, never the product role). Null (engine off) unless
   * SPATIUM_ENGINE_DB_USER and SPATIUM_ENGINE_DB_PASSWORD(_FILE) are set.
   */
  readonly engine: { readonly databaseUrl: string; readonly script: string } | null;
  /** S05 is retired; keep its runner disabled unless a replacement strategy is explicitly enabled. */
  readonly strategyEngineEnabled: boolean;
  /**
   * VIE-001 baseline research pass (apps/worker/src/baseline-pass.ts), every five minutes while the service is awake.
   * Off by default: no product feature reads its observations, and it sent about 15 MB an hour (Dec 2026 incident).
   */
  readonly baselineEngineEnabled: boolean;
  readonly trustProxy: boolean;
  readonly proxyHops: number;
  /**
   * Admin website (/admin): null when no admin origin is known. Sign-in providers are optional: Telegram needs the
   * Login client secret from BotFather (SPATIUM_TELEGRAM_LOGIN_CLIENT_SECRET; the client id is the bot id), GitHub
   * needs an OAuth app (SPATIUM_GITHUB_CLIENT_ID and SPATIUM_GITHUB_CLIENT_SECRET).
   */
  readonly admin: {
    readonly origin: string;
    readonly telegram: { readonly clientId: string; readonly clientSecret: string } | null;
    readonly github: { readonly clientId: string; readonly clientSecret: string } | null;
    readonly secureCookies: boolean;
  } | null;
}

/** Read a secret from NAME_FILE (preferred) or NAME. */
export function secret(env: Env, name: string): string | null {
  const file = env[name + "_FILE"];
  if (file !== undefined && file !== "") {
    const v = readFileSync(file, "utf8").trim();
    return v === "" ? null : v;
  }
  const v = env[name];
  return v === undefined || v === "" ? null : v;
}

const bool = (env: Env, name: string, dflt: boolean): boolean => {
  const v = env[name];
  if (v === undefined || v === "") return dflt;
  if (v !== "true" && v !== "false") throw new ProductConfigError(name + " must be true or false.");
  return v === "true";
};

export function loadRuntimeConfig(env: Env): RuntimeConfig {
  if (env.SPATIUM_PRODUCT_ENABLED !== "true") {
    throw new ProductConfigError("The SPATIUM product runtime is disabled. Set SPATIUM_PRODUCT_ENABLED=true only after the owner authorizes release (docs/VIE-009-SPATIUM-PRODUCT.md).");
  }
  const environment = env.SPATIUM_PRODUCT_ENVIRONMENT ?? "production";
  if (environment !== "production" && environment !== "staging" && environment !== "telegram_test" && environment !== "test") {
    throw new ProductConfigError("SPATIUM_PRODUCT_ENVIRONMENT must be production, staging, telegram_test or test.");
  }
  const databaseUrl = productDatabaseUrl(env);
  const sslMode = env.VIE_DATABASE_SSL_MODE;
  if (sslMode !== "disable" && sslMode !== "require" && sslMode !== "verify-full") throw new ProductConfigError("VIE_DATABASE_SSL_MODE must be set explicitly.");
  if (environment === "production" && sslMode !== "verify-full") throw new ProductConfigError("Production requires VIE_DATABASE_SSL_MODE=verify-full.");
  if (environment === "staging" && sslMode === "disable") throw new ProductConfigError("Staging requires VIE_DATABASE_SSL_MODE=require or verify-full.");
  const botToken = secret(env, "SPATIUM_BOT_TOKEN");
  if (botToken !== null && !/^\d{5,15}:[A-Za-z0-9_-]{30,64}$/u.test(botToken)) throw new ProductConfigError("SPATIUM_BOT_TOKEN has an invalid format.");
  const webhookIntake = env.SPATIUM_WEBHOOK_INTAKE ?? "direct";
  if (webhookIntake !== "edge" && webhookIntake !== "direct") throw new ProductConfigError("SPATIUM_WEBHOOK_INTAKE must be edge or direct.");
  const webhookSecret = normalizeWebhookSecret(secret(env, "SPATIUM_WEBHOOK_SECRET"));
  if (webhookSecret !== null && !/^[A-Za-z0-9_-]{32,256}$/u.test(webhookSecret)) throw new ProductConfigError("SPATIUM_WEBHOOK_SECRET must be 32-256 characters of A-Z, a-z, 0-9, _ and -.");
  if (webhookIntake === "edge" && webhookSecret !== null) throw new ProductConfigError("SPATIUM_WEBHOOK_SECRET is not used with SPATIUM_WEBHOOK_INTAKE=edge: the secret is generated at webhook-set and only its hash is stored. Remove it.");
  if (environment !== "test" && (botToken === null || (webhookIntake === "direct" && webhookSecret === null))) {
    throw new ProductConfigError(webhookIntake === "direct" ? "SPATIUM_BOT_TOKEN and SPATIUM_WEBHOOK_SECRET are required outside the test environment." : "SPATIUM_BOT_TOKEN is required outside the test environment.");
  }
  const webhookUrl = edgeWebhookUrl(env.SPATIUM_WEBHOOK_URL);
  if (webhookUrl !== null && webhookIntake !== "edge") throw new ProductConfigError("SPATIUM_WEBHOOK_URL is used only with SPATIUM_WEBHOOK_INTAKE=edge.");
  const miniAppUrl = env.SPATIUM_MINIAPP_URL ?? null;
  if (miniAppUrl !== null && !/^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~/-]*)?$/u.test(miniAppUrl)) throw new ProductConfigError("SPATIUM_MINIAPP_URL must be an https URL.");
  const publicationRights = bool(env, "SPATIUM_PUBLICATION_RIGHTS_APPROVED", false);
  if (environment === "staging" && publicationRights) throw new ProductConfigError("Staging never publishes: SPATIUM_PUBLICATION_RIGHTS_APPROVED must stay false.");
  const commercialRelease = bool(env, "SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED", false);
  if (environment === "staging" && commercialRelease) throw new ProductConfigError("Staging never sells: SPATIUM_COMMERCIAL_RELEASE_AUTHORIZED must stay false.");
  const port = Number(env.SPATIUM_PRODUCT_PORT ?? "8090");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProductConfigError("SPATIUM_PRODUCT_PORT must be a valid port.");
  const delay = Number(env.SPATIUM_FREE_ACTIVE_DELAY_SECONDS ?? "0");
  if (!Number.isInteger(delay) || delay < 0 || delay > 7 * 86_400) throw new ProductConfigError("SPATIUM_FREE_ACTIVE_DELAY_SECONDS must be 0-604800.");
  const proxyHops = Number(env.SPATIUM_TRUST_PROXY_HOPS ?? "1");
  if (!Number.isInteger(proxyHops) || proxyHops < 1 || proxyHops > 5) throw new ProductConfigError("SPATIUM_TRUST_PROXY_HOPS must be 1-5.");
  const contact = (name: string): string | null => { const v = env[name]; return v === undefined || v === "" ? null : v.slice(0, 200); };
  return {
    product: {
      environment, botToken, botUsername: env.SPATIUM_BOT_USERNAME ?? null, miniAppUrl, freeActiveDelaySeconds: delay,
      publicationRights, commercialRelease,
      termsUrl: contact("SPATIUM_TERMS_URL"), supportContact: contact("SPATIUM_SUPPORT_CONTACT"), paySupportContact: contact("SPATIUM_PAYSUPPORT_CONTACT")
    },
    databaseUrl, sslMode, sslRootCertificate: rootCertificate(env), host: env.SPATIUM_PRODUCT_HOST ?? "127.0.0.1", port, webhookSecret, webhookIntake, webhookUrl,
    staticDir: env.SPATIUM_MINIAPP_DIR ?? null,
    loops: { updates: bool(env, "SPATIUM_LOOP_UPDATES", true), delivery: bool(env, "SPATIUM_LOOP_DELIVERY", true), fanOut: bool(env, "SPATIUM_LOOP_FANOUT", true), sweep: bool(env, "SPATIUM_LOOP_SWEEP", true) },
    engine: engineConfig(env, databaseUrl),
    strategyEngineEnabled: bool(env, "SPATIUM_STRATEGY_ENGINE_ENABLED", false),
    baselineEngineEnabled: bool(env, "SPATIUM_BASELINE_ENGINE_ENABLED", false),
    trustProxy: bool(env, "SPATIUM_TRUST_PROXY", false),
    proxyHops,
    admin: adminConfig(env, environment, miniAppUrl, botToken)
  };
}

/** Admin website settings; see RuntimeConfig.admin. Secrets come from *_FILE or the environment and are never logged. */
export function adminConfig(env: Env, environment: string, miniAppUrl: string | null, botToken: string | null): RuntimeConfig["admin"] {
  const rawOrigin = env.SPATIUM_ADMIN_ORIGIN ?? (miniAppUrl === null ? "" : new URL(miniAppUrl).origin);
  if (rawOrigin === "") return null;
  let origin: URL;
  try { origin = new URL(rawOrigin); } catch { throw new ProductConfigError("SPATIUM_ADMIN_ORIGIN must be an origin such as https://example.onrender.com."); }
  const local = environment === "test" && origin.protocol === "http:" && (origin.hostname === "127.0.0.1" || origin.hostname === "localhost");
  if ((origin.protocol !== "https:" && !local) || origin.origin !== rawOrigin.replace(/\/$/u, "") || origin.username !== "" || origin.password !== "") {
    throw new ProductConfigError("SPATIUM_ADMIN_ORIGIN must be an https origin with no path, e.g. https://example.onrender.com.");
  }
  const tgSecret = secret(env, "SPATIUM_TELEGRAM_LOGIN_CLIENT_SECRET");
  const tgId = env.SPATIUM_TELEGRAM_LOGIN_CLIENT_ID ?? (botToken === null ? null : botToken.split(":")[0]!);
  if (tgSecret !== null && (tgId === null || !/^\d{5,15}$/u.test(tgId))) throw new ProductConfigError("SPATIUM_TELEGRAM_LOGIN_CLIENT_SECRET needs the bot id (from SPATIUM_BOT_TOKEN or SPATIUM_TELEGRAM_LOGIN_CLIENT_ID).");
  if (tgSecret !== null && (tgSecret.length < 8 || tgSecret.length > 512 || /\s/u.test(tgSecret))) throw new ProductConfigError("SPATIUM_TELEGRAM_LOGIN_CLIENT_SECRET has an invalid format.");
  const ghId = env.SPATIUM_GITHUB_CLIENT_ID ?? "";
  const ghSecret = secret(env, "SPATIUM_GITHUB_CLIENT_SECRET");
  if ((ghId === "") !== (ghSecret === null)) throw new ProductConfigError("Set both SPATIUM_GITHUB_CLIENT_ID and SPATIUM_GITHUB_CLIENT_SECRET, or neither.");
  if (ghId !== "" && (!/^[A-Za-z0-9._-]{8,64}$/u.test(ghId) || ghSecret!.length < 20 || ghSecret!.length > 128 || /\s/u.test(ghSecret!))) throw new ProductConfigError("SPATIUM_GITHUB_CLIENT_ID or SPATIUM_GITHUB_CLIENT_SECRET has an invalid format.");
  return {
    origin: origin.origin,
    telegram: tgSecret === null ? null : { clientId: tgId!, clientSecret: tgSecret },
    github: ghId === "" ? null : { clientId: ghId, clientSecret: ghSecret! },
    secureCookies: !local
  };
}

function rootCertificate(env: Env): string | undefined {
  const path = env.VIE_DATABASE_SSL_ROOT_CERT_PATH;
  if (path === undefined || path === "") return undefined;
  const pem = readFileSync(path, "utf8");
  if (!pem.includes("-----BEGIN CERTIFICATE-----")) throw new ProductConfigError("VIE_DATABASE_SSL_ROOT_CERT_PATH must point to a PEM certificate.");
  return pem;
}

/**
 * The product database URL, from SPATIUM_PRODUCT_DATABASE_URL(_FILE), or assembled from parts so a hosting
 * provider can inject the host, port and database name without handing the runtime the database owner's
 * credentials: SPATIUM_PRODUCT_DB_HOST, SPATIUM_PRODUCT_DB_PORT (5432), SPATIUM_PRODUCT_DB_NAME,
 * SPATIUM_PRODUCT_DB_USER and SPATIUM_PRODUCT_DB_PASSWORD(_FILE) (the vie_product_app login role). Through the Supabase
 * session pooler (Supavisor, port 5432) the user is written <role>.<project-ref>.
 */
export function productDatabaseUrl(env: Env): string {
  const full = secret(env, "SPATIUM_PRODUCT_DATABASE_URL");
  const host = env.SPATIUM_PRODUCT_DB_HOST ?? "";
  if (full !== null && host !== "") throw new ProductConfigError("Set either SPATIUM_PRODUCT_DATABASE_URL or the SPATIUM_PRODUCT_DB_* parts, not both.");
  if (full !== null) {
    if (!/^postgres(?:ql)?:\/\//u.test(full)) throw new ProductConfigError("SPATIUM_PRODUCT_DATABASE_URL must be a postgres:// URL.");
    return full;
  }
  if (host === "") throw new ProductConfigError("SPATIUM_PRODUCT_DATABASE_URL(_FILE) or SPATIUM_PRODUCT_DB_HOST/NAME/USER/PASSWORD (vie_product_app login role) is required.");
  const name = env.SPATIUM_PRODUCT_DB_NAME ?? "";
  const user = env.SPATIUM_PRODUCT_DB_USER ?? "";
  const password = secret(env, "SPATIUM_PRODUCT_DB_PASSWORD") ?? "";
  const port = env.SPATIUM_PRODUCT_DB_PORT ?? "5432";
  if (!/^[A-Za-z0-9.-]{1,253}$/u.test(host) || !/^[A-Za-z0-9_]{1,63}$/u.test(name) || !/^[a-z_][a-z0-9_]{0,62}(?:\.[a-z0-9]{8,40})?$/u.test(user) || password === "" || !/^\d{1,5}$/u.test(port)) {
    throw new ProductConfigError("SPATIUM_PRODUCT_DB_HOST, _NAME, _USER and _PASSWORD must all be set and valid.");
  }
  const u = new URL("postgres://placeholder@localhost/");
  u.hostname = host;
  u.port = port;
  u.pathname = "/" + name;
  u.username = user;
  u.password = password;
  return u.href;
}

/**
 * The engine's database URL: the product connection's host, port and database with the engine login
 * (SPATIUM_ENGINE_DB_USER, SPATIUM_ENGINE_DB_PASSWORD(_FILE)). Through the Supabase session pooler the user is
 * <role>.<project-ref>; a bare role name takes the product user's project-ref suffix.
 */
export function engineConfig(env: Env, productUrl: string): RuntimeConfig["engine"] {
  const user = env.SPATIUM_ENGINE_DB_USER ?? "";
  const password = secret(env, "SPATIUM_ENGINE_DB_PASSWORD") ?? "";
  if (user === "" && password === "") return null;
  if (!/^[a-z_][a-z0-9_]{0,62}(?:\.[a-z0-9]{8,40})?$/u.test(user) || password === "") throw new ProductConfigError("SPATIUM_ENGINE_DB_USER and SPATIUM_ENGINE_DB_PASSWORD must both be set and valid (or both unset).");
  const u = new URL(productUrl);
  const productUser = decodeURIComponent(u.username);
  if (user.split(".")[0] === productUser.split(".")[0]) throw new ProductConfigError("SPATIUM_ENGINE_DB_USER must be a different login from the product role.");
  const ref = productUser.includes(".") ? productUser.slice(productUser.indexOf(".")) : "";
  u.username = user.includes(".") ? user : user + ref;
  u.password = password;
  u.search = "";
  return { databaseUrl: u.href, script: env.SPATIUM_ENGINE_SCRIPT ?? "apps/worker/dist/engine.js" };
}

export const EDGE_WEBHOOK_PATH = "/functions/v1/telegram-webhook";

/**
 * The Supabase Edge Function URL Telegram posts to in edge mode: https://<ref>.supabase.co/functions/v1/telegram-webhook
 * (or a custom domain with the same path), default port, no credentials, query or fragment.
 */
export function edgeWebhookUrl(raw: string | undefined): string | null {
  if (raw === undefined || raw === "") return null;
  let u: URL;
  try { u = new URL(raw); } catch { throw new ProductConfigError("SPATIUM_WEBHOOK_URL is not a valid URL."); }
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "" || u.port !== "" || u.pathname !== EDGE_WEBHOOK_PATH) {
    throw new ProductConfigError("SPATIUM_WEBHOOK_URL must be https://<project-ref>.supabase.co" + EDGE_WEBHOOK_PATH + " with no port, credentials, query or fragment.");
  }
  return u.href;
}

/**
 * Telegram's secret_token allows A-Z a-z 0-9 _ - only. A provider-generated base64 value (for example a
 * Render blueprint generateValue) is mapped to its URL-safe form without padding; the server and setWebhook
 * both use this normalized value.
 */
export function normalizeWebhookSecret(v: string | null): string | null {
  return v === null ? null : v.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}
