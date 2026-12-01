import { asDecimalString, type DecimalString } from "./decimal-string.js";

/**
 * Exact signed decimal arithmetic on canonical decimal strings (BigInt
 * coefficient + scale). Addition, subtraction and multiplication are exact.
 * Division is the only lossy operation and always requires an explicit
 * result scale and rounding mode (DIVISION_POLICY documents the defaults
 * used for returns and ratios).
 */

interface Parsed {
  readonly coefficient: bigint;
  readonly scale: number;
}

function parse(value: string): Parsed {
  const decimal = asDecimalString(value);
  const negative = decimal.startsWith("-");
  const body = negative ? decimal.slice(1) : decimal;
  const [whole = "0", fraction = ""] = body.split(".");
  const coefficient = BigInt(whole + fraction);
  return { coefficient: negative ? -coefficient : coefficient, scale: fraction.length };
}

function format(coefficient: bigint, scale: number): DecimalString {
  const negative = coefficient < 0n;
  let digits = (negative ? -coefficient : coefficient).toString();
  if (scale > 0) {
    digits = digits.padStart(scale + 1, "0");
    const whole = digits.slice(0, digits.length - scale);
    const fraction = digits.slice(digits.length - scale).replace(/0+$/u, "");
    digits = fraction.length === 0 ? whole : whole + "." + fraction;
  }
  if (digits === "0") return "0" as DecimalString;
  return asDecimalString((negative ? "-" : "") + digits);
}

function align(a: Parsed, b: Parsed): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [
    a.coefficient * 10n ** BigInt(scale - a.scale),
    b.coefficient * 10n ** BigInt(scale - b.scale),
    scale
  ];
}

export function dec(value: string | bigint | number): DecimalString {
  if (typeof value === "bigint") return format(value, 0);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new RangeError("Only safe integers may be converted from number.");
    return format(BigInt(value), 0);
  }
  const parsed = parse(value);
  return format(parsed.coefficient, parsed.scale);
}

export function decAdd(a: string, b: string): DecimalString {
  const [x, y, scale] = align(parse(a), parse(b));
  return format(x + y, scale);
}

export function decSub(a: string, b: string): DecimalString {
  const [x, y, scale] = align(parse(a), parse(b));
  return format(x - y, scale);
}

export function decMul(a: string, b: string): DecimalString {
  const x = parse(a);
  const y = parse(b);
  return format(x.coefficient * y.coefficient, x.scale + y.scale);
}

export function decNeg(a: string): DecimalString {
  const x = parse(a);
  return format(-x.coefficient, x.scale);
}

export function decCmp(a: string, b: string): -1 | 0 | 1 {
  const [x, y] = align(parse(a), parse(b));
  return x < y ? -1 : x > y ? 1 : 0;
}

export function decSign(a: string): -1 | 0 | 1 {
  return decCmp(a, "0");
}

export function decIsZero(a: string): boolean {
  return parse(a).coefficient === 0n;
}

export function decMin(a: string, b: string): DecimalString {
  return decCmp(a, b) <= 0 ? dec(a) : dec(b);
}

export function decMax(a: string, b: string): DecimalString {
  return decCmp(a, b) >= 0 ? dec(a) : dec(b);
}

export function decAbs(a: string): DecimalString {
  return decSign(a) < 0 ? decNeg(a) : dec(a);
}

export function decSum(values: readonly string[]): DecimalString {
  return values.reduce<DecimalString>((acc, value) => decAdd(acc, value), "0" as DecimalString);
}

export type RoundingMode = "half_even" | "floor" | "ceil" | "truncate";

/** Divide with an explicit scale and rounding mode. Throws on division by zero. */
export function decDiv(a: string, b: string, scale: number, rounding: RoundingMode): DecimalString {
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > 40) throw new RangeError("Division scale must be 0..40.");
  const x = parse(a);
  const y = parse(b);
  if (y.coefficient === 0n) throw new RangeError("Division by zero.");
  // result = (x.c / 10^x.s) / (y.c / 10^y.s), scaled by 10^scale
  let numerator = x.coefficient * 10n ** BigInt(scale + y.scale);
  let denominator = y.coefficient * 10n ** BigInt(x.scale);
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  let quotient = numerator / denominator; // truncates toward zero
  const remainder = numerator - quotient * denominator;
  if (remainder !== 0n) {
    const negative = numerator < 0n;
    switch (rounding) {
      case "truncate":
        break;
      case "floor":
        if (negative) quotient -= 1n;
        break;
      case "ceil":
        if (!negative) quotient += 1n;
        break;
      case "half_even": {
        const twice = (remainder < 0n ? -remainder : remainder) * 2n;
        if (twice > denominator || (twice === denominator && quotient % 2n !== 0n)) {
          quotient += negative ? -1n : 1n;
        }
        break;
      }
    }
  }
  return format(quotient, scale);
}

/** Round a value to `scale` fractional digits. */
export function decRound(a: string, scale: number, rounding: RoundingMode): DecimalString {
  return decDiv(a, "1", scale, rounding);
}

/**
 * Division policy v1 (engineering default, versioned; pending owner approval):
 * returns, ratios and averages are computed to 12 fractional digits with
 * round-half-even. Money-like sums (P&L, fees) stay exact.
 */
export const DIVISION_POLICY = {
  version: "vie-division-v1",
  scale: 12,
  rounding: "half_even" as RoundingMode
} as const;

export function decRatio(a: string, b: string): DecimalString {
  return decDiv(a, b, DIVISION_POLICY.scale, DIVISION_POLICY.rounding);
}

/** Basis points as a decimal fraction (exact): 12.5 bps -> 0.00125. */
export function bpsToFraction(bps: string): DecimalString {
  return decDiv(bps, "10000", 40, "truncate");
}
