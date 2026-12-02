import { IntervalSet } from "../util/interval-set.js";

/**
 * Source-aware continuity. Coverage is a set of half-open event-time
 * intervals [start, end) inside which every public trade is known to have
 * been observed. A window is complete only when it lies entirely inside the
 * coverage. Detected discontinuities are recorded separately so that missing
 * coverage can be labelled as a sequence/continuity gap.
 */
export interface ContinuityModel {
  readonly coverage: IntervalSet;
  readonly detectedGaps: IntervalSet;
  readonly model: "binance_aggregate_id_chain" | "bybit_connection_liveness";
  pruneBefore(eventTimeMs: number): void;
}

interface ChainSegment {
  firstId: bigint;
  firstTimeMs: number;
  /** Coverage start for this segment (inclusive). */
  floorMs: number;
  lastId: bigint;
  lastTimeMs: number;
}

export interface BinanceGap {
  /** Last aggregate ID known before the gap. */
  readonly afterId: bigint;
  /** First aggregate ID observed after the gap, or null when open-ended. */
  readonly beforeId: bigint | null;
  readonly startTimeMs: number;
  readonly endTimeMs: number | null;
}

export type BinanceLiveObservation =
  | "started"
  | "contiguous"
  | "duplicate"
  | "gap_opened"
  | "out_of_order";

export type BinanceRecoveryStep =
  | { readonly status: "merged" }
  | { readonly status: "caught_up" }
  | { readonly status: "continue"; readonly nextFromId: bigint }
  | { readonly status: "inconsistent"; readonly detail: string };

/**
 * Binance aggregate-trade continuity.
 *
 * Within one symbol, aggregate IDs increase with trade time. A live ID equal
 * to the previous ID + 1 proves adjacency. A jump is not assumed to be data
 * loss (USDⓈ-M excludes insurance-fund/ADL trades from aggTrade): it opens a
 * gap that is reconciled by REST aggTrades?fromId=<last+1>, which returns the
 * public sequence. If REST returns exactly the IDs up to the first post-gap
 * live ID, the gap is proven empty or filled; otherwise it remains a gap.
 */
export class BinanceAggregateIdContinuity implements ContinuityModel {
  public readonly coverage = new IntervalSet();
  public readonly detectedGaps = new IntervalSet();
  public readonly model = "binance_aggregate_id_chain" as const;
  private segments: ChainSegment[] = [];
  private anomalies = 0;

  public get timeRegressionCount(): number {
    return this.anomalies;
  }

  /** Resume from a durable checkpoint: all trades with ID <= lastId are accounted for. */
  public anchor(lastId: bigint, floorMs: number): void {
    if (this.segments.length > 0) throw new Error("Continuity already started.");
    // lastTimeMs 0: trades after lastId may belong to earlier, incomplete
    // windows; coverage still starts only at floorMs.
    this.segments.push({ firstId: lastId, firstTimeMs: floorMs, floorMs, lastId, lastTimeMs: 0 });
  }

  public get lastKnownId(): bigint | null {
    return this.segments.at(-1)?.lastId ?? null;
  }

  /** The earliest unresolved gap, if any. */
  public firstGap(): BinanceGap | null {
    if (this.segments.length < 2) return null;
    const before = this.segments[0];
    const after = this.segments[1];
    if (before === undefined || after === undefined) return null;
    return {
      afterId: before.lastId,
      beforeId: after.firstId,
      startTimeMs: Math.max(before.lastTimeMs, before.floorMs),
      endTimeMs: after.firstTimeMs
    };
  }

  public observeLive(id: bigint, timeMs: number): BinanceLiveObservation {
    const last = this.segments.at(-1);
    if (last === undefined) {
      this.segments.push({ firstId: id, firstTimeMs: timeMs, floorMs: timeMs + 1, lastId: id, lastTimeMs: timeMs });
      return "started";
    }
    if (id <= last.lastId) {
      return this.segments.some(segment => segment.firstId <= id && id <= segment.lastId) ? "duplicate" : "out_of_order";
    }
    if (id === last.lastId + 1n && timeMs >= last.lastTimeMs) {
      last.lastId = id;
      last.lastTimeMs = timeMs;
      this.coverage.add(last.floorMs, last.lastTimeMs);
      return "contiguous";
    }
    if (timeMs < last.lastTimeMs) this.anomalies += 1;
    const gapStart = Math.max(last.lastTimeMs, last.floorMs);
    this.detectedGaps.add(gapStart, Math.max(timeMs, gapStart) + 1);
    this.segments.push({ firstId: id, firstTimeMs: timeMs, floorMs: timeMs + 1, lastId: id, lastTimeMs: timeMs });
    return "gap_opened";
  }

  /**
   * Apply one ascending REST page for the first gap (or for the open-ended
   * tail when no later segment exists).
   */
  public applyRecoveryPage(
    rows: ReadonlyArray<{ readonly id: bigint; readonly timeMs: number }>,
    pageLimit: number
  ): BinanceRecoveryStep {
    const head = this.segments[0];
    if (head === undefined) return { status: "inconsistent", detail: "no_anchor" };
    const next = this.segments[1] ?? null;
    let previousId = head.lastId;
    for (const row of rows) {
      if (row.id <= previousId) {
        if (row.id <= head.lastId) continue;
        return { status: "inconsistent", detail: "non_increasing_rest_ids" };
      }
      previousId = row.id;
      if (next !== null && row.id >= next.firstId) {
        if (row.id !== next.firstId) {
          return { status: "inconsistent", detail: "rest_sequence_skips_live_id_" + next.firstId.toString() };
        }
        head.lastId = next.lastId;
        head.lastTimeMs = next.lastTimeMs;
        this.segments.splice(1, 1);
        this.coverage.add(head.floorMs, head.lastTimeMs);
        return { status: "merged" };
      }
      if (row.timeMs < head.lastTimeMs) {
        this.anomalies += 1;
        return { status: "inconsistent", detail: "rest_time_regression" };
      }
      head.lastId = row.id;
      head.lastTimeMs = row.timeMs;
      this.coverage.add(head.floorMs, head.lastTimeMs);
    }
    if (rows.length < pageLimit) {
      // REST reached the present. With a later live segment this means the
      // live ID was not in REST yet; ask again rather than claiming a merge.
      return next === null ? { status: "caught_up" } : { status: "continue", nextFromId: head.lastId + 1n };
    }
    return { status: "continue", nextFromId: head.lastId + 1n };
  }

  /**
   * Abandon recovery of the first gap: the unproven span stays uncovered and
   * the later segment becomes the new head.
   */
  public abandonFirstGap(): void {
    if (this.segments.length >= 2) this.segments.splice(0, 1);
  }

  public pruneBefore(eventTimeMs: number): void {
    this.coverage.pruneBefore(eventTimeMs);
    this.detectedGaps.pruneBefore(eventTimeMs);
  }
}

export interface LivenessGap {
  readonly startMs: number;
  readonly endMs: number;
}

/**
 * Bybit continuity. The public trade stream has trade IDs (UUIDs on linear)
 * and a non-contiguous cross sequence, so missed trades cannot be detected
 * from IDs. Coverage is therefore derived from connection liveness: after a
 * confirmed subscription, every frame or pong received at local time L proves
 * that trades matched before L - clockSkewTolerance - deliveryGrace were
 * delivered on the same ordered connection. This depends on a synchronised
 * local clock (checked against message timestamps) and is weaker than an ID
 * chain; it is documented as such.
 */
export class ConnectionLivenessContinuity implements ContinuityModel {
  public readonly coverage = new IntervalSet();
  public readonly detectedGaps = new IntervalSet();
  public readonly model = "bybit_connection_liveness" as const;
  private readonly marginMs: number;
  private readonly skewMs: number;
  private current: { startMs: number; aliveLocalMs: number } | null = null;
  private previousEndMs: number | null = null;
  private pendingGap: LivenessGap | null = null;

  public constructor(options: { readonly clockSkewToleranceMs: number; readonly deliveryGraceMs: number }) {
    this.skewMs = options.clockSkewToleranceMs;
    this.marginMs = options.clockSkewToleranceMs + options.deliveryGraceMs;
  }

  /** Resume after a durable checkpoint: coverage is known up to finalizedThroughMs. */
  public resumeAfter(finalizedThroughMs: number): void {
    this.previousEndMs = finalizedThroughMs;
  }

  public get isLive(): boolean {
    return this.current !== null;
  }

  /** The most recent discontinuity awaiting recovery, if any. */
  public get gapAwaitingRecovery(): LivenessGap | null {
    return this.pendingGap;
  }

  public onSubscribed(localNowMs: number): void {
    const startMs = localNowMs + this.skewMs;
    if (this.current !== null) this.onDisconnected(localNowMs);
    this.current = { startMs, aliveLocalMs: localNowMs };
    if (this.previousEndMs !== null && startMs > this.previousEndMs) {
      this.pendingGap = { startMs: this.previousEndMs, endMs: startMs };
      this.detectedGaps.add(this.previousEndMs, startMs);
    }
  }

  public onAlive(localNowMs: number): void {
    const current = this.current;
    if (current === null || localNowMs < current.aliveLocalMs) return;
    current.aliveLocalMs = localNowMs;
    const end = localNowMs - this.marginMs;
    if (end > current.startMs) this.coverage.add(current.startMs, end);
  }

  public onDisconnected(_localNowMs: number): void {
    const current = this.current;
    if (current === null) return;
    this.previousEndMs = Math.max(current.startMs, current.aliveLocalMs - this.marginMs);
    this.current = null;
  }

  /**
   * An unparseable trade frame or a clock-skew violation: withdraw coverage
   * around the event and restart the segment, so the affected windows cannot
   * be reported complete.
   */
  public taint(localNowMs: number, lookbackMs: number): void {
    const start = localNowMs - this.marginMs - lookbackMs;
    const end = localNowMs + this.skewMs;
    this.coverage.remove(start, end);
    this.detectedGaps.add(start, end);
    if (this.current !== null) this.current = { startMs: end, aliveLocalMs: localNowMs };
  }

  /**
   * Apply a recent-trade REST snapshot requested after the new segment began
   * (and after the safety margin). The snapshot holds the most recent trades,
   * so every trade later than its oldest trade is included.
   */
  public applyRecentTradesSnapshot(oldestTradeTimeMs: number | null): { recovered: LivenessGap | null; unrecovered: LivenessGap | null } {
    const gap = this.pendingGap;
    this.pendingGap = null;
    if (gap === null) return { recovered: null, unrecovered: null };
    if (oldestTradeTimeMs === null) return { recovered: null, unrecovered: gap };
    const provenFrom = oldestTradeTimeMs + 1;
    if (provenFrom <= gap.startMs) {
      this.coverage.add(gap.startMs, gap.endMs);
      return { recovered: gap, unrecovered: null };
    }
    if (provenFrom >= gap.endMs) return { recovered: null, unrecovered: gap };
    this.coverage.add(provenFrom, gap.endMs);
    return {
      recovered: { startMs: provenFrom, endMs: gap.endMs },
      unrecovered: { startMs: gap.startMs, endMs: provenFrom }
    };
  }

  public abandonPendingGap(): LivenessGap | null {
    const gap = this.pendingGap;
    this.pendingGap = null;
    return gap;
  }

  public pruneBefore(eventTimeMs: number): void {
    this.coverage.pruneBefore(eventTimeMs);
    this.detectedGaps.pruneBefore(eventTimeMs);
  }
}
