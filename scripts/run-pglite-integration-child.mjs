import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Database, applyMigrations, loadMigrationFiles } from "../packages/persistence/dist/index.js";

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

async function preflightMigrations() {
  const db = new Database({ connectionString: databaseUrl, sslMode: "disable", maxConnections: 8 });
  try {
    const version = await db.query("SELECT version() AS version");
    console.log("PGlite engine: " + version.rows[0].version);
    const migrations = await loadMigrationFiles(resolve(ROOT, "db/migrations"));
    console.log("PGlite migration preflight: applying " + migrations.length + " migrations.");
    const report = await applyMigrations(db, migrations);
    const ledger = await db.query("SELECT count(*)::int AS n FROM vie.schema_migrations");
    console.log("PGlite migration preflight passed: " + report.applied.length +
      " applied, " + report.alreadyApplied.length + " already applied, ledger " +
      ledger.rows[0].n + ".");
  } catch (error) {
    console.error("PGlite migration preflight failed:");
    console.error(error instanceof Error ? error.stack : String(error));
    if (error && typeof error === "object" && "cause" in error && error.cause instanceof Error) {
      console.error("Database cause: " + error.cause.stack);
    }
    process.exitCode = 1;
    throw error;
  } finally {
    await db.close();
  }
}

await preflightMigrations();

function finishAndStop(testExitCode) {
  const code = testExitCode === 0 ? 0 : 1;
  process.stdout.write("PGLITE_TEST_RESULT=" + code + String.fromCharCode(10), () => {
    // pglite-server --run shuts its socket server down when the child exits non-zero.
    // The outer launcher reads the result marker and restores the real test exit code.
    process.exit(1);
  });
}

async function probeSessionAdvisoryLocks() {
  const firstDb = new Database({ connectionString: databaseUrl, sslMode: "disable", maxConnections: 1 });
  const secondDb = new Database({ connectionString: databaseUrl, sslMode: "disable", maxConnections: 1 });
  let firstClient;
  let secondClient;
  let firstLocked = false;
  let secondLocked = false;
  try {
    firstClient = await firstDb.pool.connect();
    secondClient = await secondDb.pool.connect();
    const first = await firstClient.query("SELECT pg_try_advisory_lock($1) AS locked", [4_216_001_199]);
    firstLocked = first.rows[0]?.locked === true;
    const second = await secondClient.query("SELECT pg_try_advisory_lock($1) AS locked", [4_216_001_199]);
    secondLocked = second.rows[0]?.locked === true;
    const supported = firstLocked && !secondLocked;
    console.log("PGlite session advisory-lock probe: first=" + firstLocked +
      ", second=" + secondLocked + ", cross-session-exclusive=" + supported + ".");
    return supported;
  } catch (error) {
    console.log("PGlite session advisory-lock probe unavailable: " +
      (error instanceof Error ? error.message : String(error)));
    return false;
  } finally {
    if (secondLocked && secondClient !== undefined) {
      await secondClient.query("SELECT pg_advisory_unlock($1)", [4_216_001_199]).catch(() => undefined);
    }
    if (firstLocked && firstClient !== undefined) {
      await firstClient.query("SELECT pg_advisory_unlock($1)", [4_216_001_199]).catch(() => undefined);
    }
    firstClient?.release();
    secondClient?.release();
    await firstDb.close();
    await secondDb.close();
  }
}

const advisoryLocksSupported = await probeSessionAdvisoryLocks();

if (process.argv.includes("--migration-preflight-only")) {
  console.log("PGlite migration-only smoke passed; integration suite was not started.");
  finishAndStop(0);
}

const directory = resolve(ROOT, "test/integration");
const entries = await readdir(directory, { withFileTypes: true });
const allFiles = entries
  .filter(entry => entry.isFile() && entry.name.endsWith(".integration.mjs"))
  .map(entry => resolve(directory, entry.name))
  .filter(file => !file.endsWith("/backup.integration.mjs"))
  .sort();

if (allFiles.length !== 13) {
  throw new Error("Expected 13 PGlite-compatible integration suites; found " + allFiles.length + ".");
}

const requestedSuites = (process.env.PGLITE_SUITES ?? "")
  .split(",")
  .map(value => value.trim())
  .filter(Boolean);
const knownSuites = new Set(allFiles.map(file => file.split("/").at(-1).replace(".integration.mjs", "")));
for (const suite of requestedSuites) {
  if (!knownSuites.has(suite)) throw new Error("Unknown PGlite integration suite: " + suite);
}
const requested = new Set(requestedSuites);
const files = requested.size === 0
  ? allFiles
  : allFiles.filter(file => requested.has(file.split("/").at(-1).replace(".integration.mjs", "")));
if (files.length === 0) throw new Error("PGlite integration suite selection is empty.");

console.log("PGlite integration validation: " + files.length + "/" + allFiles.length +
  " suites; selected=" + (requested.size === 0 ? "all" : [...requested].join(",")) +
  "; ephemeral local database; Docker-only backup suite excluded.");
console.log("PGlite session advisory-lock support: " + (advisoryLocksSupported ? "native-like" : "not isolated across sessions") + ".");
console.log("PGlite database: " + parsedUrl.hostname + ":" + parsedUrl.port + parsedUrl.pathname);
console.log("Database process restart tests that use VIE_TEST_PG_CONTAINER are not enabled in PGlite mode.");

const env = {
  ...process.env,
  VIE_TEST_DATABASE_URL: databaseUrl,
  VIE_TEST_DATABASE_KIND: "pglite",
  VIE_TEST_PGLITE_ADVISORY_LOCKS: advisoryLocksSupported ? "supported" : "unsupported"
};
delete env.VIE_TEST_PG_CONTAINER;
const child = spawn(process.execPath, [
  "--test",
  "--test-concurrency=1",
  "--test-reporter=tap",
  ...files
], {
  cwd: ROOT,
  env,
  stdio: "inherit"
});

child.once("error", error => {
  console.error("Failed to start PostgreSQL integration test runner:", error);
  finishAndStop(1);
});
child.once("close", (code, signal) => {
  if (signal !== null) {
    console.error("PostgreSQL integration runner terminated by signal " + signal + ".");
    finishAndStop(1);
  } else {
    finishAndStop(code ?? 1);
  }
});
