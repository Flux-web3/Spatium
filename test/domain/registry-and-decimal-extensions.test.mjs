import assert from "node:assert/strict";
import test from "node:test";

import {
  MappingTransitionError,
  addNonNegativeDecimalStrings,
  asNonNegativeDecimalString as d,
  compareNonNegativeDecimalStrings,
  floorRatioDecimalString,
  isIngestionEligible,
  isZeroDecimalString,
  legacyMappingStatus,
  minuteFloor,
  nextMappingState
} from "../../packages/domain/dist/index.js";

test("exact decimal addition and comparison never use binary floating point", () => {
  assert.equal(addNonNegativeDecimalStrings(d("0.1"), d("0.2")), "0.3");
  assert.equal(addNonNegativeDecimalStrings(d("99999999999999999999.999999999"), d("0.000000001")), "100000000000000000000");
  assert.equal(compareNonNegativeDecimalStrings(d("1.10"), d("1.1")), 0);
  assert.equal(compareNonNegativeDecimalStrings(d("0.0000001"), d("0")), 1);
  assert.equal(compareNonNegativeDecimalStrings(d("2"), d("10")), -1);
  assert.equal(isZeroDecimalString(d("0.000")), true);
  assert.equal(floorRatioDecimalString(2n, 3n, 6), "0.666666");
  assert.throws(() => floorRatioDecimalString(1n, 0n, 6), RangeError);
  assert.equal(minuteFloor(1_767_225_659_999), 1_767_225_600_000);
});

test("mapping lifecycle requires every evidence step in order", () => {
  let state = "discovered";
  for (const transition of ["validate_metadata", "verify_quantity_unit", "review_rights", "approve", "activate"]) {
    state = nextMappingState(state, transition);
  }
  assert.equal(state, "active");
  assert.equal(isIngestionEligible(state), true);
  assert.equal(nextMappingState("active", "deactivate"), "approved");
  assert.throws(() => nextMappingState("discovered", "approve"), MappingTransitionError);
  assert.throws(() => nextMappingState("metadata_validated", "activate"), MappingTransitionError);
  assert.throws(() => nextMappingState("suspended", "activate"), MappingTransitionError, "suspension is terminal for a mapping version");
  assert.throws(() => nextMappingState("active", "retire"), MappingTransitionError, "deactivate before retiring");
  assert.equal(nextMappingState("active", "suspend"), "suspended");
  assert.equal(legacyMappingStatus("rights_reviewed"), "pending");
  assert.equal(legacyMappingStatus("active"), "verified");
  assert.equal(legacyMappingStatus("suspended"), "blocked");
  for (const s of ["discovered", "metadata_validated", "quantity_unit_verified", "rights_reviewed", "approved", "suspended", "retired"]) {
    assert.equal(isIngestionEligible(s), false);
  }
});
