import assert from "node:assert/strict";
import test from "node:test";

import { s05ProductionDisabledSummary } from "../../apps/worker/dist/s05-production-disabled.js";

test("the S05 production engine is disabled: it evaluates no series and publishes no signal", () => {
  const result = s05ProductionDisabledSummary();
  assert.equal(result.status, "not_ready");
  assert.equal(result.series, 0);
  assert.equal(result.evaluated, 0);
  assert.equal(result.signals, 0);
  assert.equal(result.newEvents, 0);
  assert.equal(result.publication.status, "skipped");
  assert.match(result.reason, /S05 production engine disabled/u);
});
