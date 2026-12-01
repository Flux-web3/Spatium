import assert from "node:assert/strict";
import test from "node:test";

import {
  asDecimalString,
  asNonNegativeDecimalString,
  multiplyNonNegativeDecimalStrings,
  subtractNonNegativeDecimalStrings
} from "../../packages/domain/dist/decimal-string.js";

test("accepts plain decimal strings without floating-point conversion", () => {
  assert.equal(asDecimalString("0"), "0");
  assert.equal(
    asDecimalString("12345678901234567890.123456789012345678"),
    "12345678901234567890.123456789012345678"
  );
  assert.equal(asDecimalString("-0.125"), "-0.125");
});

test("rejects exponent notation and non-decimal values", () => {
  for (const value of ["", "1e6", "NaN", "Infinity", "+1", "01.2", ".", "--1"]) {
    assert.throws(() => asDecimalString(value), TypeError, value);
  }
});

test("non-negative decimal values reject negative inputs", () => {
  assert.equal(asNonNegativeDecimalString("0.0001"), "0.0001");
  assert.throws(() => asNonNegativeDecimalString("-0.0001"), RangeError);
});

test("multiplies decimal strings exactly without Number conversion", () => {
  assert.equal(
    multiplyNonNegativeDecimalStrings(
      asNonNegativeDecimalString("16578.50"),
      asNonNegativeDecimalString("0.001")
    ),
    "16.5785"
  );
  assert.equal(
    multiplyNonNegativeDecimalStrings(
      asNonNegativeDecimalString("12345678901234567890.123"),
      asNonNegativeDecimalString("0.000000000000000001")
    ),
    "12.345678901234567890123"
  );
});

test("subtracts exact decimals at differing scales", () => {
  assert.equal(
    subtractNonNegativeDecimalStrings(
      asNonNegativeDecimalString("0.012"),
      asNonNegativeDecimalString("0.009")
    ),
    "0.003"
  );
  assert.equal(
    subtractNonNegativeDecimalStrings(
      asNonNegativeDecimalString("1.2300"),
      asNonNegativeDecimalString("1.2")
    ),
    "0.03"
  );
  assert.equal(
    subtractNonNegativeDecimalStrings(
      asNonNegativeDecimalString("0.000000001"),
      asNonNegativeDecimalString("0.0000000009")
    ),
    "0.0000000001"
  );
  assert.throws(
    () => subtractNonNegativeDecimalStrings(
      asNonNegativeDecimalString("1"),
      asNonNegativeDecimalString("1.0001")
    ),
    RangeError
  );
});
