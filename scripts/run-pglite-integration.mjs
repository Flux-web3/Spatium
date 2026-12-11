import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const packages = [
  "@electric-sql/pglite@0.6.3",
  "@electric-sql/pglite-socket@0.3.3"
];
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const args = [
  "--yes",
  ...packages.flatMap(value => ["--package", value]),
  "pglite-server",
  "--db=memory://",
  "--host=127.0.0.1",
  "--port=5432",
  "--max-connections=12",
  "--run",
  "node scripts/run-pglite-integration-child.mjs",
  "--include-database-url"
];

console.log("Starting isolated in-memory PostgreSQL-compatible test server.");
console.log("Pinned packages: " + packages.join(", "));
console.log("No production or Supabase connection is used.");
console.log("PGlite suite selection: " + (process.env.PGLITE_SUITES || "all 13 Docker-independent suites") + ".");

const child = spawn(npx, args, {
  cwd: process.cwd(),
  stdio: ["inherit", "pipe", "pipe"]
});
let testExitCode = null;
const lines = createInterface({ input: child.stdout });
lines.on("line", line => {
  console.log(line);
  const match = /^PGLITE_TEST_RESULT=([01])$/u.exec(line.trim());
  if (match !== null) testExitCode = Number(match[1]);
});
child.stderr.pipe(process.stderr);

child.once("error", error => {
  console.error("Failed to start pinned PGlite server:", error);
  process.exitCode = 1;
});
child.once("close", (code, signal) => {
  lines.close();
  if (testExitCode !== null) {
    process.exitCode = testExitCode;
  } else if (signal !== null) {
    console.error("PGlite server/test process terminated by signal " + signal + ".");
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});
