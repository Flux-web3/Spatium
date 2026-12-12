import { spawnSync } from "node:child_process";

function fail(message) {
  console.error("[release-preflight] BLOCKED: " + message);
  process.exitCode = 1;
}

const [major, minor] = process.versions.node.split(".").map(Number);
if (major !== 26 || !Number.isFinite(minor)) {
  fail("Node.js 26.x is required by package.json; found " + process.version + ".");
}

const postgresImage = process.env.POSTGRES_TEST_IMAGE ?? "postgres:17-alpine";
if (!/^postgres:17(?:[-@]|$)/u.test(postgresImage)) {
  fail("PostgreSQL test image must be postgres:17; found " + postgresImage + ".");
}

const docker = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" });
if (docker.error || docker.status !== 0 || !docker.stdout.trim()) {
  fail("Docker CLI and a reachable Docker daemon are required for PostgreSQL 17 integration and container smoke tests.");
} else {
  console.log("[release-preflight] Docker server " + docker.stdout.trim());
}

if (process.exitCode === 1) {
  console.error("[release-preflight] Install the declared toolchain and rerun npm run verify:release.");
} else {
  console.log("[release-preflight] Node " + process.version + "; PostgreSQL image " + postgresImage + ".");
}
