import type {
  NonNegativeDecimalString,
  ProductType,
  SourceQuantityUnit,
  Venue,
  VenueInstrumentIdentity
} from "@vie-mavi/domain";

export type QuantityUnitAssessment = "documented_base_asset" | "cross_check_required";

export interface InstrumentMetadataCandidate {
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly venueInstrumentId: string;
  readonly canonicalInstrumentId: string;
  readonly baseAsset: string;
  readonly quoteAsset: string;
  readonly settlementAsset: string | null;
  readonly exchangeStatus: string;
  /** Bybit launch timestamp in milliseconds when returned by instrument-info. */
  readonly launchTimeMs?: number | null;
  /** Current Bybit funding interval in minutes; historical interval changes must still be checked. */
  readonly fundingIntervalMinutes?: number | null;
  readonly isTrading: boolean;
  readonly contractType: string | null;
  readonly priceTickSize: NonNegativeDecimalString;
  /** Null when the venue exposes precision instead of a discrete quantity step. */
  readonly quantityStep: NonNegativeDecimalString | null;
  /** Null when the exchange has deprecated or does not publish a quantity minimum. */
  readonly minSourceQuantity: NonNegativeDecimalString | null;
  readonly maxSourceQuantity: NonNegativeDecimalString | null;
  readonly maxMarketSourceQuantity: NonNegativeDecimalString | null;
  readonly minQuoteOrderAmount: NonNegativeDecimalString | null;
  readonly basePrecision: NonNegativeDecimalString | null;
  readonly quotePrecision: NonNegativeDecimalString | null;
  readonly quantityUnitAssessment: QuantityUnitAssessment;
  readonly quantityUnitEvidence: string;
}

export interface QuantityUnitApproval {
  readonly sourceQuantityUnit: SourceQuantityUnit;
  readonly contractSizeInBaseAsset: NonNegativeDecimalString | null;
  readonly evidenceKind: "official_documentation" | "trade_kline_reconciliation";
  readonly evidenceUri: string;
  readonly reviewedAtMs: number;
  readonly mappingVersion: string;
}

export interface ApprovedInstrumentMapping {
  readonly candidate: InstrumentMetadataCandidate;
  readonly identity: VenueInstrumentIdentity;
  readonly approval: QuantityUnitApproval;
}
