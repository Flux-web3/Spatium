export type DataQualityStatus = "valid" | "degraded" | "invalid";

export interface DataQuality {
  readonly status: DataQualityStatus;
  readonly complete: boolean;
  readonly fresh: boolean;
  readonly hasSequenceGap: boolean;
  readonly instrumentMappingVerified: boolean;
  readonly reasons: readonly string[];
}

/** Future signal evaluators must fail closed on incomplete or uncertain data. */
export function isSignalEligible(quality: DataQuality): boolean {
  return (
    quality.status === "valid" &&
    quality.complete &&
    quality.fresh &&
    !quality.hasSequenceGap &&
    quality.instrumentMappingVerified &&
    quality.reasons.length === 0
  );
}
