import { hashObject, type BaselineObservation, type SimulatedTrade, type ReplayResult, type MetricsSummary, type S05Config } from "@vie-mavi/research";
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
  return {
    description: "Multi-lookback Donchian/time-series-momentum ensemble, long-only, research candidate. See docs/RESEARCH-ENGINE.md.",
    components: "per-lookback channel over prior completed candles; breakout entry; trailing midline/lower-channel exit",
    score: "fraction of components long (agreement, not probability)",
    signal: "enter at next candle open when score >= entry threshold; rule exit when score <= exit threshold or max holding",
    stop: "lowest low/close over stop lookback; trails upward only"
  };
}

/** Persist a strategy version (rule logic) and the parameter family; parameters per run are identified by config hash. */
export async function ensureS05StrategyVersion(signals: SignalLifecycleRepository, config: S05Config, client?: pg.PoolClient): Promise<void> {
  await signals.ensureStrategyVersion(
    config.strategyId, config.version,
    "VIE-S05 daily multi-lookback trend ensemble (research only; not approved)",
    s05RuleSpecification(),
    { parameterised: true, identifiedBy: "config_hash", researchLookbackFamily: [5, 10, 20, 30, 60, 90, 150, 250, 360] },
    client
  );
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
export async function saveBaselineObservation(db: Database, seriesId: string, observation: BaselineObservation): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO vie.volume_baseline_observations (series_id, observation_open_time, policy_version, provisional, volume_field, status,
       raw_volume, baseline_mean, sample_count, required_samples, relative_volume, robust_median, robust_mad, outlier_open_times, excluded_slots)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb)
     ON CONFLICT (series_id, observation_open_time, policy_version) DO NOTHING`,
    [seriesId, new Date(observation.observationOpenTimeMs), observation.policyVersion, observation.provisional, "quoteVolume",
      observation.status, observation.rawVolume, observation.baselineMean, observation.sampleCount, observation.requiredSamples,
      observation.relativeVolume, observation.robust?.median ?? null, observation.robust?.mad ?? null,
      JSON.stringify(observation.robust?.outlierOpenTimes.map(t => new Date(t).toISOString()) ?? []),
      JSON.stringify(observation.excluded.map(e => ({ openTime: new Date(e.openTimeMs).toISOString(), reason: e.reason })))]
  );
  return (result.rowCount ?? 0) === 1;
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
