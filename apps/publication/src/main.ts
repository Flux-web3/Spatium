import { Database, redactConnectionSecrets } from "@vie-mavi/persistence";
import { loadPublicationConfig } from "./config.js";
import { PostgresPublicationReader } from "./reader.js";
import { RateLimiter, createPublicationServer, databaseAuthenticator, staticTestAuthenticator } from "./server.js";

function log(level: "info" | "error", event: string, detail: Record<string, unknown> = {}): void {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level, event, service: "vie-publication", ...detail }) + "\n");
}

async function main(): Promise<void> {
  const config = loadPublicationConfig(process.env);
  const db = new Database({ connectionString: config.databaseUrl, sslMode: config.sslMode, maxConnections: 4, applicationName: "vie-publication" });
  const reader = new PostgresPublicationReader(db);
  const authenticator = config.auth.kind === "database_viewer_grants" ? databaseAuthenticator(reader) : staticTestAuthenticator(config.auth.token);
  const server = createPublicationServer({
    reader, authenticator, rateLimiter: new RateLimiter({ windowMs: 60_000, maxRequests: config.rateLimitPerMinute }),
    log: (event, detail) => log("info", event, detail)
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.listen(config.port, config.host, () => log("info", "publication_listening", { host: config.host, port: config.port, auth: authenticator.kind, environment: config.environment }));
  const stop = (): void => {
    server.close(() => void db.close().then(() => process.exit(0)));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch(error => {
  log("error", "publication_start_failed", { error: redactConnectionSecrets(error instanceof Error ? error.message : String(error)) });
  process.exitCode = 1;
});
