import {
  minuteFloor,
  ONE_MINUTE_MS,
  type AggregateSeriesKey,
  type CoverageState,
  type TradeObservation
} from "@vie-mavi/domain";
import { MappingAggregator } from "../aggregation/mapping-aggregator.js";
import { compareTradeOrder } from "../aggregation/window-accumulator.js";
import {
  BinanceAggregateIdContinuity,
  ConnectionLivenessContinuity,
  type ContinuityModel
} from "../continuity/continuity.js";
import type { MappingHealth } from "../health/health-registry.js";
import type { Logger } from "../util/logger.js";
import type {
  ActiveMappingSpec,
  CheckpointRecoveryState,
  DurableCheckpoint,
  GapRecord,
  LateEventMarker,
  PipelineConfig,
  TradeHistorySource,
  WindowCommit
} from "./types.js";

export interface MappingPipelineDeps {
  readonly history: TradeHistorySource;
  readonly logger: Logger;
  readonly health: MappingHealth;
  readonly config: PipelineConfig;
  readonly now: () => number;
  readonly onLateEvent: (marker: LateEventMarker) => void;
  /** Schedule deferred work (Bybit post-subscribe recovery). */
  readonly defer: (delayMs: number, task: () => void) => void;
}

function bigintMax(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return BigInt(a) >= BigInt(b) ? a : b;
}

/**
 * Event processing for one approved, active mapping: continuity tracking,
 * deterministic aggregation, bounded source-aware recovery, and in-order
 * window finalization. It holds no durable state; commits are emitted to the
 * runtime's persistence queue and the durable checkpoint is advanced only
 * when the sink commits them.
 */
export class MappingPipeline {
  public readonly spec: ActiveMappingSpec;
  public readonly aggregator: MappingAggregator;
  public readonly continuity: ContinuityModel;
  private readonly deps: MappingPipelineDeps;
  private readonly logger: Logger;
  private readonly binance: BinanceAggregateIdContinuity | null;
  private readonly bybit: ConnectionLivenessContinuity | null;
  private checkpoint: DurableCheckpoint | null;
  private initialWindowStartMs = 0;
  private firstCoverageStartMs: number | null = null;
  private pendingGaps: GapRecord[] = [];
  private recovery: Promise<void> | null = null;
  private recoveryRequested = false;
  private tailCatchUpPending = false;
  private live = false;
  private eligible = true;

  public constructor(spec: ActiveMappingSpec, deps: MappingPipelineDeps) {
    this.spec = spec;
    this.deps = deps;
    this.checkpoint = spec.checkpoint;
    this.logger = deps.logger.child({ mappingId: spec.mappingId, symbol: spec.identity.venueInstrumentId, stream: spec.streamKind });
    const series: AggregateSeriesKey = {
      mappingId: spec.mappingId,
      venue: spec.identity.venue,
      productType: spec.identity.productType,
      venueInstrumentId: spec.identity.venueInstrumentId,
      canonicalInstrumentId: spec.identity.canonicalInstrumentId,
      quoteAsset: spec.identity.quoteAsset,
      mappingVersion: spec.identity.mappingVersion
    };
    this.aggregator = new MappingAggregator(series, { maxOpenWindows: deps.config.maxOpenWindows });
    if (spec.identity.venue === "binance") {
      this.binance = new BinanceAggregateIdContinuity();
      this.bybit = null;
      this.continuity = this.binance;
    } else {
      this.binance = null;
      this.bybit = new ConnectionLivenessContinuity({
        clockSkewToleranceMs: deps.config.clockSkewToleranceMs,
        deliveryGraceMs: deps.config.deliveryGraceMs
      });
      this.continuity = this.bybit;
    }
  }

  public get recoveryInProgress(): boolean {
    return this.recovery !== null;
  }

  /**
   * Decide where aggregation resumes. A recent checkpoint is resumed exactly
   * (with recovery of the downtime); an old one is recorded as an
   * unrecoverable downtime gap and aggregation restarts at the current minute.
   */
  public initialise(): void {
    const now = this.deps.now();
    const currentWindow = minuteFloor(now);
    const checkpoint = this.checkpoint;
    if (checkpoint !== null && now - checkpoint.finalizedThroughMs <= this.deps.config.maxRecoveryAgeMs) {
      this.initialWindowStartMs = checkpoint.finalizedThroughMs;
      this.aggregator.initialise(checkpoint.finalizedThroughMs);
      this.firstCoverageStartMs = checkpoint.finalizedThroughMs;
      if (this.binance !== null && checkpoint.lastSourceEventId !== null && /^\d+$/u.test(checkpoint.lastSourceEventId)) {
        this.binance.anchor(BigInt(checkpoint.lastSourceEventId), checkpoint.finalizedThroughMs);
        this.tailCatchUpPending = true;
        this.requestRecovery();
      }
      this.bybit?.resumeAfter(checkpoint.finalizedThroughMs);
      this.logger.log("info", "pipeline_resumed_from_checkpoint", { finalizedThroughMs: checkpoint.finalizedThroughMs });
      return;
    }
    if (checkpoint !== null && currentWindow > checkpoint.finalizedThroughMs) {
      this.pendingGaps.push({
        mappingId: this.spec.mappingId,
        gapStartMs: checkpoint.finalizedThroughMs,
        gapEndMs: currentWindow,
        cause: "worker_downtime_beyond_recovery_age",
        recoveryStatus: "unrecoverable",
        detail: { maxRecoveryAgeMs: this.deps.config.maxRecoveryAgeMs }
      });
      this.deps.health.unrecoverableGaps += 1;
    }
    const start = checkpoint === null ? currentWindow : Math.max(currentWindow, checkpoint.finalizedThroughMs);
    this.initialWindowStartMs = start;
    this.aggregator.initialise(start);
    this.logger.log("info", "pipeline_started_fresh", { firstWindowStartMs: start, hadCheckpoint: checkpoint !== null });
  }

  // ---- connection events -------------------------------------------------

  public onSubscribed(localNowMs: number): void {
    this.live = true;
    this.deps.health.subscriptionState = "live";
    if (this.bybit !== null) {
      this.bybit.onSubscribed(localNowMs);
      this.firstCoverageStartMs ??= localNowMs + this.deps.config.clockSkewToleranceMs;
      if (this.bybit.gapAwaitingRecovery !== null) {
        const margin = this.deps.config.clockSkewToleranceMs + this.deps.config.deliveryGraceMs + 1_000;
        this.deps.defer(margin, () => this.requestRecovery());
      }
    }
  }

  public onAlive(localNowMs: number): void {
    this.bybit?.onAlive(localNowMs);
  }

  public onDisconnected(localNowMs: number, reason: string): void {
    this.live = false;
    // "unrecoverable" is set only by the connection's explicit give-up path.
    this.deps.health.subscriptionState = "reconnecting";
    this.bybit?.onDisconnected(localNowMs);
  }

  public onInvalidMessage(localNowMs: number, detail: string): void {
    this.deps.health.invalidMessages += 1;
    this.logger.log("warn", "invalid_stream_message", { detail });
    // Binance loss is detected by the aggregate-ID chain; Bybit cannot see a
    // dropped trade, so withdraw coverage around the event.
    this.bybit?.taint(localNowMs, 5_000);
  }

  public setEligible(eligible: boolean): void {
    this.eligible = eligible;
  }

  // ---- trades ------------------------------------------------------------

  public onLiveTrades(observations: readonly TradeObservation[]): void {
    for (const observation of observations) this.processLiveTrade(observation);
  }

  private processLiveTrade(observation: TradeObservation): void {
    const health = this.deps.health;
    health.lastMessageAtMs = observation.receivedAtMs;
    health.lastTradeEventTimeMs = observation.eventTimeMs;

    if (this.bybit !== null && observation.exchangeEventTimeMs !== null &&
      observation.receivedAtMs - observation.exchangeEventTimeMs < -this.deps.config.clockSkewToleranceMs) {
      // Local clock behind the exchange beyond tolerance: liveness coverage is unsafe.
      this.bybit.taint(observation.receivedAtMs, 5_000);
      this.logger.log("warn", "clock_skew_exceeds_tolerance", {
        receivedAtMs: observation.receivedAtMs,
        exchangeTimeMs: observation.exchangeEventTimeMs
      });
    }

    this.addToAggregator(observation, "live");

    if (this.binance !== null) {
      const id = BigInt(observation.sourceEventId);
      const outcome = this.binance.observeLive(id, observation.eventTimeMs);
      if (outcome === "started") this.firstCoverageStartMs ??= observation.eventTimeMs + 1;
      if (outcome === "gap_opened") {
        this.logger.log("warn", "aggregate_id_gap_detected", { firstGap: describeBinanceGap(this.binance) });
        this.requestRecovery();
      }
    }
  }

  private addToAggregator(observation: TradeObservation, source: "live" | "recovery"): void {
    const result = this.aggregator.addTrade(observation);
    switch (result.status) {
      case "duplicate":
        this.deps.health.duplicateMessages += 1;
        return;
      case "late":
        if (result.windowStartMs < this.initialWindowStartMs) return;
        this.deps.health.lateEvents += 1;
        this.logger.log("warn", "late_event_after_finalization", {
          windowStartMs: result.windowStartMs,
          sourceEventId: observation.sourceEventId,
          source
        });
        this.deps.onLateEvent({
          mappingId: this.spec.mappingId,
          windowStartMs: result.windowStartMs,
          sourceEventId: observation.sourceEventId,
          observedAtMs: this.deps.now()
        });
        return;
      case "rejected":
        throw new Error("Trade identity does not match pipeline mapping " + this.spec.mappingId + ".");
      case "accepted":
        return;
    }
  }

  // ---- recovery ----------------------------------------------------------

  public requestRecovery(): void {
    this.recoveryRequested = true;
    if (this.recovery !== null) return;
    this.recovery = (async () => {
      try {
        while (this.recoveryRequested) {
          this.recoveryRequested = false;
          if (this.binance !== null) await this.recoverBinance(this.binance);
          else if (this.bybit !== null) await this.recoverBybit(this.bybit);
        }
      } catch (error) {
        this.logger.log("error", "recovery_failed_unexpectedly", { error: error instanceof Error ? error.message : String(error) });
      } finally {
        this.recovery = null;
      }
    })();
  }

  /** Await any in-flight recovery (tests and graceful shutdown). */
  public async settleRecovery(): Promise<void> {
    while (this.recovery !== null) await this.recovery;
  }

  private async recoverBinance(chain: BinanceAggregateIdContinuity): Promise<void> {
    const { binanceRecoveryMaxPages: maxPages, binanceRecoveryPageSize: pageSize } = this.deps.config;
    for (;;) {
      const gap = chain.firstGap();
      if (gap === null && !this.tailCatchUpPending) return;
      const startId = gap?.afterId ?? chain.lastKnownId;
      if (startId === null) return;
      let fromId = startId + 1n;
      let pages = 0;
      let outcome: "merged" | "caught_up" | "abandoned" = "abandoned";
      let detail = "page_budget_exhausted";
      while (pages < maxPages) {
        pages += 1;
        let rows: readonly TradeObservation[];
        try {
          rows = await this.deps.history.getBinanceAggregateTradesFromId(this.spec.identity, fromId, pageSize);
        } catch (error) {
          detail = "rest_error:" + (error instanceof Error ? error.message : String(error));
          break;
        }
        for (const row of rows) this.addToAggregator(row, "recovery");
        const step = chain.applyRecoveryPage(rows.map(row => ({ id: BigInt(row.sourceEventId), timeMs: row.eventTimeMs })), pageSize);
        if (step.status === "continue") {
          fromId = step.nextFromId;
          if (rows.length < pageSize) {
            // Live segment not yet visible in REST; try again shortly.
            const delay = this.deps.config.binanceRecoveryRetryDelayMs;
            if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
          }
          continue;
        }
        if (step.status === "inconsistent") {
          detail = step.detail;
          break;
        }
        outcome = step.status;
        break;
      }

      const startMs = gap?.startTimeMs ?? this.checkpoint?.finalizedThroughMs ?? this.initialWindowStartMs;
      const endMs = gap?.endTimeMs ?? this.deps.now();
      if (outcome === "abandoned") {
        this.logger.log("error", "aggregate_id_gap_unrecoverable", { startMs, endMs, pages, detail });
        this.pendingGaps.push(this.gapRecord(startMs, endMs, gap === null ? "restart_catch_up" : "aggregate_id_discontinuity", "unrecoverable", {
          pages, detail, afterId: startId.toString(), beforeId: gap?.beforeId?.toString() ?? null
        }));
        this.deps.health.unrecoverableGaps += 1;
        if (gap !== null) chain.abandonFirstGap();
        this.tailCatchUpPending = false;
        if (gap === null) return;
        continue;
      }
      {
        // Both live-gap merges and restart catch-ups are durable evidence.
        this.pendingGaps.push(this.gapRecord(startMs, Math.max(endMs, startMs), gap === null ? "restart_catch_up" : "aggregate_id_discontinuity", "recovered", {
          pages, afterId: startId.toString(), beforeId: gap?.beforeId?.toString() ?? null
        }));
        this.deps.health.recoveredGaps += 1;
        this.logger.log("info", "aggregate_id_gap_recovered", { startMs, endMs, pages });
      }
      if (outcome === "caught_up" || gap === null) this.tailCatchUpPending = false;
    }
  }

  private async recoverBybit(liveness: ConnectionLivenessContinuity): Promise<void> {
    const gap = liveness.gapAwaitingRecovery;
    if (gap === null) return;
    const limit = this.spec.identity.productType === "spot"
      ? this.deps.config.bybitRecoveryLimitSpot
      : this.deps.config.bybitRecoveryLimitLinear;
    let rows: readonly TradeObservation[];
    try {
      rows = await this.deps.history.getBybitRecentTrades(this.spec.identity, limit);
    } catch (error) {
      const abandoned = liveness.abandonPendingGap();
      if (abandoned !== null) {
        this.pendingGaps.push(this.gapRecord(abandoned.startMs, abandoned.endMs, "connection_gap", "unrecoverable", {
          detail: "rest_error:" + (error instanceof Error ? error.message : String(error))
        }));
        this.deps.health.unrecoverableGaps += 1;
      }
      return;
    }
    const sorted = [...rows].sort(compareTradeOrder);
    // Rows before the gap belong to windows already covered by the earlier
    // connection; adding them could only produce false late events.
    for (const row of sorted) if (row.eventTimeMs >= gap.startMs) this.addToAggregator(row, "recovery");
    const oldest = sorted[0]?.eventTimeMs ?? null;
    const result = liveness.applyRecentTradesSnapshot(oldest);
    if (result.recovered !== null) {
      this.pendingGaps.push(this.gapRecord(result.recovered.startMs, result.recovered.endMs, "connection_gap", "recovered", {
        restRows: rows.length, oldestTradeTimeMs: oldest
      }));
      this.deps.health.recoveredGaps += 1;
    }
    if (result.unrecovered !== null) {
      this.pendingGaps.push(this.gapRecord(result.unrecovered.startMs, result.unrecovered.endMs, "connection_gap", "unrecoverable", {
        restRows: rows.length, oldestTradeTimeMs: oldest, limit
      }));
      this.deps.health.unrecoverableGaps += 1;
      this.logger.log("warn", "connection_gap_unrecoverable", { ...result.unrecovered, restRows: rows.length });
    }
  }

  private gapRecord(
    startMs: number,
    endMs: number,
    cause: string,
    status: GapRecord["recoveryStatus"],
    detail: GapRecord["detail"]
  ): GapRecord {
    return { mappingId: this.spec.mappingId, gapStartMs: startMs, gapEndMs: Math.max(endMs, startMs), cause, recoveryStatus: status, detail };
  }

  // ---- finalization --------------------------------------------------------

  /**
   * Finalize ready windows strictly in order. A window is ready when it is
   * fully covered, or when its wait budget has elapsed (then it is labelled
   * with the precise reason it is not complete).
   */
  public collectReadyWindows(nowMs: number, maxWindows: number): WindowCommit[] {
    const commits: WindowCommit[] = [];
    while (commits.length < maxWindows) {
      const start = this.aggregator.nextWindowStartMs;
      if (start === null) break;
      const end = start + ONE_MINUTE_MS;
      if (nowMs < end) break;
      const coverage = this.continuity.coverage;
      const covered = coverage.coveredDuration(start, end);
      const gapOverlap = this.continuity.detectedGaps.overlaps(start, end);
      const waiting = this.recovery !== null || this.recoveryRequested ||
        (this.bybit !== null && this.bybit.gapAwaitingRecovery !== null);
      const fullyCovered = covered === ONE_MINUTE_MS;

      let state: CoverageState;
      const reasons: string[] = [];
      if (!this.eligible) {
        if (nowMs < end + this.deps.config.finalizeGraceMs) break;
        state = "unverified_mapping";
        reasons.push("mapping_not_active");
      } else if (fullyCovered) {
        state = "complete";
      } else {
        const waitBudget = waiting && gapOverlap ? this.deps.config.recoveryWaitMs : this.deps.config.finalizeGraceMs;
        if (nowMs < end + waitBudget) break;
        if (gapOverlap) {
          state = "sequence_gap";
          reasons.push("continuity_gap");
        } else if (covered === 0) {
          state = "unavailable";
          reasons.push(this.live ? "no_proven_coverage" : "feed_not_connected");
        } else if (this.firstCoverageStartMs === null || start < this.firstCoverageStartMs) {
          state = "incomplete";
          reasons.push("coverage_started_mid_window");
        } else if (this.live) {
          state = "stale";
          reasons.push("continuity_not_proven_before_deadline");
        } else {
          state = "incomplete";
          reasons.push("feed_disconnected");
        }
      }

      const aggregate = this.aggregator.finalizeNext({ state, coveredDurationMs: covered, reasons });
      const previous = this.checkpoint;
      const lastSourceEventId = this.binance !== null
        ? bigintMax(previous?.lastSourceEventId ?? null, aggregate.lastSourceEventId)
        : aggregate.lastSourceEventId ?? previous?.lastSourceEventId ?? null;
      const lastEventTimeMs = aggregate.lastSourceEventTimeMs ?? previous?.lastEventTimeMs ?? null;
      const recoveryState: CheckpointRecoveryState = aggregate.coverageState === "complete"
        ? "healthy"
        : aggregate.coverageState === "sequence_gap" ? "gap_detected" : "degraded";
      const checkpoint = { finalizedThroughMs: end, lastSourceEventId, lastEventTimeMs };
      this.checkpoint = checkpoint;
      commits.push({
        commitId: this.spec.mappingId + ":" + start,
        mappingId: this.spec.mappingId,
        aggregate,
        checkpoint: {
          ...checkpoint,
          streamName: this.spec.streamKind + ":" + this.spec.identity.venueInstrumentId,
          endpointGroup: this.spec.streamKind,
          recoveryState,
          lastReceivedAtMs: aggregate.lastReceivedAtMs
        },
        gaps: this.pendingGaps.splice(0)
      });
      this.deps.health.lastWindowCoverage = aggregate.coverageState;
      this.continuity.pruneBefore(end - 2 * ONE_MINUTE_MS);
    }
    this.deps.health.openWindows = this.aggregator.openWindowCount;
    return commits;
  }
}

function describeBinanceGap(chain: BinanceAggregateIdContinuity): Record<string, string | number | null> | null {
  const gap = chain.firstGap();
  if (gap === null) return null;
  return {
    afterId: gap.afterId.toString(),
    beforeId: gap.beforeId?.toString() ?? null,
    startTimeMs: gap.startTimeMs,
    endTimeMs: gap.endTimeMs
  };
}
