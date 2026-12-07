import { redactConnectionSecrets } from "@vie-mavi/persistence";
import { loadRuntimeConfig, ProductConfigError } from "./config.js";
import { startRuntime } from "./runtime.js";

function log(event: string, detail: Record<string, unknown> = {}): void {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), event, service: "spatium-product", ...detail }) + "\n");
}

try {
  const runtime = startRuntime(loadRuntimeConfig(process.env), log);
  const stop = (): void => void runtime.stop().then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} catch (e) {
  log(e instanceof ProductConfigError ? "product_disabled_or_misconfigured" : "product_start_failed", { error: redactConnectionSecrets(e instanceof Error ? e.message : String(e)) });
  process.exitCode = e instanceof ProductConfigError ? 3 : 1;
}
