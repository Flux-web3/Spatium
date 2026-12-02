import {
  parseBinanceAggregateTrade,
  parseBybitPublicTrade,
  venueOfStream,
  type StreamEndpointConfig,
  type StreamKind
} from "@vie-mavi/exchange-adapters";
import type { TradeObservation } from "@vie-mavi/domain";
import type { HealthRegistry } from "../health/health-registry.js";
import {
  StreamConnection,
  type StreamConnectionOptions,
  type WebSocketFactory
} from "../stream/stream-connection.js";
import { BoundedQueue } from "../util/bounded-queue.js";
import type { Clock, TimerHandle } from "../util/clock.js";
import type { Logger } from "../util/logger.js";
import { MappingPipeline } from "./mapping-pipeline.js";
import {
  DEFAULT_PIPELINE_CONFIG,
  type ActiveMappingSpec,
  type AggregateSink,
  type PersistenceItem,
  type PipelineConfig,
  type TradeHistorySource
} from "./types.js";

export type ConnectionTuning = Partial<Pick<StreamConnectionOptions,
  "handshakeTimeoutMs" | "subscribeTimeoutMs" | "pingIntervalMs" | "pongTimeoutMs" | "idleTimeoutMs" |
  "reconnectBaseDelayMs" | "reconnectMaxDelayMs" | "stableResetMs" | "maxConnectionLifetimeMs">>;

export interface IngestionRuntimeOptions {
  readonly mappings: readonly ActiveMappingSpec[];
  readonly endpoints: StreamEndpointConfig;
  readonly socketFactory: WebSocketFactory;
  readonly history: TradeHistorySource;
  readonly sink: AggregateSink;
  readonly clock: Clock;
  readonly health: HealthRegistry;
  readonly logger: Logger;
  readonly pipelineConfig?: Partial<PipelineConfig>;
  readonly connection?: ConnectionTuning;
  readonly queueCapacity?: number;
  readonly tickIntervalMs?: number;
  /** Exit (for supervisor restart) when the database stays unavailable this long. */
  readonly databaseOutageFatalAfterMs?: number;
  readonly onFatal: (reason: string) => void;
  readonly random?: () => number;
}

/**
 * Single-process ingestion runtime: one connection per stream kind, one
 * pipeline per approved active mapping, and one ordered persistence queue.
 * Nothing is reported as persisted until the sink's transaction commits.
 */
export class IngestionRuntime {
  private readonly options: IngestionRuntimeOptions;
  private readonly config: PipelineConfig;
  private readonly pipelines = new Map<string, MappingPipeline>();
  private readonly bySymbol = new Map<string, MappingPipeline>();
  private readonly connections = new Map<StreamKind, StreamConnection>();
  private readonly queue: BoundedQueue<PersistenceItem>;
  private readonly logger: Logger;
  private tickTimer: TimerHandle | null = null;
  private persistTimer: TimerHandle | null = null;
  private persisting: Promise<void> | null = null;
  private running = false;
  private paused = false;
  private consecutiveFailures = 0;

  public constructor(options: IngestionRuntimeOptions) {
    this.options = options;
    this.config = { ...DEFAULT_PIPELINE_CONFIG, ...options.pipelineConfig };
    this.queue = new BoundedQueue(options.queueCapacity ?? 5_000);
    this.logger = options.logger.child({ component: "ingestion_runtime" });
    options.health.persistenceBacklogCapacity = this.queue.capacity;

    for (const spec of options.mappings) {
      if (this.pipelines.has(spec.mappingId)) throw new Error("Duplicate mapping " + spec.mappingId);
      const expectedVenue = venueOfStream(spec.streamKind);
      const expectedProduct = spec.streamKind.endsWith("spot") ? "spot" : "linear_perpetual";
      if (spec.identity.venue !== expectedVenue || spec.identity.productType !== expectedProduct) {
        throw new Error("Mapping " + spec.mappingId + " does not match stream kind " + spec.streamKind);
      }
      const symbolKey = spec.streamKind + ":" + spec.identity.venueInstrumentId;
      if (this.bySymbol.has(symbolKey)) throw new Error("Two active mappings for " + symbolKey);
      const label = spec.streamKind + ":" + spec.identity.venueInstrumentId;
      const pipeline = new MappingPipeline(spec, {
        history: options.history,
        logger: options.logger,
        health: options.health.mapping(spec.mappingId, label, spec.streamKind),
        config: this.config,
        now: () => options.clock.now(),
        onLateEvent: marker => this.enqueue({ kind: "late_event", marker }),
        defer: (delayMs, task) => { options.clock.setTimeout(task, delayMs); }
      });
      this.pipelines.set(spec.mappingId, pipeline);
      this.bySymbol.set(symbolKey, pipeline);
    }
  }

  public get backlog(): number {
    return this.queue.size;
  }

  public get isPaused(): boolean {
    return this.paused;
  }

  public pipeline(mappingId: string): MappingPipeline | undefined {
    return this.pipelines.get(mappingId);
  }

  public connection(kind: StreamKind): StreamConnection | undefined {
    return this.connections.get(kind);
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    for (const pipeline of this.pipelines.values()) pipeline.initialise();
    const groups = new Map<StreamKind, string[]>();
    for (const pipeline of this.pipelines.values()) {
      const list = groups.get(pipeline.spec.streamKind) ?? [];
      list.push(pipeline.spec.identity.venueInstrumentId);
      groups.set(pipeline.spec.streamKind, list);
    }
    for (const [kind, symbols] of groups) {
      const connection = new StreamConnection({
        kind,
        symbols,
        endpoints: this.options.endpoints,
        factory: this.options.socketFactory,
        clock: this.options.clock,
        logger: this.options.logger,
        ...(this.options.random === undefined ? {} : { random: this.options.random }),
        ...this.options.connection,
        callbacks: {
          onTrade: (symbol, payload, receivedAtMs) => this.handleTrade(kind, symbol, payload, receivedAtMs),
          onSubscribed: now => {
            for (const pipeline of this.pipelinesFor(kind)) pipeline.onSubscribed(now);
            this.refreshConnectionHealth();
          },
          onAlive: now => { for (const pipeline of this.pipelinesFor(kind)) pipeline.onAlive(now); },
          onDisconnected: (now, reason) => {
            for (const pipeline of this.pipelinesFor(kind)) {
              pipeline.onDisconnected(now, reason);
              this.options.health.mapping(pipeline.spec.mappingId, "", kind).reconnects += 1;
            }
            this.refreshConnectionHealth();
          },
          onInvalidMessage: (now, detail) => { for (const pipeline of this.pipelinesFor(kind)) pipeline.onInvalidMessage(now, detail); },
          onUnrecoverable: reason => {
            for (const pipeline of this.pipelinesFor(kind)) {
              this.options.health.mapping(pipeline.spec.mappingId, "", kind).subscriptionState = "unrecoverable";
            }
            this.logger.log("error", "stream_unrecoverable", { stream: kind, reason });
            this.refreshConnectionHealth();
          }
        }
      });
      this.connections.set(kind, connection);
      connection.start();
    }
    this.refreshConnectionHealth();
    this.scheduleTick();
    this.schedulePersist(0);
    this.logger.log("info", "ingestion_started", { mappings: this.pipelines.size, connections: this.connections.size });
  }

  private pipelinesFor(kind: StreamKind): MappingPipeline[] {
    return [...this.pipelines.values()].filter(pipeline => pipeline.spec.streamKind === kind);
  }

  private refreshConnectionHealth(): void {
    let live = 0;
    for (const connection of this.connections.values()) if (connection.state === "live") live += 1;
    this.options.health.activeConnections = live;
  }

  private handleTrade(kind: StreamKind, symbol: string, payload: unknown, receivedAtMs: number): void {
    const pipeline = this.bySymbol.get(kind + ":" + symbol);
    if (pipeline === undefined) {
      this.logger.log("warn", "trade_for_unsubscribed_symbol", { stream: kind, symbol });
      return;
    }
    let observations: readonly TradeObservation[];
    try {
      observations = venueOfStream(kind) === "binance"
        ? [parseBinanceAggregateTrade(payload, { identity: pipeline.spec.identity, receivedAtMs })]
        : parseBybitPublicTrade(payload, { identity: pipeline.spec.identity, receivedAtMs });
    } catch (error) {
      pipeline.onInvalidMessage(receivedAtMs, "parse_error:" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    try {
      pipeline.onLiveTrades(observations);
    } catch (error) {
      // Never let a processing failure escape into the socket event loop.
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.log("error", "trade_processing_failed", { stream: kind, symbol, error: detail });
      pipeline.onInvalidMessage(receivedAtMs, "processing_error:" + detail);
    }
  }

  private scheduleTick(): void {
    if (!this.running) return;
    this.tickTimer = this.options.clock.setTimeout(() => {
      this.tick();
      this.scheduleTick();
    }, this.options.tickIntervalMs ?? 1_000);
  }

  /** Finalize ready windows into the bounded queue and apply backpressure. */
  public tick(): void {
    const now = this.options.clock.now();
    if (!this.paused) {
      for (const pipeline of this.pipelines.values()) {
        const room = this.queue.capacity - this.queue.size;
        if (room <= 0) break;
        for (const commit of pipeline.collectReadyWindows(now, room)) this.enqueue({ kind: "window", commit });
      }
    }
    if (!this.paused && this.queue.size >= Math.floor(this.queue.capacity * 0.9)) {
      this.pause("persistence_backlog");
    } else if (this.paused && this.queue.size <= Math.floor(this.queue.capacity * 0.5) && this.consecutiveFailures === 0) {
      this.resume();
    }
    this.options.health.persistenceBacklog = this.queue.size;
    this.options.health.paused = this.paused;
  }

  private enqueue(item: PersistenceItem): void {
    if (!this.queue.offer(item)) {
      // The queue is sized above the pause threshold; reaching this means
      // finalization outpaced persistence despite backpressure. Fail safe.
      this.logger.log("error", "persistence_queue_overflow", { capacity: this.queue.capacity });
      this.pause("persistence_queue_overflow");
      this.options.onFatal("persistence_queue_overflow");
      return;
    }
    this.options.health.persistenceBacklog = this.queue.size;
  }

  /**
   * Stop market-data intake without discarding queued commits. Unfinalized
   * windows are kept; the resulting disconnect is handled by normal gap
   * detection and recovery after resume.
   */
  public pause(reason: string): void {
    if (this.paused) return;
    this.paused = true;
    this.options.health.paused = true;
    this.options.health.pauseReason = reason;
    for (const connection of this.connections.values()) connection.stop();
    this.refreshConnectionHealth();
    this.logger.log("warn", "ingestion_paused", { reason, backlog: this.queue.size });
  }

  public resume(): void {
    if (!this.paused || !this.running) return;
    this.paused = false;
    this.options.health.paused = false;
    this.options.health.pauseReason = null;
    for (const connection of this.connections.values()) connection.start();
    this.logger.log("info", "ingestion_resumed", { backlog: this.queue.size });
  }

  private schedulePersist(delayMs: number): void {
    if (!this.running || this.persistTimer !== null) return;
    this.persistTimer = this.options.clock.setTimeout(() => {
      this.persistTimer = null;
      void this.drainQueue().then(delay => this.schedulePersist(delay));
    }, delayMs);
  }

  /** Commit queued items in order; returns the delay before the next attempt. */
  public async drainQueue(): Promise<number> {
    // Serialise with any drain already in flight, then drain what remains.
    while (this.persisting !== null) await this.persisting;
    let nextDelay = 200;
    this.persisting = (async () => {
      for (;;) {
        const item = this.queue.peek();
        if (item === undefined) return;
        try {
          if (item.kind === "window") {
            const outcome = await this.options.sink.commitWindow(item.commit);
            const health = this.options.health.mapping(item.commit.mappingId, "", "");
            health.persistedThroughMs = item.commit.checkpoint.finalizedThroughMs;
            health.lastPersistedAtMs = this.options.clock.now();
            this.options.health.committedWindows += 1;
            this.logger.log("debug", "window_committed", {
              commitId: item.commit.commitId,
              outcome,
              coverage: item.commit.aggregate.coverageState,
              gaps: item.commit.gaps.length
            });
          } else {
            await this.options.sink.markLateEvent(item.marker);
          }
          this.queue.shift();
          this.consecutiveFailures = 0;
          this.options.health.databaseOk(this.options.clock.now());
          this.options.health.persistenceBacklog = this.queue.size;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const now = this.options.clock.now();
          this.consecutiveFailures += 1;
          this.options.health.persistenceFailures += 1;
          this.options.health.databaseFailed(now, message);
          this.logger.log("error", "persistence_failed", {
            item: item.kind === "window" ? item.commit.commitId : "late:" + item.marker.mappingId,
            consecutiveFailures: this.consecutiveFailures,
            error: message
          });
          const since = this.options.health.databaseUnavailableSinceMs ?? now;
          if (now - since >= (this.options.databaseOutageFatalAfterMs ?? 10 * 60_000)) {
            this.options.onFatal("database_unavailable_for_" + (now - since) + "ms");
          }
          nextDelay = Math.min(30_000, 500 * 2 ** Math.min(this.consecutiveFailures, 6));
          return;
        }
      }
    })();
    try {
      await this.persisting;
    } finally {
      this.persisting = null;
    }
    return nextDelay;
  }

  public async stop(drainTimeoutMs = 10_000): Promise<{ readonly undrained: number }> {
    if (!this.running) return { undrained: this.queue.size };
    this.running = false;
    for (const connection of this.connections.values()) connection.stop();
    if (this.tickTimer !== null) this.options.clock.clearTimeout(this.tickTimer);
    if (this.persistTimer !== null) this.options.clock.clearTimeout(this.persistTimer);
    this.tickTimer = null;
    this.persistTimer = null;
    const deadline = this.options.clock.now() + drainTimeoutMs;
    while (this.queue.size > 0 && this.options.clock.now() < deadline) {
      const before = this.queue.size;
      await this.drainQueue();
      if (this.queue.size === before) break;
    }
    for (const pipeline of this.pipelines.values()) await pipeline.settleRecovery();
    this.logger.log("info", "ingestion_stopped", { undrained: this.queue.size });
    return { undrained: this.queue.size };
  }
}
