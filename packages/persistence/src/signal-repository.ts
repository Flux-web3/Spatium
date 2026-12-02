import {
  SIGNAL_LIFECYCLE_VERSION,
  TIMEFRAME_MS,
  applySignalEvent,
  dec,
  replaySignalLifecycle,
  signalEventFingerprint,
  type CandleTimeframe,
  type ProductType,
  type SignalEvent,
  type SignalIssuance,
  type SignalLifecycleView,
  type Venue
} from "@vie-mavi/domain";
import { createHash } from "node:crypto";
import type pg from "pg";
import type { Database, Queryable } from "./database.js";

/**
 * issuance_conflict: same signal key, different issuance or context.
 * series_identity_mismatch: the candle series does not carry the issuance's venue/product/symbol/timeframe.
 * unknown_series / unknown_signal: referenced row does not exist.
 * event_conflict: an event key reused with different content.
 */
export type SignalConflictCode = "issuance_conflict" | "series_identity_mismatch" | "unknown_series" | "unknown_signal" | "event_conflict";

export class SignalConflictError extends Error {
  public readonly code: SignalConflictCode;
  public constructor(code: SignalConflictCode, message: string) {
    super(code + ": " + message);
    this.name = "SignalConflictError";
    this.code = code;
  }
}

export const ISSUANCE_FINGERPRINT_VERSION = "vie-issuance-fingerprint-v1";

/** Canonical JSON: code-point key order, undefined members dropped, JSON-normalised leaves. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(v => (v === undefined ? "null" : canonical(v))).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).filter(k => record[k] !== undefined).sort()
    .map(k => JSON.stringify(k) + ":" + canonical(record[k])).join(",") + "}";
}

/** The exact document the issuance fingerprint covers (decimals exact-normalised, context included). */
export function issuanceFingerprintDocument(input: IssueSignalInput): Record<string, unknown> {
  const i = input.issuance;
  return {
    version: ISSUANCE_FINGERPRINT_VERSION,
    issuance: {
      signalId: i.signalId, strategyId: i.strategyId, strategyVersion: i.strategyVersion, configHash: i.configHash,
      venue: i.venue, productType: i.productType, symbol: i.symbol, timeframe: i.timeframe, direction: i.direction,
      issuedAtMs: i.issuedAtMs, sourceCandleOpenTimeMs: i.sourceCandleOpenTimeMs,
      entryReferencePrice: dec(i.entryReferencePrice), initialStopPrice: dec(i.initialStopPrice), quantity: dec(i.quantity),
      entryDeadlineMs: i.entryDeadlineMs, dataSnapshotRef: i.dataSnapshotRef
    },
    context: {
      candleSeriesId: input.candleSeriesId.toLowerCase(),
      recordClass: input.recordClass,
      researchRunId: input.researchRunId === null ? null : input.researchRunId.toLowerCase(),
      // Same normalisation the JSONB column applies on write.
      evidence: JSON.parse(JSON.stringify(input.evidence)) as unknown,
      sourceReferences: [...input.sourceReferences]
    }
  };
}

/** SHA-256 over the canonical issuance document. */
export function issuanceFingerprint(input: IssueSignalInput): string {
  return createHash("sha256").update(canonical(issuanceFingerprintDocument(input)), "utf8").digest("hex");
}

export interface IssueSignalInput {
  readonly issuance: SignalIssuance;
  readonly candleSeriesId: string;
  readonly recordClass: "forward_shadow" | "backtest";
  readonly researchRunId: string | null;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly sourceReferences: readonly string[];
}

/** snake_case payload of a typed event; decimal values stay strings (exact). */
export function eventPayload(event: SignalEvent): Record<string, string> {
  switch (event.type) {
    case "entry_filled":
      return { reference_price: event.referencePrice, fill_price: event.fillPrice };
    case "stop_adjusted":
      return { previous_stop: event.previousStop, new_stop: event.newStop, reason: event.reason, rule: event.rule, reference_price: event.referencePrice };
    case "partial_exit":
      return { quantity: event.quantity, remaining_quantity: event.remainingQuantity, reference_price: event.referencePrice, fill_price: event.fillPrice, reason: event.reason };
    case "stop_hit":
      return {
        stop_kind: event.stopKind, stop_price: event.stopPrice, fill_price: event.fillPrice, quantity: event.quantity,
        ...(event.referencePrice === undefined ? {} : { reference_price: event.referencePrice })
      };
    case "rule_exit":
      return { reason: event.reason, reference_price: event.referencePrice, fill_price: event.fillPrice, quantity: event.quantity };
    case "expired":
    case "invalidated":
    case "cancelled":
      return { reason: event.reason };
  }
}

interface EventRow {
  event_type: SignalEvent["type"];
  event_key: string;
  sequence_no: number;
  event_time: Date;
  source_candle_open_time: Date | null;
  event_payload: Record<string, string>;
}

export function eventFromRow(row: EventRow): SignalEvent {
  const base = {
    eventId: row.event_key,
    sequence: row.sequence_no,
    occurredAtMs: row.event_time.getTime(),
    sourceCandleOpenTimeMs: row.source_candle_open_time?.getTime() ?? null
  };
  const p = row.event_payload;
  switch (row.event_type) {
    case "entry_filled":
      return { ...base, type: "entry_filled", referencePrice: p.reference_price!, fillPrice: p.fill_price! };
    case "stop_adjusted":
      return { ...base, type: "stop_adjusted", previousStop: p.previous_stop!, newStop: p.new_stop!, reason: p.reason!, rule: p.rule!, referencePrice: p.reference_price! };
    case "partial_exit":
      return { ...base, type: "partial_exit", quantity: p.quantity!, remainingQuantity: p.remaining_quantity!, referencePrice: p.reference_price!, fillPrice: p.fill_price!, reason: p.reason! };
    case "stop_hit":
      return {
        ...base, type: "stop_hit", stopKind: p.stop_kind as "initial" | "trailing", stopPrice: p.stop_price!, fillPrice: p.fill_price!, quantity: p.quantity!,
        ...(p.reference_price === undefined ? {} : { referencePrice: p.reference_price })
      };
    case "rule_exit":
      return { ...base, type: "rule_exit", reason: p.reason!, referencePrice: p.reference_price!, fillPrice: p.fill_price!, quantity: p.quantity! };
    case "expired":
    case "invalidated":
    case "cancelled":
      return { ...base, type: row.event_type, reason: p.reason! };
  }
}

interface SignalRow {
  signal_id: string;
  deduplication_key: string;
  strategy_id: string;
  strategy_version: string;
  config_hash: string;
  venue: Venue;
  product_type: ProductType;
  symbol: string;
  timeframe: CandleTimeframe;
  direction: "long";
  issued_at: Date;
  source_candle_open_time: Date;
  entry_price: string;
  stop_price: string;
  signal_quantity: string;
  entry_deadline: Date;
  data_snapshot_ref: string;
}

/** Stored typed-signal row → domain issuance. */
function issuanceFromRow(row: SignalRow): SignalIssuance {
  return {
    signalId: row.deduplication_key,
    strategyId: row.strategy_id,
    strategyVersion: row.strategy_version,
    configHash: row.config_hash,
    venue: row.venue,
    productType: row.product_type,
    symbol: row.symbol,
    timeframe: row.timeframe,
    direction: row.direction,
    issuedAtMs: row.issued_at.getTime(),
    sourceCandleOpenTimeMs: row.source_candle_open_time.getTime(),
    entryReferencePrice: dec(row.entry_price),
    initialStopPrice: dec(row.stop_price),
    quantity: dec(row.signal_quantity),
    entryDeadlineMs: row.entry_deadline.getTime(),
    dataSnapshotRef: row.data_snapshot_ref
  };
}

export interface StoredSignal {
  readonly signalUuid: string;
  readonly seriesId: string;
  readonly sourceKind: string;
  readonly issuance: SignalIssuance;
  readonly events: readonly SignalEvent[];
}

/**
 * Persistence for the typed signal lifecycle. Every append replays the
 * stored issuance and events through the domain reducer inside a
 * row-locked transaction, inserts exactly one event and updates the
 * projection; the database triggers enforce the same invariants again.
 */
export class SignalLifecycleRepository {
  private readonly db: Database;

  public constructor(db: Database) {
    this.db = db;
  }

  public async ensureStrategyVersion(
    strategyId: string,
    strategyVersion: string,
    description: string,
    ruleSpecification: Record<string, unknown>,
    parameterSpecification: Record<string, unknown>,
    client: Queryable = this.db
  ): Promise<void> {
    await client.query(
      `INSERT INTO vie.strategy_definitions (strategy_id, strategy_name, strategy_family, strategy_status, description)
       VALUES ($1, $2, 'research', 'research', $3) ON CONFLICT (strategy_id) DO NOTHING`,
      [strategyId, strategyId, description]
    );
    await client.query(
      `INSERT INTO vie.strategy_versions (strategy_id, strategy_version, rule_specification, parameter_specification, status)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, 'research') ON CONFLICT (strategy_id, strategy_version) DO NOTHING`,
      [strategyId, strategyVersion, JSON.stringify(ruleSpecification), JSON.stringify(parameterSpecification)]
    );
  }

  /**
   * Issue a signal idempotently (keyed by the domain signal ID), serialised per
   * key with a transaction-scoped advisory lock. The complete issuance
   * fingerprint (domain fields + persistence context) decides: identical →
   * the existing signal is returned and nothing is written; different → a
   * typed conflict. Issuance is never rewritten. A legacy row without a
   * fingerprint is reconstructed and gets one only once proven equivalent.
   */
  public async issue(input: IssueSignalInput, client?: pg.PoolClient): Promise<{ signalUuid: string; created: boolean }> {
    const run = async (c: pg.PoolClient): Promise<{ signalUuid: string; created: boolean }> => {
      const issuance = input.issuance;
      // Domain validation first: nothing is written for an invalid issuance.
      replaySignalLifecycle(issuance, []);
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["vie.signal:" + issuance.signalId]);
      const series = await c.query<{ venue: string; product_type: string; symbol: string; timeframe: string }>(
        "SELECT venue, product_type, symbol, timeframe FROM vie.candle_series WHERE series_id::text = $1",
        [input.candleSeriesId.toLowerCase()]
      );
      const seriesRow = series.rows[0];
      if (seriesRow === undefined) throw new SignalConflictError("unknown_series", "Candle series " + input.candleSeriesId + " does not exist.");
      const expected = [issuance.venue, issuance.productType, issuance.symbol, issuance.timeframe];
      const actual = [seriesRow.venue, seriesRow.product_type, seriesRow.symbol, seriesRow.timeframe];
      if (expected.some((v, k) => v !== actual[k])) {
        throw new SignalConflictError("series_identity_mismatch",
          "Signal " + issuance.signalId + " is for " + expected.join("/") + " but series " + input.candleSeriesId + " is " + actual.join("/") + ".");
      }
      const fingerprint = issuanceFingerprint(input);
      const existing = await this.existingIssuance(c, issuance.signalId);
      if (existing !== null) {
        if (existing.fingerprint !== null) {
          if (existing.fingerprint !== fingerprint) {
            throw new SignalConflictError("issuance_conflict", "Signal " + issuance.signalId + " already exists with a different issuance or context.");
          }
          return { signalUuid: existing.uuid, created: false };
        }
        // Legacy row: prove equivalence from the stored row, then record the fingerprint once.
        if (existing.reconstructed === null || issuanceFingerprint(existing.reconstructed) !== fingerprint) {
          throw new SignalConflictError("issuance_conflict", "Legacy signal " + issuance.signalId + " differs from the requested issuance or context.");
        }
        await c.query(
          `UPDATE vie.signals SET issuance_fingerprint = $2, issuance_fingerprint_version = $3
           WHERE signal_id = $1 AND issuance_fingerprint IS NULL`,
          [existing.uuid, fingerprint, ISSUANCE_FINGERPRINT_VERSION]
        );
        return { signalUuid: existing.uuid, created: false };
      }
      const evidence = await c.query<{ evidence_snapshot_id: string }>(
        `INSERT INTO vie.evidence_snapshots (evidence_type, source_references, evidence_payload)
         VALUES ('signal_issuance', $1::jsonb, $2::jsonb) RETURNING evidence_snapshot_id`,
        [JSON.stringify(input.sourceReferences), JSON.stringify(input.evidence)]
      );
      const inserted = await c.query<{ signal_id: string }>(
        `INSERT INTO vie.signals (
           deduplication_key, strategy_id, strategy_version, mapping_id, candle_series_id, record_class, research_run_id,
           direction, signal_state, timeframe_seconds, entry_type, entry_price, stop_price, target_prices,
           invalidation_rule_version, issued_at, expires_at, evidence_snapshot_id, source_candle_open_time, config_hash,
           data_snapshot_ref, signal_quantity, entry_deadline, lifecycle_version, current_stop_price, closed_quantity,
           remaining_quantity, last_event_sequence, issuance_fingerprint, issuance_fingerprint_version
         ) VALUES ($1, $2, $3, NULL, $4, $5, $6, 'long', 'qualified', $7, 'next_candle_open', $8, $9, '[]'::jsonb,
           $10, $11, $12, $13, $14, $15, $16, $17, $12, $18, $9, 0, $17, 0, $19, $20)
         RETURNING signal_id`,
        [issuance.signalId, issuance.strategyId, issuance.strategyVersion, input.candleSeriesId, input.recordClass, input.researchRunId,
          TIMEFRAME_MS[issuance.timeframe] / 1000, issuance.entryReferencePrice, issuance.initialStopPrice,
          issuance.strategyVersion + ":rule_exit", new Date(issuance.issuedAtMs), new Date(issuance.entryDeadlineMs),
          evidence.rows[0]!.evidence_snapshot_id, new Date(issuance.sourceCandleOpenTimeMs), issuance.configHash,
          issuance.dataSnapshotRef, issuance.quantity, SIGNAL_LIFECYCLE_VERSION, fingerprint, ISSUANCE_FINGERPRINT_VERSION]
      );
      return { signalUuid: inserted.rows[0]!.signal_id, created: true };
    };
    return client === undefined ? this.db.withTransaction(run) : run(client);
  }

  /** Stored issuance for a key, with its fingerprint and (for legacy rows) the reconstructed input. */
  private async existingIssuance(c: Queryable, signalKey: string): Promise<{ uuid: string; fingerprint: string | null; reconstructed: IssueSignalInput | null } | null> {
    const result = await c.query<SignalRow & {
      issuance_fingerprint: string | null; lifecycle_version: string | null; candle_series_id: string; record_class: "forward_shadow" | "backtest";
      research_run_id: string | null; source_references: unknown; evidence_payload: unknown;
    }>(
      `SELECT s.signal_id, s.deduplication_key, s.strategy_id, s.strategy_version, s.config_hash, cs.venue, cs.product_type,
              cs.symbol, cs.timeframe, s.direction, s.issued_at, s.source_candle_open_time, s.entry_price::text,
              s.stop_price::text, s.signal_quantity::text, s.entry_deadline, s.data_snapshot_ref, s.issuance_fingerprint,
              s.lifecycle_version, s.candle_series_id::text, s.record_class, s.research_run_id::text,
              e.source_references, e.evidence_payload
       FROM vie.signals s
       JOIN vie.candle_series cs ON cs.series_id = s.candle_series_id
       JOIN vie.evidence_snapshots e ON e.evidence_snapshot_id = s.evidence_snapshot_id
       WHERE s.deduplication_key = $1`,
      [signalKey]
    );
    const row = result.rows[0];
    if (row === undefined) {
      const any = await c.query<{ signal_id: string }>("SELECT signal_id FROM vie.signals WHERE deduplication_key = $1", [signalKey]);
      if (any.rows[0] !== undefined) throw new SignalConflictError("issuance_conflict", "Signal key " + signalKey + " is held by a non-lifecycle signal row.");
      return null;
    }
    if (row.lifecycle_version === null) throw new SignalConflictError("issuance_conflict", "Signal key " + signalKey + " is held by an untyped legacy signal.");
    if (row.issuance_fingerprint !== null) return { uuid: row.signal_id, fingerprint: row.issuance_fingerprint, reconstructed: null };
    const refs = row.source_references;
    const evidence = row.evidence_payload;
    const reconstructable = Array.isArray(refs) && refs.every(r => typeof r === "string") &&
      evidence !== null && typeof evidence === "object" && !Array.isArray(evidence) && row.record_class !== undefined;
    return {
      uuid: row.signal_id,
      fingerprint: null,
      reconstructed: reconstructable ? {
        issuance: issuanceFromRow(row),
        candleSeriesId: row.candle_series_id,
        recordClass: row.record_class,
        researchRunId: row.research_run_id,
        evidence: evidence as Record<string, unknown>,
        sourceReferences: refs as string[]
      } : null
    };
  }

  private async loadLocked(c: Queryable, signalKey: string, lock: boolean): Promise<{ uuid: string; issuance: SignalIssuance; events: SignalEvent[] }> {
    const result = await c.query<SignalRow>(
      `SELECT s.signal_id, s.deduplication_key, s.strategy_id, s.strategy_version, s.config_hash, cs.venue, cs.product_type,
              cs.symbol, cs.timeframe, s.direction, s.issued_at, s.source_candle_open_time, s.entry_price::text,
              s.stop_price::text, s.signal_quantity::text, s.entry_deadline, s.data_snapshot_ref
       FROM vie.signals s JOIN vie.candle_series cs ON cs.series_id = s.candle_series_id
       WHERE s.deduplication_key = $1` + (lock ? " FOR UPDATE OF s" : ""),
      [signalKey]
    );
    const row = result.rows[0];
    if (row === undefined) throw new SignalConflictError("unknown_signal", "Unknown typed signal " + signalKey);
    const issuance = issuanceFromRow(row);
    const events = await c.query<EventRow>(
      `SELECT event_type, event_key, sequence_no, event_time, source_candle_open_time, event_payload
       FROM vie.signal_events WHERE signal_id = $1 AND sequence_no IS NOT NULL ORDER BY sequence_no`,
      [row.signal_id]
    );
    return { uuid: row.signal_id, issuance, events: events.rows.map(eventFromRow) };
  }

  /**
   * Every typed signal of a record class with its ordered events and series
   * provenance (bulk, deterministic order: issue time, then signal key).
   */
  public async loadAll(recordClass: "forward_shadow" | "backtest", issuedBeforeMs?: number): Promise<readonly StoredSignal[]> {
    const signals = await this.db.query<SignalRow & { series_id: string; source_kind: string }>(
      `SELECT s.signal_id, s.deduplication_key, s.strategy_id, s.strategy_version, s.config_hash, cs.venue, cs.product_type,
              cs.symbol, cs.timeframe, s.direction, s.issued_at, s.source_candle_open_time, s.entry_price::text,
              s.stop_price::text, s.signal_quantity::text, s.entry_deadline, s.data_snapshot_ref, cs.series_id, cs.source_kind
       FROM vie.signals s JOIN vie.candle_series cs ON cs.series_id = s.candle_series_id
       WHERE s.record_class = $1 AND s.lifecycle_version IS NOT NULL AND ($2::timestamptz IS NULL OR s.issued_at < $2)
       ORDER BY s.issued_at, s.deduplication_key`,
      [recordClass, issuedBeforeMs === undefined ? null : new Date(issuedBeforeMs)]
    );
    const ids = signals.rows.map(r => r.signal_id);
    const events = ids.length === 0 ? [] : (await this.db.query<EventRow & { signal_id: string }>(
      `SELECT signal_id, event_type, event_key, sequence_no, event_time, source_candle_open_time, event_payload
       FROM vie.signal_events WHERE signal_id = ANY($1::uuid[]) AND sequence_no IS NOT NULL ORDER BY signal_id, sequence_no`,
      [ids]
    )).rows;
    const bySignal = new Map<string, SignalEvent[]>();
    for (const row of events) {
      const list = bySignal.get(row.signal_id) ?? [];
      list.push(eventFromRow(row));
      bySignal.set(row.signal_id, list);
    }
    return signals.rows.map(row => ({
      signalUuid: row.signal_id,
      seriesId: row.series_id,
      sourceKind: row.source_kind,
      issuance: issuanceFromRow(row),
      events: bySignal.get(row.signal_id) ?? []
    }));
  }

  /** Rebuild the lifecycle deterministically from the stored issuance and events. */
  public async load(signalKey: string): Promise<{ readonly issuance: SignalIssuance; readonly events: readonly SignalEvent[]; readonly view: SignalLifecycleView }> {
    const loaded = await this.loadLocked(this.db, signalKey, false);
    return { issuance: loaded.issuance, events: loaded.events, view: replaySignalLifecycle(loaded.issuance, loaded.events) };
  }

  /** Append one event idempotently. Returns 'duplicate' for an identical redelivery. */
  public async appendEvent(signalKey: string, event: SignalEvent, client?: pg.PoolClient): Promise<"applied" | "duplicate"> {
    const run = async (c: pg.PoolClient): Promise<"applied" | "duplicate"> => {
      const loaded = await this.loadLocked(c, signalKey, true);
      const view = replaySignalLifecycle(loaded.issuance, loaded.events);
      const stored = loaded.events.find(e => e.eventId === event.eventId);
      if (stored !== undefined) {
        if (signalEventFingerprint(stored) === signalEventFingerprint(event)) return "duplicate";
        throw new SignalConflictError("event_conflict", "Event " + event.eventId + " already stored with different content.");
      }
      const next = applySignalEvent(view, event).view;
      await c.query(
        `INSERT INTO vie.signal_events (signal_id, event_type, from_state, to_state, event_time, event_payload, sequence_no, event_key, source_candle_open_time)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)`,
        [loaded.uuid, event.type, view.state, next.state, new Date(event.occurredAtMs), JSON.stringify(eventPayload(event)),
          event.sequence, event.eventId, event.sourceCandleOpenTimeMs === null ? null : new Date(event.sourceCandleOpenTimeMs)]
      );
      await c.query(
        `UPDATE vie.signals SET signal_state = $2, current_stop_price = $3, closed_quantity = $4, remaining_quantity = $5,
           last_event_sequence = $6, terminal_reason = $7 WHERE signal_id = $1`,
        [loaded.uuid, next.state, next.currentStop, next.closedQuantity, next.remainingQuantity, next.lastSequence, next.terminalReason]
      );
      return "applied";
    };
    return client === undefined ? this.db.withTransaction(run) : run(client);
  }
}
