import {
  buildApplicationPing,
  buildStreamUrl,
  buildSubscribeMessages,
  classifyInboundMessage,
  venueOfStream,
  type StreamEndpointConfig,
  type StreamKind
} from "@vie-mavi/exchange-adapters";
import { fullJitterBackoffMs, type Clock, type TimerHandle } from "../util/clock.js";
import { silentLogger, type Logger } from "../util/logger.js";

/** Minimal socket surface; the worker adapts the `ws` package to this. */
export interface WebSocketLike {
  send(text: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
}

export interface WebSocketHandlers {
  onOpen(): void;
  onMessage(text: string): void;
  /** Protocol ping/pong frames (the implementation auto-replies to pings). */
  onControlFrame(kind: "ping" | "pong"): void;
  onClose(code: number, reason: string): void;
  onError(error: Error): void;
  /** Handshake rejected with an HTTP status (e.g. 403/451 region block, 429). */
  onUnexpectedResponse(status: number): void;
}

export type WebSocketFactory = (url: string, handlers: WebSocketHandlers) => WebSocketLike;

export type ConnectionState =
  | "idle"
  | "connecting"
  | "subscribing"
  | "live"
  | "backoff"
  | "stopped"
  | "unrecoverable";

export interface ConnectionContext {
  readonly generation: number;
  readonly connectionId: string;
}

export interface StreamConnectionCallbacks {
  onTrade(symbol: string, payload: unknown, receivedAtMs: number, context: ConnectionContext): void;
  /** Subscription confirmed (Bybit ack, Binance URL-encoded on open). */
  onSubscribed(localNowMs: number, context: ConnectionContext): void;
  /** Any frame proving the connection is alive. */
  onAlive(localNowMs: number, context: ConnectionContext): void;
  onDisconnected(localNowMs: number, reason: string, context: ConnectionContext): void;
  onInvalidMessage(localNowMs: number, detail: string, context: ConnectionContext): void;
  onUnrecoverable(reason: string): void;
}

export interface StreamConnectionOptions {
  readonly kind: StreamKind;
  readonly symbols: readonly string[];
  readonly endpoints: StreamEndpointConfig;
  readonly factory: WebSocketFactory;
  readonly clock: Clock;
  readonly random?: () => number;
  readonly logger?: Logger;
  readonly callbacks: StreamConnectionCallbacks;
  readonly handshakeTimeoutMs?: number;
  readonly subscribeTimeoutMs?: number;
  /** Bybit application ping interval (official SDK: 20 s). */
  readonly pingIntervalMs?: number;
  readonly pongTimeoutMs?: number;
  /** Reconnect when no frame at all (data, ping, pong) arrives for this long. */
  readonly idleTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  /** Consecutive failures reset only after a connection stays live this long. */
  readonly stableResetMs?: number;
  /** Binance disconnects after 24 h; reconnect proactively before that. */
  readonly maxConnectionLifetimeMs?: number;
}

const UNRECOVERABLE_HANDSHAKE_STATUSES = new Set([401, 403, 451]);

/**
 * One persistent public WebSocket connection for one stream kind and a fixed
 * set of approved symbols. Exactly one socket exists at a time: every socket
 * is bound to a generation, events from older generations are ignored, and a
 * new socket is only created after the previous one has been torn down.
 */
export class StreamConnection {
  public readonly kind: StreamKind;
  private readonly options: StreamConnectionOptions;
  private readonly logger: Logger;
  private readonly random: () => number;
  private socket: WebSocketLike | null = null;
  private generationCounter = 0;
  private stateValue: ConnectionState = "idle";
  private failures = 0;
  private timers = new Set<TimerHandle>();
  private pingTimer: TimerHandle | null = null;
  private pongTimer: TimerHandle | null = null;
  private idleTimer: TimerHandle | null = null;
  private pendingAcks = new Set<string>();
  private liveSinceMs: number | null = null;
  private lastFrameAtMs: number | null = null;
  private reconnects = 0;
  private lastDisconnectReason: string | null = null;

  public constructor(options: StreamConnectionOptions) {
    this.kind = options.kind;
    this.options = options;
    this.random = options.random ?? Math.random;
    this.logger = (options.logger ?? silentLogger).child({ component: "stream_connection", stream: options.kind });
    // Validate URL/symbols eagerly so misconfiguration fails at startup.
    buildStreamUrl(options.kind, options.symbols, options.endpoints);
  }

  public get state(): ConnectionState {
    return this.stateValue;
  }

  public get generation(): number {
    return this.generationCounter;
  }

  public get reconnectCount(): number {
    return this.reconnects;
  }

  public get lastFrameAt(): number | null {
    return this.lastFrameAtMs;
  }

  public get disconnectReason(): string | null {
    return this.lastDisconnectReason;
  }

  public start(): void {
    if (this.stateValue !== "idle" && this.stateValue !== "stopped") return;
    this.stateValue = "idle";
    this.connect();
  }

  public stop(): void {
    if (this.stateValue === "stopped") return;
    const context = this.context();
    const wasConnected = this.socket !== null;
    this.stateValue = "stopped";
    this.teardownSocket(1000, "shutdown");
    this.clearAllTimers();
    if (wasConnected) this.options.callbacks.onDisconnected(this.options.clock.now(), "stopped", context);
  }

  private context(): ConnectionContext {
    return {
      generation: this.generationCounter,
      connectionId: this.kind + "-g" + this.generationCounter
    };
  }

  private connect(): void {
    if (this.stateValue === "stopped" || this.stateValue === "unrecoverable") return;
    this.teardownSocket(1000, "replaced");
    this.generationCounter += 1;
    const generation = this.generationCounter;
    this.stateValue = "connecting";
    this.pendingAcks.clear();
    this.liveSinceMs = null;
    const url = buildStreamUrl(this.options.kind, this.options.symbols, this.options.endpoints);
    const context = this.context();
    this.logger.log("info", "stream_connecting", { ...context, symbols: this.options.symbols });

    // Only the current, not-yet-torn-down socket may drive state. A socket
    // that fails typically emits both "error" and "close"; after the first
    // event tears it down, the second is ignored.
    const guard = (handler: () => void): void => {
      if (generation !== this.generationCounter || this.stateValue === "stopped" || this.socket === null) return;
      handler();
    };

    this.schedule(this.options.handshakeTimeoutMs ?? 15_000, () => guard(() => {
      if (this.stateValue === "connecting") this.fail("handshake_timeout");
    }));

    this.socket = this.options.factory(url, {
      onOpen: () => guard(() => this.handleOpen()),
      onMessage: text => guard(() => this.handleMessage(text)),
      onControlFrame: kind => guard(() => this.handleControlFrame(kind)),
      onClose: (code, reason) => guard(() => this.fail("closed_" + code + (reason.length > 0 ? "_" + reason : ""))),
      onError: error => guard(() => this.fail("socket_error:" + error.message)),
      onUnexpectedResponse: status => guard(() => {
        if (UNRECOVERABLE_HANDSHAKE_STATUSES.has(status)) this.giveUp("handshake_http_" + status);
        else this.fail("handshake_http_" + status, status === 429 ? 4 : 0);
      })
    });
  }

  private handleOpen(): void {
    const now = this.options.clock.now();
    this.lastFrameAtMs = now;
    this.armIdleWatchdog();
    const messages = buildSubscribeMessages(this.options.kind, this.options.symbols, "vie-" + this.context().connectionId);
    if (messages.length === 0) {
      this.becomeLive(now);
      return;
    }
    this.stateValue = "subscribing";
    for (const message of messages) {
      this.pendingAcks.add(message.requestId);
      this.socket?.send(message.text);
    }
    this.schedule(this.options.subscribeTimeoutMs ?? 10_000, () => {
      if (this.stateValue === "subscribing") this.fail("subscribe_timeout");
    });
  }

  private becomeLive(now: number): void {
    this.stateValue = "live";
    this.liveSinceMs = now;
    const context = this.context();
    this.logger.log("info", "stream_live", { ...context });
    this.options.callbacks.onSubscribed(now, context);
    this.armPing();
    const lifetime = this.options.maxConnectionLifetimeMs ??
      (venueOfStream(this.options.kind) === "binance" ? 23 * 3_600_000 + 50 * 60_000 : null);
    if (lifetime !== null) {
      const generation = this.generationCounter;
      this.schedule(lifetime, () => {
        if (generation === this.generationCounter && this.stateValue === "live") this.fail("proactive_lifetime_rotation", 0);
      });
    }
  }

  private handleControlFrame(_kind: "ping" | "pong"): void {
    const now = this.options.clock.now();
    this.lastFrameAtMs = now;
    this.armIdleWatchdog();
    if (this.stateValue === "live") this.options.callbacks.onAlive(now, this.context());
  }

  private handleMessage(text: string): void {
    const now = this.options.clock.now();
    this.lastFrameAtMs = now;
    this.armIdleWatchdog();
    const context = this.context();
    const message = classifyInboundMessage(this.options.kind, text);
    switch (message.kind) {
      case "trade":
        this.options.callbacks.onTrade(message.symbol, message.payload, now, context);
        if (this.stateValue === "live") this.options.callbacks.onAlive(now, context);
        return;
      case "pong":
        if (this.pongTimer !== null) {
          this.options.clock.clearTimeout(this.pongTimer);
          this.timers.delete(this.pongTimer);
          this.pongTimer = null;
        }
        if (this.stateValue === "live") this.options.callbacks.onAlive(now, context);
        return;
      case "subscribe_ack":
        if (!message.success) {
          this.giveUp("subscribe_rejected:" + message.detail);
          return;
        }
        if (message.requestId !== null) this.pendingAcks.delete(message.requestId);
        else this.pendingAcks.clear();
        if (this.stateValue === "subscribing" && this.pendingAcks.size === 0) this.becomeLive(now);
        return;
      case "server_shutdown":
        this.logger.log("warn", "stream_server_shutdown_notice", { ...context, shutdownAtMs: message.shutdownAtMs });
        this.fail("server_shutdown", 0);
        return;
      case "control_response":
        return;
      case "venue_error":
        this.options.callbacks.onInvalidMessage(now, "venue_error:" + message.detail, context);
        if (this.stateValue === "subscribing") this.giveUp("subscribe_error:" + message.detail);
        return;
      case "unrecognised":
        this.options.callbacks.onInvalidMessage(now, message.detail, context);
        return;
    }
  }

  private armPing(): void {
    const ping = buildApplicationPing(this.options.kind, "vie-ping");
    if (ping === null) return;
    const interval = this.options.pingIntervalMs ?? 20_000;
    const generation = this.generationCounter;
    const tick = (): void => {
      if (generation !== this.generationCounter || this.stateValue !== "live") return;
      this.socket?.send(ping);
      if (this.pongTimer === null) {
        this.pongTimer = this.schedule(this.options.pongTimeoutMs ?? 10_000, () => {
          this.pongTimer = null;
          if (generation === this.generationCounter && this.stateValue === "live") this.fail("heartbeat_timeout");
        });
      }
      this.pingTimer = this.schedule(interval, tick);
    };
    this.pingTimer = this.schedule(interval, tick);
  }

  private armIdleWatchdog(): void {
    if (this.idleTimer !== null) {
      this.options.clock.clearTimeout(this.idleTimer);
      this.timers.delete(this.idleTimer);
    }
    const timeout = this.options.idleTimeoutMs ??
      (venueOfStream(this.options.kind) === "binance" ? 240_000 : 60_000);
    const generation = this.generationCounter;
    this.idleTimer = this.schedule(timeout, () => {
      this.idleTimer = null;
      if (generation === this.generationCounter && this.stateValue !== "stopped") this.fail("idle_timeout");
    });
  }

  /** Tear down the current socket and reconnect with bounded jittered backoff. */
  private fail(reason: string, extraBackoffAttempts = 1): void {
    if (this.stateValue === "stopped" || this.stateValue === "unrecoverable" || this.stateValue === "backoff") return;
    const context = this.context();
    const now = this.options.clock.now();
    const wasLive = this.stateValue === "live";
    if (this.liveSinceMs !== null && now - this.liveSinceMs >= (this.options.stableResetMs ?? 60_000)) this.failures = 0;
    this.lastDisconnectReason = reason;
    this.teardownSocket(4000, reason);
    this.clearAllTimers();
    this.logger.log("warn", "stream_disconnected", { ...context, reason, wasLive });
    this.options.callbacks.onDisconnected(now, reason, context);

    this.failures += extraBackoffAttempts;
    this.reconnects += 1;
    const delay = extraBackoffAttempts === 0
      ? 0
      : fullJitterBackoffMs(
          this.failures,
          this.options.reconnectBaseDelayMs ?? 1_000,
          this.options.reconnectMaxDelayMs ?? 60_000,
          this.random
        );
    this.stateValue = "backoff";
    this.schedule(delay, () => {
      if (this.stateValue === "backoff") this.connect();
    });
  }

  private giveUp(reason: string): void {
    const context = this.context();
    const wasConnected = this.socket !== null;
    this.lastDisconnectReason = reason;
    this.stateValue = "unrecoverable";
    this.teardownSocket(4001, reason);
    this.clearAllTimers();
    this.logger.log("error", "stream_unrecoverable", { ...context, reason });
    if (wasConnected) this.options.callbacks.onDisconnected(this.options.clock.now(), reason, context);
    this.options.callbacks.onUnrecoverable(reason);
  }

  private teardownSocket(code: number, reason: string): void {
    const socket = this.socket;
    this.socket = null;
    if (socket === null) return;
    try {
      socket.close(code, reason.slice(0, 120));
    } catch {
      // ignore close errors on an already-broken socket
    }
    try {
      socket.terminate();
    } catch {
      // ignore
    }
  }

  private schedule(delayMs: number, callback: () => void): TimerHandle {
    const handle = this.options.clock.setTimeout(() => {
      this.timers.delete(handle);
      callback();
    }, delayMs);
    this.timers.add(handle);
    return handle;
  }

  private clearAllTimers(): void {
    for (const handle of this.timers) this.options.clock.clearTimeout(handle);
    this.timers.clear();
    this.pingTimer = null;
    this.pongTimer = null;
    this.idleTimer = null;
  }
}
