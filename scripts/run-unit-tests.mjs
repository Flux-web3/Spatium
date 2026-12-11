import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SUITE_ROOTS = [
  "test/domain",
  "test/exchange-adapters",
  "test/ingestion",
  "test/research",
  "test/features",
  "test/performance",
  "test/publication",
  "test/worker",
  "test/notifications",
  "test/persistence",
  "test/product",
  "test/miniapp"
];
const TEST_TIMEOUT_MS = 30_000;
const PROCESS_TIMEOUT_MS = 90_000;
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const CONCURRENCY = 3;

function limitsFor(file) {
  if (file.endsWith("test/worker/vie008-qualification.test.mjs")) {
    return { testTimeoutMs: 180_000, processTimeoutMs: 300_000 };
  }
  if (file.endsWith("test/research/s05-experiments.test.mjs")) {
    return { testTimeoutMs: 90_000, processTimeoutMs: 180_000 };
  }
  return { testTimeoutMs: TEST_TIMEOUT_MS, processTimeoutMs: PROCESS_TIMEOUT_MS };
}

async function collectTests(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const absolute = resolve(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectTests(absolute));
    else if (entry.isFile() && entry.name.endsWith(".test.mjs")) files.push(absolute);
  }
  return files;
}

function capture(chunks, chunk, state) {
  if (state.bytes >= MAX_CAPTURE_BYTES) {
    state.truncated = true;
    return;
  }
  const buffer = Buffer.from(chunk);
  const remaining = MAX_CAPTURE_BYTES - state.bytes;
  const accepted = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer;
  chunks.push(accepted);
  state.bytes += accepted.length;
  if (accepted.length < buffer.length) state.truncated = true;
}

function runTestFile(file) {
  return new Promise(resolveResult => {
    const relativeFile = relative(ROOT, file);
    const limits = limitsFor(relativeFile);
    const startedAtMs = Date.now();
    const child = spawn(process.execPath, [
      "--test",
      "--test-force-exit",
      "--test-timeout=" + limits.testTimeoutMs,
      file
    ], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"]
    });

    const stdout = [], stderr = [];
    const stdoutState = { bytes: 0, truncated: false };
    const stderrState = { bytes: 0, truncated: false };
    let timedOut = false;
    let spawnError = null;
    let settled = false;
    let killTimer;

    const processTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    }, limits.processTimeoutMs);

    child.stdout.on("data", chunk => capture(stdout, chunk, stdoutState));
    child.stderr.on("data", chunk => capture(stderr, chunk, stderrState));
    child.once("error", error => { spawnError = error; });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(processTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolveResult({
        file: relativeFile,
        code: spawnError === null ? code : null,
        signal,
        timedOut,
        spawnError,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        outputTruncated: stdoutState.truncated || stderrState.truncated,
        durationMs: Date.now() - startedAtMs
      });
    });
  });
}

async function main() {
  const files = [];
  for (const directory of SUITE_ROOTS) {
    files.push(...await collectTests(resolve(ROOT, directory)));
  }
  files.sort();

  if (files.length === 0) throw new Error("No unit test files were found.");

  console.log("Unit validation: " + files.length + " test files; concurrency " + CONCURRENCY +
    "; default per-test/per-file timeout " + TEST_TIMEOUT_MS + "/" + PROCESS_TIMEOUT_MS +
    " ms; extended limits for S05 and VIE-008 deep suites.");

  const results = new Array(files.length);
  let nextIndex = 0;
  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= files.length) return;
      results[index] = await runTestFile(files[index]);
      const result = results[index];
      if (result.code === 0 && !result.timedOut && result.spawnError === null) {
        console.log("PASS " + result.file + " (" + result.durationMs + " ms)");
      } else {
        console.error("FAIL " + result.file +
          (result.timedOut ? " (process timeout)" : "") +
          (result.signal ? " (signal " + result.signal + ")" : "") +
          (result.code === null ? "" : " (exit " + result.code + ")"));
        if (result.spawnError !== null) console.error(String(result.spawnError));
        if (result.stdout) console.error(result.stdout);
        if (result.stderr) console.error(result.stderr);
        if (result.outputTruncated) console.error("[test output truncated at " + MAX_CAPTURE_BYTES + " bytes]");
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, () => worker()));

  const failures = results.filter(result =>
    result === undefined || result.code !== 0 || result.timedOut || result.spawnError !== null
  );
  console.log("Unit validation summary: " + (files.length - failures.length) + "/" + files.length +
    " files passed; " + failures.length + " failed.");

  if (failures.length > 0) process.exitCode = 1;
}

main().catch(error => {
  console.error("Unit validation runner failed:", error);
  process.exitCode = 1;
});
