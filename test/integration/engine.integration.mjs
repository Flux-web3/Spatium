/**
 * The legacy daily S05 forward engine remains process-compatible for the
 * product scheduler, but is now an intentional no-op. This test does not
 * provide a database URL: the retired engine must not connect to PostgreSQL,
 * evaluate daily candles, publish signals or notify any audience.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("retired daily S05 engine is a database-free no-op and cannot publish signals", () => {
  const result = spawnSync(process.execPath, [path.join(ROOT, "apps/worker/dist/engine.js")], {
    env: { PATH: process.env.PATH, VIE_MODE: "safe", VIE_LOG_LEVEL: "error" },
    encoding: "utf8",
    timeout: 10_000
  });
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout.split("\n").find(value => value.includes('"engine_result"'));
  assert.ok(line, result.stdout);
  const summary = JSON.parse(line);
  assert.equal(summary.status, "not_ready");
  assert.equal(summary.series, 0);
  assert.equal(summary.evaluated, 0);
  assert.equal(summary.signals, 0);
  assert.equal(summary.newEvents, 0);
  assert.deepEqual(summary.publication, { status: "skipped" });
  assert.match(summary.reason, /Retired S05 daily-timeframe forward engine disabled/u);
});
