import type {
  DecimalString,
  NonNegativeDecimalString
} from "./decimal-string.js";

export type Venue = "binance" | "bybit";
export type ProductType = "spot" | "linear_perpetual";
export type SourceQuantityUnit = "base_asset" | "contracts";

export interface VenueInstrumentIdentity {
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly venueInstrumentId: string;
  readonly canonicalInstrumentId: string;
  readonly baseAsset: string;
  readonly quoteAsset: string;
  readonly settlementAsset: string | null;
  readonly sourceQuantityUnit: SourceQuantityUnit;
  /** Base-asset units represented by one contract; required for conversion. */
  readonly contractSizeInBaseAsset: NonNegativeDecimalString | null;
  readonly mappingVersion: string;
}

export type AggressorSideObservation =
  | {
      readonly status: "known";
      readonly side: "buyer" | "seller";
      readonly source: "exchange_reported" | "reconstructed_from_buyer_is_maker";
    }
  | {
      readonly status: "unknown";
      readonly reason: "field_unavailable" | "semantics_unverified";
    };

export interface TradeObservation {
  readonly schemaVersion: 1;
  readonly identity: VenueInstrumentIdentity;
  readonly sourceEventId: string;
  readonly eventTimeMs: number;
  readonly exchangeEventTimeMs: number | null;
  readonly receivedAtMs: number;
  readonly sourceQuantity: NonNegativeDecimalString;
  readonly sourceQuantityUnit: SourceQuantityUnit;
  readonly baseQuantity: NonNegativeDecimalString | null;
  readonly price: NonNegativeDecimalString;
  readonly quoteTurnover: NonNegativeDecimalString | null;
  readonly aggressor: AggressorSideObservation;
  readonly sourceSequence: string | null;
  readonly rawPayloadHash: string | null;
  readonly adapterVersion: string;
}

export type VolumeMeasure =
  | {
      readonly kind: "base_quantity";
      readonly asset: string;
      readonly value: NonNegativeDecimalString;
    }
  | {
      readonly kind: "quote_turnover";
      readonly asset: string;
      readonly value: NonNegativeDecimalString;
    }
  | {
      readonly kind: "trade_count";
      readonly value: NonNegativeDecimalString;
    }
  | {
      readonly kind: "open_interest";
      readonly unit: "contracts" | "base_asset" | "quote_currency";
      readonly value: NonNegativeDecimalString;
    };

export interface PriceObservation {
  readonly identity: VenueInstrumentIdentity;
  readonly price: DecimalString;
  readonly eventTimeMs: number;
  readonly receivedAtMs: number;
}
