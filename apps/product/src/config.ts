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
  readonly host: string;
  readonly port: number;
  readonly webhookSecret: string | null;
  readonly staticDir: string | null;
  readonly loops: { readonly updates: boolean; readonly delivery: boolean; readonly fanOut: boolean; readonly sweep: boolean };
  readonly trustProxy: boolean;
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
  if (environment !== "production" && environment !== "telegram_test" && environment !== "test") throw new ProductConfigError("SPATIUM_PRODUCT_ENVIRONMENT must be production, telegram_test or test.");
  const databaseUrl = env.SPATIUM_PRODUCT_DATABASE_URL ?? "";
  if (databaseUrl === "") throw new ProductConfigError("SPATIUM_PRODUCT_DATABASE_URL (vie_product_app role) is required.");
  const sslMode = env.VIE_DATABASE_SSL_MODE;
  if (sslMode !== "disable" && sslMode !== "require" && sslMode !== "verify-full") throw new ProductConfigError("VIE_DATABASE_SSL_MODE must be set explicitly.");
  if (environment === "production" && sslMode !== "verify-full") throw new ProductConfigError("Production requires VIE_DATABASE_SSL_MODE=verify-full.");
  const botToken = secret(env, "SPATIUM_BOT_TOKEN");
  if (botToken !== null && !/^\d{5,15}:[A-Za-z0-9_-]{30,64}$/u.test(botToken)) throw new ProductConfigError("SPATIUM_BOT_TOKEN has an invalid format.");
  const webhookSecret = secret(env, "SPATIUM_WEBHOOK_SECRET");
  if (webhookSecret !== null && !/^[A-Za-z0-9_-]{32,256}$/u.test(webhookSecret)) throw new ProductConfigError("SPATIUM_WEBHOOK_SECRET must be 32-256 characters of A-Z, a-z, 0-9, _ and -.");
  if (environment !== "test" && (botToken === null || webhookSecret === null)) throw new ProductConfigError("SPATIUM_BOT_TOKEN and SPATIUM_WEBHOOK_SECRET are required outside the test environment.");
  const miniAppUrl = env.SPATIUM_MINIAPP_URL ?? null;
  if (miniAppUrl !== null && !/^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~/-]*)?$/u.test(miniAppUrl)) throw new ProductConfigError("SPATIUM_MINIAPP_URL must be an https URL.");
  const port = Number(env.SPATIUM_PRODUCT_PORT ?? "8090");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProductConfigError("SPATIUM_PRODUCT_PORT must be a valid port.");
  const delay = Number(env.SPATIUM_FREE_ACTIVE_DELAY_SECONDS ?? "3600");
  if (!Number.isInteger(delay) || delay < 0 || delay > 7 * 86_400) throw new ProductConfigError("SPATIUM_FREE_ACTIVE_DELAY_SECONDS must be 0-604800.");
  const contact = (name: string): string | null => { const v = env[name]; return v === undefined || v === "" ? null : v.slice(0, 200); };
  return {
    product: {
      environment, botToken, botUsername: env.SPATIUM_BOT_USERNAME ?? null, miniAppUrl, freeActiveDelaySeconds: delay,
      publicationRights: bool(env, "SPATIUM_PUBLICATION_RIGHTS_APPROVED", false),
      termsUrl: contact("SPATIUM_TERMS_URL"), supportContact: contact("SPATIUM_SUPPORT_CONTACT"), paySupportContact: contact("SPATIUM_PAYSUPPORT_CONTACT")
    },
    databaseUrl, sslMode, host: env.SPATIUM_PRODUCT_HOST ?? "127.0.0.1", port, webhookSecret,
    staticDir: env.SPATIUM_MINIAPP_DIR ?? null,
    loops: { updates: bool(env, "SPATIUM_LOOP_UPDATES", true), delivery: bool(env, "SPATIUM_LOOP_DELIVERY", true), fanOut: bool(env, "SPATIUM_LOOP_FANOUT", true), sweep: bool(env, "SPATIUM_LOOP_SWEEP", true) },
    trustProxy: bool(env, "SPATIUM_TRUST_PROXY", false)
  };
}
