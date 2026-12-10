import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { PgToolError, runTool } from "../../apps/worker/dist/backup/pg-tools.js";

const connection = { host: "127.0.0.1", port: "5432", user: "test", password: "test-secret", database: "test", sslmode: null };
const tools = (binDir) => ({ mode: "local", container: null, binDir });

function executable(dir, name, source) {
  const file = path.join(dir, name);
  writeFileSync(file, source, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

test("pg_dump output is fully flushed to its destination before runTool resolves", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spatium-pg-tools-output-"));
  try {
    const bytes = 4 * 1024 * 1024;
    executable(dir, "pg_dump", `#!/usr/bin/env node
const chunk = Buffer.alloc(64 * 1024, 0x61);
(async () => {
  for (let i = 0; i < 64; i++) {
    await new Promise((resolve, reject) => process.stdout.write(chunk, error => error ? reject(error) : resolve()));
  }
})().catch(error => { process.stderr.write(String(error)); process.exitCode = 1; });
`);
    const output = path.join(dir, "dump.pgcustom");
    await runTool(tools(dir), "pg_dump", [], connection, { stdoutFile: output });
    assert.equal(statSync(output).size, bytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an early PostgreSQL stdin close is reported as PgToolError, not an unhandled EPIPE", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spatium-pg-tools-input-"));
  try {
    executable(dir, "pg_restore", `#!/usr/bin/env node
process.stderr.write("fixture: archive rejected\\n", () => process.exit(2));
`);
    const input = path.join(dir, "archive.pgcustom");
    writeFileSync(input, Buffer.alloc(8 * 1024 * 1024, 0x61));
    await assert.rejects(
      runTool(tools(dir), "pg_restore", ["--list"], connection, { stdinFile: input }),
      error => error instanceof PgToolError && error.message.includes("pg_restore exited 2") && error.message.includes("fixture: archive rejected")
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pg_restore may close stdin early when the archive listing succeeds", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spatium-pg-tools-early-success-"));
  try {
    executable(dir, "pg_restore", `#!/usr/bin/env node
const fs = require("node:fs");
fs.readSync(0, Buffer.alloc(1));
process.exit(0);
`);
    const input = path.join(dir, "archive.pgcustom");
    writeFileSync(input, Buffer.alloc(8 * 1024 * 1024, 0x63));
    const output = await runTool(tools(dir), "pg_restore", ["--list"], connection, { stdinFile: input });
    assert.equal(output, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pg_restore can consume a complete input stream without truncation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "spatium-pg-tools-success-"));
  try {
    executable(dir, "pg_restore", `#!/usr/bin/env node
let bytes = 0;
process.stdin.on("data", chunk => { bytes += chunk.length; });
process.stdin.on("end", () => process.stdout.write(String(bytes)));
`);
    const input = path.join(dir, "archive.pgcustom");
    const expected = 2 * 1024 * 1024;
    writeFileSync(input, Buffer.alloc(expected, 0x62));
    const output = await runTool(tools(dir), "pg_restore", ["--list"], connection, { stdinFile: input });
    assert.equal(output, String(expected));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
