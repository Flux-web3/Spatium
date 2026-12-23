// The health endpoint names the running commit: the migrate guard needs it before migration 046.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { COMMIT_HEADER, createProductServer, deployedCommit } from "../../apps/product/dist/server.js";
import { COMMIT_HEADER as GUARD_HEADER, HEALTH_URL, liveProblems, readLive } from "../../scripts/release/migrate-guard.mjs";

const contract = JSON.parse(readFileSync(new URL("../../config/spatium-product-contract.v1.json", import.meta.url), "utf8"));
const commit = "a1".repeat(20);

async function health(commitValue) {
  const server = createProductServer({ service: { contract }, limiter: null, webhookSecret: null, bundle: new Map(), trustProxy: false, log: () => {}, commit: commitValue });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  try { return await readLive(`http://127.0.0.1:${server.address().port}${new URL(HEALTH_URL).pathname}`, { tries: 1 }); }
  finally { await new Promise(r => server.close(r)); }
}

test("the real server reports its commit to the guard; without one the guard refuses it", async () => {
  assert.equal(GUARD_HEADER, COMMIT_HEADER);
  const live = await health(commit);
  assert.deepEqual(live, { status: 200, commit });
  assert.deepEqual(liveProblems(live, "identical", true), []);
  assert.match(liveProblems(await health(null), null, false)[0], /does not report its commit/u);
});

test("only a full commit id from Render is reported", () => {
  assert.equal(deployedCommit({ RENDER_GIT_COMMIT: commit }), commit);
  for (const v of [undefined, "", "main", commit.slice(0, 12), commit + "\r\nx: y"]) assert.equal(deployedCommit({ RENDER_GIT_COMMIT: v }), null);
});
