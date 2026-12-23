// Adaptive polling: back off while idle, react at once when work arrives (docs/ALERT-LIFECYCLE.md, "Traffic").
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { POLL, WAKE_HEADER, WAKE_MIN_GAP_MS, createProductServer, loop, nextPause } from "../../apps/product/dist/index.js";

const contract = JSON.parse(readFileSync(new URL("../../config/spatium-product-contract.v1.json", import.meta.url), "utf8"));

/** Runs in one simulated hour when no work ever arrives. */
function idleRunsPerHour(policy) {
  let t = 0, pause = policy.minMs, runs = 0;
  while (t < 3_600_000) { runs++; pause = nextPause(policy, pause, false, Infinity); t += pause; }
  return runs;
}
async function until(check, ms = 3000) {
  const end = performance.now() + ms;
  while (!check()) { if (performance.now() > end) throw new Error("timed out"); await sleep(2); }
}

test("[P-POLL-01] an idle loop backs off geometrically to its maximum; work brings the minimum back and holds it", () => {
  const p = { minMs: 1000, maxMs: 15_000, factor: 2, holdMs: 45_000 };
  let pause = p.minMs;
  const seen = [];
  for (let i = 0; i < 6; i++) { pause = nextPause(p, pause, false, Infinity); seen.push(pause); }
  assert.deepEqual(seen, [2000, 4000, 8000, 15_000, 15_000, 15_000]);
  assert.equal(nextPause(p, 15_000, true, 0), 1000, "work: the minimum at once");
  assert.equal(nextPause(p, 1000, false, 44_999), 1000, "still held: the next tap may send no wake request");
  assert.equal(nextPause(p, 1000, false, 45_000), 2000, "then it backs off again");
});

test("[P-POLL-02] idle runs per hour stay bounded, and no latency bound is lost", () => {
  const before = { updates: 7200, delivery: 3600, marketAlerts: 240, fanOut: 120, sweep: 60 };
  const runs = Object.fromEntries(Object.entries(POLL).map(([k, p]) => [k, idleRunsPerHour(p)]));
  for (const k of Object.keys(before)) assert.ok(runs[k] < before[k] * 0.6, `${k}: ${runs[k]} runs an hour, was ${before[k]}`);
  assert.ok(runs.updates + runs.delivery < 500, JSON.stringify(runs));
  assert.ok(POLL.updates.maxMs <= 15_000 && POLL.delivery.maxMs <= 15_000 && POLL.marketAlerts.maxMs <= 30_000, "the longest wait when a wake request is lost");
  assert.ok(POLL.updates.holdMs > 30_000, "covers the 30-second debounce of vie_app.request_wake");
});

test("[P-POLL-03] the running loop: slow while idle, immediate on a kick, fast while there is work, slow again", async () => {
  const abort = new AbortController();
  let work = 0;
  const runs = [];
  const l = loop("t", { minMs: 10, maxMs: 1000, factor: 4 }, async () => { runs.push(performance.now()); const n = work; work = Math.max(0, work - 1); return n; }, () => {}, abort.signal);
  await sleep(400); // pauses 40, 160, 640: the fourth run is not due yet
  assert.ok(runs.length <= 4, `idle: ${runs.length} runs`);
  const n = runs.length;
  work = 5;
  const t = performance.now();
  l.kick();
  await until(() => runs.length >= n + 5);
  assert.ok(runs[n] - t < 200, "a kick starts a run at once");
  assert.ok(runs[n + 4] - t < 500, "work is drained at the minimum pause");
  abort.abort();
  await l.done;
});

test("[P-POLL-04] a kick during a run is not lost, a kick without work does not hold the loop fast, errors back off, stop is immediate", async () => {
  const abort = new AbortController();
  const errors = [];
  let release, runs = 0;
  const l = loop("t", { minMs: 1000, maxMs: 60_000 }, async () => { runs++; if (runs === 1) await new Promise(r => { release = r; }); if (runs === 2) throw new Error("x 123456789:AAFixtureTokenForTestsOnly_notReal0123"); return 0; },
    (e, d) => errors.push([e, d.error]), abort.signal);
  await until(() => release !== undefined);
  l.kick(); l.kick(); // the work these announce may have arrived after the run read the queue
  release();
  await until(() => errors.length === 1);
  assert.equal(runs, 2, "one more run, right after the first");
  assert.deepEqual(errors[0], ["loop_error", "x <redacted>"]);
  await sleep(50);
  assert.equal(runs, 2);
  const t = performance.now();
  abort.abort();
  await l.done;
  assert.ok(performance.now() - t < 500, "stopping does not wait for the pause");
});

test("[P-POLL-05] the database's wake request starts the loops; anyone's repeated requests cannot make them poll constantly", async () => {
  let wakes = 0, clock = 1_000_000;
  const server = createProductServer({ service: { contract }, limiter: null, webhookSecret: null, bundle: new Map(), trustProxy: false, log: () => {}, now: () => clock, onWake: () => wakes++ });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const get = headers => fetch(`http://127.0.0.1:${server.address().port}/api/app/v1/health`, { headers });
  try {
    assert.equal((await get({})).status, 200);
    assert.equal(wakes, 0, "Render's own health checks are not wake requests");
    for (let i = 0; i < 20; i++) assert.equal((await get({ [WAKE_HEADER]: "update" })).status, 200);
    assert.equal(wakes, 1);
    clock += WAKE_MIN_GAP_MS;
    await get({ [WAKE_HEADER]: "market" });
    assert.equal(wakes, 2);
  } finally { await new Promise(r => server.close(r)); }
  const m = readFileSync(new URL("../../db/migrations/014_spatium_free_tier.up.sql", import.meta.url), "utf8");
  assert.ok(m.includes(`'${WAKE_HEADER}'`), "the header the database sends");
});
