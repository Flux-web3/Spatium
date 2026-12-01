import assert from "node:assert/strict";
import test from "node:test";

import {
  VIE_BASELINE_LOOKBACK_CALENDAR_DAYS,
  validateBaselinePolicy
} from "../../packages/domain/dist/baseline-contract.js";

test("preserves the seven-calendar-day primary baseline requirement", () => {
  assert.equal(VIE_BASELINE_LOOKBACK_CALENDAR_DAYS, 7);
});

test("requires an explicit positive minimum sample and alignment policy", () => {
  assert.doesNotThrow(() => validateBaselinePolicy({
    lookbackCalendarDays: 7,
    minimumEligibleSamples: 24,
    alignmentPolicyVersion: "research-v0",
    partialCurrentWindowPolicy: "exclude"
  }));

  assert.throws(() => validateBaselinePolicy({
    lookbackCalendarDays: 7,
    minimumEligibleSamples: 0,
    alignmentPolicyVersion: "research-v0",
    partialCurrentWindowPolicy: "exclude"
  }), RangeError);

  assert.throws(() => validateBaselinePolicy({
    lookbackCalendarDays: 7,
    minimumEligibleSamples: 24,
    alignmentPolicyVersion: " ",
    partialCurrentWindowPolicy: "exclude"
  }), TypeError);
});
