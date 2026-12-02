import { decCmp, type ProductType, type Venue } from "@vie-mavi/domain";
import type { CostModel } from "@vie-mavi/research";

/**
 * Execution and cost profile (versioned, typed). It describes how a
 * HYPOTHETICAL fill is modelled; nothing here is an actual market fill.
 *
 * Candle-only data cannot show bid/ask or depth, so:
 * - the fill model is next-open-v1 (approximate, conservative stops, same-bar
 *   stop assumed hit first) and every result carries `approximate: true`;
 * - market impact is not modelled (no depth data);
 * - partial fills are either not modelled (full fill assumed, labelled) or
 *   bounded by a declared share of the fill candle's traded base volume
 *   (`candle_volume_participation_v1`), which is still an approximation.
 *
 * Unknown values stay null. A profile with a null fee, spread or slippage for
 * a venue/product yields NO cost model for it (gross-only results); missing
 * values are never treated as zero. Later depth-aware profiles can be added
 * under a new version without changing the historical contract.
 */
export const EXECUTION_PROFILE_SCHEMA_VERSION = "vie-execution-profile-v1";

export interface FeeScheduleEntry {
  readonly venue: Venue;
  readonly productType: ProductType;
  /** Basis points of executed notional; null = unknown. */
  readonly makerBps: string | null;
  readonly takerBps: string | null;
  /** Where the schedule comes from (URL, document, tier) — evidence, not a value. */
  readonly reference: string;
  readonly effectiveFromMs: number;
}

export type PartialFillModel =
  | { readonly model: "none_full_fill_assumed" }
  | { readonly model: "candle_volume_participation_v1"; readonly maxParticipation: string };

export interface ExecutionProfile {
  readonly schemaVersion: typeof EXECUTION_PROFILE_SCHEMA_VERSION;
  readonly version: string;
  readonly source: "assumption" | "venue_fee_schedule";
  readonly label: string;
  readonly feeSchedule: readonly FeeScheduleEntry[];
  /** next-open candle fills cross the spread: taker. */
  readonly liquidityRole: "taker";
  readonly halfSpreadBps: string | null;
  readonly slippageBpsPerSide: string | null;
  readonly marketImpact: { readonly model: "not_modelled_no_depth_data" };
  readonly latencyMs: number;
  readonly fillModel: "next-open-v1";
  readonly partialFill: PartialFillModel;
  readonly approximate: true;
}

export class ExecutionProfileError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ExecutionProfileError";
  }
}

function nonNegative(value: string | null, field: string): void {
  if (value !== null && decCmp(value, "0") < 0) throw new ExecutionProfileError(field + " cannot be negative.");
}

export function validateExecutionProfile(profile: ExecutionProfile): ExecutionProfile {
  if (profile.schemaVersion !== EXECUTION_PROFILE_SCHEMA_VERSION) throw new ExecutionProfileError("Unknown execution profile schema.");
  if (profile.version.trim() === "" || profile.label.trim() === "") throw new ExecutionProfileError("Execution profile needs a version and label.");
  if (profile.fillModel !== "next-open-v1" || profile.approximate !== true) throw new ExecutionProfileError("Only the approximate next-open-v1 candle fill model exists.");
  if (profile.liquidityRole !== "taker") throw new ExecutionProfileError("Candle next-open fills are taker fills.");
  if (!Number.isInteger(profile.latencyMs) || profile.latencyMs < 0) throw new ExecutionProfileError("latencyMs must be a non-negative integer.");
  nonNegative(profile.halfSpreadBps, "halfSpreadBps");
  nonNegative(profile.slippageBpsPerSide, "slippageBpsPerSide");
  const seen = new Set<string>();
  for (const entry of profile.feeSchedule) {
    nonNegative(entry.makerBps, "makerBps");
    nonNegative(entry.takerBps, "takerBps");
    if (entry.reference.trim() === "") throw new ExecutionProfileError("Every fee-schedule entry needs a reference.");
    const key = entry.venue + "/" + entry.productType;
    if (seen.has(key)) throw new ExecutionProfileError("Duplicate fee-schedule entry for " + key + ".");
    seen.add(key);
  }
  if (profile.partialFill.model === "candle_volume_participation_v1") {
    const p = profile.partialFill.maxParticipation;
    if (decCmp(p, "0") <= 0 || decCmp(p, "1") > 0) throw new ExecutionProfileError("maxParticipation must be in (0, 1].");
  }
  return profile;
}

/** Missing inputs that prevent a complete cost model for this venue/product. */
export function missingExecutionInputs(profile: ExecutionProfile | null, venue: Venue, productType: ProductType): readonly string[] {
  if (profile === null) return ["execution_profile"];
  const missing: string[] = [];
  const fees = profile.feeSchedule.find(entry => entry.venue === venue && entry.productType === productType);
  if (fees === undefined) missing.push("fee_schedule:" + venue + "/" + productType);
  else if (fees.takerBps === null) missing.push("taker_fee:" + venue + "/" + productType);
  if (profile.halfSpreadBps === null) missing.push("half_spread");
  if (profile.slippageBpsPerSide === null) missing.push("slippage");
  return missing;
}

/**
 * Cost model for the per-signal ledger and the portfolio, or null (gross only)
 * when any required input is unknown.
 */
export function costModelFor(profile: ExecutionProfile | null, venue: Venue, productType: ProductType): CostModel | null {
  if (profile === null || missingExecutionInputs(profile, venue, productType).length > 0) return null;
  const fees = profile.feeSchedule.find(entry => entry.venue === venue && entry.productType === productType)!;
  return {
    version: profile.version + ":" + venue + "/" + productType,
    source: profile.source,
    label: profile.label,
    feeBpsPerSide: fees.takerBps as string,
    halfSpreadBps: profile.halfSpreadBps as string,
    slippageBpsPerSide: profile.slippageBpsPerSide as string
  };
}
