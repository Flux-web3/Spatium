import { Database, redactConnectionSecrets } from "@vie-mavi/persistence";
import { loadRuntimeConfig } from "./config.js";
import { runOperator } from "./operator.js";
import { buildService, databaseOptions } from "./runtime.js";

/** Operator CLI entry point; commands and safeguards are in operator.ts. */
async function main(argv: readonly string[]): Promise<number> {
  const config = loadRuntimeConfig(process.env);
  const db = new Database(databaseOptions(config, "vie-product-admin", 2));
  try {
    const { service, api } = buildService(config, db);
    return await runOperator(argv, { env: process.env, config, service, api, out: t => process.stdout.write(t), err: t => process.stderr.write(t) });
  } finally {
    await db.close();
  }
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => {
  process.stderr.write(redactConnectionSecrets(e instanceof Error ? e.message : String(e)).replace(/\d{5,15}:[A-Za-z0-9_-]{30,64}/gu, "<redacted>") + "\n");
  process.exitCode = 1;
});
