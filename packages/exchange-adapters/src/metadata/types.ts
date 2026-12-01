import type {
  NonNegativeDecimalString,
  ProductType,
  SourceQuantityUnit,
  Venue,
  VenueInstrumentIdentity
} from "@vie-mavi/domain";

export type QuantityUnitAssessment =
  | "documented_base_asset"
  | "cross_check_required";

export interface InstrumentMetadataCandidate {
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly venueInstrumentId: string;
  readonly canonicalInstrumentId: string;
  readonly baseAsset: string;
  readonly quoteAsset: string;
  readonly settlementAsset: string | null;
  readonly exchangeStatus: string;
  readonly isTrading: boolean;
  readonly contractType: string | null;
  readonly priceTickSize: NonNegativeDecimalString;
  readonly quantityStep: NonNegativeDecimalString;
  readonly minSourceQuantity: NonNegativeDecimalString;
  readonly maxSourceQuantity: NonNegativeDecimalString | null;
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
