import { Database, redactConnectionSecrets } from "@vie-mavi/persistence";
import { loadRuntimeConfig, ProductConfigError } from "./config.js";
import { databaseOptions, startRuntime, verifyRuntimeRole } from "./runtime.js";

function log(event: string, detail: Record<string, unknown> = {}): void {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), event, service: "spatium-product", ...detail }) + "\n");
}

async function main(): Promise<void> {
  const config = loadRuntimeConfig(process.env);
  if (config.product.environment === "staging" || config.product.environment === "production") {
    const db = new Database(databaseOptions(config, "vie-product-preflight", 1));
    try {
      const role = await verifyRuntimeRole(db);
      if (!role.ok) { log("product_role_refused", { reason: role.reason }); process.exitCode = 3; return; }
    } finally {
      await db.close();
    }
  }
  const runtime = startRuntime(config, log);
  const stop = (): void => void runtime.stop().then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch(e => {
  log(e instanceof ProductConfigError ? "product_disabled_or_misconfigured" : "product_start_failed", { error: redactConnectionSecrets(e instanceof Error ? e.message : String(e)) });
  process.exitCode = e instanceof ProductConfigError ? 3 : 1;
});
