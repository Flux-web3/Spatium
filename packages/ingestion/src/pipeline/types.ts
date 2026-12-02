import type { OneMinuteAggregate, TradeObservation, VenueInstrumentIdentity } from "@vie-mavi/domain";
import type { StreamKind } from "@vie-mavi/exchange-adapters";

export interface DurableCheckpoint {
  /** End of the last durably finalized window (exclusive). */
  readonly finalizedThroughMs: number;
  readonly lastSourceEventId: string | null;
  readonly lastEventTimeMs: number | null;
}

export interface ActiveMappingSpec {
  readonly mappingId: string;
  readonly identity: VenueInstrumentIdentity;
  readonly streamKind: StreamKind;
  readonly checkpoint: DurableCheckpoint | null;
}

export type GapRecoveryStatus = "recovered" | "unrecoverable";

export interface GapRecord {
  readonly mappingId: string;
  readonly gapStartMs: number;
  readonly gapEndMs: number;
  readonly cause: string;
  readonly recoveryStatus: GapRecoveryStatus;
  readonly detail: Readonly<Record<string, string | number | boolean | null>>;
}

export type CheckpointRecoveryState = "healthy" | "gap_detected" | "recovering" | "degraded";

export interface WindowCommit {
  readonly commitId: string;
  readonly mappingId: string;
  readonly aggregate: OneMinuteAggregate;
  readonly checkpoint: DurableCheckpoint & {
    readonly streamName: string;
    readonly endpointGroup: string;
    readonly recoveryState: CheckpointRecoveryState;
    readonly lastReceivedAtMs: number | null;
  };
  /** Gap records persisted in the same transaction as the window. */
  readonly gaps: readonly GapRecord[];
}

export interface LateEventMarker {
  readonly mappingId: string;
  readonly windowStartMs: number;
  readonly sourceEventId: string;
  readonly observedAtMs: number;
}

export type PersistenceItem =
  | { readonly kind: "window"; readonly commit: WindowCommit }
  | { readonly kind: "late_event"; readonly marker: LateEventMarker };

/**
 * Durable sink. commitWindow must write the aggregate, checkpoint and gap
 * records atomically and be idempotent for an identical replay.
 */
export interface AggregateSink {
  commitWindow(commit: WindowCommit): Promise<"inserted" | "identical_replay" | "upgraded">;
  markLateEvent(marker: LateEventMarker): Promise<void>;
}

export interface TradeHistorySource {
  getBinanceAggregateTradesFromId(
    identity: VenueInstrumentIdentity,
    fromId: bigint,
    limit: number
  ): Promise<readonly TradeObservation[]>;
  getBybitRecentTrades(identity: VenueInstrumentIdentity, limit: number): Promise<readonly TradeObservation[]>;
}

export interface PipelineConfig {
  /** Wait after a window ends before finalizing it without full coverage. */
  readonly finalizeGraceMs: number;
  /** Longer wait when a recovery overlapping the window is pending. */
  readonly recoveryWaitMs: number;
  /** Do not attempt to recover a restart gap older than this. */
  readonly maxRecoveryAgeMs: number;
  readonly binanceRecoveryMaxPages: number;
  readonly binanceRecoveryPageSize: number;
  /** Pause before re-polling REST when a live ID is not yet visible there. */
  readonly binanceRecoveryRetryDelayMs: number;
  readonly bybitRecoveryLimitSpot: number;
  readonly bybitRecoveryLimitLinear: number;
  readonly clockSkewToleranceMs: number;
  readonly deliveryGraceMs: number;
  readonly maxOpenWindows: number;
}

export const DEFAULT_PIPELINE_CONFIG: PipelineConfig = {
  finalizeGraceMs: 15_000,
  recoveryWaitMs: 120_000,
  maxRecoveryAgeMs: 30 * 60_000,
  binanceRecoveryMaxPages: 20,
  binanceRecoveryPageSize: 1000,
  binanceRecoveryRetryDelayMs: 250,
  bybitRecoveryLimitSpot: 60,
  bybitRecoveryLimitLinear: 1000,
  clockSkewToleranceMs: 1_000,
  deliveryGraceMs: 2_000,
  maxOpenWindows: 240
};
