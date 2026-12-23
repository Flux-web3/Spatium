import { hashObject, s05ResearchStrategyFor, s05RuleSpecification as researchS05RuleSpecification, s05ParameterSpecification as researchS05ParameterSpecification, validateResearchStrategyConfig, validateResearchEvaluationRecord, type BaselineObservation, type SimulatedTrade, type ReplayResult, type MetricsSummary, type S05Config, type ResearchStrategyRegistration, type ResearchEvaluationRecord } from "@vie-mavi/research";
import type pg from "pg";
import type { CandleSeriesRecord } from "./candle-repository.js";
import { fromMs, type Database } from "./database.js";
import { SignalLifecycleRepository } from "./signal-repository.js";

/**
 * vie-shadow-sim-v2: net results only when complete (perpetual funding
 * required), gap-through-stop execution reference, content-hash conflict
 * detection. v1 rows remain as stored.
 */
export const SIMULATION_VERSION = "vie-shadow-sim-v2";

export class SimulationConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "SimulationConflictError";
  }
}

export type RunKind = "backtest" | "walk_forward_test" | "walk_forward_train" | "forward_shadow";

export class ResearchRunConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ResearchRunConflictError";
  }
}

export function s05RuleSpecification(): Record<string, unknown> {
  return researchS05RuleSpecification();
}

/** Persist any versioned research strategy using the shared definition contract. */
export async function ensureResearchStrategyVersion(
  signals: SignalLifecycleRepository,
  registration: ResearchStrategyRegistration,
  client?: pg.PoolClient
): Promise<void> {
  if (registration.strategyId.trim() === "" || registration.strategyVersion.trim() === "" || registration.description.trim() === "") {
    throw new TypeError("Research strategy registration requires an ID, version and description.");
  }
  await signals.ensureStrategyVersion(
    registration.strategyId,
    registration.strategyVersion,
    registration.description,
    { ...registration.ruleSpecification },
    { ...registration.parameterSpecification },
    client
  );
}

/**
 * Backward-compatible S05 persistence entry point. New strategies should use
 * ensureResearchStrategyVersion() with their own registered definition.
 */
export async function ensureS05StrategyVersion(
  signals: SignalLifecycleRepository,
  config: S05Config,
  client?: pg.PoolClient
): Promise<void> {
  // S05-v1 or a declared successor candidate (ADR 0017); each registers under its own version.
  const definition = s05ResearchStrategyFor(config);
  const validated = validateResearchStrategyConfig(definition, config);
  const registration = definition.registration(validated);
  await ensureResearchStrategyVersion(signals, registration, client);
}

export function s05ParameterSpecification(): Record<string, unknown> {
  return researchS05ParameterSpecification();
}

export async function insertSimulation(client: pg.PoolClient, trade: SimulatedTrade, signalUuid: string, researchRunId: string | null, lifecycleSequence: number, cutoffMs: number): Promise<"inserted" | "identical"> {
  const contentHash = hashObject(trade);
  const result = await client.query<{ simulation_id: string }>(
    `INSERT INTO vie.signal_simulation_runs (
       signal_id, research_run_id, simulation_version, lifecycle_sequence, cutoff_at, status, lifecycle_state, exit_reason,
       product_type, quantity, closed_quantity, remaining_quantity, entry_at, entry_reference_price, entry_fill_price,
       entry_notional, realized_gross_pnl, realized_net_pnl, fees, spread_cost, slippage_cost, funding_status, funding_cost,
       mark_price, mark_at, unrealized_gross_pnl, unrealized_net_pnl, gross_return, net_return, holding_ms,
       max_favorable_excursion, max_adverse_excursion, leverage, cost_model_version, fill_model_version, flags,
       content_hash, net_completeness
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23,
       $24, $25, $26, $27, $28, $29, $30, $31, $32, $33::jsonb, $34, $35, $36::jsonb, $37, $38)
     ON CONFLICT (signal_id, simulation_version, lifecycle_sequence, cutoff_at) DO NOTHING
     RETURNING simulation_id`,
    [signalUuid, researchRunId, SIMULATION_VERSION, lifecycleSequence, new Date(cutoffMs), trade.status, trade.lifecycleState,
      trade.exitReason, trade.productType, trade.quantity, trade.closedQuantity, trade.remainingQuantity, fromMs(trade.entryAtMs),
      trade.entryReferencePrice, trade.entryFillPrice, trade.entryNotional, trade.realizedGrossPnl, trade.realizedNetPnl, trade.fees,
      trade.spreadCost, trade.slippageCost, trade.fundingStatus, trade.fundingCost, trade.markPrice, fromMs(trade.markTimeMs),
      trade.unrealizedGrossPnl, trade.unrealizedNetPnl, trade.grossReturn, trade.netReturn, trade.holdingMs,
      trade.maxFavorableExcursion, trade.maxAdverseExcursion, trade.leverage === null ? null : JSON.stringify(trade.leverage),
      trade.costModelVersion, trade.fillModelVersion, JSON.stringify(trade.flags), contentHash, trade.netCompleteness]
  );
  const simulationId = result.rows[0]?.simulation_id;
  if (simulationId === undefined) {
    // Same key already stored: it must be the same simulation, never a silently ignored different one.
    const stored = await client.query<{ content_hash: string | null }>(
      `SELECT content_hash FROM vie.signal_simulation_runs
        WHERE signal_id = $1 AND simulation_version = $2 AND lifecycle_sequence = $3 AND cutoff_at = $4`,
      [signalUuid, SIMULATION_VERSION, lifecycleSequence, new Date(cutoffMs)]
    );
    if (stored.rows[0]?.content_hash !== contentHash) {
      throw new SimulationConflictError("A different simulation is already stored for " + trade.signalId + " at sequence " + lifecycleSequence + ".");
    }
    return "identical";
  }
  for (const [index, leg] of trade.legs.entries()) {
    await client.query(
      `INSERT INTO vie.signal_simulation_legs (simulation_id, leg_no, kind, event_key, occurred_at, quantity, reference_price,
         fill_price, fee, spread_cost, slippage_cost, funding_cost, gross_pnl, net_pnl)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [simulationId, index, leg.kind, leg.eventId, new Date(leg.atMs), leg.quantity, leg.referencePrice, leg.fillPrice, leg.fee,
        leg.spreadCost, leg.slippageCost, leg.fundingCost, leg.grossPnl, leg.netPnl]
    );
  }
  return "inserted";
}

export interface EvaluationContext {
  readonly runKey: string;
  readonly seriesId: string;
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly configHash: string;
  readonly inputSnapshotHash: string;
}

/** Bulk-insert evaluation records; 'enter' decisions must map to a stored signal. */
export async function insertEvaluations(
  client: pg.PoolClient,
  context: EvaluationContext,
  records: ReplayResult["evaluations"],
  uuidBySource: ReadonlyMap<number, string>,
  ignoreExisting: boolean
): Promise<number> {
  const rows = records.map(record => {
    const decision = record.decision.action;
    const evaluation = record.evaluation;
    return [
      context.runKey, context.seriesId, context.strategyId, context.strategyVersion, context.configHash,
      new Date(evaluation.sourceCandleOpenTimeMs), evaluation.status, decision, JSON.stringify(record.decision),
      evaluation.longCount, evaluation.componentCount, evaluation.score, JSON.stringify(evaluation.components),
      context.inputSnapshotHash, decision === "enter" ? (uuidBySource.get(evaluation.sourceCandleOpenTimeMs) ?? null) : null
    ];
  });
  let inserted = 0;
  for (let offset = 0; offset < rows.length; offset += 400) {
    const chunk = rows.slice(offset, offset + 400);
    const values: unknown[] = [];
    const tuples = chunk.map((row, i) => {
      values.push(...row);
      const b = i * 15;
      return "(" + Array.from({ length: 15 }, (_, k) => "$" + (b + k + 1) + (k === 8 || k === 12 ? "::jsonb" : "")).join(", ") + ")";
    });
    const result = await client.query(
      `INSERT INTO vie.strategy_evaluations (run_key, series_id, strategy_id, strategy_version, config_hash, source_candle_open_time,
         evaluation_status, decision, decision_detail, long_count, component_count, score, components, input_snapshot_hash, signal_id)
       VALUES ` + tuples.join(", ") + (ignoreExisting ? " ON CONFLICT (run_key, series_id, config_hash, source_candle_open_time) DO NOTHING" : ""),
      values
    );
    inserted += result.rowCount ?? 0;
  }
  return inserted;
}


/**
 * Persist strategy-neutral evaluation envelopes without overloading the
 * historical S05 score/component columns. All records are validated before
 * the first INSERT, and every "enter" decision must resolve to a stored
 * lifecycle signal from the same source candle.
 */
export async function insertStrategyEvaluationRecords(
  client: pg.PoolClient,
  context: EvaluationContext,
  records: readonly ResearchEvaluationRecord[],
  uuidBySource: ReadonlyMap<number, string>,
  ignoreExisting: boolean
): Promise<number> {
  if ([context.runKey, context.seriesId, context.strategyId, context.strategyVersion]
      .some(value => typeof value !== "string" || value.trim() === "")) {
    throw new TypeError("Generic evaluation persistence requires a complete run, series and strategy identity.");
  }
  if (!/^[a-f0-9]{64}$/u.test(context.configHash) || !/^[a-f0-9]{64}$/u.test(context.inputSnapshotHash)) {
    throw new TypeError("Generic evaluation persistence requires lowercase SHA-256 config and input snapshot hashes.");
  }
  if (!Array.isArray(records)) throw new TypeError("Generic evaluation records must be an array.");

  const seen = new Set<number>();
  const rows = records.map(candidate => {
    const record = validateResearchEvaluationRecord(candidate);
    if (seen.has(record.sourceCandleOpenTimeMs)) {
      throw new Error("Generic evaluation batch contains a duplicate source candle timestamp.");
    }
    seen.add(record.sourceCandleOpenTimeMs);
    let signalUuid: string | null = null;
    if (record.decision === "enter") {
      const mapped = uuidBySource.get(record.sourceCandleOpenTimeMs);
      if (typeof mapped !== "string" || mapped.trim() === "") {
        throw new Error("An enter evaluation requires a mapped signal UUID for its source candle.");
      }
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(mapped)) {
        throw new TypeError("A mapped signal UUID must be a UUID.");
      }
      signalUuid = mapped;
    }
    return [
      context.runKey, context.seriesId, context.strategyId, context.strategyVersion, context.configHash,
      new Date(record.sourceCandleOpenTimeMs), record.status, record.decision, JSON.stringify(record.decisionDetail),
      null, null, null, JSON.stringify([]), context.inputSnapshotHash, signalUuid,
      record.payloadSchemaVersion, JSON.stringify(record.payload)
    ];
  });

  let inserted = 0;
  for (let offset = 0; offset < rows.length; offset += 400) {
    const chunk = rows.slice(offset, offset + 400);
    const values: unknown[] = [];
    const tuples = chunk.map((row, index) => {
      values.push(...row);
      const base = index * 17;
      return "(" + Array.from({ length: 17 }, (_, field) =>
        "$" + (base + field + 1) + ([8, 12, 16].includes(field) ? "::jsonb" : "")
      ).join(", ") + ")";
    });
    const statement = [
      "INSERT INTO vie.strategy_evaluations (",
      "run_key, series_id, strategy_id, strategy_version, config_hash, source_candle_open_time,",
      "evaluation_status, decision, decision_detail, long_count, component_count, score, components,",
      "input_snapshot_hash, signal_id, evaluation_payload_version, evaluation_payload",
      ") VALUES " + tuples.join(", ")
    ].join(" ") + (ignoreExisting
      ? " ON CONFLICT (run_key, series_id, config_hash, source_candle_open_time) DO NOTHING"
      : "");
    const result = await client.query(statement, values);
    inserted += result.rowCount ?? 0;
  }
  return inserted;
}

/** Record that an evaluation could not run (stale/unavailable/invalid data). Never a "no signal". */
export async function insertBlockedEvaluation(db: Database, context: Omit<EvaluationContext, "inputSnapshotHash">, sourceCandleOpenTimeMs: number,
  status: "data_unavailable" | "data_stale" | "data_invalid", detail: Record<string, unknown>): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO vie.strategy_evaluations (run_key, series_id, strategy_id, strategy_version, config_hash, source_candle_open_time,
       evaluation_status, decision, decision_detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8::jsonb)
     ON CONFLICT (run_key, series_id, config_hash, source_candle_open_time) DO NOTHING`,
    [context.runKey, context.seriesId, context.strategyId, context.strategyVersion, context.configHash, new Date(sourceCandleOpenTimeMs), status, JSON.stringify(detail)]
  );
  return (result.rowCount ?? 0) === 1;
}

/** Persist one VIE-001 baseline observation (idempotent per series/slot/policy). */
/**
 * Retired by migration 009: unhashed (v1) baseline observations can no longer
 * be stored, because their identity (a version string only) could not detect
 * a changed policy or changed inputs. Use BaselinePolicyRepository with a
 * registered, hashed policy. Existing v1 rows are kept unchanged.
 */
export async function saveBaselineObservation(_db: Database, _seriesId: string, observation: BaselineObservation): Promise<boolean> {
  throw new Error("Unhashed baseline persistence (" + observation.policyVersion + ") is retired by migration 009; use BaselinePolicyRepository.saveObservation with a registered policy.");
}

/**
 * Persists a replay/backtest run: run manifest, every strategy evaluation,
 * each signal with its typed events, and one shadow-simulation record per
 * signal. A rerun with the same run key and manifest is a no-op; the same
 * key with a different manifest is refused.
 */
export class ResearchRepository {
  private readonly db: Database;
  private readonly signals: SignalLifecycleRepository;

  public constructor(db: Database) {
    this.db = db;
    this.signals = new SignalLifecycleRepository(db);
  }

  public async persistReplay(input: {
    readonly result: ReplayResult;
    readonly series: CandleSeriesRecord;
    readonly runKind: RunKind;
    readonly codeVersion: string;
    readonly summary: MetricsSummary;
  }): Promise<{ runId: string; status: "created" | "already_persisted" }> {
    const { result, series } = input;
    const manifest = result.manifest;
    const existing = await this.db.query<{ run_id: string; manifest_hash: string; status: string }>(
      "SELECT run_id, manifest_hash, status FROM vie.research_runs WHERE run_key = $1", [manifest.runId]
    );
    const prior = existing.rows[0];
    if (prior !== undefined) {
      if (prior.manifest_hash !== manifest.manifestHash) throw new ResearchRunConflictError("Run " + manifest.runId + " exists with a different manifest.");
      if (prior.status === "completed") return { runId: prior.run_id, status: "already_persisted" };
      throw new ResearchRunConflictError("Run " + manifest.runId + " exists in status " + prior.status + "; use a new run key.");
    }

    return this.db.withTransaction(async client => {
      await ensureS05StrategyVersion(this.signals, manifest.config, client);
      const run = await client.query<{ run_id: string }>(
        `INSERT INTO vie.research_runs (run_key, run_kind, strategy_id, strategy_version, config_hash, series_id, manifest,
           manifest_hash, data_snapshot_hash, window_label, window_start, window_end, cost_model, fill_model, funding_status, code_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, $15, $16) RETURNING run_id`,
        [manifest.runId, input.runKind, manifest.strategyId, manifest.strategyVersion, manifest.configHash, series.seriesId,
          JSON.stringify(manifest), manifest.manifestHash, manifest.dataSnapshot.contentHash, manifest.window.label,
          new Date(manifest.window.startMs), new Date(manifest.window.endMs),
          manifest.costModel === null ? null : JSON.stringify(manifest.costModel), JSON.stringify(manifest.fillModel),
          manifest.fundingStatus, input.codeVersion]
      );
      const runId = run.rows[0]!.run_id;

      const uuidBySource = new Map<number, string>();
      // Valuation cutoff: the mark time for open trades, otherwise the run window end.
      const cutoff = manifest.window.endMs;
      for (const [index, signal] of result.signals.entries()) {
        const issued = await this.signals.issue({
          issuance: signal.view.issuance,
          candleSeriesId: series.seriesId,
          recordClass: "backtest",
          researchRunId: runId,
          evidence: { runKey: manifest.runId, manifestHash: manifest.manifestHash, configHash: manifest.configHash },
          sourceReferences: [signal.view.issuance.dataSnapshotRef, "manifest:" + manifest.manifestHash]
        }, client);
        uuidBySource.set(signal.view.issuance.sourceCandleOpenTimeMs, issued.signalUuid);
        for (const event of signal.events) await this.signals.appendEvent(signal.view.issuance.signalId, event, client);
        const trade = result.trades[index];
        if (trade === undefined || trade.signalId !== signal.view.issuance.signalId) throw new Error("Trade/signal ordering mismatch.");
        await insertSimulation(client, trade, issued.signalUuid, runId, signal.view.lastSequence, trade.markTimeMs ?? cutoff);
      }

      await insertEvaluations(client, {
        runKey: manifest.runId, seriesId: series.seriesId, strategyId: manifest.strategyId, strategyVersion: manifest.strategyVersion,
        configHash: manifest.configHash, inputSnapshotHash: manifest.dataSnapshot.contentHash
      }, result.evaluations, uuidBySource, false);
      await client.query(
        "UPDATE vie.research_runs SET status = 'completed', summary = $2::jsonb, finished_at = now() WHERE run_id = $1",
        [runId, JSON.stringify({ metrics: input.summary, diagnostics: result.diagnostics })]
      );
      return { runId, status: "created" as const };
    });
  }

  /** Strategy-level totals recomputed in SQL from the stored ledger (reconciliation source). */
  public async ledgerTotals(runKey: string): Promise<{ signals: number; closed: number; open: number; notFilled: number; grossReturnSum: string; netReturnSum: string | null }> {
    const result = await this.db.query<{ signals: string; closed: string; open: string; not_filled: string; gross: string | null; net: string | null; net_missing: string }>(
      `SELECT count(*)::text AS signals,
              count(*) FILTER (WHERE sr.status = 'closed')::text AS closed,
              count(*) FILTER (WHERE sr.status = 'open')::text AS open,
              count(*) FILTER (WHERE sr.status = 'not_filled')::text AS not_filled,
              COALESCE(sum(sr.gross_return) FILTER (WHERE sr.status = 'closed'), 0)::text AS gross,
              sum(sr.net_return) FILTER (WHERE sr.status = 'closed')::text AS net,
              count(*) FILTER (WHERE sr.status = 'closed' AND sr.net_return IS NULL)::text AS net_missing
       FROM vie.signal_simulation_runs sr JOIN vie.research_runs r ON r.run_id = sr.research_run_id
       WHERE r.run_key = $1`,
      [runKey]
    );
    const row = result.rows[0]!;
    return {
      signals: Number(row.signals), closed: Number(row.closed), open: Number(row.open), notFilled: Number(row.not_filled),
      grossReturnSum: row.gross ?? "0",
      netReturnSum: Number(row.net_missing) > 0 ? null : (row.net ?? "0")
    };
  }
}
