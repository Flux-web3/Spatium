import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";

const ROOT = process.cwd();
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PGlite socket did not provide DATABASE_URL.");
}
const parsedUrl = new URL(databaseUrl);
if (
  parsedUrl.protocol !== "postgresql:" ||
  parsedUrl.hostname !== "127.0.0.1" ||
  parsedUrl.port !== "5432" ||
  parsedUrl.pathname !== "/postgres" ||
  parsedUrl.username !== "postgres" ||
  parsedUrl.password !== "postgres"
) {
  throw new Error("Refusing integration test URL outside the expected local PGlite socket.");
}

const directory = resolve(ROOT, "test/integration");
const entries = await readdir(directory, { withFileTypes: true });
const files = entries
  .filter(entry => entry.isFile() && entry.name.endsWith(".integration.mjs"))
  .map(entry => resolve(directory, entry.name))
  .filter(file => !file.endsWith("/backup.integration.mjs"))
  .sort();

if (files.length !== 13) {
  throw new Error("Expected 13 PGlite-compatible integration suites; found " + files.length + ".");
}

console.log("PGlite integration validation: " + files.length +
  " suites; ephemeral local database; Docker-only backup suite excluded.");
console.log("PGlite database: " + parsedUrl.hostname + ":" + parsedUrl.port + parsedUrl.pathname);
console.log("Database process restart tests that use VIE_TEST_PG_CONTAINER are not enabled in PGlite mode.");

const env = { ...process.env, VIE_TEST_DATABASE_URL: databaseUrl };
delete env.VIE_TEST_PG_CONTAINER;
const child = spawn(process.execPath, [
  "--test",
  "--test-concurrency=1",
  ...files
], {
  cwd: ROOT,
  env,
  stdio: "inherit"
});

child.once("error", error => {
  console.error("Failed to start PostgreSQL integration test runner:", error);
  process.exitCode = 1;
});
child.once("close", (code, signal) => {
  if (signal !== null) {
    console.error("PostgreSQL integration runner terminated by signal " + signal + ".");
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});
