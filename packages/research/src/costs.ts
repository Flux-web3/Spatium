import {
  bpsToFraction,
  dec,
  decAdd,
  decCmp,
  decMul,
  decSub,
  type ProductType
} from "@vie-mavi/domain";

/**
 * Transaction-cost model. There is no implicit zero: a run either supplies a
 * complete cost model (labelled by its source) or has `null`, in which case
 * net results are not computed and are reported as unavailable.
 */
export interface CostModel {
  readonly version: string;
  readonly source: "assumption" | "venue_fee_schedule";
  readonly label: string;
  /** Taker fee per side, in basis points of executed notional. */
  readonly feeBpsPerSide: string;
  /** Half the quoted spread, in basis points of the reference price. */
  readonly halfSpreadBps: string;
  /** Additional adverse slippage per side, in basis points. */
  readonly slippageBpsPerSide: string;
}

export function validateCostModel(model: CostModel): CostModel {
  for (const field of ["feeBpsPerSide", "halfSpreadBps", "slippageBpsPerSide"] as const) {
    if (decCmp(model[field], "0") < 0) throw new RangeError(field + " cannot be negative.");
  }
  if (model.version.trim() === "" || model.label.trim() === "") throw new RangeError("Cost model needs a version and label.");
  return model;
}

/**
 * Fill model next-open-v1 (conservative, candle-only, APPROXIMATE):
 * a decision made at a completed candle's close becomes observable at
 * close + latencyMs and is filled at the NEXT candle's open price adjusted by
 * half-spread and slippage against the trader. Never at the decision candle's
 * own close. Stops: if a candle's low touches the stop, the fill reference is
 * min(open, stop) — a gap through the stop fills at the worse open. When a
 * stop and another event could occur in the same candle, the stop is assumed
 * to have been hit (conservative). Intrabar timing is unknown.
 */
export interface FillModel {
  readonly version: "next-open-v1";
  readonly latencyMs: number;
  /**
   * Robustness stress only (absent = 0 = the frozen protocol's fill): the
   * entry fills at the open of the (1 + entryDelayCandles)-th candle after the
   * decision instead of the next one. Part of the manifest hash when set.
   */
  readonly entryDelayCandles?: number;
}

export const DEFAULT_FILL_MODEL: FillModel = { version: "next-open-v1", latencyMs: 60_000 };

export interface FillResult {
  readonly referencePrice: string;
  readonly fillPrice: string;
  readonly fee: string | null;
  readonly spreadCost: string | null;
  readonly slippageCost: string | null;
}

/** Price and cost of one simulated fill; side "buy" pays up, "sell" receives less. */
export function simulateFill(referencePrice: string, quantity: string, side: "buy" | "sell", costs: CostModel | null): FillResult {
  if (costs === null) {
    return { referencePrice: dec(referencePrice), fillPrice: dec(referencePrice), fee: null, spreadCost: null, slippageCost: null };
  }
  const spread = bpsToFraction(costs.halfSpreadBps);
  const slippage = bpsToFraction(costs.slippageBpsPerSide);
  const adverse = decAdd(spread, slippage);
  const fillPrice = side === "buy"
    ? decMul(referencePrice, decAdd("1", adverse))
    : decMul(referencePrice, decSub("1", adverse));
  return {
    referencePrice: dec(referencePrice),
    fillPrice,
    fee: decMul(decMul(fillPrice, quantity), bpsToFraction(costs.feeBpsPerSide)),
    spreadCost: decMul(decMul(referencePrice, quantity), spread),
    slippageCost: decMul(decMul(referencePrice, quantity), slippage)
  };
}

export interface FundingRate {
  readonly fundingTimeMs: number;
  /** Positive: longs pay shorts. Exact decimal fraction of notional. */
  readonly rate: string;
  /** Exchange mark price at settlement, when supplied by the provider. */
  readonly markPrice?: string | null;
}

/**
 * Funding input. Spot is always "not_applicable". A perpetual without a
 * rights-cleared funding history is "unavailable": funding is then NOT
 * applied (never invented as zero) and results are flagged.
 */
export interface FundingEvidence {
  readonly seriesId: string;
  readonly entitlementId: string;
  readonly metadataEntitlementId: string | null;
  readonly intervalMinutes: number;
  readonly metadataSnapshotId: string | null;
  readonly metadataFetchedAtMs: number | null;
  readonly metadataSourceEndpoint: string | null;
  readonly metadataPayloadSha256: string | null;
  readonly rateCount: number;
  readonly markPriceCount: number;
  readonly rateSha256: string;
  readonly pageSha256s: readonly string[];
  readonly sourceRefs: readonly string[];
}

export type FundingSource =
  | { readonly status: "not_applicable" }
  | { readonly status: "unavailable"; readonly reason: string }
  | {
      readonly status: "available";
      readonly coverageStartMs: number;
      readonly coverageEndMs: number;
      readonly rates: readonly FundingRate[];
      readonly evidence: FundingEvidence;
    };

export function fundingSourceFor(productType: ProductType, source: FundingSource): FundingSource {
  if (productType === "spot") {
    if (source.status === "available") throw new RangeError("Funding cannot be applied to a Spot series.");
    return { status: "not_applicable" };
  }
  if (source.status === "not_applicable") return { status: "unavailable", reason: "no_funding_source_supplied" };
  return source;
}

/**
 * Leverage policy (signal-performance specification): linear perpetuals
 * declare 10x by default; 25x is disabled. Leverage never multiplies P&L at
 * fixed notional. Venue margin tiers/liquidation semantics are not
 * available in this build, so the liquidation check is reported as not
 * evaluated and the result is labelled approximate.
 */
export interface LeverageAssignment {
  readonly declaredLeverage: "10";
  readonly initialMargin: string;
  readonly liquidationCheck: "not_evaluated_venue_margin_tiers_unavailable";
}
