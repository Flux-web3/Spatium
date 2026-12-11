import { TIMEFRAME_MS, type Candle } from "@vie-mavi/domain";
import {
  assessCandleFreshness,
  lastClosedOpenTime,
  type HealthRegistry,
  type Logger
} from "@vie-mavi/ingestion";
import {
  CandleRepository,
  FundingRepository,
  RightsRepository,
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
  hashObject,
  summarizeTrades,
  validateS05Config,
  type BaselinePolicyDocument,
  type BaselineV2Observation,
  type CostModel,
  type FillModel,
  type FundingSource,
  type MetricsSummary,
  type S05Config
} from "@vie-mavi/research";

export const CODE_VERSION = process.env.VIE_CODE_VERSION ?? "unversioned-local-build";

const DAY_MS = 86_400_000;
export const MAX_BYBIT_FUNDING_METADATA_AGE_MS = 7 * DAY_MS;

export interface FundingQualificationReport {
  readonly status: "not_applicable" | "unavailable" | "available";
  readonly reason: string | null;
  readonly fundingSeriesId: string | null;
  readonly intervalMinutes: number | null;
  readonly fundingEntitlementId: string | null;
  readonly metadataEntitlementId: string | null;
  readonly metadataSnapshotId: string | null;
  readonly metadataFetchedAt: string | null;
  readonly metadataSourceEndpoint: string | null;
  readonly metadataPayloadSha256: string | null;
  readonly coverageStart: string | null;
  readonly coverageEnd: string | null;
  readonly observationCount: number;
  readonly markPriceCount: number;
  readonly observedIntervals: number;
  readonly conflicts: number;
  readonly rateSha256: string | null;
  readonly pageHashes: readonly string[];
  readonly sourceRefs: readonly string[];
}

export interface QualifiedFundingInput {
  readonly funding: FundingSource;
  readonly qualification: FundingQualificationReport;
}

function unavailableFunding(reason: string, fundingSeriesId: string | null = null,
  metadataSnapshotId: string | null = null, intervalMinutes: number | null = null,
  metadataFetchedAtMs: number | null = null, conflicts = 0,
  observationCount = 0, pageHashes: readonly string[] = []): QualifiedFundingInput {
  return {
    funding: { status: "unavailable", reason },
    qualification: {
      status: "unavailable", reason, fundingSeriesId, fundingEntitlementId: null, metadataEntitlementId: null,
      intervalMinutes, metadataSnapshotId,
      metadataFetchedAt: metadataFetchedAtMs === null ? null : new Date(metadataFetchedAtMs).toISOString(),
      metadataSourceEndpoint: null, metadataPayloadSha256: null,
      coverageStart: null, coverageEnd: null, observationCount, markPriceCount: 0,
      observedIntervals: Math.max(0, observationCount - 1), conflicts, rateSha256: null, pageHashes, sourceRefs: []
    }
  };
}

/**
 * Funding is made available only after two independent rights preflights,
 * fresh Bybit interval metadata, a complete boundary-to-boundary observation
 * sequence at one uniform interval, conflict-free writes and retained page
 * provenance. This verifies consistency with the latest interval; it cannot
 * prove that Bybit never changed the interval historically.
 */
async function qualifyBinanceFundingForResearch(
  db: Database,
  series: CandleSeriesRecord,
  fromMs: number,
  untilMs: number,
  nowMs: number
): Promise<QualifiedFundingInput> {
  const repository = new FundingRepository(db);
  const fundingSeries = await repository.findSeries("binance", series.key.symbol);
  if (fundingSeries === null) return unavailableFunding("funding_series_not_registered");
  if (fundingSeries.entitlementId === null) return unavailableFunding("funding_entitlement_missing", fundingSeries.seriesId);
  if (fundingSeries.sourceEndpoint !== "https://fapi.binance.com/fapi/v1/fundingRate") {
    return unavailableFunding("funding_history_source_endpoint_unverified", fundingSeries.seriesId);
  }

  const rights = new RightsRepository(db);
  const entitlement = await rights.latestScopedEntitlement({
    provider: "binance", venue: "binance", productType: "linear_perpetual",
    dataset: "funding_history", channel: "public_rest", purpose: "private_historical_research"
  }, nowMs);
  if (entitlement === null) return unavailableFunding("funding_history_entitlement_missing", fundingSeries.seriesId);
  if (entitlement.refusal !== null) {
    return unavailableFunding("funding_history_rights_refused:" + entitlement.refusal, fundingSeries.seriesId);
  }
  if (entitlement.entitlementId !== fundingSeries.entitlementId) {
    return unavailableFunding("funding_history_entitlement_is_not_latest_scoped_record", fundingSeries.seriesId);
  }

  // Binance's fundingInfo endpoint only lists symbols whose current interval
  // or rate cap/floor has been adjusted; it does not establish historical
  // interval continuity. Infer the observed cadence from the actual history.
  // A seven-day pad finds a real settlement on each side without assuming
  // the commonly seen 8-hour schedule.
  const paddedFromMs = Math.max(0, fromMs - 7 * DAY_MS);
  const paddedUntilMs = untilMs + 7 * DAY_MS;
  if (!Number.isSafeInteger(paddedUntilMs)) throw new RangeError("Binance funding qualification boundary overflow.");
  const history = await repository.loadWindow(fundingSeries.seriesId, paddedFromMs, paddedUntilMs);
  if (history.conflicts > 0) {
    return unavailableFunding("funding_history_conflicts_present", fundingSeries.seriesId, null, null,
      null, history.conflicts, history.rates.length, history.pageSha256s);
  }
  if (history.pageSha256s.length === 0 || history.sourceRefs.length === 0 ||
      !history.pageSha256s.every(hash => /^[0-9a-f]{64}$/u.test(hash)) ||
      !history.sourceRefs.every(reference => {
        const prefix = "binance-funding-history:" + series.key.symbol + ":startTime=";
        const suffix = reference.split(":sha256=").at(-1) ?? "";
        return reference.startsWith(prefix) && reference.includes(":endTime=") &&
          /^[0-9a-f]{64}$/u.test(suffix) && history.pageSha256s.includes(suffix);
      })) {
    return unavailableFunding("funding_history_provenance_missing_or_source_mismatch", fundingSeries.seriesId,
      null, null, null, 0, history.rates.length, history.pageSha256s);
  }

  let leadingIndex = -1;
  for (let index = 0; index < history.rates.length; index += 1) {
    if (history.rates[index]!.fundingTimeMs <= fromMs) leadingIndex = index;
  }
  let trailingIndex = -1;
  for (let index = 0; index < history.rates.length; index += 1) {
    if (history.rates[index]!.fundingTimeMs >= untilMs) { trailingIndex = index; break; }
  }
  if (leadingIndex < 0) {
    return unavailableFunding("funding_history_leading_boundary_missing", fundingSeries.seriesId,
      null, null, null, 0, history.rates.length, history.pageSha256s);
  }
  if (trailingIndex < 0 || trailingIndex < leadingIndex) {
    return unavailableFunding("funding_history_trailing_boundary_missing", fundingSeries.seriesId,
      null, null, null, 0, history.rates.length, history.pageSha256s);
  }
  const rates = history.rates.slice(leadingIndex, trailingIndex + 1);
  if (rates.some(rate => rate.markPrice === null || rate.markPrice === undefined)) {
    return unavailableFunding("funding_history_settlement_mark_price_missing", fundingSeries.seriesId,
      null, null, null, 0, rates.length, history.pageSha256s);
  }
  if (rates.length < 3) {
    return unavailableFunding("funding_history_insufficient_observations", fundingSeries.seriesId,
      null, null, null, 0, rates.length, history.pageSha256s);
  }
  const intervalMs = rates[1]!.fundingTimeMs - rates[0]!.fundingTimeMs;
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs % 60_000 !== 0 || intervalMs > 7 * DAY_MS) {
    return unavailableFunding("funding_history_observed_interval_invalid", fundingSeries.seriesId,
      null, null, null, 0, rates.length, history.pageSha256s);
  }
  for (let i = 1; i < rates.length; i += 1) {
    const delta = rates[i]!.fundingTimeMs - rates[i - 1]!.fundingTimeMs;
    if (delta !== intervalMs) {
      const kind = delta > intervalMs ? "gap" : "unexpected_interval";
      return unavailableFunding("funding_history_cadence_" + kind + "_at_" + rates[i]!.fundingTimeMs,
        fundingSeries.seriesId, null, intervalMs / 60_000, null, 0, rates.length, history.pageSha256s);
    }
  }
  const intervalMinutes = intervalMs / 60_000;
  const rateSha256 = hashObject({
    seriesId: fundingSeries.seriesId, intervalMinutes, rates,
    pageSha256s: history.pageSha256s, sourceRefs: history.sourceRefs
  });
  const evidence = {
    seriesId: fundingSeries.seriesId,
    entitlementId: fundingSeries.entitlementId,
    metadataEntitlementId: null,
    intervalMinutes,
    metadataSnapshotId: null,
    metadataFetchedAtMs: null,
    metadataSourceEndpoint: null,
    metadataPayloadSha256: null,
    rateCount: rates.length,
    markPriceCount: rates.filter(rate => rate.markPrice !== null && rate.markPrice !== undefined).length,
    rateSha256,
    pageSha256s: history.pageSha256s,
    sourceRefs: history.sourceRefs
  };
  return {
    funding: { status: "available", coverageStartMs: rates[0]!.fundingTimeMs, coverageEndMs: rates.at(-1)!.fundingTimeMs,
      rates, evidence },
    qualification: {
      status: "available", reason: null, fundingSeriesId: fundingSeries.seriesId,
      fundingEntitlementId: fundingSeries.entitlementId, metadataEntitlementId: null,
      intervalMinutes, metadataSnapshotId: null, metadataFetchedAt: null,
      metadataSourceEndpoint: null, metadataPayloadSha256: null,
      coverageStart: new Date(rates[0]!.fundingTimeMs).toISOString(),
      coverageEnd: new Date(rates.at(-1)!.fundingTimeMs).toISOString(),
      observationCount: rates.length, markPriceCount: rates.filter(rate => rate.markPrice !== null && rate.markPrice !== undefined).length,
      observedIntervals: rates.length - 1, conflicts: 0,
      rateSha256, pageHashes: history.pageSha256s, sourceRefs: history.sourceRefs
    }
  };
}

export async function qualifyFundingForResearch(
  db: Database,
  series: CandleSeriesRecord,
  fromMs: number,
  untilMs: number,
  nowMs = Date.now()
): Promise<QualifiedFundingInput> {
  if (series.key.productType === "spot") {
    return { funding: { status: "not_applicable" }, qualification: {
      status: "not_applicable", reason: null, fundingSeriesId: null, fundingEntitlementId: null,
      metadataEntitlementId: null, intervalMinutes: null, metadataSnapshotId: null, metadataFetchedAt: null,
      metadataSourceEndpoint: null, metadataPayloadSha256: null, coverageStart: null, coverageEnd: null,
      observationCount: 0, markPriceCount: 0, observedIntervals: 0, conflicts: 0, rateSha256: null, pageHashes: [], sourceRefs: []
    } };
  }
  if (series.key.productType !== "linear_perpetual") {
    return unavailableFunding("funding_product_type_unsupported");
  }
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(untilMs) || fromMs < 0 || untilMs <= fromMs ||
      !Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new RangeError("Funding qualification requires a valid half-open historical time window.");
  }
  if (series.key.venue === "binance") return qualifyBinanceFundingForResearch(db, series, fromMs, untilMs, nowMs);
  if (series.key.venue !== "bybit") return unavailableFunding("funding_provider_not_implemented:" + series.key.venue);

  const repository = new FundingRepository(db);
  const fundingSeries = await repository.findSeries("bybit", series.key.symbol);
  if (fundingSeries === null) return unavailableFunding("funding_series_not_registered");
  if (fundingSeries.entitlementId === null) return unavailableFunding("funding_entitlement_missing", fundingSeries.seriesId);
  if (fundingSeries.sourceEndpoint !== "https://api.bybit.com/v5/market/funding/history") {
    return unavailableFunding("funding_history_source_endpoint_unverified", fundingSeries.seriesId);
  }

  const rights = new RightsRepository(db);
  const fundingEntitlement = await rights.latestScopedEntitlement({
    provider: "bybit", venue: "bybit", productType: "linear_perpetual", dataset: "funding_history",
    channel: "public_rest", purpose: "private_historical_research"
  }, nowMs);
  if (fundingEntitlement === null) return unavailableFunding("funding_history_entitlement_missing", fundingSeries.seriesId);
  if (fundingEntitlement.refusal !== null) {
    return unavailableFunding("funding_history_rights_refused:" + fundingEntitlement.refusal, fundingSeries.seriesId);
  }
  if (fundingEntitlement.entitlementId !== fundingSeries.entitlementId) {
    return unavailableFunding("funding_history_entitlement_is_not_latest_scoped_record", fundingSeries.seriesId);
  }

  const metadataEntitlement = await rights.latestScopedEntitlement({
    provider: "bybit", venue: "bybit", productType: "linear_perpetual", dataset: "instrument_metadata",
    channel: "public_rest", purpose: "private_historical_research"
  }, nowMs);
  if (metadataEntitlement === null) {
    return unavailableFunding("instrument_metadata_entitlement_missing", fundingSeries.seriesId);
  }
  if (metadataEntitlement.refusal !== null) {
    return unavailableFunding("instrument_metadata_rights_refused:" + metadataEntitlement.refusal, fundingSeries.seriesId);
  }

  const metadata = await repository.latestBybitIntervalMetadata(series.key.symbol);
  if (metadata === null) return unavailableFunding("funding_interval_metadata_missing", fundingSeries.seriesId);
  if (!metadata.sourceEndpoint.startsWith("https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=" + series.key.symbol) ||
      metadata.entitlementId !== metadataEntitlement.entitlementId || !/^[0-9a-f]{64}$/u.test(metadata.payloadSha256)) {
    return unavailableFunding("funding_interval_metadata_source_entitlement_or_hash_unverified", fundingSeries.seriesId,
      metadata.snapshotId, metadata.fundingIntervalMinutes, metadata.fetchedAtMs);
  }
  if (metadata.fetchedAtMs > nowMs || nowMs - metadata.fetchedAtMs > MAX_BYBIT_FUNDING_METADATA_AGE_MS) {
    return unavailableFunding("funding_interval_metadata_stale_or_future", fundingSeries.seriesId, metadata.snapshotId,
      metadata.fundingIntervalMinutes, metadata.fetchedAtMs);
  }
  const intervalMinutes = metadata.fundingIntervalMinutes;
  if (intervalMinutes === null || !Number.isSafeInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) {
    return unavailableFunding("funding_interval_metadata_invalid", fundingSeries.seriesId, metadata.snapshotId,
      intervalMinutes, metadata.fetchedAtMs);
  }
  if (metadata.launchTimeMs === null || metadata.launchTimeMs > fromMs) {
    return unavailableFunding("funding_series_starts_after_research_window", fundingSeries.seriesId, metadata.snapshotId,
      intervalMinutes, metadata.fetchedAtMs);
  }

  const intervalMs = intervalMinutes * 60_000;
  const lowerBoundaryMs = Math.max(0, fromMs - intervalMs);
  const upperBoundaryMs = untilMs + intervalMs;
  if (!Number.isSafeInteger(upperBoundaryMs)) throw new RangeError("Funding qualification upper boundary overflow.");
  const history = await repository.loadWindow(fundingSeries.seriesId, lowerBoundaryMs, upperBoundaryMs);
  const rates = history.rates;
  if (history.conflicts > 0) {
    return unavailableFunding("funding_history_conflicts_present", fundingSeries.seriesId, metadata.snapshotId,
      intervalMinutes, metadata.fetchedAtMs, history.conflicts, rates.length, history.pageSha256s);
  }
  if (rates.length < 3) {
    return unavailableFunding("funding_history_insufficient_observations", fundingSeries.seriesId, metadata.snapshotId,
      intervalMinutes, metadata.fetchedAtMs, 0, rates.length, history.pageSha256s);
  }
  if (history.pageSha256s.length === 0 || history.sourceRefs.length === 0 ||
      !history.pageSha256s.every(hash => /^[0-9a-f]{64}$/u.test(hash)) ||
      !history.sourceRefs.every(reference => {
        const prefix = "bybit-funding-history:" + series.key.symbol + ":endTime=";
        const suffix = reference.split(":sha256=").at(-1) ?? "";
        return reference.startsWith(prefix) && /^[0-9a-f]{64}$/u.test(suffix) && history.pageSha256s.includes(suffix);
      })) {
    return unavailableFunding("funding_history_provenance_missing_or_source_mismatch", fundingSeries.seriesId, metadata.snapshotId,
      intervalMinutes, metadata.fetchedAtMs, 0, rates.length, history.pageSha256s);
  }
  const first = rates[0]!;
  const last = rates[rates.length - 1]!;
  if (first.fundingTimeMs > fromMs) {
    return unavailableFunding("funding_history_leading_boundary_missing", fundingSeries.seriesId, metadata.snapshotId,
      intervalMinutes, metadata.fetchedAtMs, 0, rates.length, history.pageSha256s);
  }
  if (last.fundingTimeMs < untilMs) {
    return unavailableFunding("funding_history_trailing_boundary_missing", fundingSeries.seriesId, metadata.snapshotId,
      intervalMinutes, metadata.fetchedAtMs, 0, rates.length, history.pageSha256s);
  }
  for (let i = 1; i < rates.length; i += 1) {
    const delta = rates[i]!.fundingTimeMs - rates[i - 1]!.fundingTimeMs;
    if (delta !== intervalMs) {
      const kind = delta > intervalMs ? "gap" : "unexpected_interval";
      return unavailableFunding("funding_history_cadence_" + kind + "_at_" + rates[i]!.fundingTimeMs,
        fundingSeries.seriesId, metadata.snapshotId, intervalMinutes, metadata.fetchedAtMs,
        0, rates.length, history.pageSha256s);
    }
  }

  const rateSha256 = hashObject({
    seriesId: fundingSeries.seriesId, intervalMinutes, rates,
    pageSha256s: history.pageSha256s, sourceRefs: history.sourceRefs
  });
  const evidence = {
    seriesId: fundingSeries.seriesId,
    entitlementId: fundingSeries.entitlementId,
    metadataEntitlementId: metadataEntitlement.entitlementId,
    intervalMinutes,
    metadataSnapshotId: metadata.snapshotId,
    metadataFetchedAtMs: metadata.fetchedAtMs,
    metadataSourceEndpoint: metadata.sourceEndpoint,
    metadataPayloadSha256: metadata.payloadSha256,
    rateCount: rates.length,
    markPriceCount: rates.filter(rate => rate.markPrice !== null && rate.markPrice !== undefined).length,
    rateSha256,
    pageSha256s: history.pageSha256s,
    sourceRefs: history.sourceRefs
  };
  return {
    funding: {
      status: "available", coverageStartMs: first.fundingTimeMs, coverageEndMs: last.fundingTimeMs,
      rates, evidence
    },
    qualification: {
      status: "available", reason: null, fundingSeriesId: fundingSeries.seriesId,
      fundingEntitlementId: fundingSeries.entitlementId, metadataEntitlementId: metadata.entitlementId,
      intervalMinutes, metadataSnapshotId: metadata.snapshotId, metadataFetchedAt: new Date(metadata.fetchedAtMs).toISOString(),
      metadataSourceEndpoint: metadata.sourceEndpoint, metadataPayloadSha256: metadata.payloadSha256,
      coverageStart: new Date(first.fundingTimeMs).toISOString(), coverageEnd: new Date(last.fundingTimeMs).toISOString(),
      observationCount: rates.length, markPriceCount: rates.filter(rate => rate.markPrice !== null && rate.markPrice !== undefined).length,
      observedIntervals: rates.length - 1, conflicts: 0,
      rateSha256, pageHashes: history.pageSha256s, sourceRefs: history.sourceRefs
    }
  };
}

function forwardFundingFor(series: CandleSeriesRecord): FundingSource {
  return series.key.productType === "spot"
    ? { status: "not_applicable" }
    : { status: "unavailable", reason: "historical_funding_entitlement_does_not_authorize_forward_research" };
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
    validateS05Config(options.config);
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
        funding: forwardFundingFor(series),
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
  readonly fundingQualification: FundingQualificationReport;
}

/**
 * Historical research run(s) over stored candles. Each segment is a separate,
 * persisted run with its own manifest. Results are research evidence only and
 * carry the cost-model label; a positive result is not validation.
 */
async function assertFundingEvidenceUnchanged(
  db: Database, series: CandleSeriesRecord, fromMs: number, untilMs: number, expected: QualifiedFundingInput
): Promise<void> {
  const current = await qualifyFundingForResearch(db, series, fromMs, untilMs);
  if (hashObject(current.funding) !== hashObject(expected.funding)) {
    throw new Error("Funding rights, interval metadata, rate history or page provenance changed during the research run; the replay was not persisted. Re-qualify the source and rerun.");
  }
}

export async function runPersistedBacktest(db: Database, request: BacktestRequest): Promise<readonly BacktestReport[]> {
  const repo = new CandleRepository(db);
  const research = new ResearchRepository(db);
  const candles = await repo.loadCandles(request.series, undefined, request.toMs);
  if (candles.length === 0) throw new Error("No stored candles for " + seriesLabel(request.series));
  const tf = TIMEFRAME_MS[request.series.key.timeframe];
  const windows = request.split === null
    ? [{ startMs: request.fromMs, endMs: request.toMs, label: "full_period" }]
    : Object.values(chronologicalSplit(request.fromMs, request.toMs, request.split.trainFraction, request.split.validationFraction, tf));
  const fundingInput = await qualifyFundingForResearch(db, request.series, request.fromMs, request.toMs);
  const reports: BacktestReport[] = [];
  for (const window of windows) {
    const runKey = request.runKeyPrefix + ":" + window.label + ":" + s05ConfigHash(request.config).slice(0, 16);
    const result = runS05Replay({ runId: runKey, candles, config: request.config, costs: request.costs, fill: request.fill, funding: fundingInput.funding, window });
    const summary = summarizeTrades(result.trades, window.startMs, window.endMs);
    await assertFundingEvidenceUnchanged(db, request.series, request.fromMs, request.toMs, fundingInput);
    const persisted = await research.persistReplay({ result, series: request.series, runKind: "backtest", codeVersion: CODE_VERSION, summary });
    reports.push({
      runKey,
      window: { label: window.label, start: new Date(window.startMs).toISOString(), end: new Date(window.endMs).toISOString() },
      status: persisted.status,
      summary,
      diagnostics: result.diagnostics,
      manifestHash: result.manifest.manifestHash,
      fundingQualification: fundingInput.qualification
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
  const repo = new CandleRepository(db);
  const research = new ResearchRepository(db);
  const candles = await repo.loadCandles(request.series, undefined, request.toMs);
  const folds = rollingFolds(request.fromMs, request.toMs, request.trainMs, request.testMs);
  if (folds.length === 0) throw new Error("Period too short for one train+test fold.");
  const fundingInput = await qualifyFundingForResearch(db, request.series, request.fromMs, request.toMs);
  const result = runWalkForward({
    runId: request.runKeyPrefix, candles, grid: request.grid, folds, costs: request.costs, fill: request.fill,
    funding: fundingInput.funding, objective: "net_expectancy", minimumTrainingTrades: request.minimumTrainingTrades
  });
  const out = [];
  for (const fold of result.folds) {
    let persisted: string | null = null;
    let testSummary: MetricsSummary | null = null;
    if (fold.test !== null) {
      testSummary = summarizeTrades(fold.test.trades, fold.fold.test.startMs, fold.fold.test.endMs);
      await assertFundingEvidenceUnchanged(db, request.series, request.fromMs, request.toMs, fundingInput);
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
  return { gridHash: result.gridHash, objective: result.objective, folds: out,
    fundingQualification: fundingInput.qualification,
    label: "RESEARCH WALK-FORWARD — SIMULATED, NOT VALIDATED" };
}
