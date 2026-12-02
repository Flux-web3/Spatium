import type { CoverageState } from "@vie-mavi/domain";

export interface MappingHealth {
  mappingId: string;
  label: string;
  streamKind: string;
  subscriptionState: string;
  lastMessageAtMs: number | null;
  lastTradeEventTimeMs: number | null;
  /** End of the last window durably committed with its checkpoint. */
  persistedThroughMs: number | null;
  lastPersistedAtMs: number | null;
  lastWindowCoverage: CoverageState | null;
  stale: boolean;
  reconnects: number;
  recoveredGaps: number;
  unrecoverableGaps: number;
  invalidMessages: number;
  duplicateMessages: number;
  lateEvents: number;
  openWindows: number;
  metadataStatus: string;
  metadataCheckedAtMs: number | null;
}

export interface HealthSnapshot {
  readonly status: "ok" | "degraded" | "failing" | "safe_mode";
  readonly mode: string;
  readonly generatedAtMs: number;
  readonly process: { readonly startedAtMs: number; readonly uptimeMs: number };
  readonly database: {
    readonly status: "not_configured" | "ok" | "unavailable";
    readonly lastOkAtMs: number | null;
    readonly lastError: string | null;
    readonly unavailableSinceMs: number | null;
  };
  readonly ingestion: {
    readonly enabled: boolean;
    readonly paused: boolean;
    readonly pauseReason: string | null;
    readonly approvedMappings: number;
    readonly activeMappings: number;
    readonly activeConnections: number;
    readonly persistenceBacklog: number;
    readonly persistenceBacklogCapacity: number;
    readonly persistenceFailures: number;
    readonly committedWindows: number;
  };
  readonly mappings: readonly Readonly<MappingHealth>[];
  readonly problems: readonly string[];
}

/**
 * Process-local operational health. Values are reported, never used to
 * claim data was processed: "persistedThroughMs" only moves after a durable
 * commit, separately from "lastMessageAtMs".
 */
export class HealthRegistry {
  public readonly startedAtMs: number;
  public mode = "safe_mode";
  public ingestionEnabled = false;
  public paused = false;
  public pauseReason: string | null = null;
  public approvedMappings = 0;
  public activeConnections = 0;
  public persistenceBacklog = 0;
  public persistenceBacklogCapacity = 0;
  public persistenceFailures = 0;
  public committedWindows = 0;
  public databaseConfigured = false;
  public databaseLastOkAtMs: number | null = null;
  public databaseLastError: string | null = null;
  public databaseUnavailableSinceMs: number | null = null;
  public readonly mappings = new Map<string, MappingHealth>();
  private readonly staleAfterMs: number;

  public constructor(startedAtMs: number, staleAfterMs = 60_000) {
    this.startedAtMs = startedAtMs;
    this.staleAfterMs = staleAfterMs;
  }

  public mapping(mappingId: string, label: string, streamKind: string): MappingHealth {
    let entry = this.mappings.get(mappingId);
    if (entry === undefined) {
      entry = {
        mappingId, label, streamKind,
        subscriptionState: "idle",
        lastMessageAtMs: null,
        lastTradeEventTimeMs: null,
        persistedThroughMs: null,
        lastPersistedAtMs: null,
        lastWindowCoverage: null,
        stale: false,
        reconnects: 0,
        recoveredGaps: 0,
        unrecoverableGaps: 0,
        invalidMessages: 0,
        duplicateMessages: 0,
        lateEvents: 0,
        openWindows: 0,
        metadataStatus: "unknown",
        metadataCheckedAtMs: null
      };
      this.mappings.set(mappingId, entry);
    }
    return entry;
  }

  public databaseOk(atMs: number): void {
    this.databaseLastOkAtMs = atMs;
    this.databaseUnavailableSinceMs = null;
    this.databaseLastError = null;
  }

  public databaseFailed(atMs: number, error: string): void {
    this.databaseLastError = error;
    this.databaseUnavailableSinceMs ??= atMs;
  }

  public snapshot(nowMs: number): HealthSnapshot {
    const problems: string[] = [];
    const mappings = [...this.mappings.values()].map(entry => {
      const stale = this.ingestionEnabled && !this.paused &&
        (entry.lastMessageAtMs === null || nowMs - entry.lastMessageAtMs > this.staleAfterMs);
      entry.stale = stale;
      if (stale) problems.push("feed_stale:" + entry.label);
      if (entry.subscriptionState === "unrecoverable") problems.push("feed_unrecoverable:" + entry.label);
      if (entry.lastWindowCoverage !== null && entry.lastWindowCoverage !== "complete") {
        problems.push("coverage_" + entry.lastWindowCoverage + ":" + entry.label);
      }
      if (entry.metadataStatus !== "fresh" && entry.metadataStatus !== "unknown") {
        problems.push("metadata_" + entry.metadataStatus + ":" + entry.label);
      }
      return { ...entry };
    });
    const dbStatus = !this.databaseConfigured
      ? "not_configured"
      : this.databaseUnavailableSinceMs === null && this.databaseLastOkAtMs !== null ? "ok" : "unavailable";
    if (dbStatus === "unavailable") problems.push("database_unavailable");
    if (this.paused) problems.push("ingestion_paused:" + (this.pauseReason ?? "unknown"));
    if (this.persistenceBacklogCapacity > 0 && this.persistenceBacklog >= this.persistenceBacklogCapacity * 0.8) {
      problems.push("persistence_backlog_high");
    }

    let status: HealthSnapshot["status"];
    if (!this.ingestionEnabled) status = dbStatus === "unavailable" ? "failing" : "safe_mode";
    else if (dbStatus === "unavailable" || mappings.some(m => m.subscriptionState === "unrecoverable")) status = "failing";
    else status = problems.length > 0 ? "degraded" : "ok";

    return {
      status,
      mode: this.mode,
      generatedAtMs: nowMs,
      process: { startedAtMs: this.startedAtMs, uptimeMs: nowMs - this.startedAtMs },
      database: {
        status: dbStatus,
        lastOkAtMs: this.databaseLastOkAtMs,
        lastError: this.databaseLastError,
        unavailableSinceMs: this.databaseUnavailableSinceMs
      },
      ingestion: {
        enabled: this.ingestionEnabled,
        paused: this.paused,
        pauseReason: this.pauseReason,
        approvedMappings: this.approvedMappings,
        activeMappings: this.mappings.size,
        activeConnections: this.activeConnections,
        persistenceBacklog: this.persistenceBacklog,
        persistenceBacklogCapacity: this.persistenceBacklogCapacity,
        persistenceFailures: this.persistenceFailures,
        committedWindows: this.committedWindows
      },
      mappings,
      problems
    };
  }
}
