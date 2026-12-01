declare const decimalStringBrand: unique symbol;
declare const nonNegativeDecimalStringBrand: unique symbol;

export type DecimalString = string & {
  readonly [decimalStringBrand]: "DecimalString";
};

export type NonNegativeDecimalString = DecimalString & {
  readonly [nonNegativeDecimalStringBrand]: "NonNegativeDecimalString";
};

const DECIMAL_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u;

/** Preserve exact decimal input as text; never route through JavaScript Number. */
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
