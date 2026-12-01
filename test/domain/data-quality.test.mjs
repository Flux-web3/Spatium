import assert from "node:assert/strict";
import test from "node:test";

import { isSignalEligible } from "../../packages/domain/dist/data-quality.js";

const validQuality = {
  status: "valid",
  complete: true,
  fresh: true,
  hasSequenceGap: false,
  instrumentMappingVerified: true,
  reasons: []
};

test("accepts only complete, fresh, sequence-valid, mapped observations", () => {
  assert.equal(isSignalEligible(validQuality), true);
});

test("fails closed for degraded, stale, incomplete or unmapped observations", () => {
  const invalidCases = [
    { ...validQuality, status: "degraded" },
    { ...validQuality, complete: false },
    { ...validQuality, fresh: false },
    { ...validQuality, hasSequenceGap: true },
    { ...validQuality, instrumentMappingVerified: false },
    { ...validQuality, reasons: ["late source event"] }
  ];

  for (const quality of invalidCases) {
    assert.equal(isSignalEligible(quality), false);
  }
});
