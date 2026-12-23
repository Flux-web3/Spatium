export { IntervalSet } from "./util/interval-set.js";
export { BoundedQueue } from "./util/bounded-queue.js";
export { Semaphore } from "./util/semaphore.js";
export { systemClock, fullJitterBackoffMs } from "./util/clock.js";
export type { Clock, TimerHandle } from "./util/clock.js";
export { silentLogger } from "./util/logger.js";
export type { Logger, LogLevel, LogFields } from "./util/logger.js";
export { WindowAccumulator, compareTradeOrder } from "./aggregation/window-accumulator.js";
export type { WindowSummary } from "./aggregation/window-accumulator.js";
export { MappingAggregator, AGGREGATION_VERSION, coverageRatio } from "./aggregation/mapping-aggregator.js";
export type { AddTradeResult, WindowCoverage, MappingAggregatorOptions } from "./aggregation/mapping-aggregator.js";
export { BinanceAggregateIdContinuity, ConnectionLivenessContinuity } from "./continuity/continuity.js";
export type { ContinuityModel, BinanceGap, BinanceRecoveryStep, LivenessGap } from "./continuity/continuity.js";
export { StreamConnection } from "./stream/stream-connection.js";
export type {
  WebSocketLike,
  WebSocketHandlers,
  WebSocketFactory,
  ConnectionState,
  ConnectionContext,
  StreamConnectionCallbacks,
  StreamConnectionOptions
} from "./stream/stream-connection.js";
export {
  InstrumentMetadataService,
  RequestWeightGovernor,
  candidateFingerprint,
  compareMetadata,
  metadataKey
} from "./metadata/metadata-service.js";
export type {
  MetadataFetcher,
  MetadataRequest,
  MetadataResult,
  MetadataErrorKind,
  MetadataChange,
  InstrumentMetadataServiceOptions
} from "./metadata/metadata-service.js";
export { HealthRegistry } from "./health/health-registry.js";
export type { HealthSnapshot, MappingHealth, ComponentHealth, ComponentStatus } from "./health/health-registry.js";
export { MappingPipeline } from "./pipeline/mapping-pipeline.js";
export type { MappingPipelineDeps } from "./pipeline/mapping-pipeline.js";
export { IngestionRuntime } from "./pipeline/ingestion-runtime.js";
export type { IngestionRuntimeOptions, ConnectionTuning } from "./pipeline/ingestion-runtime.js";
export { DEFAULT_PIPELINE_CONFIG } from "./pipeline/types.js";
export type {
  ActiveMappingSpec,
  AggregateSink,
  CheckpointRecoveryState,
  DurableCheckpoint,
  GapRecord,
  GapRecoveryStatus,
  LateEventMarker,
  PersistenceItem,
  PipelineConfig,
  TradeHistorySource,
  WindowCommit
} from "./pipeline/types.js";
export { CandleCollector, assessCandleFreshness, lastClosedOpenTime, backfillRunKey, candlePageHash, originOf } from "./candles/collector.js";
export { SharedRatePacer } from "./candles/rate-pacer.js";
export type { SharedRatePacerOptions, WeightBudget } from "./candles/rate-pacer.js";
export type {
  CandlePageSource,
  CandleStore,
  CandleStoreInsertResult,
  CollectableSeries,
  CollectionReport,
  CollectionStatus,
  CollectionMode,
  BackfillCheckpoint,
  RatePacer,
  CandleCollectorOptions,
  FreshnessState
} from "./candles/collector.js";
export { activityRefusal } from "./qualification/source-policy.js";
export type { QualificationActivity, SourceRightsSnapshot, ActivityRequest } from "./qualification/source-policy.js";
export { buildTradeFeedReport, reconcileTradesWithKlines, TRADE_FEED_REPORT_VERSION } from "./qualification/trade-feed-report.js";
export type { TradeFeedReport, KlineReconciliationRow } from "./qualification/trade-feed-report.js";

export { TradeCandleAcquirer } from "./candles/trade-acquisition.js";
