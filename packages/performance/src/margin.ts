import { decCmp, decDiv, decMul, decSub, type ProductType, type Venue } from "@vie-mavi/domain";
import type { BenchmarkPolicy } from "./policy.js";

/**
 * Venue/instrument margin tiers (typed, versioned). A table is used ONLY when
 * it comes from an authoritative source whose semantics are documented; this
 * build has no such source integrated:
 * - Binance USDⓈ-M leverage brackets are a signed USER_DATA endpoint (needs an
 *   API key) and are excluded by VIE's no-credentials rule;
 * - Bybit's public risk-limit endpoint is not integrated or rights-cleared.
 * Without a table, a perpetual position is "liquidation_check_unavailable"
 * and ineligible for the constrained portfolio. No generic liquidation
 * formula is applied to an exchange whose tier data is missing.
 */
export const MARGIN_MODEL_VERSION = "vie-margin-v1";

export interface MarginTier {
  /** Inclusive lower notional bound of the bracket. */
  readonly notionalFloor: string;
  /** Exclusive upper bound; null = unbounded. */
  readonly notionalCap: string | null;
  readonly maxLeverage: string;
  readonly maintenanceMarginRate: string;
  /** Maintenance amount deducted at this bracket (venue "cum" amount). */
  readonly maintenanceAmount: string;
}

export interface MarginTierTable {
  readonly version: string;
  readonly venue: Venue;
  readonly productType: "linear_perpetual";
  readonly symbol: string;
  readonly settlementAsset: string;
  /** Source and evidence class. Test fixtures are labelled and never official. */
  readonly sourceKind: "exchange_public_rest" | "test_fixture";
  readonly source: string;
  readonly effectiveFromMs: number;
  readonly fetchedAtMs: number;
  /**
   * The liquidation model the source documents for these tiers. Only
   * isolated-margin linear long positions with the maintenance-amount formula
   * are implemented: liq = (Q·E − M − A) / (Q·(1 − mmr)), fees excluded.
   */
  readonly liquidationModel: "isolated_linear_long_v1";
  /** Price basis assumed for the check (mark/index prices are not available from candles). */
  readonly priceBasis: "candle_close_as_mark_approximation";
  readonly tiers: readonly MarginTier[];
}

export type MarginAssessment =
  | { readonly status: "not_applicable_spot" }
  | { readonly status: "liquidation_check_unavailable"; readonly reason: string }
  | { readonly status: "leverage_exceeds_tier"; readonly maxLeverage: string }
  | { readonly status: "liquidation_before_stop"; readonly liquidationPrice: string; readonly stopPrice: string }
  | {
    readonly status: "ok";
    readonly leverage: string;
    readonly initialMargin: string;
    readonly maintenanceMargin: string;
    readonly liquidationPrice: string;
    readonly tierIndex: number;
    readonly tableVersion: string;
    readonly tableSourceKind: MarginTierTable["sourceKind"];
  };

/** Leverage for a product under the policy. Spot never has perpetual leverage. */
export function assignLeverage(productType: ProductType, policy: BenchmarkPolicy): string | null {
  if (productType === "spot") return null;
  const lev = policy.leverage.linearPerpetual;
  if (lev === "25" || policy.leverage.highProbability25x !== "disabled") {
    throw new RangeError("25x is disabled: no approved, calibrated high-probability policy.");
  }
  return lev;
}

/** Initial margin at fixed notional. Leverage changes margin, never price P&L. */
export function initialMarginFor(notional: string, leverage: string): string {
  return decDiv(notional, leverage, 40, "ceil");
}

export function findMarginTable(tables: readonly MarginTierTable[], venue: Venue, symbol: string, atMs: number): MarginTierTable | null {
  const candidates = tables.filter(t => t.venue === venue && t.symbol === symbol && t.effectiveFromMs <= atMs)
    .sort((a, b) => b.effectiveFromMs - a.effectiveFromMs || a.version.localeCompare(b.version));
  return candidates[0] ?? null;
}

export function assessMargin(input: {
  readonly productType: ProductType;
  readonly table: MarginTierTable | null;
  readonly leverage: string | null;
  readonly entryPrice: string;
  readonly quantity: string;
  readonly stopPrice: string;
}): MarginAssessment {
  if (input.productType === "spot") return { status: "not_applicable_spot" };
  if (input.leverage === null) return { status: "liquidation_check_unavailable", reason: "no_leverage_assigned" };
  if (input.table === null) return { status: "liquidation_check_unavailable", reason: "venue_margin_tiers_unavailable" };
  const notional = decMul(input.entryPrice, input.quantity);
  const tierIndex = input.table.tiers.findIndex(t => decCmp(notional, t.notionalFloor) >= 0 && (t.notionalCap === null || decCmp(notional, t.notionalCap) < 0));
  if (tierIndex < 0) return { status: "liquidation_check_unavailable", reason: "notional_outside_published_tiers" };
  const tier = input.table.tiers[tierIndex]!;
  if (decCmp(input.leverage, tier.maxLeverage) > 0) return { status: "leverage_exceeds_tier", maxLeverage: tier.maxLeverage };
  const initialMargin = initialMarginFor(notional, input.leverage);
  const maintenanceMargin = decSub(decMul(notional, tier.maintenanceMarginRate), tier.maintenanceAmount);
  const numerator = decSub(decSub(notional, initialMargin), tier.maintenanceAmount);
  const denominator = decMul(input.quantity, decSub("1", tier.maintenanceMarginRate));
  if (decCmp(denominator, "0") <= 0) return { status: "liquidation_check_unavailable", reason: "invalid_tier_rate" };
  const liquidationPrice = decDiv(numerator, denominator, 12, "ceil");
  if (decCmp(liquidationPrice, input.stopPrice) >= 0) {
    return { status: "liquidation_before_stop", liquidationPrice, stopPrice: input.stopPrice };
  }
  return {
    status: "ok", leverage: input.leverage, initialMargin, maintenanceMargin, liquidationPrice, tierIndex,
    tableVersion: input.table.version, tableSourceKind: input.table.sourceKind
  };
}

/** Evidence about how a venue's tier data must be interpreted. Every field must be established from authoritative documentation. */
export interface MarginSemanticsEvidence {
  readonly liquidationFormulaVerified: boolean;
  readonly positionMode: "one_way_isolated" | "unknown";
  readonly bracketBasis: "position_notional" | "unknown";
  readonly effectiveFromMs: number | null;
  readonly documentReference: string | null;
  readonly rightsCleared: boolean;
}

export interface VenueRiskTierInput {
  readonly riskLimitValue: string;
  readonly maintenanceMarginRate: string;
  readonly maxLeverage: string;
  /** null = unknown (never treated as zero). */
  readonly maintenanceMarginDeduction: string | null;
}

/**
 * Convert venue risk tiers into a margin table ONLY when every semantic is
 * evidenced. Otherwise the perpetual stays "liquidation_check_unavailable"
 * (ineligible for the constrained portfolio). Spot is unaffected.
 */
export function marginTableFromRiskTiers(input: {
  readonly venue: Venue;
  readonly symbol: string;
  readonly settlementAsset: string;
  readonly source: string;
  readonly fetchedAtMs: number;
  readonly tiers: readonly VenueRiskTierInput[];
  readonly semantics: MarginSemanticsEvidence;
}): { readonly table: MarginTierTable } | { readonly unsupported: string } {
  const s = input.semantics;
  if (!s.rightsCleared) return { unsupported: "source_rights_not_cleared" };
  if (!s.liquidationFormulaVerified) return { unsupported: "liquidation_semantics_unverified" };
  if (s.positionMode !== "one_way_isolated") return { unsupported: "position_mode_unverified" };
  if (s.bracketBasis !== "position_notional") return { unsupported: "bracket_basis_unverified" };
  if (s.effectiveFromMs === null || s.documentReference === null) return { unsupported: "effective_date_or_documentation_missing" };
  if (input.tiers.length === 0) return { unsupported: "no_tiers" };
  if (input.tiers.some(t => t.maintenanceMarginDeduction === null)) return { unsupported: "maintenance_deduction_unknown" };
  const sorted = [...input.tiers].sort((a, b) => decCmp(a.riskLimitValue, b.riskLimitValue));
  const tiers: MarginTier[] = sorted.map((t, i) => ({
    notionalFloor: i === 0 ? "0" : sorted[i - 1]!.riskLimitValue,
    notionalCap: t.riskLimitValue,
    maxLeverage: t.maxLeverage,
    maintenanceMarginRate: t.maintenanceMarginRate,
    maintenanceAmount: t.maintenanceMarginDeduction as string
  }));
  return {
    table: {
      version: MARGIN_MODEL_VERSION + ":" + input.venue + ":" + input.symbol + ":" + s.effectiveFromMs, venue: input.venue, productType: "linear_perpetual",
      symbol: input.symbol, settlementAsset: input.settlementAsset, sourceKind: "exchange_public_rest", source: input.source,
      effectiveFromMs: s.effectiveFromMs, fetchedAtMs: input.fetchedAtMs, liquidationModel: "isolated_linear_long_v1",
      priceBasis: "candle_close_as_mark_approximation", tiers
    }
  };
}
