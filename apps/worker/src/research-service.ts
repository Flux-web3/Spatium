import { TIMEFRAME_MS, type Candle } from "@vie-mavi/domain";
import {
  assessCandleFreshness,
  lastClosedOpenTime,
  type HealthRegistry,
  type Logger
} from "@vie-mavi/ingestion";
import {
  CandleRepository,
  ResearchRepository,
  SignalLifecycleRepository,
  ensureS05StrategyVersion,
  insertBlockedEvaluation,
  insertEvaluations,
  insertSimulation,
  BaselinePolicyRepository,
  type CandleSeriesRecord,
  type Database
} from "@vie-mavi/persistence";
import {
  chronologicalSplit,
  computeBaselineV2,
  indexObservations,
  observationsFromCandles,
  proposedBaselinePolicy,
  rollingFolds,
  runWalkForward,
  runS05Replay,
  s05ConfigHash,
  s05ResearchStrategy,
  s05ResearchStrategyFor,
  validateResearchStrategyConfig,
  summarizeTrades,
  type BaselinePolicyDocument,
  type BaselineV2Observation,
  type CostModel,
  type FillModel,
  type FundingSource,
  type MetricsSummary,
  type S05Config
} from "@vie-mavi/research";

export const CODE_VERSION = process.env.VIE_CODE_VERSION ?? "unversioned-local-build";

function fundingFor(series: CandleSeriesRecord): FundingSource {
  return series.key.productType === "spot"
    ? { status: "not_applicable" }
    : { status: "unavailable", reason: "no_rights_cleared_funding_history_pipeline" };
}

export function seriesLabel(series: CandleSeriesRecord): string {
  const k = series.key;
  return k.venue + ":" + k.productType + ":" + k.symbol + ":" + k.timeframe + ":" + series.sourceKind;
}

export type ForwardOutcome =
  | { readonly status: "disabled" }
  | { readonly status: "blocked"; readonly reason: "data_stale" | "data_unavailable"; readonly expectedCandleOpenTimeMs: number }
  | { readonly status: "waiting"; readonly reason: "forward_window_not_started"; readonly forwardStartAt: string; readonly latestCandleOpenTime: string; readonly outsideWindowCandles: number }
  | { readonly status: "evaluated"; readonly newEvaluations: number; readonly evaluatedCandles: number; readonly outsideWindowCandles: number; readonly signals: number; readonly newEvents: number; readonly lastDecision: string | null }
  | { readonly status: "failed"; readonly error: string };

/**
 * Forward-shadow S05 runner. Each cycle replays the deterministic strategy
 * over the stored (final) candles from the configured forward start and
 * persists only what is new: evaluations, signals, typed events and a new
 * simulation revision. Because signal and event IDs are deterministic,
 * restarting the worker can never create duplicate signals. A stale or
 * missing feed blocks evaluation and is recorded as such — never as
 * "no signal".
 */
export class ForwardS05Runner {
  private readonly db: Database;
  private readonly candles: CandleRepository;
  private readonly signals: SignalLifecycleRepository;
  private readonly options: {
    readonly config: S05Config;
    readonly costs: CostModel | null;
    readonly fill: FillModel;
    readonly forwardStartMs: number;
    readonly freshnessGraceMs: number;
    readonly now: () => number;
    readonly health: HealthRegistry;
    readonly logger: Logger;
  };

  public constructor(db: Database, options: ForwardS05Runner["options"]) {
    this.db = db;
    this.candles = new CandleRepository(db);
    this.signals = new SignalLifecycleRepository(db);
    validateResearchStrategyConfig(s05ResearchStrategy, options.config);
    this.options = options;
  }

  public runKey(series: CandleSeriesRecord): string {
    return "forward:" + series.seriesId + ":" + s05ConfigHash(this.options.config);
  }

  public async runOnce(series: CandleSeriesRecord): Promise<ForwardOutcome> {
    const { config, health, logger } = this.options;
    const label = seriesLabel(series);
    const now = this.options.now();
    if (!series.forwardEvaluationEnabled || series.key.timeframe !== config.timeframe) {
      health.setComponent("strategy:" + label, "disabled", { reason: "forward evaluation not enabled for this series/timeframe" }, now);
      return { status: "disabled" };
    }
    const configHash = s05ConfigHash(config);
    const context = { runKey: this.runKey(series), seriesId: series.seriesId, strategyId: config.strategyId, strategyVersion: config.version, configHash };
    try {
      await ensureS05StrategyVersion(this.signals, config);
      const latest = await this.candles.latestOpenTime(series.seriesId);
      const freshness = assessCandleFreshness(latest, series.key.timeframe, now, this.options.freshnessGraceMs);
      if (freshness.state !== "fresh") {
        const expected = lastClosedOpenTime(series.key.timeframe, now - this.options.freshnessGraceMs);
        const reason = freshness.state === "no_data" ? "data_unavailable" : "data_stale";
        await insertBlockedEvaluation(this.db, context, expected, reason, { latestStoredOpenTime: latest === null ? null : new Date(latest).toISOString(), lagCandles: freshness.lagCandles });
        health.setComponent("strategy:" + label, "stale", { reason, lagCandles: freshness.lagCandles, expectedCandle: new Date(expected).toISOString() }, now);
        logger.log("warn", "forward_evaluation_blocked", { series: label, reason, lagCandles: freshness.lagCandles });
        return { status: "blocked", reason, expectedCandleOpenTimeMs: expected };
      }

      const candles = await this.candles.loadCandles(series);
      const last = candles.at(-1) as Candle;
      const result = runS05Replay({
        runId: this.runKey(series),
        candles,
        config,
        costs: this.options.costs,
        fill: this.options.fill,
        funding: fundingFor(series),
        window: { startMs: this.options.forwardStartMs, endMs: last.closeTimeMs, label: "forward_shadow" },
        allowPendingFinalSignal: true
      });

      let newEvents = 0;
      const uuidBySource = new Map<number, string>();
      for (const [index, signal] of result.signals.entries()) {
        await this.db.withTransaction(async client => {
          const issued = await this.signals.issue({
            issuance: signal.view.issuance,
            candleSeriesId: series.seriesId,
            recordClass: "forward_shadow",
            researchRunId: null,
            evidence: { runKey: this.runKey(series), configHash, codeVersion: CODE_VERSION },
            sourceReferences: [signal.view.issuance.dataSnapshotRef]
          }, client);
          uuidBySource.set(signal.view.issuance.sourceCandleOpenTimeMs, issued.signalUuid);
          for (const event of signal.events) {
            if (await this.signals.appendEvent(signal.view.issuance.signalId, event, client) === "applied") newEvents += 1;
          }
          const trade = result.trades[index]!;
          await insertSimulation(client, trade, issued.signalUuid, null, signal.view.lastSequence, trade.markTimeMs ?? last.closeTimeMs);
        });
      }
      const inWindow = result.evaluations.filter(record => record.decision.action !== "outside_window");
      const outsideWindowCandles = result.evaluations.length - inWindow.length;
      if (inWindow.length === 0) {
        health.setComponent("strategy:" + label, "not_ready", {
          reason: "forward_window_not_started",
          forwardStartAt: new Date(this.options.forwardStartMs).toISOString(),
          latestCandle: new Date(last.openTimeMs).toISOString(),
          outsideWindowCandles,
          configHash
        }, now);
        return {
          status: "waiting",
          reason: "forward_window_not_started",
          forwardStartAt: new Date(this.options.forwardStartMs).toISOString(),
          latestCandleOpenTime: new Date(last.openTimeMs).toISOString(),
          outsideWindowCandles
        };
      }
      const newEvaluations = await this.db.withTransaction(client => insertEvaluations(client, { ...context, inputSnapshotHash: result.manifest.dataSnapshot.contentHash }, inWindow, uuidBySource, true));

      // Ledger consistency: the stored lifecycle must rebuild to the in-memory state.
      for (const signal of result.signals) {
        const stored = await this.signals.load(signal.view.issuance.signalId);
        if (stored.view.state !== signal.view.state || stored.view.remainingQuantity !== signal.view.remainingQuantity) {
          throw new Error("Ledger inconsistency for " + signal.view.issuance.signalId);
        }
      }
      const lastDecision = inWindow.at(-1)?.decision.action ?? null;
      health.setComponent("strategy:" + label, "ok", {
        latestCandle: new Date(last.openTimeMs).toISOString(), lastDecision, configHash,
        evaluatedCandles: inWindow.length, outsideWindowCandles
      }, now);
      health.setComponent("signals:" + label, "ok", {
        signals: result.signals.length,
        open: result.trades.filter(t => t.status === "open").length,
        newEvents,
        record: "SHADOW / SIMULATED"
      }, now);
      health.setComponent("ledger:" + label, "ok", { reconciled: result.trades.length }, now);
      return {
        status: "evaluated", newEvaluations, evaluatedCandles: inWindow.length, outsideWindowCandles,
        signals: result.signals.length, newEvents, lastDecision
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      health.setComponent("signals:" + label, "failing", { error: message }, now);
      logger.log("error", "forward_evaluation_failed", { series: label, error: message });
      return { status: "failed", error: message };
    }
  }
}

export interface BacktestRequest {
  readonly series: CandleSeriesRecord;
  readonly config: S05Config;
  readonly costs: CostModel | null;
  readonly fill: FillModel;
  readonly fromMs: number;
  readonly toMs: number;
  /** When set, persist separate train / validation / out-of-sample runs. */
  readonly split: { readonly trainFraction: number; readonly validationFraction: number } | null;
  readonly runKeyPrefix: string;
}

export interface BacktestReport {
  readonly runKey: string;
  readonly window: { readonly label: string; readonly start: string; readonly end: string };
  readonly status: "created" | "already_persisted";
  readonly summary: MetricsSummary;
  readonly diagnostics: unknown;
  readonly manifestHash: string;
}

/**
 * Historical research run(s) over stored candles. Each segment is a separate,
 * persisted run with its own manifest. Results are research evidence only and
 * carry the cost-model label; a positive result is not validation.
 */
export async function runPersistedBacktest(db: Database, request: BacktestRequest): Promise<readonly BacktestReport[]> {
  const config = validateResearchStrategyConfig(s05ResearchStrategyFor(request.config), request.config);
  const repo = new CandleRepository(db);
  const research = new ResearchRepository(db);
  const candles = await repo.loadCandles(request.series, undefined, request.toMs);
  if (candles.length === 0) throw new Error("No stored candles for " + seriesLabel(request.series));
  const tf = TIMEFRAME_MS[request.series.key.timeframe];
  const windows = request.split === null
    ? [{ startMs: request.fromMs, endMs: request.toMs, label: "full_period" }]
    : Object.values(chronologicalSplit(request.fromMs, request.toMs, request.split.trainFraction, request.split.validationFraction, tf));
  const reports: BacktestReport[] = [];
  for (const window of windows) {
    const runKey = request.runKeyPrefix + ":" + window.label + ":" + s05ConfigHash(config).slice(0, 16);
    const result = runS05Replay({ runId: runKey, candles, config, costs: request.costs, fill: request.fill, funding: fundingFor(request.series), window });
    const summary = summarizeTrades(result.trades, window.startMs, window.endMs);
    const persisted = await research.persistReplay({ result, series: request.series, runKind: "backtest", codeVersion: CODE_VERSION, summary });
    reports.push({
      runKey,
      window: { label: window.label, start: new Date(window.startMs).toISOString(), end: new Date(window.endMs).toISOString() },
      status: persisted.status,
      summary,
      diagnostics: result.diagnostics,
      manifestHash: result.manifest.manifestHash
    });
  }
  return reports;
}

/**
 * VIE-001 baseline for one completed candle under a hashed policy document
 * (default: the PROPOSED, provisional policy). Persisting registers the policy
 * (idempotent) and stores the hashed observation; a different result under the
 * same identity is refused, never rewritten.
 */
export async function computeAndStoreBaseline(
  db: Database,
  series: CandleSeriesRecord,
  observationOpenTimeMs: number,
  policy: BaselinePolicyDocument = proposedBaselinePolicy(),
  persist = false,
  registeredBy = "vie-worker"
): Promise<BaselineV2Observation> {
  const repo = new CandleRepository(db);
  const from = observationOpenTimeMs - 8 * 86_400_000;
  const candles = await repo.loadCandles(series, from, observationOpenTimeMs + TIMEFRAME_MS[series.key.timeframe]);
  const status = await repo.seriesStatus(series);
  const observation = computeBaselineV2({
    series: series.key,
    observations: indexObservations(observationsFromCandles(candles, policy.volume.measure)),
    historyStartMs: status.firstOpenTimeMs ?? observationOpenTimeMs,
    observationOpenTimeMs,
    evaluatedAtMs: Date.now(),
    policy
  });
  if (persist) {
    const baselines = new BaselinePolicyRepository(db);
    await baselines.registerPolicy(policy, registeredBy);
    await baselines.saveObservation(series.seriesId, observation);
  }
  return observation;
}

export interface WalkForwardRequest {
  readonly series: CandleSeriesRecord;
  readonly grid: readonly S05Config[];
  readonly costs: CostModel;
  readonly fill: FillModel;
  readonly fromMs: number;
  readonly toMs: number;
  readonly trainMs: number;
  readonly testMs: number;
  readonly minimumTrainingTrades: number;
  readonly runKeyPrefix: string;
}

/**
 * Chronological walk-forward: parameters are chosen on each training window
 * (net expectancy, minimum trade count, ties -> lowest grid index) and only
 * the chosen configuration is run on the following test window. Test folds
 * are persisted as walk_forward_test runs; training candidates are reported
 * but never persisted as evidence.
 */
export async function runPersistedWalkForward(db: Database, request: WalkForwardRequest): Promise<unknown> {
  const grid = request.grid.map(config => validateResearchStrategyConfig(s05ResearchStrategyFor(config), config));
  const repo = new CandleRepository(db);
  const research = new ResearchRepository(db);
  const candles = await repo.loadCandles(request.series, undefined, request.toMs);
  const folds = rollingFolds(request.fromMs, request.toMs, request.trainMs, request.testMs);
  if (folds.length === 0) throw new Error("Period too short for one train+test fold.");
  const result = runWalkForward({
    runId: request.runKeyPrefix, candles, grid, folds, costs: request.costs, fill: request.fill,
    funding: fundingFor(request.series), objective: "net_expectancy", minimumTrainingTrades: request.minimumTrainingTrades
  });
  const out = [];
  for (const fold of result.folds) {
    let persisted: string | null = null;
    let testSummary: MetricsSummary | null = null;
    if (fold.test !== null) {
      testSummary = summarizeTrades(fold.test.trades, fold.fold.test.startMs, fold.fold.test.endMs);
      persisted = (await research.persistReplay({ result: fold.test, series: request.series, runKind: "walk_forward_test", codeVersion: CODE_VERSION, summary: testSummary })).status;
    }
    out.push({
      train: { start: new Date(fold.fold.train.startMs).toISOString(), end: new Date(fold.fold.train.endMs).toISOString() },
      test: { start: new Date(fold.fold.test.startMs).toISOString(), end: new Date(fold.fold.test.endMs).toISOString() },
      selectedConfigHash: fold.selectedConfigHash,
      selectionReason: fold.selectionReason,
      trainingCandidates: fold.candidates.map(c => ({ configHash: c.configHash, completed: c.summary.completed, expectancy: c.summary.expectancy })),
      testSummary,
      persisted
    });
  }
  return { gridHash: result.gridHash, objective: result.objective, folds: out, label: "RESEARCH WALK-FORWARD — SIMULATED, NOT VALIDATED" };
}
