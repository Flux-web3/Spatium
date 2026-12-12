import assert from "node:assert/strict";
import test from "node:test";

import { retiredS05EngineSummary } from "../../apps/worker/dist/retired-s05-engine.js";

test("retired daily S05 engine cannot evaluate series or publish signals", () => {
  const result = retiredS05EngineSummary();
  assert.equal(result.status, "not_ready");
  assert.equal(result.series, 0);
  assert.equal(result.evaluated, 0);
  assert.equal(result.signals, 0);
  assert.equal(result.newEvents, 0);
  assert.equal(result.publication.status, "skipped");
  assert.match(result.reason, /Retired S05 daily-timeframe forward engine disabled/u);
});
