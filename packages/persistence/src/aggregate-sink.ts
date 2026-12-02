import type { CoverageState, OneMinuteAggregate } from "@vie-mavi/domain";
import {
  coverageRatio,
  type AggregateSink,
  type LateEventMarker,
  type WindowCommit
} from "@vie-mavi/ingestion";
import type pg from "pg";
import { fromMs, type Database } from "./database.js";

export class AggregateConflictError extends Error {
  public readonly mappingId: string;
  public readonly windowStartMs: number;

  public constructor(mappingId: string, windowStartMs: number, detail: string) {
    super("Conflicting aggregate for mapping " + mappingId + " window " + new Date(windowStartMs).toISOString() + ": " + detail);
    this.name = "AggregateConflictError";
    this.mappingId = mappingId;
    this.windowStartMs = windowStartMs;
  }
}

export class CheckpointRegressionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CheckpointRegressionError";
  }
}

interface QualityColumns {
  readonly qualityStatus: "valid" | "degraded" | "invalid";
  readonly isComplete: boolean;
  readonly isFresh: boolean;
  readonly hasSequenceGap: boolean;
}

export function qualityColumns(state: CoverageState, coveredDurationMs: number): QualityColumns {
  switch (state) {
    case "complete":
      return { qualityStatus: "valid", isComplete: true, isFresh: true, hasSequenceGap: false };
    case "degraded":
      return { qualityStatus: "degraded", isComplete: coveredDurationMs === 60_000, isFresh: true, hasSequenceGap: false };
    case "incomplete":
      return { qualityStatus: "degraded", isComplete: false, isFresh: true, hasSequenceGap: false };
    case "stale":
      return { qualityStatus: "degraded", isComplete: false, isFresh: false, hasSequenceGap: false };
    case "sequence_gap":
      return { qualityStatus: "degraded", isComplete: false, isFresh: true, hasSequenceGap: true };
    case "unverified_mapping":
      return { qualityStatus: "invalid", isComplete: false, isFresh: true, hasSequenceGap: false };
    case "unavailable":
      return { qualityStatus: "invalid", isComplete: false, isFresh: false, hasSequenceGap: false };
  }
}

/** Column list and parameter order shared by insert, compare and upgrade. */
const VALUE_COLUMNS = [
  ["open_price", "numeric"], ["high_price", "numeric"], ["low_price", "numeric"], ["close_price", "numeric"],
  ["base_quantity", "numeric"], ["quote_turnover", "numeric"], ["trade_count", "bigint"],
  ["taker_buy_quote_turnover", "numeric"], ["taker_sell_quote_turnover", "numeric"],
  ["quality_status", "text"], ["is_complete", "boolean"], ["is_fresh", "boolean"], ["has_sequence_gap", "boolean"],
  ["event_coverage_ratio", "numeric"], ["source_event_time_min", "timestamptz"], ["source_event_time_max", "timestamptz"],
  ["last_received_at", "timestamptz"], ["adapter_version", "text"], ["aggregation_version", "text"],
  ["quality_reasons", "jsonb"], ["rpi_classification_status", "text"], ["rpi_quote_turnover", "numeric"],
  ["non_rpi_quote_turnover", "numeric"], ["rpi_unclassified_quote_turnover", "numeric"],
  ["coverage_state", "text"], ["covered_duration_ms", "integer"], ["first_source_event_id", "text"],
  ["last_source_event_id", "text"], ["adapter_versions", "jsonb"], ["block_trade_classification_status", "text"],
  ["block_trade_quote_turnover", "numeric"], ["non_block_trade_quote_turnover", "numeric"],
  ["block_trade_unclassified_quote_turnover", "numeric"]
] as const;

function valueParameters(aggregate: OneMinuteAggregate): unknown[] {
  const quality = qualityColumns(aggregate.coverageState, aggregate.coveredDurationMs);
  return [
    aggregate.openPrice, aggregate.highPrice, aggregate.lowPrice, aggregate.closePrice,
    aggregate.baseQuantity, aggregate.quoteTurnover, aggregate.tradeCount,
    aggregate.takerBuyQuoteTurnover, aggregate.takerSellQuoteTurnover,
    quality.qualityStatus, quality.isComplete, quality.isFresh, quality.hasSequenceGap,
    aggregate.coverageState === "complete" ? "1" : coverageRatio(aggregate.coveredDurationMs),
    fromMs(aggregate.firstSourceEventTimeMs), fromMs(aggregate.lastSourceEventTimeMs),
    fromMs(aggregate.lastReceivedAtMs), aggregate.adapterVersions.join("+") || "none", aggregate.aggregationVersion,
    JSON.stringify(aggregate.qualityReasons), aggregate.rpiClassificationStatus, aggregate.rpiQuoteTurnover,
    aggregate.nonRpiQuoteTurnover, aggregate.rpiUnclassifiedQuoteTurnover,
    aggregate.coverageState, aggregate.coveredDurationMs, aggregate.firstSourceEventId,
    aggregate.lastSourceEventId, JSON.stringify(aggregate.adapterVersions), aggregate.blockTradeClassificationStatus,
    aggregate.blockTradeQuoteTurnover, aggregate.nonBlockTradeQuoteTurnover,
    aggregate.blockTradeUnclassifiedQuoteTurnover
  ];
}

/**
 * Migration 011 aggressor breakdown. Compared on replay only when the stored
 * row recorded it (status NOT NULL): rows written before 011 carry NULL, and a
 * replay of such a window is not a conflict. The duplicate-event count is a
 * capture statistic and never part of replay identity.
 */
const BREAKDOWN_COLUMNS = [
  ["aggressor_classification_status", "text"], ["aggressor_buy_quote_turnover", "numeric"], ["aggressor_sell_quote_turnover", "numeric"],
  ["aggressor_unknown_quote_turnover", "numeric"], ["aggressor_buy_trade_count", "bigint"], ["aggressor_sell_trade_count", "bigint"],
  ["aggressor_unknown_trade_count", "bigint"]
] as const;

function breakdownParameters(a: OneMinuteAggregate): unknown[] {
  return [a.aggressorClassificationStatus, a.aggressorBuyQuoteTurnover, a.aggressorSellQuoteTurnover, a.aggressorUnknownQuoteTurnover,
    a.aggressorBuyTradeCount, a.aggressorSellTradeCount, a.aggressorUnknownTradeCount];
}

const N = VALUE_COLUMNS.length;
const B = BREAKDOWN_COLUMNS.length;
const param = (index: number, type: string): string => "$" + String(index) + "::" + type;

const INSERT_SQL = `INSERT INTO vie.market_aggregates_1m (
  mapping_id, window_start, window_end, quote_asset, provenance, mapping_version,
  ${VALUE_COLUMNS.map(([name]) => name).join(", ")},
  ${BREAKDOWN_COLUMNS.map(([name]) => name).join(", ")}, duplicate_event_count
) VALUES (
  $1, $2, $3, $4, 'trade_derived', $5,
  ${VALUE_COLUMNS.map(([, type], index) => param(index + 6, type)).join(", ")},
  ${BREAKDOWN_COLUMNS.map(([, type], index) => param(index + 6 + N, type)).join(", ")}, ${param(6 + N + B, "integer")}
)
ON CONFLICT (mapping_id, window_start) DO NOTHING
RETURNING aggregate_id`;

/** Exact comparison in SQL (NUMERIC equality, not text). */
const COMPARE_SQL = `SELECT aggregate_id, coverage_state, mapping_version,
  (${VALUE_COLUMNS.map(([name, type], index) => name + " IS NOT DISTINCT FROM " + param(index + 3, type)).join(" AND ")}
   AND (aggressor_classification_status IS NULL OR (${BREAKDOWN_COLUMNS.map(([name, type], index) => name + " IS NOT DISTINCT FROM " + param(index + 3 + N, type)).join(" AND ")}))) AS identical
FROM vie.market_aggregates_1m
WHERE mapping_id = $1 AND window_start = $2
FOR UPDATE`;

const UPGRADE_SQL = `UPDATE vie.market_aggregates_1m SET
  ${VALUE_COLUMNS.map(([name, type], index) => name + " = " + param(index + 2, type)).join(",\n  ")},
  ${BREAKDOWN_COLUMNS.map(([name, type], index) => name + " = " + param(index + 2 + N, type)).join(",\n  ")},
  duplicate_event_count = ${param(2 + N + B, "integer")},
  updated_at = now()
WHERE aggregate_id = $1`;

/**
 * PostgreSQL implementation of the ingestion sink.
 *
 * One transaction writes the aggregate, gap records and the checkpoint, so
 * the checkpoint can never move past un-persisted work and a crash leaves
 * either all or none of a window. Replays are deterministic:
 * - identical row already present  -> no-op ("identical_replay");
 * - stored row incomplete, new row complete (e.g. recovered later) -> upgrade;
 * - any other difference -> AggregateConflictError (nothing written).
 */
export class PostgresAggregateSink implements AggregateSink {
  private readonly db: Database;

  public constructor(db: Database) {
    this.db = db;
  }

  public async commitWindow(commit: WindowCommit): Promise<"inserted" | "identical_replay" | "upgraded"> {
    const aggregate = commit.aggregate;
    if (aggregate.series.mappingId !== commit.mappingId) {
      throw new Error("Commit mapping does not match aggregate series.");
    }
    return this.db.withTransaction(async client => {
      const checkpoint = await this.lockCheckpoint(client, commit);
      const values = valueParameters(aggregate);
      const breakdown = breakdownParameters(aggregate);
      const start = new Date(aggregate.windowStartMs);

      let outcome: "inserted" | "identical_replay" | "upgraded";
      const inserted = await client.query(INSERT_SQL, [
        commit.mappingId, start, new Date(aggregate.windowEndMs), aggregate.series.quoteAsset,
        aggregate.series.mappingVersion, ...values, ...breakdown, aggregate.duplicateEventCount
      ]);
      if ((inserted.rowCount ?? 0) === 1) {
        outcome = "inserted";
      } else {
        const existing = await client.query<{ aggregate_id: string; coverage_state: string; mapping_version: string; identical: boolean }>(
          COMPARE_SQL, [commit.mappingId, start, ...values, ...breakdown]
        );
        const row = existing.rows[0];
        if (row === undefined) throw new Error("Aggregate conflict row disappeared under lock.");
        if (row.mapping_version !== aggregate.series.mappingVersion) {
          throw new AggregateConflictError(commit.mappingId, aggregate.windowStartMs, "mapping version differs");
        }
        if (row.identical) {
          outcome = "identical_replay";
        } else if (row.coverage_state !== "complete" && aggregate.coverageState === "complete") {
          await client.query(UPGRADE_SQL, [row.aggregate_id, ...values, ...breakdown, aggregate.duplicateEventCount]);
          outcome = "upgraded";
        } else {
          throw new AggregateConflictError(commit.mappingId, aggregate.windowStartMs,
            "stored " + row.coverage_state + " row differs from replayed " + aggregate.coverageState + " row");
        }
      }

      for (const gap of commit.gaps) {
        await client.query(
          `INSERT INTO vie.ingestion_gaps (mapping_id, gap_start, gap_end, cause, recovery_status, detail)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           ON CONFLICT (mapping_id, gap_start, gap_end, cause, recovery_status) DO NOTHING`,
          [gap.mappingId, new Date(gap.gapStartMs), new Date(gap.gapEndMs), gap.cause, gap.recoveryStatus, JSON.stringify(gap.detail)]
        );
      }

      const finalized = commit.checkpoint.finalizedThroughMs;
      if (checkpoint.lastFinalizedMs === null || finalized > checkpoint.lastFinalizedMs) {
        await client.query(
          `UPDATE vie.ingestion_checkpoints SET
             last_finalized_window_end = $2,
             last_event_time = $3,
             last_received_at = COALESCE($4, last_received_at),
             last_source_event_id = $5,
             recovery_state = $6,
             commit_count = commit_count + 1,
             updated_at = now()
           WHERE checkpoint_id = $1`,
          [
            checkpoint.checkpointId, new Date(finalized), fromMs(commit.checkpoint.lastEventTimeMs),
            fromMs(commit.checkpoint.lastReceivedAtMs), commit.checkpoint.lastSourceEventId, commit.checkpoint.recoveryState
          ]
        );
      } else if (outcome === "inserted") {
        // A new window behind the durable watermark means the in-memory state
        // diverged from the database; refuse rather than corrupt the history.
        throw new CheckpointRegressionError(
          "Window " + aggregate.windowStartMs + " is behind checkpoint " + checkpoint.lastFinalizedMs + " for " + commit.mappingId
        );
      }
      return outcome;
    });
  }

  private async lockCheckpoint(client: pg.PoolClient, commit: WindowCommit): Promise<{ checkpointId: string; lastFinalizedMs: number | null }> {
    const series = commit.aggregate.series;
    await client.query(
      `INSERT INTO vie.ingestion_checkpoints (venue, product_type, mapping_id, stream_name, endpoint_group, recovery_state)
       VALUES ($1, $2, $3, $4, $5, 'initialising')
       ON CONFLICT (mapping_id, stream_name, endpoint_group) DO NOTHING`,
      [series.venue, series.productType, commit.mappingId, commit.checkpoint.streamName, commit.checkpoint.endpointGroup]
    );
    const locked = await client.query<{ checkpoint_id: string; last_finalized_window_end: Date | null }>(
      `SELECT checkpoint_id, last_finalized_window_end FROM vie.ingestion_checkpoints
       WHERE mapping_id = $1 AND stream_name = $2 AND endpoint_group = $3 FOR UPDATE`,
      [commit.mappingId, commit.checkpoint.streamName, commit.checkpoint.endpointGroup]
    );
    const row = locked.rows[0];
    if (row === undefined) throw new Error("Checkpoint row missing after upsert.");
    return { checkpointId: row.checkpoint_id, lastFinalizedMs: row.last_finalized_window_end?.getTime() ?? null };
  }

  /**
   * A never-seen trade arrived for a finalized window: the stored aggregate
   * is missing it, so a complete row is downgraded to incomplete. Unavailable
   * rows keep NULL measurements; only the counter changes.
   */
  public async markLateEvent(marker: LateEventMarker): Promise<void> {
    await this.db.query(
      `UPDATE vie.market_aggregates_1m SET
         late_event_count = late_event_count + 1,
         coverage_state = CASE WHEN coverage_state = 'complete' THEN 'incomplete' ELSE coverage_state END,
         quality_status = CASE WHEN quality_status = 'valid' THEN 'degraded' ELSE quality_status END,
         is_complete = CASE WHEN coverage_state = 'unavailable' THEN is_complete ELSE false END,
         event_coverage_ratio = CASE WHEN coverage_state = 'complete' THEN NULL ELSE event_coverage_ratio END,
         covered_duration_ms = CASE WHEN coverage_state = 'complete' THEN NULL ELSE covered_duration_ms END,
         quality_reasons = CASE WHEN quality_reasons ? 'late_event_after_finalization' THEN quality_reasons
                                ELSE quality_reasons || '["late_event_after_finalization"]'::jsonb END,
         updated_at = now()
       WHERE mapping_id = $1 AND window_start = $2`,
      [marker.mappingId, new Date(marker.windowStartMs)]
    );
  }
}
