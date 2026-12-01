import {
  asNonNegativeDecimalString,
  type VenueInstrumentIdentity
} from "@vie-mavi/domain";
import { InstrumentMetadataError } from "./instrument-metadata-error.js";
import type {
  InstrumentMetadataCandidate,
  QuantityUnitApproval
} from "./types.js";

/**
 * Metadata discovery creates a candidate, never an approved mapping.
 * Source quantity semantics must be backed by explicit evidence before the
 * adapter may turn the candidate into a TradeObservation identity.
 */
export function approveInstrumentMapping(
  candidate: InstrumentMetadataCandidate,
  approval: QuantityUnitApproval
): VenueInstrumentIdentity {
  if (!candidate.isTrading) {
    throw new InstrumentMetadataError(
      candidate.venue,
      "status",
      "Cannot approve a non-trading instrument."
    );
  }

  if (
    !Number.isSafeInteger(approval.reviewedAtMs) ||
    approval.reviewedAtMs <= 0
  ) {
    throw new InstrumentMetadataError(
      candidate.venue,
      "approval.reviewedAtMs",
      "A positive safe-integer review timestamp is required."
    );
  }

  if (approval.evidenceUri.trim().length === 0) {
    throw new InstrumentMetadataError(
      candidate.venue,
      "approval.evidenceUri",
      "Evidence URI is required."
    );
  }

  if (approval.mappingVersion.trim().length === 0) {
    throw new InstrumentMetadataError(
      candidate.venue,
      "approval.mappingVersion",
      "Mapping version is required."
    );
  }

  if (
    candidate.quantityUnitAssessment === "documented_base_asset" &&
    (
      approval.sourceQuantityUnit !== "base_asset" ||
      approval.evidenceKind !== "official_documentation"
    )
  ) {
    throw new InstrumentMetadataError(
      candidate.venue,
      "approval.sourceQuantityUnit",
      "This candidate is documented in base-asset quantity; conflicting overrides are rejected."
    );
  }

  if (
    candidate.quantityUnitAssessment === "cross_check_required" &&
    approval.evidenceKind !== "trade_kline_reconciliation"
  ) {
    throw new InstrumentMetadataError(
      candidate.venue,
      "approval.evidenceKind",
      "This source requires trade-to-kline reconciliation evidence before mapping approval."
    );
  }

  let contractSize = approval.contractSizeInBaseAsset;
  if (approval.sourceQuantityUnit === "base_asset") {
    if (contractSize !== null) {
      throw new InstrumentMetadataError(
        candidate.venue,
        "approval.contractSizeInBaseAsset",
        "Must be null when source quantity is already in base-asset units."
      );
    }
  } else {
    if (contractSize === null) {
      throw new InstrumentMetadataError(
        candidate.venue,
        "approval.contractSizeInBaseAsset",
        "A verified positive contract size is required for contract-count quantities."
      );
    }

    try {
      contractSize = asNonNegativeDecimalString(contractSize);
    } catch (error) {
      throw new InstrumentMetadataError(
        candidate.venue,
        "approval.contractSizeInBaseAsset",
        error instanceof Error ? error.message : "Invalid contract size."
      );
    }

    if (/^0(?:\.0*)?$/u.test(contractSize)) {
      throw new InstrumentMetadataError(
        candidate.venue,
        "approval.contractSizeInBaseAsset",
        "Contract size must be greater than zero."
      );
    }
  }

  return {
    venue: candidate.venue,
    productType: candidate.productType,
    venueInstrumentId: candidate.venueInstrumentId,
    canonicalInstrumentId: candidate.canonicalInstrumentId,
    baseAsset: candidate.baseAsset,
    quoteAsset: candidate.quoteAsset,
    settlementAsset: candidate.settlementAsset,
    sourceQuantityUnit: approval.sourceQuantityUnit,
    contractSizeInBaseAsset: contractSize,
    mappingVersion: approval.mappingVersion
  };
}
