import assert from "node:assert/strict";
import test from "node:test";

import {
  isOfflineS05Command,
  runOfflineS05Command,
  runS05ResearchCommand
} from "../../apps/worker/dist/s05-research-cli.js";

test("S05 plan and fixture experiment commands are retired; read-only offline readiness remains", async () => {
  assert.equal(isOfflineS05Command("research:s05:plan", new Map()), false);
  assert.equal(isOfflineS05Command("research:s05:run", new Map([["fixture", "cycles"]])), false);
  assert.equal(isOfflineS05Command("research:s05:readiness", new Map([["offline", "true"]])), true);
  assert.throws(() => runOfflineS05Command("research:s05:plan", new Map(), { print() {} }), /S05 is retired/u);
  assert.throws(() => runOfflineS05Command("research:s05:run", new Map([["fixture", "cycles"]]), { print() {} }), /S05 is retired/u);
  await assert.rejects(
    () => runS05ResearchCommand({}, "research:s05:run", new Map([["fixture", "cycles"]]), { print() {}, required() {}, isoMs() {}, actor: "test" }),
    /S05 is retired/u
  );
});
