declare const decimalStringBrand: unique symbol;
declare const nonNegativeDecimalStringBrand: unique symbol;

export type DecimalString = string & {
  readonly [decimalStringBrand]: "DecimalString";
};
export type NonNegativeDecimalString = DecimalString & {
  readonly [nonNegativeDecimalStringBrand]: "NonNegativeDecimalString";
};

const DECIMAL_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u;

export function asDecimalString(value: string): DecimalString {
  if (!DECIMAL_PATTERN.test(value)) {
    throw new TypeError("Expected a plain decimal string without exponent notation.");
  }
  return value as DecimalString;
}

export function asNonNegativeDecimalString(value: string): NonNegativeDecimalString {
  const decimal = asDecimalString(value);
  if (decimal.startsWith("-")) {
    throw new RangeError("Expected a non-negative decimal value.");
  }
  return decimal as NonNegativeDecimalString;
}

function toCoefficientAndScale(value: NonNegativeDecimalString): {
  coefficient: bigint;
  scale: number;
} {
  const [whole, fraction = ""] = value.split(".");
  return {
    coefficient: BigInt(whole + fraction),
    scale: fraction.length
  };
}

function fromCoefficientAndScale(
  coefficient: bigint,
  scale: number
): NonNegativeDecimalString {
  if (coefficient < 0n) throw new RangeError("Expected a non-negative coefficient.");
  if (!Number.isSafeInteger(scale) || scale < 0) {
    throw new RangeError("Scale must be a non-negative safe integer.");
  }

  let digits = coefficient.toString();
  if (scale === 0) return asNonNegativeDecimalString(digits);

  digits = digits.padStart(scale + 1, "0");
  const splitAt = digits.length - scale;
  const whole = digits.slice(0, splitAt);
  const fraction = digits.slice(splitAt).replace(/0+$/u, "");
  return asNonNegativeDecimalString(
    fraction.length === 0 ? whole : whole + "." + fraction
  );
}

function scaleCoefficient(coefficient: bigint, fromScale: number, toScale: number): bigint {
  if (toScale < fromScale) throw new RangeError("Target scale cannot be smaller.");
  return coefficient * (10n ** BigInt(toScale - fromScale));
}

/** Exact multiplication. Division and averages require an approved rounding policy. */
export function multiplyNonNegativeDecimalStrings(
  left: NonNegativeDecimalString,
  right: NonNegativeDecimalString
): NonNegativeDecimalString {
  const a = toCoefficientAndScale(left);
  const b = toCoefficientAndScale(right);
  return fromCoefficientAndScale(
    a.coefficient * b.coefficient,
    a.scale + b.scale
  );
}

/**
 * Exact non-negative subtraction. A negative result is rejected rather than
 * rounded or silently clamped, which is important for q - nq RPI accounting.
 */
export function subtractNonNegativeDecimalStrings(
  left: NonNegativeDecimalString,
  right: NonNegativeDecimalString
): NonNegativeDecimalString {
  const a = toCoefficientAndScale(left);
  const b = toCoefficientAndScale(right);
  const scale = Math.max(a.scale, b.scale);
  const leftCoefficient = scaleCoefficient(a.coefficient, a.scale, scale);
  const rightCoefficient = scaleCoefficient(b.coefficient, b.scale, scale);

  if (rightCoefficient > leftCoefficient) {
    throw new RangeError("Subtraction would produce a negative result.");
  }

  return fromCoefficientAndScale(leftCoefficient - rightCoefficient, scale);
}

/** Exact non-negative addition. */
export function addNonNegativeDecimalStrings(
  left: NonNegativeDecimalString,
  right: NonNegativeDecimalString
): NonNegativeDecimalString {
  const a = toCoefficientAndScale(left);
  const b = toCoefficientAndScale(right);
  const scale = Math.max(a.scale, b.scale);
  return fromCoefficientAndScale(
    scaleCoefficient(a.coefficient, a.scale, scale) +
      scaleCoefficient(b.coefficient, b.scale, scale),
    scale
  );
}

/** Exact comparison: -1 if left < right, 0 if equal, 1 if left > right. */
export function compareNonNegativeDecimalStrings(
  left: NonNegativeDecimalString,
  right: NonNegativeDecimalString
): -1 | 0 | 1 {
  const a = toCoefficientAndScale(left);
  const b = toCoefficientAndScale(right);
  const scale = Math.max(a.scale, b.scale);
  const l = scaleCoefficient(a.coefficient, a.scale, scale);
  const r = scaleCoefficient(b.coefficient, b.scale, scale);
  return l < r ? -1 : l > r ? 1 : 0;
}

export function isZeroDecimalString(value: NonNegativeDecimalString): boolean {
  return toCoefficientAndScale(value).coefficient === 0n;
}

/** Canonical form: no trailing fractional zeros, no superfluous leading zeros. */
export function canonicalNonNegativeDecimalString(
  value: NonNegativeDecimalString
): NonNegativeDecimalString {
  const parsed = toCoefficientAndScale(value);
  return fromCoefficientAndScale(parsed.coefficient, parsed.scale);
}

export const ZERO_DECIMAL = "0" as NonNegativeDecimalString;

/**
 * Exact floor of numerator/denominator at a fixed number of fractional digits.
 * Used only for non-financial quality ratios (e.g. coverage); it never rounds up.
 */
export function floorRatioDecimalString(
  numerator: bigint,
  denominator: bigint,
  scale: number
): NonNegativeDecimalString {
  if (numerator < 0n || denominator <= 0n) {
    throw new RangeError("Ratio requires a non-negative numerator and positive denominator.");
  }
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > 18) {
    throw new RangeError("Scale must be an integer between 0 and 18.");
  }
  return fromCoefficientAndScale((numerator * 10n ** BigInt(scale)) / denominator, scale);
}
