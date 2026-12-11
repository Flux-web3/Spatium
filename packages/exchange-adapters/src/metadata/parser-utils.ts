import {
  asNonNegativeDecimalString,
  type NonNegativeDecimalString,
  type Venue
} from "@vie-mavi/domain";
import { InstrumentMetadataError } from "./instrument-metadata-error.js";
import type { InstrumentMetadataCandidate } from "./types.js";

export type MetadataRecord = Record<string, unknown>;

export function metadataRecord(venue: Venue, value: unknown, field: string): MetadataRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InstrumentMetadataError(venue, field, "Expected a JSON object.");
  }
  return value as MetadataRecord;
}

export function metadataArray(venue: Venue, value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new InstrumentMetadataError(venue, field, "Expected a JSON array.");
  return value;
}

export function metadataString(venue: Venue, value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InstrumentMetadataError(venue, field, "Expected a non-empty string.");
  }
  return value;
}

export function metadataDecimal(
  venue: Venue,
  value: unknown,
  field: string,
  allowZero: boolean
): NonNegativeDecimalString {
  let result: NonNegativeDecimalString;
  try {
    if (typeof value !== "string") throw new TypeError("Expected decimal text.");
    result = asNonNegativeDecimalString(value);
  } catch (error) {
    throw new InstrumentMetadataError(venue, field, error instanceof Error ? error.message : "Invalid decimal value.");
  }
  if (!allowZero && /^0(?:\.0*)?$/u.test(result)) {
    throw new InstrumentMetadataError(venue, field, "Value must be greater than zero.");
  }
  return result;
}

export function metadataOptionalDecimal(
  venue: Venue,
  record: MetadataRecord,
  key: string,
  field: string
): NonNegativeDecimalString | null {
  if (record[key] === undefined || record[key] === null || record[key] === "") return null;
  return metadataDecimal(venue, record[key], field, true);
}

export function metadataOptionalSafeInteger(venue: Venue, record: MetadataRecord, key: string, field: string): number | null {
  const value = record[key];
  if (value === undefined || value === null || value === "") return null;
  const parsed = typeof value === "number" ? value :
    typeof value === "string" && /^\\d+$/u.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new InstrumentMetadataError(venue, field, "Expected a non-negative safe integer.");
  }
  return parsed;
}

export function findExactlyOne(
  venue: Venue,
  records: readonly MetadataRecord[],
  predicate: (record: MetadataRecord) => boolean,
  field: string
): MetadataRecord {
  const matches = records.filter(predicate);
  if (matches.length !== 1) {
    throw new InstrumentMetadataError(venue, field, "Expected exactly one matching record; found " + matches.length + ".");
  }
  return matches[0] as MetadataRecord;
}

export function requestedSymbolMatches(venue: Venue, actual: string, requested: string): void {
  if (actual !== requested) {
    throw new InstrumentMetadataError(venue, "symbol", "Expected " + requested + "; received " + actual + ".");
  }
}

export function validateAssets(venue: Venue, baseAsset: string, quoteAsset: string): void {
  if (
    baseAsset !== baseAsset.toUpperCase() ||
    quoteAsset !== quoteAsset.toUpperCase() ||
    baseAsset === quoteAsset
  ) {
    throw new InstrumentMetadataError(venue, "baseAsset/quoteAsset", "Expected distinct uppercase asset identifiers.");
  }
}

export function toCandidate(input: {
  venue: InstrumentMetadataCandidate["venue"];
  productType: InstrumentMetadataCandidate["productType"];
  venueInstrumentId: string;
  baseAsset: string;
  quoteAsset: string;
  settlementAsset: string | null;
  exchangeStatus: string;
  isTrading: boolean;
  contractType: string | null;
  priceTickSize: NonNegativeDecimalString;
  quantityStep: NonNegativeDecimalString | null;
  minSourceQuantity: NonNegativeDecimalString | null;
  maxSourceQuantity: NonNegativeDecimalString | null;
  maxMarketSourceQuantity?: NonNegativeDecimalString | null;
  minQuoteOrderAmount?: NonNegativeDecimalString | null;
  basePrecision?: NonNegativeDecimalString | null;
  quotePrecision?: NonNegativeDecimalString | null;
  launchTimeMs?: number | null;
  fundingIntervalMinutes?: number | null;
  quantityUnitAssessment: InstrumentMetadataCandidate["quantityUnitAssessment"];
  quantityUnitEvidence: string;
}): InstrumentMetadataCandidate {
  validateAssets(input.venue, input.baseAsset, input.quoteAsset);
  if (input.settlementAsset !== null && input.settlementAsset !== input.settlementAsset.toUpperCase()) {
    throw new InstrumentMetadataError(input.venue, "settlementAsset", "Expected an uppercase settlement asset.");
  }

  return {
    ...input,
    maxMarketSourceQuantity: input.maxMarketSourceQuantity ?? null,
    minQuoteOrderAmount: input.minQuoteOrderAmount ?? null,
    basePrecision: input.basePrecision ?? null,
    quotePrecision: input.quotePrecision ?? null,
    ...(input.launchTimeMs === undefined ? {} : { launchTimeMs: input.launchTimeMs }),
    ...(input.fundingIntervalMinutes === undefined ? {} : { fundingIntervalMinutes: input.fundingIntervalMinutes }),
    canonicalInstrumentId: input.baseAsset + "/" + input.quoteAsset
  };
}
