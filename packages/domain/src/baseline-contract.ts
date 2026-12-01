import type { NonNegativeDecimalString } from "./decimal-string.js";
import type { ProductType, Venue } from "./market-data.js";

export const VIE_BASELINE_LOOKBACK_CALENDAR_DAYS = 7 as const;

export interface BaselineSeriesKey {
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly canonicalInstrumentId: string;
  readonly timeframeSeconds: number;
  readonly quoteAsset: string;
  readonly alignmentPolicyVersion: string;
}

export interface BaselinePolicy {
  readonly lookbackCalendarDays: typeof VIE_BASELINE_LOOKBACK_CALENDAR_DAYS;
  readonly minimumEligibleSamples: number;
  readonly alignmentPolicyVersion: string;
  readonly partialCurrentWindowPolicy: "exclude" | "elapsed_time_normalize";
}

export interface BaselineObservation {
  readonly series: BaselineSeriesKey;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly quoteTurnover: NonNegativeDecimalString;
  readonly isComplete: boolean;
  readonly isFresh: boolean;
  readonly isValid: boolean;
}

export type BaselineReadiness =
  | {
      readonly status: "ready";
      readonly eligibleSampleCount: number;
      readonly baselineQuoteTurnover: NonNegativeDecimalString;
      readonly quoteAsset: string;
      readonly policyVersion: string;
    }
  | {
      readonly status: "insufficient_sample";
      readonly eligibleSampleCount: number;
      readonly requiredSampleCount: number;
      readonly reason: "minimum_sample_policy_not_met";
    };

/**
 * Validate explicit policy input without selecting an unapproved default.
 * Minimum sample count and alignment semantics must be decided before the
 * baseline calculator can qualify a production signal.
 */
export function validateBaselinePolicy(policy: BaselinePolicy): void {
  if (policy.lookbackCalendarDays !== VIE_BASELINE_LOOKBACK_CALENDAR_DAYS) {
    throw new RangeError("VIE primary baseline lookback must remain seven calendar days.");
  }

  if (!Number.isSafeInteger(policy.minimumEligibleSamples) || policy.minimumEligibleSamples < 1) {
    throw new RangeError("minimumEligibleSamples must be a positive safe integer.");
  }

  if (policy.alignmentPolicyVersion.trim().length === 0) {
    throw new TypeError("alignmentPolicyVersion is required.");
  }
}
