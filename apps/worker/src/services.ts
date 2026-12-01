import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  PublicInstrumentMetadataClient,
  PublicJsonHttpClient,
  PublicTradeHistoryClient
} from "@vie-mavi/exchange-adapters";
import {
  InstrumentMetadataService,
  RequestWeightGovernor,
  systemClock,
  type Logger,
  type MetadataFetcher
} from "@vie-mavi/ingestion";
import { Database, redactConnectionSecrets, RegistryRepository, type MappingRecord } from "@vie-mavi/persistence";
import type { WorkerConfig } from "./config.js";

/** Binance documents REQUEST_WEIGHT 6000/min (Spot) and 2400/min (USDⓈ-M) in exchangeInfo.rateLimits. */
const BINANCE_WEIGHT_LIMITS = (config: WorkerConfig): ReadonlyMap<string, number> => new Map([
  [config.rest.binanceSpot, 6000],
  [config.rest.binanceUsdM, 2400]
]);

export function migrationsDirectory(): string {
  const env = process.env.VIE_MIGRATIONS_DIR;
  if (env !== undefined && env !== "") return env;
  // dist/<file>.js -> repository or image root /db/migrations
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../db/migrations");
}

export function createDatabase(config: WorkerConfig, logger: Logger): Database {
  if (config.database === null) throw new Error("DATABASE_URL is not configured.");
  return new Database({
    connectionString: config.database.url,
    sslMode: config.database.sslMode,
    ...(config.database.sslRootCertificate === undefined ? {} : { sslRootCertificate: config.database.sslRootCertificate }),
    maxConnections: config.database.maxConnections,
    onPoolError: error => logger.log("error", "database_pool_error", { error: redactConnectionSecrets(error.message) })
  });
}

export interface PublicDataClients {
  readonly http: PublicJsonHttpClient;
  readonly metadataClient: PublicInstrumentMetadataClient;
  readonly history: PublicTradeHistoryClient;
  readonly metadata: InstrumentMetadataService;
  readonly governor: RequestWeightGovernor;
}

export function createPublicDataClients(config: WorkerConfig, logger: Logger): PublicDataClients {
  const governor = new RequestWeightGovernor(BINANCE_WEIGHT_LIMITS(config));
  const http = new PublicJsonHttpClient({
    onResponse: info => {
      governor.observe(info.origin, info.headers, info.receivedAtMs);
      if (info.status === 429 || info.status === 418 || info.status === 403) {
        logger.log("warn", "public_rest_rate_limit_or_block", { origin: info.origin, path: info.path, status: info.status });
      }
    }
  });
  const options = { httpClient: http, binanceSpotBaseUrl: config.rest.binanceSpot, binanceUsdMBaseUrl: config.rest.binanceUsdM, bybitBaseUrl: config.rest.bybit };
  const metadataClient = new PublicInstrumentMetadataClient(options);
  const history = new PublicTradeHistoryClient(options);

  const paced = async <T>(origin: string, task: () => Promise<T>): Promise<T> => {
    const delay = governor.delayMs(origin, Date.now());
    if (delay > 0) {
      logger.log("warn", "public_rest_weight_pause", { origin, delayMs: delay });
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    return task();
  };
  const fetcher: MetadataFetcher = {
    getBinanceSpotSymbols: symbols => paced(config.rest.binanceSpot, () => metadataClient.getBinanceSpotSymbols(symbols)),
    getBinanceUsdMCatalogue: () => paced(config.rest.binanceUsdM, () => metadataClient.getBinanceUsdMCatalogue()),
    getBybitSpotCandidate: symbol => metadataClient.getBybitSpotCandidate(symbol),
    getBybitLinearPerpetualCandidate: symbol => metadataClient.getBybitLinearPerpetualCandidate(symbol)
  };
  const metadata = new InstrumentMetadataService({
    fetcher,
    clock: systemClock,
    cacheTtlMs: config.metadataCacheTtlMs,
    maxConcurrentRequests: 2,
    logger
  });
  return { http, metadataClient, history, metadata, governor };
}

export function metadataEndpoint(config: WorkerConfig, record: Pick<MappingRecord, "venue" | "productType">): string {
  if (record.venue === "binance") {
    return record.productType === "spot" ? config.rest.binanceSpot + "/api/v3/exchangeInfo" : config.rest.binanceUsdM + "/fapi/v1/exchangeInfo";
  }
  return config.rest.bybit + "/v5/market/instruments-info?category=" + (record.productType === "spot" ? "spot" : "linear");
}

/** Refresh metadata for the given mappings and persist the outcome. */
export async function refreshMappingMetadata(
  config: WorkerConfig,
  registry: RegistryRepository,
  metadata: InstrumentMetadataService,
  records: readonly MappingRecord[],
  logger: Logger
): Promise<ReadonlyMap<string, { status: string; suspended: boolean }>> {
  const results = await metadata.getCandidates(records.map(record => ({
    venue: record.venue,
    productType: record.productType,
    symbol: record.venueInstrumentId
  })));
  const outcome = new Map<string, { status: string; suspended: boolean }>();
  for (const record of records) {
    const result = results.get(record.venue + ":" + record.productType + ":" + record.venueInstrumentId);
    if (result === undefined) continue;
    const applied = await registry.applyMetadataRefresh(record.mappingId, result, metadataEndpoint(config, record));
    const status = result.status === "error"
      ? "error:" + result.errorKind
      : applied.change?.kind === "unchanged" ? "fresh" : (applied.change?.kind ?? "fresh");
    outcome.set(record.mappingId, { status, suspended: applied.suspended });
    logger.log(applied.suspended ? "error" : "info", "metadata_refresh_applied", {
      mappingId: record.mappingId,
      symbol: record.venueInstrumentId,
      status,
      suspended: applied.suspended
    });
  }
  return outcome;
}

import { readFileSync } from "node:fs";
import { PublicCandleClient } from "@vie-mavi/exchange-adapters";
import { defaultS05Config, validateS05Config, type CostModel, type FillModel, type S05Config } from "@vie-mavi/research";

/** Public kline client sharing the weight-governed, ban-aware HTTP client. */
export function createCandleClient(config: WorkerConfig, clients: PublicDataClients): PublicCandleClient {
  const client = new PublicCandleClient({
    httpClient: clients.http,
    binanceSpotBaseUrl: config.rest.binanceSpot,
    binanceUsdMBaseUrl: config.rest.binanceUsdM,
    bybitBaseUrl: config.rest.bybit
  });
  // Respect Binance used-weight headers before each page (Bybit relies on
  // bounded retries, the 403 cooldown, page budgets and the poll interval).
  const fetchPage = client.fetchPage.bind(client);
  client.fetchPage = async (series, startMs, limit) => {
    if (series.venue === "binance") {
      const origin = series.productType === "spot" ? config.rest.binanceSpot : config.rest.binanceUsdM;
      const delay = clients.governor.delayMs(origin, Date.now());
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }
    return fetchPage(series, startMs, limit);
  };
  return client;
}

/** Default S05 configuration, optionally overridden by a JSON file; always validated and hashed. */
export function resolveS05Config(path: string | null, timeframe: "1d" | "4h" = "1d"): S05Config {
  const base = defaultS05Config(timeframe);
  if (path === null) return base;
  const override = JSON.parse(readFileSync(path, "utf8")) as Partial<S05Config>;
  return validateS05Config({ ...base, ...override, strategyId: base.strategyId } as S05Config);
}

export function resolveS05ConfigObject(base: S05Config, override: unknown): S05Config {
  if (typeof override !== "object" || override === null || Array.isArray(override)) throw new Error("Each grid entry must be an object.");
  return validateS05Config({ ...base, ...(override as Partial<S05Config>), strategyId: base.strategyId, timeframe: base.timeframe } as S05Config);
}

export function costModelFrom(costs: WorkerConfig["research"]["costs"]): CostModel | null {
  if (costs === null) return null;
  return {
    version: "operator-bps:" + costs.feeBpsPerSide + "/" + costs.halfSpreadBps + "/" + costs.slippageBpsPerSide,
    source: "assumption",
    label: costs.label,
    feeBpsPerSide: costs.feeBpsPerSide,
    halfSpreadBps: costs.halfSpreadBps,
    slippageBpsPerSide: costs.slippageBpsPerSide
  };
}

export function fillModelFrom(config: WorkerConfig): FillModel {
  return { version: "next-open-v1", latencyMs: config.research.fillLatencyMs };
}
