import { readFileSync } from "node:fs";
import { DEFAULT_STREAM_ENDPOINTS, validatePublicHttpsBaseUrl, validateWssUrl, type StreamEndpointConfig } from "@vie-mavi/exchange-adapters";
import type { LogLevel } from "@vie-mavi/ingestion";
import type { SslMode } from "@vie-mavi/persistence";

export type WorkerMode = "safe" | "ingest" | "research";

export interface RestEndpoints {
  readonly binanceSpot: string;
  readonly binanceUsdM: string;
  readonly bybit: string;
}

export interface WorkerConfig {
  readonly mode: WorkerMode;
  readonly logLevel: LogLevel;
  readonly database: {
    readonly url: string;
    readonly sslMode: SslMode;
    readonly sslRootCertificate: string | undefined;
    readonly maxConnections: number;
  } | null;
  readonly health: { readonly host: string; readonly port: number } | null;
  readonly healthLogIntervalMs: number;
  readonly feedStaleAfterMs: number;
  readonly metadataRefreshIntervalMs: number;
  readonly metadataCacheTtlMs: number;
  readonly metadataMaxAgeForActivationMs: number;
  readonly finalizeGraceMs: number;
  readonly recoveryWaitMs: number;
  readonly maxRecoveryAgeMs: number;
  readonly persistenceQueueCapacity: number;
  readonly databaseOutageFatalAfterMs: number;
  readonly rest: RestEndpoints;
  readonly streams: StreamEndpointConfig;
  readonly operator: string;
  readonly research: ResearchConfig;
}

export interface ResearchConfig {
  readonly candlePollIntervalMs: number;
  readonly freshnessGraceMs: number;
  readonly forwardStartMs: number | null;
  readonly s05ConfigPath: string | null;
  readonly costs: { readonly feeBpsPerSide: string; readonly halfSpreadBps: string; readonly slippageBpsPerSide: string; readonly label: string } | null;
  readonly fillLatencyMs: number;
  /** VIE-004: run a durable report-scheduler pass each research cycle (default off). */
  readonly reportsEnabled: boolean;
  /** Minimum spacing between candle requests to one origin, shared by every collector in the process. */
  readonly collectorMinIntervalMs: number;
}

function bps(env: Env, name: string): string | null {
  const raw = env[name];
  if (raw === undefined || raw === "") return null;
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(raw)) throw new ConfigError(name + " must be a non-negative decimal (basis points).");
  return raw;
}

function loadResearchConfig(env: Env): ResearchConfig {
  const fee = bps(env, "VIE_COST_FEE_BPS");
  const spread = bps(env, "VIE_COST_HALF_SPREAD_BPS");
  const slip = bps(env, "VIE_COST_SLIPPAGE_BPS");
  const given = [fee, spread, slip].filter(value => value !== null).length;
  if (given !== 0 && given !== 3) throw new ConfigError("VIE_COST_FEE_BPS, VIE_COST_HALF_SPREAD_BPS and VIE_COST_SLIPPAGE_BPS must be set together (costs are never partially defaulted).");
  const start = env.VIE_S05_FORWARD_START;
  let forwardStartMs: number | null = null;
  if (start !== undefined && start !== "") {
    forwardStartMs = Date.parse(start);
    if (!Number.isFinite(forwardStartMs)) throw new ConfigError("VIE_S05_FORWARD_START must be an ISO-8601 timestamp.");
  }
  return {
    candlePollIntervalMs: integer(env, "VIE_CANDLE_POLL_INTERVAL_MS", 60_000, 10_000, 3_600_000),
    freshnessGraceMs: integer(env, "VIE_FRESHNESS_GRACE_MS", 120_000, 0, 3_600_000),
    forwardStartMs,
    s05ConfigPath: env.VIE_S05_CONFIG_PATH === undefined || env.VIE_S05_CONFIG_PATH === "" ? null : env.VIE_S05_CONFIG_PATH,
    costs: given === 3 ? { feeBpsPerSide: fee as string, halfSpreadBps: spread as string, slippageBpsPerSide: slip as string, label: env.VIE_COST_LABEL ?? "operator-declared assumption" } : null,
    fillLatencyMs: integer(env, "VIE_FILL_LATENCY_MS", 60_000, 0, 3_600_000),
    reportsEnabled: env.VIE_REPORTS_ENABLED === "true",
    collectorMinIntervalMs: integer(env, "VIE_COLLECTOR_MIN_INTERVAL_MS", 1_000, 100, 60_000)
  };
}

export class ConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const OFFICIAL_HOST_SUFFIXES = ["binance.com", "binance.vision", "bybit.com"];

type Env = Readonly<Record<string, string | undefined>>;

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/u.test(raw)) throw new ConfigError(name + " must be a non-negative integer.");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(name + " must be between " + min + " and " + max + ".");
  }
  return value;
}

function officialHost(url: string, name: string, allowNonOfficial: boolean): void {
  const host = new URL(url).hostname;
  if (allowNonOfficial) return;
  if (!OFFICIAL_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith("." + suffix))) {
    throw new ConfigError(name + " host " + host + " is not an official Binance/Bybit host.");
  }
}

/**
 * Parse and validate the worker environment. Defaults are safe: the mode
 * defaults to "safe" (no exchange connections, no writes). Ingestion must be
 * enabled explicitly and additionally requires individually active mappings.
 */
export function loadConfig(env: Env = process.env): WorkerConfig {
  const modeRaw = env.VIE_MODE ?? "safe";
  if (modeRaw !== "safe" && modeRaw !== "ingest" && modeRaw !== "research") throw new ConfigError("VIE_MODE must be 'safe', 'ingest' or 'research'.");
  const logLevel = (env.VIE_LOG_LEVEL ?? "info") as LogLevel;
  if (!["debug", "info", "warn", "error"].includes(logLevel)) throw new ConfigError("VIE_LOG_LEVEL must be debug|info|warn|error.");

  let database: WorkerConfig["database"] = null;
  const url = env.DATABASE_URL;
  if (url !== undefined && url !== "") {
    if (!/^postgres(?:ql)?:\/\//u.test(url)) throw new ConfigError("DATABASE_URL must be a postgres:// URL.");
    const sslMode = env.VIE_DATABASE_SSL_MODE;
    if (sslMode !== "disable" && sslMode !== "require" && sslMode !== "verify-full") {
      throw new ConfigError("VIE_DATABASE_SSL_MODE must be set explicitly to disable, require or verify-full when DATABASE_URL is set.");
    }
    const certPath = env.VIE_DATABASE_SSL_ROOT_CERT_PATH;
    database = {
      url,
      sslMode,
      sslRootCertificate: certPath === undefined || certPath === "" ? undefined : readFileSync(certPath, "utf8"),
      maxConnections: integer(env, "VIE_DB_MAX_CONNECTIONS", 5, 1, 50)
    };
  }
  if ((modeRaw === "ingest" || modeRaw === "research") && database === null) throw new ConfigError("VIE_MODE=" + modeRaw + " requires DATABASE_URL.");

  let health: WorkerConfig["health"] = null;
  if (env.VIE_HEALTH_PORT !== undefined && env.VIE_HEALTH_PORT !== "") {
    health = { host: env.VIE_HEALTH_HOST ?? "127.0.0.1", port: integer(env, "VIE_HEALTH_PORT", 0, 1, 65535) };
  }

  const allowNonOfficial = env.VIE_ALLOW_NON_OFFICIAL_ENDPOINTS === "true";
  if (allowNonOfficial && modeRaw === "ingest" && env.VIE_ENVIRONMENT === "production") {
    throw new ConfigError("Non-official endpoints are not allowed in production ingestion.");
  }
  const rest: RestEndpoints = {
    binanceSpot: validatePublicHttpsBaseUrl(env.VIE_BINANCE_SPOT_REST_URL ?? "https://api.binance.com"),
    binanceUsdM: validatePublicHttpsBaseUrl(env.VIE_BINANCE_USDM_REST_URL ?? "https://fapi.binance.com"),
    bybit: validatePublicHttpsBaseUrl(env.VIE_BYBIT_REST_URL ?? "https://api.bybit.com")
  };
  const streams: StreamEndpointConfig = {
    binanceSpotWsBaseUrl: validateWssUrl(env.VIE_BINANCE_SPOT_WS_URL ?? DEFAULT_STREAM_ENDPOINTS.binanceSpotWsBaseUrl),
    binanceUsdMWsBaseUrl: validateWssUrl(env.VIE_BINANCE_USDM_WS_URL ?? DEFAULT_STREAM_ENDPOINTS.binanceUsdMWsBaseUrl),
    bybitSpotWsUrl: validateWssUrl(env.VIE_BYBIT_SPOT_WS_URL ?? DEFAULT_STREAM_ENDPOINTS.bybitSpotWsUrl),
    bybitLinearWsUrl: validateWssUrl(env.VIE_BYBIT_LINEAR_WS_URL ?? DEFAULT_STREAM_ENDPOINTS.bybitLinearWsUrl)
  };
  for (const [name, value] of Object.entries({ ...rest, ...streams })) officialHost(value, name, allowNonOfficial);

  return {
    mode: modeRaw,
    logLevel,
    database,
    health,
    healthLogIntervalMs: integer(env, "VIE_HEALTH_LOG_INTERVAL_MS", 60_000, 1_000, 3_600_000),
    feedStaleAfterMs: integer(env, "VIE_FEED_STALE_AFTER_MS", 60_000, 5_000, 3_600_000),
    metadataRefreshIntervalMs: integer(env, "VIE_METADATA_REFRESH_INTERVAL_MS", 15 * 60_000, 60_000, 24 * 3_600_000),
    metadataCacheTtlMs: integer(env, "VIE_METADATA_CACHE_TTL_MS", 5 * 60_000, 0, 3_600_000),
    metadataMaxAgeForActivationMs: integer(env, "VIE_METADATA_MAX_AGE_FOR_ACTIVATION_MS", 24 * 3_600_000, 60_000, 7 * 24 * 3_600_000),
    finalizeGraceMs: integer(env, "VIE_FINALIZE_GRACE_MS", 15_000, 1_000, 600_000),
    recoveryWaitMs: integer(env, "VIE_RECOVERY_WAIT_MS", 120_000, 5_000, 1_800_000),
    maxRecoveryAgeMs: integer(env, "VIE_MAX_RECOVERY_AGE_MS", 30 * 60_000, 60_000, 47 * 3_600_000),
    persistenceQueueCapacity: integer(env, "VIE_PERSISTENCE_QUEUE_CAPACITY", 5_000, 100, 100_000),
    databaseOutageFatalAfterMs: integer(env, "VIE_DB_OUTAGE_FATAL_AFTER_MS", 10 * 60_000, 10_000, 24 * 3_600_000),
    rest,
    streams,
    operator: env.VIE_OPERATOR ?? "owner",
    research: loadResearchConfig(env)
  };
}

/** Configuration summary safe for logs (no URL credentials). */
export function describeConfig(config: WorkerConfig): Record<string, unknown> {
  return {
    mode: config.mode,
    logLevel: config.logLevel,
    database: config.database === null ? "not_configured" : { sslMode: config.database.sslMode, maxConnections: config.database.maxConnections },
    health: config.health,
    metadataRefreshIntervalMs: config.metadataRefreshIntervalMs,
    finalizeGraceMs: config.finalizeGraceMs,
    recoveryWaitMs: config.recoveryWaitMs,
    maxRecoveryAgeMs: config.maxRecoveryAgeMs,
    persistenceQueueCapacity: config.persistenceQueueCapacity,
    rest: config.rest,
    streams: config.streams,
    research: {
      candlePollIntervalMs: config.research.candlePollIntervalMs,
      forwardStart: config.research.forwardStartMs === null ? null : new Date(config.research.forwardStartMs).toISOString(),
      costs: config.research.costs,
      fillLatencyMs: config.research.fillLatencyMs
    }
  };
}
