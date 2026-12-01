import {
  asNonNegativeDecimalString,
  multiplyNonNegativeDecimalStrings,
  type NonNegativeDecimalString
} from "@vie-mavi/domain";
import type { TradeObservation, VenueInstrumentIdentity } from "@vie-mavi/domain";
import { TradePayloadError } from "./trade-payload-error.js";

export type JsonRecord = Record<string, unknown>;

export function asRecord(source: "binance" | "bybit", value: unknown, field = "payload"): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TradePayloadError(source, field, "Expected a JSON object.");
  }
  return value as JsonRecord;
}

export function asString(source: "binance" | "bybit", value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TradePayloadError(source, field, "Expected a non-empty string.");
  }
  return value;
}

export function asSafeInteger(source: "binance" | "bybit", value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new TradePayloadError(source, field, "Expected a non-negative safe integer.");
  }
  return value;
}

export function asNonNegativeDecimal(
  source: "binance" | "bybit",
  value: unknown,
  field: string
): NonNegativeDecimalString {
  try {
    if (typeof value !== "string") throw new TypeError("Expected decimal text.");
    return asNonNegativeDecimalString(value);
  } catch (error) {
    throw new TradePayloadError(
      source,
      field,
      error instanceof Error ? error.message : "Invalid decimal."
    );
  }
}

export function asPositiveDecimal(
  source: "binance" | "bybit",
  value: unknown,
  field: string
): NonNegativeDecimalString {
  const parsed = asNonNegativeDecimal(source, value, field);
  if (/^0(?:\.0*)?$/u.test(parsed)) {
    throw new TradePayloadError(source, field, "Trade price/quantity must be greater than zero.");
  }
  return parsed;
}

export function asOptionalBoolean(
  source: "binance" | "bybit",
  record: JsonRecord,
  key: string
): boolean | null {
  if (record[key] === undefined) return null;
  if (typeof record[key] !== "boolean") {
    throw new TradePayloadError(source, key, "Expected a boolean when the field is present.");
  }
  return record[key];
}

export function normaliseSourceQuantity(
  identity: VenueInstrumentIdentity,
  price: NonNegativeDecimalString,
  sourceQuantity: NonNegativeDecimalString
): {
  baseQuantity: NonNegativeDecimalString | null;
  quoteTurnover: NonNegativeDecimalString | null;
} {
  if (identity.sourceQuantityUnit === "base_asset") {
    if (identity.contractSizeInBaseAsset !== null) {
      throw new TradePayloadError(
        identity.venue,
        "instrumentMapping.contractSizeInBaseAsset",
        "Must be null when quantity is already in base-asset units."
      );
    }
    return {
      baseQuantity: sourceQuantity,
      quoteTurnover: multiplyNonNegativeDecimalStrings(price, sourceQuantity)
    };
  }

  if (identity.contractSizeInBaseAsset === null) {
    return { baseQuantity: null, quoteTurnover: null };
  }
  if (/^0(?:\.0*)?$/u.test(identity.contractSizeInBaseAsset)) {
    throw new TradePayloadError(
      identity.venue,
      "instrumentMapping.contractSizeInBaseAsset",
      "Contract size must be greater than zero."
    );
  }

  const baseQuantity = multiplyNonNegativeDecimalStrings(
    sourceQuantity,
    identity.contractSizeInBaseAsset
  );
  return {
    baseQuantity,
    quoteTurnover: multiplyNonNegativeDecimalStrings(price, baseQuantity)
  };
}

export function assertIdentity(
  source: "binance" | "bybit",
  identity: VenueInstrumentIdentity,
  expectedVenueInstrumentId: string
): void {
  if (identity.venue !== source) {
    throw new TradePayloadError(
      source,
      "instrumentMapping.venue",
      "Expected " + source + ", received " + identity.venue + "."
    );
  }
  if (identity.venueInstrumentId !== expectedVenueInstrumentId) {
    throw new TradePayloadError(source, "instrumentMapping.venueInstrumentId", "Instrument mapping mismatch.");
  }
  if (identity.mappingVersion.trim().length === 0) {
    throw new TradePayloadError(source, "instrumentMapping.mappingVersion", "Mapping version is required.");
  }
}

export function buildObservation(input: {
  identity: VenueInstrumentIdentity;
  sourceEventId: string;
  eventTimeMs: number;
  exchangeEventTimeMs: number | null;
  receivedAtMs: number;
  sourceQuantity: NonNegativeDecimalString;
  price: NonNegativeDecimalString;
  aggressor: TradeObservation["aggressor"];
  rpiClassification: TradeObservation["rpiClassification"];
  isBlockTrade: boolean | null;
  sourceSequence: string | null;
  adapterVersion: string;
}): TradeObservation {
  if (!Number.isSafeInteger(input.receivedAtMs) || input.receivedAtMs < 0) {
    throw new TradePayloadError(input.identity.venue, "receivedAtMs", "Expected a non-negative safe integer.");
  }
  const normalised = normaliseSourceQuantity(input.identity, input.price, input.sourceQuantity);
  return {
    schemaVersion: 1,
    identity: input.identity,
    sourceEventId: input.sourceEventId,
    eventTimeMs: input.eventTimeMs,
    exchangeEventTimeMs: input.exchangeEventTimeMs,
    receivedAtMs: input.receivedAtMs,
    sourceQuantity: input.sourceQuantity,
    sourceQuantityUnit: input.identity.sourceQuantityUnit,
    baseQuantity: normalised.baseQuantity,
    price: input.price,
    quoteTurnover: normalised.quoteTurnover,
    aggressor: input.aggressor,
    rpiClassification: input.rpiClassification,
    isBlockTrade: input.isBlockTrade,
    sourceSequence: input.sourceSequence,
    rawPayloadHash: null,
    adapterVersion: input.adapterVersion
  };
}
