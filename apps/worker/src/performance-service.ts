import { replaySignalLifecycle, seriesKeyString, type Candle } from "@vie-mavi/domain";
import {
  CANONICAL_BENCHMARK_POLICY_DRAFT,
  PERIOD_KINDS,
  buildPeriodReport,
  completedPeriods,
  methodologyDocument,
  parsePeriod,
  periodOf,
  PublicationError,
  publishSignal,
  publishSnapshot,
  type BenchmarkPolicy,
  type BuiltReport,
  type CandidateDataClass,
  type MarginTierTable,
  type Period,
  type PeriodKind,
  type PublicationMode,
  type ReportSignalSource,
  type RunMode,
  type SuppressedEvaluation
} from "@vie-mavi/performance";
import {
  BenchmarkPolicyRepository,
  CandleRepository,
  PortfolioRepository,
  PublicationRepository,
  ReportJobRepository,
  ReportRepository,
  RightsRepository,
  SIMULATION_VERSION,
  SignalLifecycleRepository,
  reportKeyOf,
  withSchedulerLock,
  type CandleSeriesRecord,
  type Database, candleReadRelation } from "@vie-mavi/persistence";
import { buildSimulatedTrade, type CostModel, type FundingSource } from "@vie-mavi/research";

/**
 * VIE-004 services: period reports (independent + benchmark portfolio),
 * a durable PostgreSQL-backed report scheduler, and the sanitized
 * publication build. Nothing here runs unless an operator command or an
 * explicitly enabled worker setting calls it.
 */

export interface PerformanceContext {
  readonly db: Database;
  /** Cost model the forward-shadow signals were simulated with (null = gross only). */
  readonly costs: CostModel | null;
  readonly fillModelVersion: string;
  /** Benchmark policy selection. */
  readonly policy: PolicySelection;
}

export type PolicySelection =
  /** Official: the latest owner-approved version of the policy id; otherwise the canonical draft (→ not_configured). */
  | { readonly mode: "official"; readonly policyId: string }
  /** Test/demo only: an explicit test-only policy (never official, never published in production). */
  | { readonly mode: "test"; readonly policy: BenchmarkPolicy };

/** Official public kline endpoints; only candles fetched from these count as exchange data. */
export const OFFICIAL_KLINE_ENDPOINT_PREFIXES: readonly string[] = [
  "https://api.binance.com/api/v3/klines", "https://data-api.binance.vision/api/v3/klines", "https://fapi.binance.com/fapi/v1/klines",
  "https://api.bybit.com/v5/market/kline"
];

/**
 * Data class, fail closed: "exchange" only for an exchange_rest series whose
 * every stored candle came from an official public exchange endpoint.
 * Fixtures and test candles (even in an exchange_rest series) are synthetic;
 * archive imports are local_import.
 */
export function dataClassOf(sourceKind: string, allCandlesFromOfficialEndpoints: boolean): CandidateDataClass {
  if (sourceKind === "local_import") return "local_import";
  return sourceKind === "exchange_rest" && allCandlesFromOfficialEndpoints ? "exchange" : "synthetic";
}

function fundingFor(series: CandleSeriesRecord): FundingSource {
  return series.key.productType === "spot" ? { status: "not_applicable" } : { status: "unavailable", reason: "no_rights_cleared_funding_history_in_this_build" };
}

interface LoadedInputs {
  readonly sources: readonly ReportSignalSource[];
  readonly suppressed: readonly SuppressedEvaluation[];
  readonly candlesBySeries: ReadonlyMap<string, readonly Candle[]>;
  readonly seriesByKey: ReadonlyMap<string, CandleSeriesRecord>;
  readonly signalUuidByKey: ReadonlyMap<string, string>;
  readonly firstIssuedAtMs: number | null;
}

/** Everything a forward-shadow report needs, loaded deterministically from PostgreSQL. */
export async function loadForwardInputs(db: Database): Promise<LoadedInputs> {
  const signals = await new SignalLifecycleRepository(db).loadAll("forward_shadow");
  const candleRepo = new CandleRepository(db);
  const seriesIds = [...new Set(signals.map(s => s.seriesId))].sort();
  const seriesByKey = new Map<string, CandleSeriesRecord>();
  const keyBySeriesId = new Map<string, string>();
  const candlesBySeries = new Map<string, readonly Candle[]>();
  const officialById = new Map<string, boolean>();
  if (seriesIds.length > 0) {
    const rel = await candleReadRelation(db);
    const rows = (await db.query<{ series_id: string; official: boolean }>(
      `SELECT series_id, bool_and(source_endpoint = ANY($2::text[])) AS official FROM ${rel}
        WHERE series_id = ANY($1::uuid[]) GROUP BY series_id`,
      [seriesIds, OFFICIAL_KLINE_ENDPOINT_PREFIXES]
    )).rows;
    for (const row of rows) officialById.set(row.series_id, row.official === true);
  }
  for (const id of seriesIds) {
    const record = await candleRepo.getSeries(id);
    const key = seriesKeyString(record.key);
    seriesByKey.set(key, record);
    keyBySeriesId.set(id, key);
    candlesBySeries.set(key, await candleRepo.loadCandles(record));
  }
  const suppressedRows = seriesIds.length === 0 ? [] : (await db.query<{ series_id: string; source_candle_open_time: Date; evaluation_status: string; decision: string }>(
    `SELECT series_id, source_candle_open_time, evaluation_status, decision FROM vie.strategy_evaluations
      WHERE series_id = ANY($1::uuid[]) AND run_key LIKE 'forward:%'
        AND (evaluation_status IN ('not_ready', 'data_gap', 'data_unavailable', 'data_stale', 'data_invalid') OR decision = 'blocked')
      ORDER BY source_candle_open_time, series_id`,
    [seriesIds]
  )).rows;
  return {
    sources: signals.map(s => ({
      issuance: s.issuance, events: s.events, recordClass: "forward_shadow" as const,
      dataClass: dataClassOf(s.sourceKind, officialById.get(s.seriesId) === true), seriesKey: keyBySeriesId.get(s.seriesId)!
    })),
    suppressed: suppressedRows.map(r => ({
      atMs: r.source_candle_open_time.getTime(), seriesKey: keyBySeriesId.get(r.series_id)!,
      status: r.decision === "blocked" ? "blocked_" + r.evaluation_status : r.evaluation_status
    })),
    candlesBySeries,
    seriesByKey,
    signalUuidByKey: new Map(signals.map(s => [s.issuance.signalId, s.signalUuid])),
    firstIssuedAtMs: signals.length === 0 ? null : Math.min(...signals.map(s => s.issuance.issuedAtMs))
  };
}

/** Resolve the policy for a report: official → approved version or the registered canonical draft; test → the given test policy. */
export async function resolvePolicy(db: Database, selection: PolicySelection, atMs: number): Promise<{ policy: BenchmarkPolicy; mode: RunMode }> {
  const repo = new BenchmarkPolicyRepository(db);
  if (selection.mode === "test") {
    await repo.register(selection.policy, "report-service");
    return { policy: selection.policy, mode: "test" };
  }
  const approved = await repo.approvedAt(selection.policyId, atMs);
  if (approved !== null) return { policy: approved, mode: "official" };
  const draft = selection.policyId === CANONICAL_BENCHMARK_POLICY_DRAFT.policyId
    ? CANONICAL_BENCHMARK_POLICY_DRAFT
    : { ...CANONICAL_BENCHMARK_POLICY_DRAFT, policyId: selection.policyId };
  await repo.register(draft, "report-service");
  return { policy: draft, mode: "official" };
}

export interface GeneratedReport {
  readonly period: Period;
  readonly snapshotId: string;
  readonly revision: number;
  readonly status: "created" | "existing";
  readonly portfolioStatus: string;
  readonly built: BuiltReport;
}

/** Build, persist (portfolio run + snapshot) one forward-shadow period report as of `asOfMs`. */
export async function generateReport(ctx: PerformanceContext, period: Period, asOfMs: number, inputs?: LoadedInputs, correctionReason?: string): Promise<GeneratedReport> {
  const loaded = inputs ?? await loadForwardInputs(ctx.db);
  const { policy, mode } = await resolvePolicy(ctx.db, ctx.policy, Math.min(period.endMs, asOfMs));
  const fundingBySeries = new Map([...loaded.seriesByKey.entries()].map(([key, series]) => [key, fundingFor(series)]));
  const built = buildPeriodReport({
    scope: "forward_shadow",
    period,
    asOfMs,
    signals: loaded.sources,
    suppressed: loaded.suppressed,
    candlesBySeries: loaded.candlesBySeries,
    costFor: () => ctx.costs,
    fundingFor: key => fundingBySeries.get(key) ?? { status: "unavailable", reason: "unknown_series" },
    fillModelVersion: ctx.fillModelVersion,
    simulationVersion: SIMULATION_VERSION,
    portfolio: { policy, mode, marginTables: noMarginTables(), fundingBySeries }
  });
  let portfolioRunId: string | null = null;
  if (built.portfolioRun !== null) {
    const persisted = await new PortfolioRepository(ctx.db).persistRun(built.portfolioRun, "forward_shadow", loaded.signalUuidByKey);
    portfolioRunId = persisted.runId;
  }
  const saved = await new ReportRepository(ctx.db).saveSnapshot({
    built, policy: { policyId: policy.policyId, version: policy.version }, portfolioRunId,
    ...(correctionReason === undefined ? {} : { correctionReason })
  });
  return { period, snapshotId: saved.snapshotId, revision: saved.revision, status: saved.status, portfolioStatus: built.content.portfolio.status, built };
}

/** No authoritative venue margin-tier source is integrated (see docs/VIE-004-PORTFOLIO-REPORTING.md). */
function noMarginTables(): readonly MarginTierTable[] {
  return [];
}

export interface SchedulerPassResult {
  readonly status: "ran" | "skipped_locked" | "no_signals";
  readonly jobsCreated: number;
  readonly completed: readonly string[];
  readonly failed: readonly { readonly jobKey: string; readonly error: string }[];
}

/**
 * One durable scheduling pass: ensure a job exists for every COMPLETED UTC
 * period (all kinds) since the first forward-shadow signal, then run every
 * runnable job (pending, failed under the attempt limit, or with an expired
 * lease). A cluster-wide advisory lock prevents concurrent schedulers; job
 * leases prevent duplicate work across restarts. Missed periods are caught
 * up automatically because jobs are derived from the calendar, not timers.
 */
export async function runReportSchedulerPass(ctx: PerformanceContext, options: {
  readonly asOfMs: number;
  readonly owner: string;
  readonly kinds?: readonly PeriodKind[];
  readonly leaseMs?: number;
  readonly maxAttempts?: number;
}): Promise<SchedulerPassResult> {
  const outcome = await withSchedulerLock(ctx.db, async () => {
    const inputs = await loadForwardInputs(ctx.db);
    if (inputs.firstIssuedAtMs === null) return { status: "no_signals" as const, jobsCreated: 0, completed: [], failed: [] };
    const jobs = new ReportJobRepository(ctx.db);
    const kinds = options.kinds ?? PERIOD_KINDS;
    // Each period is keyed by the policy in force at its end (the same rule generateReport and publication use).
    const wanted: { scope: string; kind: PeriodKind; label: string; startMs: number; endMs: number; policy: { policyId: string; version: string } }[] = [];
    for (const kind of kinds) {
      for (const p of completedPeriods(kind, inputs.firstIssuedAtMs as number, options.asOfMs)) {
        const { policy } = await resolvePolicy(ctx.db, ctx.policy, Math.min(p.endMs, options.asOfMs));
        wanted.push({ scope: "forward_shadow", kind, label: p.label, startMs: p.startMs, endMs: p.endMs, policy: { policyId: policy.policyId, version: policy.version } });
      }
    }
    const jobsCreated = await jobs.ensure(wanted);
    const completed: string[] = [];
    const failed: { jobKey: string; error: string }[] = [];
    const attempted: string[] = [];
    for (;;) {
      const job = await jobs.claim(options.owner, options.leaseMs ?? 600_000, options.maxAttempts ?? 3, attempted);
      if (job === null) break;
      attempted.push(job.jobKey);
      try {
        const generated = await generateReport(ctx, parsePeriod(job.kind, job.label), options.asOfMs, inputs);
        await jobs.complete(job.jobKey, options.owner, generated.snapshotId);
        completed.push(job.jobKey);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await jobs.fail(job.jobKey, options.owner, message);
        failed.push({ jobKey: job.jobKey, error: message });
      }
    }
    return { status: "ran" as const, jobsCreated, completed, failed };
  });
  return outcome ?? { status: "skipped_locked", jobsCreated: 0, completed: [], failed: [] };
}

/**
 * Build and write the sanitized publication: every forward-shadow bot signal
 * (as of `asOfMs`) and the latest revision of every forward-shadow report
 * snapshot. Production mode refuses non-exchange data and test-only
 * policies (in code and in the database).
 */
export async function buildPublication(ctx: PerformanceContext, mode: PublicationMode, asOfMs: number, createdBy: string,
  options: { readonly onlyPermittedSeries?: boolean } = {}): Promise<{ publicationId: string; status: string; signalCount: number; snapshotCount: number; withheldSeries: number }> {
  const loaded = await loadForwardInputs(ctx.db);
  let inputs = loaded;
  let withheld = 0;
  if (mode === "production") {
    // Rights gate: every series behind a published signal needs an approved third-party-display (or commercial)
    // entitlement. Private-research approvals, archive imports and Binance Vision provenance never qualify.
    // Default: one refusal refuses the whole publication. onlyPermittedSeries (the forward engine): series without
    // those rights are left out of the publication instead; with none permitted, nothing is published.
    const rights = new RightsRepository(ctx.db);
    const refused = new Map<string, string>();
    for (const [key, series] of loaded.seriesByKey) {
      const refusal = await rights.publicationRefusal(series.seriesId);
      if (refusal === null) continue;
      if (options.onlyPermittedSeries !== true) throw new PublicationError("Production publication refused for series " + series.seriesId + ": " + refusal);
      refused.set(key, series.seriesId + ": " + refusal);
    }
    if (refused.size > 0) {
      if (refused.size === loaded.seriesByKey.size) throw new PublicationError("Production publication refused: no series has third-party display rights (" + [...refused.values()][0] + ")");
      withheld = refused.size;
      inputs = { ...loaded, sources: loaded.sources.filter(s => !refused.has(s.seriesKey)), seriesByKey: new Map([...loaded.seriesByKey].filter(([k]) => !refused.has(k))) };
    }
  }
  const fundingBySeries = new Map([...inputs.seriesByKey.entries()].map(([key, series]) => [key, fundingFor(series)]));
  const signals = inputs.sources.filter(s => s.issuance.issuedAtMs <= asOfMs).map(source => {
    const view = replaySignalLifecycle(source.issuance, source.events.filter(e => e.occurredAtMs <= asOfMs));
    const trade = buildSimulatedTrade({
      runId: "publication", view, costs: ctx.costs, funding: fundingBySeries.get(source.seriesKey) ?? { status: "unavailable", reason: "unknown_series" },
      fillModelVersion: ctx.fillModelVersion, candles: inputs.candlesBySeries.get(source.seriesKey) ?? [], cutoffMs: asOfMs
    });
    return publishSignal({ trade, recordClass: "forward_shadow", dataClass: source.dataClass, direction: "long" }, mode, asOfMs);
  });
  // Exactly one snapshot per period: the latest revision under the policy in force at that period's end.
  // Snapshots aggregate every series, so none is published while any series is withheld.
  const latest = withheld > 0 ? [] : await new ReportRepository(ctx.db).latest("forward_shadow");
  const chosen = [];
  for (const s of latest) {
    const period = s.content.period;
    const { policy } = await resolvePolicy(ctx.db, ctx.policy, Math.min(period.endMs, asOfMs));
    if (s.reportKey === reportKeyOf("forward_shadow", period.kind, period.label, { policyId: policy.policyId, version: policy.version })) chosen.push(s);
  }
  const snapshots = chosen.map(s => ({
    record: publishSnapshot({ reportKey: s.reportKey, revision: s.revision, generatedAtMs: s.generatedAtMs, content: s.content, contentHash: s.contentHash }, mode),
    sourceSnapshotId: s.snapshotId
  }));
  return { ...(await new PublicationRepository(ctx.db).publish({ mode, asOfMs, signals, snapshots, methodology: methodologyDocument(), createdBy })), withheldSeries: withheld };
}

export function currentPeriod(kind: PeriodKind, atMs: number): Period {
  return periodOf(kind, atMs);
}
