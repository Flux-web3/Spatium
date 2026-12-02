/**
 * Publication-service configuration. Disabled by default: the process
 * refuses to start unless VIE_PUBLICATION_ENABLED=true. It must connect as
 * the read-only publication role. In production only the database viewer-grant
 * authenticator is allowed; the static test token is refused.
 */
export type Env = Readonly<Record<string, string | undefined>>;

export class PublicationConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PublicationConfigError";
  }
}

export interface PublicationConfig {
  readonly environment: "production" | "development" | "test";
  readonly databaseUrl: string;
  readonly sslMode: "disable" | "require" | "verify-full";
  readonly host: string;
  readonly port: number;
  readonly auth: { readonly kind: "database_viewer_grants" } | { readonly kind: "static_test_token"; readonly token: string };
  readonly rateLimitPerMinute: number;
}

export function loadPublicationConfig(env: Env): PublicationConfig {
  if (env.VIE_PUBLICATION_ENABLED !== "true") {
    throw new PublicationConfigError("The publication service is disabled. Set VIE_PUBLICATION_ENABLED=true only after the hosting and viewer-access decision is approved (docs/DECISIONS/0008).");
  }
  const environment = env.VIE_PUBLICATION_ENVIRONMENT ?? "production";
  if (environment !== "production" && environment !== "development" && environment !== "test") throw new PublicationConfigError("VIE_PUBLICATION_ENVIRONMENT must be production, development or test.");
  const databaseUrl = env.VIE_PUBLICATION_DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === "") throw new PublicationConfigError("VIE_PUBLICATION_DATABASE_URL (read-only publication role) is required.");
  const sslMode = env.VIE_DATABASE_SSL_MODE;
  if (sslMode !== "disable" && sslMode !== "require" && sslMode !== "verify-full") throw new PublicationConfigError("VIE_DATABASE_SSL_MODE must be set explicitly.");
  if (environment === "production" && sslMode !== "verify-full") throw new PublicationConfigError("Production publication requires VIE_DATABASE_SSL_MODE=verify-full.");
  const authKind = env.VIE_PUBLICATION_AUTH ?? "database_viewer_grants";
  let auth: PublicationConfig["auth"];
  if (authKind === "database_viewer_grants") {
    auth = { kind: authKind };
  } else if (authKind === "static_test_token") {
    if (environment === "production") throw new PublicationConfigError("The static test token authenticator is refused in production.");
    const token = env.VIE_PUBLICATION_TEST_TOKEN ?? "";
    if (token.length < 32) throw new PublicationConfigError("VIE_PUBLICATION_TEST_TOKEN must be at least 32 characters.");
    auth = { kind: authKind, token };
  } else {
    throw new PublicationConfigError("VIE_PUBLICATION_AUTH must be database_viewer_grants or static_test_token.");
  }
  const port = Number(env.VIE_PUBLICATION_PORT ?? "8088");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PublicationConfigError("VIE_PUBLICATION_PORT must be a valid port.");
  const rate = Number(env.VIE_PUBLICATION_RATE_LIMIT_PER_MINUTE ?? "120");
  if (!Number.isInteger(rate) || rate < 1 || rate > 10_000) throw new PublicationConfigError("VIE_PUBLICATION_RATE_LIMIT_PER_MINUTE must be 1–10000.");
  return { environment, databaseUrl, sslMode, host: env.VIE_PUBLICATION_HOST ?? "127.0.0.1", port, auth, rateLimitPerMinute: rate };
}
