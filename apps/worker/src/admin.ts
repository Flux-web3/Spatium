import type { ProductType, Venue } from "@vie-mavi/domain";
import { asNonNegativeDecimalString } from "@vie-mavi/domain";
import {
  applyMigrations,
  ensureProductLoginRole,
  ensureEngineLoginRole,
  loadMigrationFiles,
  RegistryRepository,
  validateSchema,
  type Database
} from "@vie-mavi/persistence";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { isCandleTimeframe, type CandleTimeframe } from "@vie-mavi/domain";
import { BinanceVisionArchiveClient, BinanceFundingHistoryClient, BybitFundingHistoryClient, BybitTradeArchiveClient, PublicInstrumentMetadataClient, CryptoDataDownloadApiClient, parseCryptoDataDownloadApiResponse, parseBinanceKlineCsv, parseCryptoDataDownloadCsv, type CandlePage } from "@vie-mavi/exchange-adapters";
import { HealthRegistry } from "@vie-mavi/ingestion";
import { protocolHash, s05ConfigHash } from "@vie-mavi/research";
import { CandleRepository, FundingRepository, QualificationRepository, RightsRepository, ResearchRepository, type CandleSourceKind } from "@vie-mavi/persistence";
import { loadConfig, type WorkerConfig } from "./config.js";
import { ForwardS05Runner, MAX_BYBIT_FUNDING_METADATA_AGE_MS, computeAndStoreBaseline, runPersistedBacktest, runPersistedWalkForward, seriesLabel } from "./research-service.js";
import { JsonLogger } from "./runtime-support.js";
import { QUALIFICATION_USAGE, runQualificationCommand, s05RealDataGate } from "./qualification-cli.js";
import { OPERATIONS_USAGE, runOperationsCommand } from "./operations-cli.js";
import { BASELINE_USAGE, isOfflineBaselineCommand, runBaselineCommand, runOfflineBaselineCommand } from "./baseline-cli.js";
import { S05_RESEARCH_USAGE, isOfflineS05Command, runOfflineS05Command, runS05ResearchCommand } from "./s05-research-cli.js";
import { VIE_USAGE, isOfflineVieCommand, runOfflineVieCommand, runVieCommand } from "./vie-cli.js";
import { RELEASE_READINESS_USAGE, isOfflineReadinessCommand, runDatabaseReadiness, runOfflineReadiness } from "./readiness/cli.js";
import { VIE008_USAGE, isVie008Command, runVie008 } from "./vie008/cli.js";
import { buildPublication, generateReport, runReportSchedulerPass, type PerformanceContext, type PolicySelection } from "./performance-service.js";
import { BenchmarkPolicyRepository, PortfolioRepository, ReportJobRepository, ReportRepository, ViewerAccessRepository, reportKeyOf } from "@vie-mavi/persistence";
import { CANONICAL_BENCHMARK_POLICY_DRAFT, PERIOD_KINDS, parsePeriod, validateBenchmarkPolicy, type BenchmarkPolicy, type PeriodKind } from "@vie-mavi/performance";
import {
  costModelFrom,
  createCandleClient,
  createDatabase,
  createPublicDataClients,
  fillModelFrom,
  metadataEndpoint,
  migrationsDirectory,
  refreshMappingMetadata,
  resolveS05Config,
  resolveS05ConfigObject
} from "./services.js";

const USAGE = `VIE operator CLI (read-only exchange access; writes only to the VIE database)

  migrate                                   Apply pending migrations
  schema-status                             Validate schema version/checksums
  list                                      List instrument mappings
  discover --venue <binance|bybit> --product <spot|linear_perpetual> --symbol <SYM> --mapping-version <ver>
  verify-unit --mapping-id <id> --unit <base_asset|contracts> [--contract-size <dec>]
              --evidence-kind <official_documentation|trade_kline_reconciliation> --evidence-uri <uri>
  record-entitlement --venue <v> --product <p> --terms-version <t> --status <pending|rejected>
              --territory <CC> [--evidence-uri <uri>] [--dataset trades] [--channel public_websocket_and_rest]
              [--purpose private_forward_research] [--expires-at <iso>] [--notes <text>]   (approvals: rights:decide)
  review-rights --mapping-id <id> --entitlement-id <id>
  approve --mapping-id <id>
  refresh-metadata [--mapping-id <id>]
  activate --mapping-id <id>                Enable ingestion for this mapping (restart worker to apply)
  deactivate --mapping-id <id>              Disable ingestion (restart worker to apply)
  suspend --mapping-id <id> --reason <text>
  retire --mapping-id <id>
  gaps --mapping-id <id> [--limit 20]
  aggregates --mapping-id <id> [--limit 10]

  Candles / research (public OHLCV only; collection requires an approved klines entitlement):
  candles:series --venue <v> --product <p> --symbol <SYM> --timeframe <1m|5m|15m|1h|4h|1d> [--source exchange_rest|fixture|local_import] [--provider <provider>] [--purpose historical|forward]
  candles:enable --series-id <id> --entitlement-id <id> [--forward true]
  candles:disable --series-id <id>
  candles:import --series-id <id> --file <archive.csv> [--format binance|cryptodatadownload] [--market spot|um]
  funding:metadata:fetch --symbol BTCUSDT             Fetch Bybit interval metadata (requires separate Y11 approval)
  funding:series --venue <binance|bybit> --symbol BTCUSDT
  funding:entitle --series-id <id> --entitlement-id <id>
  funding:binance:backfill --series-id <id> --from <YYYY-MM-DD> --until <YYYY-MM-DD> [--page-limit 1000] [--max-pages 5000]
  funding:bybit:backfill --series-id <id> --from <YYYY-MM-DD> --until <YYYY-MM-DD> [--page-limit 200] [--max-pages 200]
  funding:status --series-id <id>
  funding:entitle --series-id <id> --entitlement-id <id>
  funding:bybit:backfill --series-id <id> --from <YYYY-MM-DD> --until <YYYY-MM-DD> [--page-limit 200] [--max-pages 200]
  funding:status --series-id <id>
  candles:cdd:backfill --series-id <id> --from <YYYY-MM-DD> --until <YYYY-MM-DD> [--page-limit 2000]
  candles:status [--series-id <id>]
  baseline:compute --series-id <id> --at <iso> [--persist true]
  research:s05 --series-id <id> --from <iso> --to <iso> [--config <json>] [--split 0.6,0.2] [--protocol <frozen.json> [--final-oos true]]
              (--fee-bps <n> --half-spread-bps <n> --slippage-bps <n> [--cost-label <text>] | --no-costs true)
  research:walk-forward --series-id <id> --from <iso> --to <iso> --grid <json-array-of-config-overrides>
              --train-days <n> --test-days <n> [--min-train-trades 5] --fee-bps <n> --half-spread-bps <n> --slippage-bps <n> [--protocol <frozen.json>]
              (real-data series: --protocol is required; windows ending after the protocol's validation end are refused)
  research:report --run-key <key>
  forward:run [--series-id <id>]

VIE-004 performance (SHADOW / SIMULATED; nothing is published or scheduled unless run here)
  policy:draft                              Print the canonical benchmark policy draft (owner values null)
  policy:register --file <policy.json>      Register an immutable policy version (validated; 25x refused)
  policy:list
  reports:generate --kind <daily|iso_week|month|quarter|year> --label <label> [--as-of <iso>] [--reason <text>] [--test-policy-file <json>]
  reports:schedule [--as-of <iso>] [--kinds month,year] [--test-policy-file <json>]   One durable scheduler pass (catch-up included)
  reports:status [--status pending|running|completed|failed]
  reports:history --kind <k> --label <l> [--policy <id@version>]
  portfolio:reconcile --run-key <key>
  publication:build --mode <production|test_demo> [--as-of <iso>] [--test-policy-file <json>]
  viewer:grant --label <text> --days <1-365>      Prints the token ONCE
  viewer:revoke --grant-id <id> --reason <text>
  viewer:list

${QUALIFICATION_USAGE}
${OPERATIONS_USAGE}
${BASELINE_USAGE}
${S05_RESEARCH_USAGE}
${VIE_USAGE}
${RELEASE_READINESS_USAGE}

${VIE008_USAGE}`;

function parseArgs(argv: readonly string[]): { command: string; flags: Map<string, string> } {
  const [command = "help", ...rest] = argv;
  const flags = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const key = rest[index];
    if (key === undefined || !key.startsWith("--")) throw new Error("Unexpected argument: " + String(key));
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error("Missing value for " + key);
    flags.set(key.slice(2), value);
    index += 1;
  }
  return { command, flags };
}

function required(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined || value.trim() === "") throw new Error("--" + name + " is required.");
  return value;
}

function venueOf(value: string): Venue {
  if (value !== "binance" && value !== "bybit") throw new Error("--venue must be binance or bybit.");
  return value;
}

function productOf(value: string): ProductType {
  if (value !== "spot" && value !== "linear_perpetual") throw new Error("--product must be spot or linear_perpetual.");
  return value;
}

function isoMs(value: string, name: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(name + " must be an ISO-8601 timestamp.");
  return ms;
}

function print(value: unknown): void {
  process.stdout.write(JSON.stringify(value, (_key, inner: unknown) => typeof inner === "bigint" ? inner.toString() : inner, 2) + "\n");
}

async function run(config: WorkerConfig, db: Database, command: string, flags: Map<string, string>): Promise<void> {
  const logger = new JsonLogger(config.logLevel, { service: "vie-admin" });
  const registry = new RegistryRepository(db);
  const actor = config.operator;
  const now = Date.now();

  switch (command) {
    case "migrate": {
      print(await applyMigrations(db, await loadMigrationFiles(migrationsDirectory())));
      return;
    }
    case "product:login-role": {
      // Creates or re-keys the SPATIUM product runtime login role (member of vie_product_app) from
      // SPATIUM_PRODUCT_DB_USER and SPATIUM_PRODUCT_DB_PASSWORD(_FILE). Only a SCRAM verifier is sent.
      const role = process.env.SPATIUM_PRODUCT_DB_USER ?? "";
      const file = process.env.SPATIUM_PRODUCT_DB_PASSWORD_FILE;
      const password = (file !== undefined && file !== "" ? readFileSync(file, "utf8") : process.env.SPATIUM_PRODUCT_DB_PASSWORD ?? "").trim();
      if (role === "" || password === "") throw new Error("SPATIUM_PRODUCT_DB_USER and SPATIUM_PRODUCT_DB_PASSWORD(_FILE) are required.");
      print(await ensureProductLoginRole(db, role, password));
      return;
    }
    case "engine:login-role": {
      // Creates or re-keys the forward-shadow engine login role (member of vie_engine) from SPATIUM_ENGINE_DB_USER and
      // SPATIUM_ENGINE_DB_PASSWORD(_FILE). Only a SCRAM verifier is sent. Without a password nothing changes: the
      // engine simply stays off (the web service never starts it without credentials).
      const role = process.env.SPATIUM_ENGINE_DB_USER ?? "";
      const file = process.env.SPATIUM_ENGINE_DB_PASSWORD_FILE;
      const password = (file !== undefined && file !== "" ? readFileSync(file, "utf8") : process.env.SPATIUM_ENGINE_DB_PASSWORD ?? "").trim();
      if (role === "") throw new Error("SPATIUM_ENGINE_DB_USER is required.");
      if (password === "") { print({ role, status: "skipped", reason: "SPATIUM_ENGINE_DB_PASSWORD not set; the forward-shadow engine stays disabled" }); return; }
      print(await ensureEngineLoginRole(db, role, password));
      return;
    }
    case "schema-status": {
      // Backups may run ahead of migrations, but must still reject unknown applied versions,
      // missing checksums and checksum drift. Runtime/startup and migration checks remain strict.
      const result = await validateSchema(db, await loadMigrationFiles(migrationsDirectory()), {
        allowPending: flags.get("allow-pending") === "true"
      });
      print(result);
      if (result.status !== "ok") process.exitCode = 2;
      return;
    }
    case "list": {
      print(await registry.list());
      return;
    }
    case "discover": {
      const venue = venueOf(required(flags, "venue"));
      const productType = productOf(required(flags, "product"));
      const symbol = required(flags, "symbol");
      const clients = createPublicDataClients(config, logger);
      const results = await clients.metadata.getCandidates([{ venue, productType, symbol }]);
      const result = results.get(venue + ":" + productType + ":" + symbol);
      if (result === undefined || result.status === "error") {
        throw new Error("Metadata retrieval failed: " + (result?.status === "error" ? result.errorKind + " " + result.message : "no result"));
      }
      const record = await registry.discover({
        candidate: result.candidate,
        sourceEndpoint: metadataEndpoint(config, { venue, productType }),
        fetchedAtMs: result.fetchedAtMs,
        mappingVersion: required(flags, "mapping-version"),
        actor
      });
      print({ record, candidate: result.candidate, note: "Discovery does not activate ingestion." });
      return;
    }
    case "verify-unit": {
      const unit = required(flags, "unit");
      if (unit !== "base_asset" && unit !== "contracts") throw new Error("--unit must be base_asset or contracts.");
      const kind = required(flags, "evidence-kind");
      if (kind !== "official_documentation" && kind !== "trade_kline_reconciliation") throw new Error("Invalid --evidence-kind.");
      const mappingId = required(flags, "mapping-id");
      const record = await registry.get(mappingId);
      const size = flags.get("contract-size");
      print(await registry.verifyQuantityUnit(mappingId, {
        sourceQuantityUnit: unit,
        contractSizeInBaseAsset: size === undefined ? null : asNonNegativeDecimalString(size),
        evidenceKind: kind,
        evidenceUri: required(flags, "evidence-uri"),
        reviewedAtMs: now,
        mappingVersion: record.mappingVersion
      }, actor));
      return;
    }
    case "record-entitlement": {
      const status = required(flags, "status");
      if (status !== "pending" && status !== "rejected") throw new Error("--status must be pending or rejected; approvals are recorded with rights:decide and full evidence.");
      const expires = flags.get("expires-at");
      print({
        entitlementId: await registry.recordEntitlement({
          provider: flags.get("provider") ?? required(flags, "venue"),
          venue: venueOf(required(flags, "venue")),
          productType: productOf(required(flags, "product")),
          dataset: flags.get("dataset") ?? "trades",
          accessChannel: flags.get("channel") ?? "public_websocket_and_rest",
          purpose: flags.get("purpose") ?? "private_forward_research",
          territoryCode: required(flags, "territory"),
          termsVersion: required(flags, "terms-version"),
          rightsStatus: status,
          evidenceUri: flags.get("evidence-uri") ?? null,
          reviewedAtMs: status === "pending" ? null : now,
          expiresAtMs: expires === undefined ? null : isoMs(expires, "--expires-at"),
          reviewNotes: flags.get("notes") ?? null,
          actor
        })
      });
      return;
    }
    case "review-rights":
      print(await registry.reviewRights(required(flags, "mapping-id"), required(flags, "entitlement-id"), actor, now));
      return;
    case "approve":
      print(await registry.approve(required(flags, "mapping-id"), actor, now));
      return;
    case "refresh-metadata": {
      const clients = createPublicDataClients(config, logger);
      const mappingId = flags.get("mapping-id");
      const records = (await registry.list()).filter(record =>
        (mappingId === undefined || record.mappingId === mappingId) &&
        record.lifecycleState !== "retired" && record.lifecycleState !== "suspended");
      print(Object.fromEntries(await refreshMappingMetadata(config, registry, clients.metadata, records, logger)));
      return;
    }
    case "activate":
      print(await registry.activate(required(flags, "mapping-id"), actor, now, config.metadataMaxAgeForActivationMs));
      return;
    case "deactivate":
      print(await registry.deactivate(required(flags, "mapping-id"), actor));
      return;
    case "suspend":
      print(await registry.suspend(required(flags, "mapping-id"), required(flags, "reason"), actor));
      return;
    case "retire":
      print(await registry.retire(required(flags, "mapping-id"), actor));
      return;
    case "gaps": {
      const result = await db.query(
        `SELECT gap_start, gap_end, cause, recovery_status, detail, recorded_at FROM vie.ingestion_gaps
         WHERE mapping_id = $1 ORDER BY gap_start DESC LIMIT $2`,
        [required(flags, "mapping-id"), Number(flags.get("limit") ?? "20")]
      );
      print(result.rows);
      return;
    }
    case "aggregates": {
      const result = await db.query(
        `SELECT window_start, coverage_state, quality_status, trade_count, quote_turnover::text, base_quantity::text,
                open_price::text, close_price::text, rpi_classification_status, quality_reasons
         FROM vie.market_aggregates_1m WHERE mapping_id = $1 ORDER BY window_start DESC LIMIT $2`,
        [required(flags, "mapping-id"), Number(flags.get("limit") ?? "10")]
      );
      print(result.rows);
      return;
    }
    case "candles:series": {
      const timeframe = required(flags, "timeframe");
      if (!isCandleTimeframe(timeframe)) throw new Error("--timeframe must be one of 1m, 5m, 15m, 1h, 4h, 1d.");
      const source = (flags.get("source") ?? "exchange_rest") as CandleSourceKind;
      if (!["exchange_rest", "fixture", "local_import"].includes(source)) throw new Error("Invalid --source.");
      const venue = venueOf(required(flags, "venue"));
      const key = { venue, productType: productOf(required(flags, "product")), symbol: required(flags, "symbol"), timeframe: timeframe as CandleTimeframe };
      const provider = flags.get("provider") ?? (source === "exchange_rest" ? venue : source);
      if (flags.has("provider") && source !== "local_import") throw new Error("--provider is only supported for local_import series.");
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(provider)) throw new Error("--provider must be a lowercase identifier.");
      if (provider === "cryptodatadownload" && (source !== "local_import" || venue !== "binance" || !["spot", "linear_perpetual"].includes(key.productType))) {
        throw new Error("CryptoDataDownload import series must be Binance Spot or USDⓈ-M linear_perpetual local_import.");
      }
      const endpoint = source === "exchange_rest"
        ? createCandleClient(config, createPublicDataClients(config, logger)).endpointFor(key)
        : provider === "cryptodatadownload"
          ? "https://api.cryptodatadownload.com/v1/data/ohlc/binance/" + (key.productType === "spot" ? "spot/" : "futures/um/")
          : null;
      const purposeFlag = flags.get("purpose") ?? "historical";
      if (purposeFlag !== "historical" && purposeFlag !== "forward") throw new Error("--purpose must be historical or forward.");
      if (purposeFlag === "forward" && source !== "exchange_rest") throw new Error("Only exchange_rest series can be forward series (archives are historical only).");
      print(await new CandleRepository(db).ensureSeries(key, source, provider, endpoint,
        purposeFlag === "forward" ? "private_forward_research" : "private_historical_research"));
      return;
    }
    case "candles:enable":
      print(await new CandleRepository(db).setCollection(required(flags, "series-id"), true, required(flags, "entitlement-id"), flags.get("forward") === "true"));
      return;
    case "candles:disable":
      print(await new CandleRepository(db).setCollection(required(flags, "series-id"), false, null, false));
      return;
    case "candles:import": {
      const repo = new CandleRepository(db);
      const series = await repo.getSeries(required(flags, "series-id"));
      if (series.sourceKind === "exchange_rest") throw new Error("Imports go to a local_import or fixture series, never into an exchange series.");
      const file = required(flags, "file");
      const bytes = readFileSync(file);
      const checksum = createHash("sha256").update(bytes).digest("hex");
      const format = flags.get("format") ?? (series.provider === "cryptodatadownload" ? "cryptodatadownload" : "binance");
      let page: CandlePage;
      let sourceRef: string;
      let market: string | null = null;
      if (format === "cryptodatadownload") {
        if (series.sourceKind !== "local_import" || series.provider !== "cryptodatadownload") {
          throw new Error("CryptoDataDownload imports require a local_import series created with --provider cryptodatadownload.");
        }
        if (series.key.venue !== "binance") throw new Error("CryptoDataDownload importer currently supports Binance Spot and UM only.");
        market = required(flags, "market");
        const expectedMarket = series.key.productType === "spot" ? "spot" : "um";
        if (market !== expectedMarket) throw new Error("--market " + market + " does not match series product " + series.key.productType + " (expected " + expectedMarket + ").");
        page = parseCryptoDataDownloadCsv(bytes.toString("utf8"), series.key, now,
          "cryptodatadownload:" + market + ":" + basename(file) + ":" + checksum);
        sourceRef = "cryptodatadownload:binance:" + market + ":" + basename(file) + ":sha256=" + checksum;
      } else if (format === "binance") {
        if (series.provider === "cryptodatadownload") throw new Error("CryptoDataDownload provider series must use --format cryptodatadownload.");
        if (series.key.venue !== "binance") throw new Error("Binance kline CSV importer requires a Binance series.");
        page = parseBinanceKlineCsv(bytes.toString("utf8"), series.key, now, "file:" + basename(file) + ":" + checksum);
        sourceRef = "binance-kline-archive:" + basename(file) + ":sha256=" + checksum;
      } else {
        throw new Error("--format must be binance or cryptodatadownload.");
      }
      const result = await repo.insertCandles(series, page.closed, sourceRef, now);
      print({
        provider: series.provider, format, market, sourceChecksum: checksum,
        parsed: page.closed.length, invalid: page.invalid.length, openSkipped: page.openCandlesSkipped,
        ...result, rejected: result.rejected.length,
        note: series.sourceKind === "local_import"
          ? "Historical-only import. PostgreSQL verifies an approved archive_download entitlement for this provider, venue, product and purpose; this command never grants data rights."
          : "Fixture import only; synthetic data remains non-publishable."
      });
      return;
    }

    case "candles:vision:backfill": {
      const repo = new CandleRepository(db);
      const series = await repo.getSeries(required(flags, "series-id"));
      if (series.sourceKind !== "local_import" || series.provider !== "binance-vision") throw new Error("Binance Vision backfill requires a binance-vision local_import series.");
      if (series.purpose !== "private_historical_research" || series.key.venue !== "binance") throw new Error("Binance Vision archives are restricted to Binance private historical research.");
      const fromDate = required(flags, "from"), untilDate = required(flags, "until");
      const validDate = (value: string): boolean => {
        if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
        const parsed = Date.parse(value + "T00:00:00.000Z");
        return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
      };
      if (!validDate(fromDate) || !validDate(untilDate) || fromDate > untilDate) throw new Error("--from and --until must be valid UTC dates (YYYY-MM-DD) with from <= until.");
      const maxMonths = Number(flags.get("max-months") ?? "120");
      if (!Number.isSafeInteger(maxMonths) || maxMonths < 1 || maxMonths > 120) throw new Error("--max-months must be an integer from 1 to 120.");
      const refusal = await new RightsRepository(db).refusal(series.entitlementId, {
        venue: "binance", productType: series.key.productType, dataset: "klines", channel: "archive_download", purpose: "private_historical_research"
      }, now);
      if (refusal !== null) throw new Error("Binance Vision archive backfill refused before provider contact: " + refusal + ".");
      const client = new BinanceVisionArchiveClient();
      const from = new Date(fromDate + "T00:00:00.000Z"), until = new Date(untilDate + "T00:00:00.000Z");
      const reports: { month: string; archiveSha256: string; csvSha256: string; returned: number; inserted: number; duplicates: number; conflicts: number; rejected: number; invalid: number }[] = [];
      let totalInserted = 0, totalDuplicates = 0, totalConflicts = 0, totalRejected = 0, totalInvalid = 0;
      let cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
      const monthCount = (until.getUTCFullYear() - from.getUTCFullYear()) * 12 + until.getUTCMonth() - from.getUTCMonth() + 1;
      if (monthCount > maxMonths) throw new Error("Requested range spans " + monthCount + " months; increase --max-months up to 120.");
      for (let index = 0; index < monthCount; index += 1) {
        const year = cursor.getUTCFullYear(), month = cursor.getUTCMonth() + 1;
        const archive = await client.fetchMonthlyKlines(series.key, year, month);
        const monthLabel = year + "-" + String(month).padStart(2, "0");
        const sourceRef = "binance-vision:" + series.key.productType + ":" + series.key.symbol + ":" + series.key.timeframe + ":" + monthLabel +
          ":archive-sha256=" + archive.archiveSha256 + ":checksum-sha256=" + archive.checksumSha256;
        const page = parseBinanceKlineCsv(archive.csv, series.key, now, sourceRef);
        const inRange = page.closed.filter(candle => {
          const day = new Date(candle.openTimeMs).toISOString().slice(0, 10);
          return day >= fromDate && day <= untilDate;
        });
        if (page.closed.length === 0) throw new Error("Binance Vision archive contained no valid candles for " + monthLabel + ".");
        const result = await repo.insertCandles(series, inRange, sourceRef, now);
        totalInserted += result.inserted; totalDuplicates += result.identicalDuplicates; totalConflicts += result.conflicts;
        totalRejected += result.rejected.length; totalInvalid += page.invalid.length;
        reports.push({ month: monthLabel, archiveSha256: archive.archiveSha256, csvSha256: createHash("sha256").update(archive.csv).digest("hex"),
          returned: inRange.length, inserted: result.inserted, duplicates: result.identicalDuplicates, conflicts: result.conflicts,
          rejected: result.rejected.length, invalid: page.invalid.length });
        cursor = new Date(Date.UTC(year, month, 1));
      }
      print({ provider: series.provider, venue: series.key.venue, productType: series.key.productType, symbol: series.key.symbol,
        timeframe: series.key.timeframe, requestedFrom: fromDate, requestedUntil: untilDate, months: reports.length,
        inserted: totalInserted, duplicates: totalDuplicates, conflicts: totalConflicts, rejected: totalRejected, invalid: totalInvalid,
        archives: reports, note: "Monthly ZIPs and official SHA-256 CHECKSUM files were verified before parsing. PostgreSQL re-checks archive_download entitlement on every write; historical-only import." });
      return;
    }
    case "candles:bybit-trades:backfill": {
      const candleRepo = new CandleRepository(db);
      const series = await candleRepo.getSeries(required(flags, "series-id"));
      if (series.sourceKind !== "local_import" || series.provider !== "bybit-public-trades" ||
          series.key.venue !== "bybit" || series.purpose !== "private_historical_research") {
        throw new Error("Bybit trade archive backfill requires a bybit-public-trades Bybit historical local_import series.");
      }
      const fromDate = required(flags, "from"), untilDate = required(flags, "until");
      const validDate = (value: string): boolean => {
        if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
        const parsed = Date.parse(value + "T00:00:00.000Z");
        return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
      };
      if (!validDate(fromDate) || !validDate(untilDate) || fromDate > untilDate) throw new Error("--from and --until must be valid UTC dates (YYYY-MM-DD) with from <= until.");
      if (untilDate >= new Date(now).toISOString().slice(0, 10)) throw new Error("--until must be a completed UTC date; the current UTC day is still in progress.");
      const maxDays = Number(flags.get("max-days") ?? "366");
      if (!Number.isSafeInteger(maxDays) || maxDays < 1 || maxDays > 366) throw new Error("--max-days must be 1..366.");
      const start = Date.parse(fromDate + "T00:00:00.000Z");
      const end = Date.parse(untilDate + "T00:00:00.000Z");
      const days = Math.floor((end - start) / 86_400_000) + 1;
      if (days > maxDays) throw new Error("Requested interval spans " + days + " days; max-days is capped at 366.");
      const refusal = await new RightsRepository(db).refusal(series.entitlementId, {
        venue: "bybit", productType: series.key.productType, dataset: "trades",
        channel: "archive_download", purpose: "private_historical_research"
      }, now);
      if (refusal !== null) throw new Error("Bybit trade archive backfill refused before provider contact: " + refusal + ".");
      const client = new BybitTradeArchiveClient();
      const reports: {
        date: string; archiveSha256: string; trades: number; validTrades: number; adjacentDuplicateRows: number; invalidRows: number;
        inserted: number; duplicates: number; conflicts: number; rejected: number;
        ambiguousCandles: number; openCandlesSkipped: number;
      }[] = [];
      let inserted = 0, duplicates = 0, conflicts = 0, rejected = 0, invalidRows = 0;
      let validTrades = 0, totalTrades = 0, adjacentDuplicateRows = 0, ambiguousCandles = 0, openCandlesSkipped = 0;
      for (let day = 0; day < days; day += 1) {
        const date = new Date(start + day * 86_400_000).toISOString().slice(0, 10);
        const archive = await client.fetchDay(series.key, date, now);
        if (archive.candles.length === 0) {
          throw new Error("Bybit trade archive " + date + " produced no eligible closed candles; prior days remain imported and this range is incomplete.");
        }
        const result = await candleRepo.insertCandles(series, archive.candles, archive.url + ":sha256=" + archive.archiveSha256, now);
        inserted += result.inserted; duplicates += result.identicalDuplicates; conflicts += result.conflicts;
        rejected += result.rejected.length; invalidRows += archive.invalidRows;
        validTrades += archive.validTrades; totalTrades += archive.totalRows; adjacentDuplicateRows += archive.adjacentDuplicateRows;
        ambiguousCandles += archive.boundaryTimestampAmbiguities; openCandlesSkipped += archive.openCandlesSkipped;
        reports.push({
          date, archiveSha256: archive.archiveSha256, trades: archive.totalRows, validTrades: archive.validTrades,
          adjacentDuplicateRows: archive.adjacentDuplicateRows, invalidRows: archive.invalidRows, inserted: result.inserted, duplicates: result.identicalDuplicates,
          conflicts: result.conflicts, rejected: result.rejected.length,
          ambiguousCandles: archive.boundaryTimestampAmbiguities, openCandlesSkipped: archive.openCandlesSkipped
        });
        if (archive.invalidRows > 0 || archive.boundaryTimestampAmbiguities > 0 || archive.openCandlesSkipped > 0 || result.conflicts > 0 || result.rejected.length > 0) {
          throw new Error("Bybit trade archive " + date + " had invalid rows or timestamp-ambiguous candles; partial inserts are retained, but this range is not complete. See day report: " + JSON.stringify(reports.at(-1)));
        }
      }
      print({
        provider: series.provider, venue: series.key.venue, productType: series.key.productType, symbol: series.key.symbol,
        timeframe: series.key.timeframe, requestedFrom: fromDate, requestedUntil: untilDate, requestedDays: days,
        totalTrades, validTrades, adjacentDuplicateRows, invalidRows, inserted, duplicates, conflicts, rejected, ambiguousCandles, openCandlesSkipped,
        status: "downloaded_and_imported_all_requested_daily_archives",
        caveat: "Trade-derived candles are independent reconstructions, not exchange-native klines. They are stored in a separate provider-scoped series and must be reconciled before S05 use.",
        days: reports
      });
      return;
    }
    case "funding:series": {
      const venue = venueOf(required(flags, "venue"));
      const symbol = required(flags, "symbol");
      if (venue !== "bybit" && venue !== "binance") throw new Error("Funding history is implemented only for Bybit linear and Binance USDⓈ-M perpetuals.");
      const provider = venue;
      const endpoint = venue === "bybit"
        ? "https://api.bybit.com/v5/market/funding/history"
        : "https://fapi.binance.com/fapi/v1/fundingRate";
      print(await new FundingRepository(db).ensureSeries({ venue, symbol, provider, sourceEndpoint: endpoint }));
      return;
    }
    case "funding:metadata:fetch": {
      const symbol = required(flags, "symbol");
      const metadataEntitlement = await new RightsRepository(db).latestScopedEntitlement({
        provider: "bybit", venue: "bybit", productType: "linear_perpetual", dataset: "instrument_metadata",
        channel: "public_rest", purpose: "private_historical_research"
      }, now);
      if (metadataEntitlement === null) throw new Error("Bybit instrument metadata fetch refused before provider contact: instrument_metadata_entitlement_missing.");
      if (metadataEntitlement.refusal !== null) throw new Error("Bybit instrument metadata fetch refused before provider contact: " + metadataEntitlement.refusal + ".");
      const snapshot = await new PublicInstrumentMetadataClient().getBybitLinearPerpetualSnapshot(symbol);
      if (snapshot.candidate.venue !== "bybit" || snapshot.candidate.productType !== "linear_perpetual" ||
          snapshot.candidate.venueInstrumentId !== symbol || snapshot.candidate.fundingIntervalMinutes === null ||
          snapshot.candidate.fundingIntervalMinutes === undefined || snapshot.candidate.launchTimeMs === null ||
          snapshot.candidate.launchTimeMs === undefined) {
        throw new Error("Bybit returned incomplete or mismatched linear instrument metadata.");
      }
      const persisted = await new FundingRepository(db).persistBybitMetadataSnapshot({
        symbol,
        fundingIntervalMinutes: snapshot.candidate.fundingIntervalMinutes,
        launchTimeMs: snapshot.candidate.launchTimeMs,
        sourceEndpoint: snapshot.sourceEndpoint,
        payloadSha256: snapshot.payloadSha256,
        entitlementId: metadataEntitlement.entitlementId,
        fetchedAtMs: Date.now()
      });
      print({ status: "metadata_snapshot_persisted", metadataEntitlementId: metadataEntitlement.entitlementId, snapshot: persisted,
        caveat: "The current funding interval does not establish that the interval remained unchanged through all historical dates. Historical replay still verifies all observed funding timestamps and fails closed on gaps or interval mismatch." });
      return;
    }
    case "funding:entitle":
      print(await new FundingRepository(db).attachEntitlement(required(flags, "series-id"), required(flags, "entitlement-id")));
      return;
    case "funding:binance:backfill": {
      const fundingRepo = new FundingRepository(db);
      const series = await fundingRepo.getSeries(required(flags, "series-id"));
      if (series.venue !== "binance" || series.provider !== "binance" || series.productType !== "linear_perpetual" ||
          series.sourceEndpoint !== "https://fapi.binance.com/fapi/v1/fundingRate") {
        throw new Error("Binance funding backfill supports Binance USDⓈ-M linear perpetual series only.");
      }
      const fromDate = required(flags, "from"), untilDate = required(flags, "until");
      const validDate = (value: string): boolean => {
        if (!/^\\d{4}-\\d{2}-\\d{2}$/u.test(value)) return false;
        const parsed = Date.parse(value + "T00:00:00.000Z");
        return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
      };
      if (!validDate(fromDate) || !validDate(untilDate) || fromDate > untilDate) throw new Error("--from and --until must be valid UTC dates (YYYY-MM-DD) with from <= until.");
      if (untilDate >= new Date(now).toISOString().slice(0, 10)) throw new Error("--until must be a completed UTC date; the current UTC day is still in progress.");
      const pageLimit = Number(flags.get("page-limit") ?? "1000");
      const maxPages = Number(flags.get("max-pages") ?? "5000");
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 1_000) throw new Error("--page-limit must be 1..1000.");
      if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 5_000) throw new Error("--max-pages must be 1..5000.");
      const fromMs = Date.parse(fromDate + "T00:00:00.000Z");
      const untilMs = Date.parse(untilDate + "T23:59:59.999Z");
      const paddingMs = 7 * 86_400_000;
      const paddedFromMs = Math.max(0, fromMs - paddingMs);
      const paddedUntilMs = Math.min(untilMs + paddingMs, now);
      const rights = new RightsRepository(db);
      const fundingEntitlement = await rights.latestScopedEntitlement({
        provider: "binance", venue: "binance", productType: "linear_perpetual", dataset: "funding_history",
        channel: "public_rest", purpose: "private_historical_research"
      }, now);
      if (fundingEntitlement === null) throw new Error("Binance funding backfill refused before provider contact: funding_history_entitlement_missing.");
      if (fundingEntitlement.refusal !== null) throw new Error("Binance funding backfill refused before provider contact: " + fundingEntitlement.refusal + ".");
      if (fundingEntitlement.entitlementId !== series.entitlementId) {
        throw new Error("Binance funding backfill refused before provider contact: funding_history_entitlement_is_not_latest_scoped_record.");
      }

      const client = new BinanceFundingHistoryClient();
      let cursorStart = paddedFromMs;
      let inserted = 0, duplicates = 0, conflicts = 0, pageCount = 0;
      let rangeEarliestMs: number | null = null, rangeLatestMs: number | null = null;
      let reachedWindowEnd = false;
      const pages: { startTimeMs: number; endTimeMs: number; pageSha256: string; records: number; earliestMs: number | null; latestMs: number | null; inserted: number; duplicates: number; conflicts: number }[] = [];

      for (let pageNo = 0; pageNo < maxPages; pageNo += 1) {
        const pageNow = Date.now();
        const currentEntitlement = await rights.latestScopedEntitlement({
          provider: "binance", venue: "binance", productType: "linear_perpetual", dataset: "funding_history",
          channel: "public_rest", purpose: "private_historical_research"
        }, pageNow);
        if (currentEntitlement === null || currentEntitlement.refusal !== null ||
            currentEntitlement.entitlementId !== fundingEntitlement.entitlementId) {
          throw new Error("Binance funding backfill stopped before page " + (pageNo + 1) + ": funding_history entitlement changed or is no longer permitted.");
        }

        const page = await client.fetchPage(series.symbol, cursorStart, paddedUntilMs, pageLimit);
        const afterFetchNow = Date.now();
        const afterFetchEntitlement = await rights.latestScopedEntitlement({
          provider: "binance", venue: "binance", productType: "linear_perpetual", dataset: "funding_history",
          channel: "public_rest", purpose: "private_historical_research"
        }, afterFetchNow);
        if (afterFetchEntitlement === null || afterFetchEntitlement.refusal !== null ||
            afterFetchEntitlement.entitlementId !== fundingEntitlement.entitlementId) {
          throw new Error("Binance funding backfill refused after provider response: the exact-scope entitlement changed during the request; this page was not persisted.");
        }

        pageCount += 1;
        if (page.rates.length === 0) {
          reachedWindowEnd = true;
          break;
        }
        const sourceRef = "binance-funding-history:" + series.symbol + ":startTime=" + cursorStart +
          ":endTime=" + paddedUntilMs + ":sha256=" + page.pageHash;
        const result = await fundingRepo.insertRates(series, page.rates, sourceRef, page.pageHash);
        inserted += result.inserted; duplicates += result.identicalDuplicates; conflicts += result.conflicts;
        for (const rate of page.rates) {
          if (rangeEarliestMs === null || rate.fundingTimeMs < rangeEarliestMs) rangeEarliestMs = rate.fundingTimeMs;
          if (rangeLatestMs === null || rate.fundingTimeMs > rangeLatestMs) rangeLatestMs = rate.fundingTimeMs;
        }
        pages.push({
          startTimeMs: cursorStart, endTimeMs: paddedUntilMs, pageSha256: page.pageHash, records: page.rates.length,
          earliestMs: page.rates[0]!.fundingTimeMs, latestMs: page.rates.at(-1)!.fundingTimeMs,
          inserted: result.inserted, duplicates: result.identicalDuplicates, conflicts: result.conflicts
        });
        if (result.conflicts > 0) throw new Error("Binance funding history contains conflicting re-delivered rates; conflict evidence was retained and the backfill is incomplete.");
        const last = page.rates.at(-1)!.fundingTimeMs;
        if (last >= paddedUntilMs || page.rates.length < pageLimit) {
          reachedWindowEnd = true;
          break;
        }
        const nextStart = last + 1;
        if (!Number.isSafeInteger(nextStart) || nextStart <= cursorStart) {
          throw new Error("Binance funding pagination made no progress; stopping without claiming coverage.");
        }
        cursorStart = nextStart;
      }

      if (!reachedWindowEnd) throw new Error("Binance funding backfill hit --max-pages before exhausting the padded window; persisted pages are retained, but coverage is incomplete.");
      if (rangeEarliestMs === null || rangeEarliestMs > fromMs) {
        throw new Error("Binance funding history did not include an observation at or before --from; persisted pages are retained, but coverage is incomplete.");
      }
      if (rangeLatestMs === null || rangeLatestMs < untilMs) {
        throw new Error("Binance funding history did not include an observation at or after --until; persisted pages are retained, but coverage is incomplete.");
      }
      const status = await fundingRepo.status(series.seriesId);
      print({
        provider: series.provider, venue: series.venue, symbol: series.symbol,
        requestedFrom: fromDate, requestedUntil: untilDate,
        paddedBoundary: { from: new Date(paddedFromMs).toISOString(), until: new Date(paddedUntilMs).toISOString() },
        pages: pageCount, inserted, duplicates, conflicts,
        observedBoundaryCoverage: { earliestFundingTimeMs: rangeEarliestMs, latestFundingTimeMs: rangeLatestMs },
        storedSeriesCoverage: status,
        qualification: "Acquisition boundary checks passed. Historical research infers the exact settlement cadence from observed timestamps and refuses any gaps, changes, conflicts or missing page provenance. Binance Special rateType rows are refused by the parser.",
        pageReports: pages
      });
      return;
    }
    case "funding:bybit:backfill": {
      const fundingRepo = new FundingRepository(db);
      const series = await fundingRepo.getSeries(required(flags, "series-id"));
      if (series.venue !== "bybit" || series.provider !== "bybit" || series.productType !== "linear_perpetual") {
        throw new Error("Bybit funding backfill currently supports Bybit linear perpetual series only.");
      }
      const fromDate = required(flags, "from"), untilDate = required(flags, "until");
      const validDate = (value: string): boolean => {
        if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
        const parsed = Date.parse(value + "T00:00:00.000Z");
        return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
      };
      if (!validDate(fromDate) || !validDate(untilDate) || fromDate > untilDate) throw new Error("--from and --until must be valid UTC dates (YYYY-MM-DD) with from <= until.");
      if (untilDate >= new Date(now).toISOString().slice(0, 10)) throw new Error("--until must be a completed UTC date; the current UTC day is still in progress.");
      const pageLimit = Number(flags.get("page-limit") ?? "200");
      const maxPages = Number(flags.get("max-pages") ?? "200");
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 200) throw new Error("--page-limit must be 1..200.");
      if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 2000) throw new Error("--max-pages must be 1..2000.");
      const fromMs = Date.parse(fromDate + "T00:00:00.000Z");
      const untilMs = Date.parse(untilDate + "T23:59:59.999Z");
      const rights = new RightsRepository(db);
      const fundingEntitlement = await rights.latestScopedEntitlement({
        provider: "bybit", venue: "bybit", productType: "linear_perpetual", dataset: "funding_history",
        channel: "public_rest", purpose: "private_historical_research"
      }, now);
      if (fundingEntitlement === null) throw new Error("Bybit funding backfill refused before provider contact: funding_history_entitlement_missing.");
      if (fundingEntitlement.refusal !== null) throw new Error("Bybit funding backfill refused before provider contact: " + fundingEntitlement.refusal + ".");
      if (fundingEntitlement.entitlementId !== series.entitlementId) {
        throw new Error("Bybit funding backfill refused before provider contact: funding_history_entitlement_is_not_latest_scoped_record.");
      }
      const metadataEntitlement = await rights.latestScopedEntitlement({
        provider: "bybit", venue: "bybit", productType: "linear_perpetual", dataset: "instrument_metadata",
        channel: "public_rest", purpose: "private_historical_research"
      }, now);
      if (metadataEntitlement === null) throw new Error("Bybit funding backfill refused before provider contact: instrument_metadata_entitlement_missing.");
      if (metadataEntitlement.refusal !== null) throw new Error("Bybit funding backfill refused before provider contact: instrument_metadata_rights_refused:" + metadataEntitlement.refusal + ".");
      const metadata = await fundingRepo.latestBybitIntervalMetadata(series.symbol);
      if (metadata === null) throw new Error("Bybit funding backfill refused before provider contact: funding_interval_metadata_missing.");
      if (!metadata.sourceEndpoint.startsWith("https://api.bybit.com/v5/market/instruments-info?category=linear&symbol=" + series.symbol) ||
          metadata.entitlementId !== metadataEntitlement.entitlementId || !/^[0-9a-f]{64}$/u.test(metadata.payloadSha256) ||
          metadata.fetchedAtMs > now || now - metadata.fetchedAtMs > MAX_BYBIT_FUNDING_METADATA_AGE_MS ||
          series.sourceEndpoint !== "https://api.bybit.com/v5/market/funding/history") {
        throw new Error("Bybit funding backfill refused before provider contact: funding_interval_metadata_unverified_or_stale.");
      }
      if (metadata.fundingIntervalMinutes === null || metadata.fundingIntervalMinutes < 1 || metadata.fundingIntervalMinutes > 1440 ||
          (metadata.launchTimeMs === null || metadata.launchTimeMs > fromMs)) {
        throw new Error("Bybit funding backfill refused before provider contact: funding_interval_or_listing_metadata_invalid_for_window.");
      }
      const intervalMs = metadata.fundingIntervalMinutes * 60_000;
      const lowerBoundaryMs = Math.max(0, fromMs - intervalMs);
      const upperBoundaryMs = untilMs + intervalMs;
      if (!Number.isSafeInteger(upperBoundaryMs)) throw new Error("Funding window boundary overflow.");
      const client = new BybitFundingHistoryClient();
      let cursorEnd = Math.min(upperBoundaryMs, now);
      let inserted = 0, duplicates = 0, conflicts = 0, pageCount = 0;
      let rangeEarliestMs: number | null = null, rangeLatestMs: number | null = null;
      const pages: { endTimeMs: number; pageSha256: string; records: number; earliestMs: number | null; latestMs: number | null; inserted: number; duplicates: number; conflicts: number }[] = [];
      let reachedFromBoundary = false;
      for (let pageNo = 0; pageNo < maxPages; pageNo += 1) {
        // Re-evaluate both exact scopes before every provider request. A newer
        // pending/revoked row must stop pagination before the next request.
        const pageNow = Date.now();
        const currentFundingEntitlement = await rights.latestScopedEntitlement({
          provider: "bybit", venue: "bybit", productType: "linear_perpetual", dataset: "funding_history",
          channel: "public_rest", purpose: "private_historical_research"
        }, pageNow);
        if (currentFundingEntitlement === null || currentFundingEntitlement.refusal !== null ||
            currentFundingEntitlement.entitlementId !== fundingEntitlement.entitlementId) {
          throw new Error("Bybit funding backfill stopped before page " + (pageNo + 1) + ": funding_history entitlement changed or is no longer permitted.");
        }
        const currentMetadataEntitlement = await rights.latestScopedEntitlement({
          provider: "bybit", venue: "bybit", productType: "linear_perpetual", dataset: "instrument_metadata",
          channel: "public_rest", purpose: "private_historical_research"
        }, pageNow);
        if (currentMetadataEntitlement === null || currentMetadataEntitlement.refusal !== null ||
            currentMetadataEntitlement.entitlementId !== metadataEntitlement.entitlementId) {
          throw new Error("Bybit funding backfill stopped before page " + (pageNo + 1) + ": instrument_metadata entitlement changed or is no longer permitted.");
        }
        const currentMetadata = await fundingRepo.latestBybitIntervalMetadata(series.symbol);
        if (currentMetadata === null || currentMetadata.snapshotId !== metadata.snapshotId ||
            currentMetadata.entitlementId !== currentMetadataEntitlement.entitlementId ||
            currentMetadata.fetchedAtMs > pageNow || pageNow - currentMetadata.fetchedAtMs > MAX_BYBIT_FUNDING_METADATA_AGE_MS) {
          throw new Error("Bybit funding backfill stopped before page " + (pageNo + 1) + ": the exact metadata snapshot changed or became stale.");
        }
        const page = await client.fetchPage(series.symbol, cursorEnd, pageLimit);
        // Do not persist a response if either scope was superseded/revoked
        // while the network request was in flight.
        const afterFetchNow = Date.now();
        const afterFetchFundingEntitlement = await rights.latestScopedEntitlement({
          provider: "bybit", venue: "bybit", productType: "linear_perpetual", dataset: "funding_history",
          channel: "public_rest", purpose: "private_historical_research"
        }, afterFetchNow);
        const afterFetchMetadataEntitlement = await rights.latestScopedEntitlement({
          provider: "bybit", venue: "bybit", productType: "linear_perpetual", dataset: "instrument_metadata",
          channel: "public_rest", purpose: "private_historical_research"
        }, afterFetchNow);
        const afterFetchMetadata = await fundingRepo.latestBybitIntervalMetadata(series.symbol);
        if (afterFetchFundingEntitlement === null || afterFetchFundingEntitlement.refusal !== null ||
            afterFetchFundingEntitlement.entitlementId !== fundingEntitlement.entitlementId ||
            afterFetchMetadataEntitlement === null || afterFetchMetadataEntitlement.refusal !== null ||
            afterFetchMetadataEntitlement.entitlementId !== metadataEntitlement.entitlementId ||
            afterFetchMetadata === null || afterFetchMetadata.snapshotId !== metadata.snapshotId ||
            afterFetchMetadata.entitlementId !== metadataEntitlement.entitlementId ||
            afterFetchMetadata.fetchedAtMs > afterFetchNow ||
            afterFetchNow - afterFetchMetadata.fetchedAtMs > MAX_BYBIT_FUNDING_METADATA_AGE_MS) {
          throw new Error("Bybit funding backfill refused after provider response: an exact-scope entitlement or metadata snapshot changed during the request; this page was not persisted.");
        }
        pageCount += 1;
        const selected = page.rates.filter(rate => rate.fundingTimeMs >= lowerBoundaryMs && rate.fundingTimeMs <= upperBoundaryMs);
        const sourceRef = "bybit-funding-history:" + series.symbol + ":endTime=" + cursorEnd + ":sha256=" + page.pageHash;
        const result = await fundingRepo.insertRates(series, selected, sourceRef, page.pageHash);
        inserted += result.inserted; duplicates += result.identicalDuplicates; conflicts += result.conflicts;
        for (const rate of selected) {
          if (rangeEarliestMs === null || rate.fundingTimeMs < rangeEarliestMs) rangeEarliestMs = rate.fundingTimeMs;
          if (rangeLatestMs === null || rate.fundingTimeMs > rangeLatestMs) rangeLatestMs = rate.fundingTimeMs;
        }
        const earliest = page.rates[0]?.fundingTimeMs ?? null;
        const latest = page.rates.at(-1)?.fundingTimeMs ?? null;
        pages.push({ endTimeMs: cursorEnd, pageSha256: page.pageHash, records: page.rates.length, earliestMs: earliest, latestMs: latest,
          inserted: result.inserted, duplicates: result.identicalDuplicates, conflicts: result.conflicts });
        if (result.conflicts > 0) throw new Error("Funding history contains conflicting re-delivered rates; conflicting rows were preserved and the backfill is incomplete.");
        if (earliest === null) throw new Error("Bybit returned an empty funding page before the leading boundary was reached.");
        if (earliest <= lowerBoundaryMs) { reachedFromBoundary = true; break; }
        const nextEnd = earliest - 1;
        if (nextEnd >= cursorEnd) throw new Error("Funding pagination made no progress; stopping without claiming coverage.");
        cursorEnd = nextEnd;
      }
      if (!reachedFromBoundary) throw new Error("Bybit funding backfill hit --max-pages before reaching the pre-window boundary; persisted pages are retained, but coverage is incomplete.");
      if (rangeEarliestMs === null || rangeEarliestMs > fromMs) {
        throw new Error("Bybit funding history did not include an observation at or before --from; persisted pages are retained, but coverage is incomplete.");
      }
      if (rangeLatestMs === null || rangeLatestMs < untilMs) {
        throw new Error("Bybit funding history did not include an observation at or after --until; persisted pages are retained, but coverage is incomplete.");
      }
      const status = await fundingRepo.status(series.seriesId);
      print({
        provider: series.provider, venue: series.venue, symbol: series.symbol,
        requestedFrom: fromDate, requestedUntil: untilDate,
        boundaryRequirement: { intervalMinutes: metadata.fundingIntervalMinutes, earliestRequiredAtOrBefore: new Date(fromMs).toISOString(),
          latestRequiredAtOrAfter: new Date(untilMs).toISOString() },
        pages: pageCount, inserted, duplicates, conflicts,
        observedBoundaryCoverage: { earliestFundingTimeMs: rangeEarliestMs, latestFundingTimeMs: rangeLatestMs },
        storedSeriesCoverage: status,
        qualification: "Acquisition boundary checks passed; cadence continuity, full sequence completeness and conflict-free status are re-checked by the historical research gate.",
        metadataEntitlementId: metadataEntitlement.entitlementId,
        pageReports: pages
      });
      return;
    }
    case "funding:status": {
      const fundingRepo = new FundingRepository(db);
      const series = await fundingRepo.getSeries(required(flags, "series-id"));
      print({ series, status: await fundingRepo.status(series.seriesId) });
      return;
    }
    case "candles:cdd:backfill": {
      const repo = new CandleRepository(db);
      const series = await repo.getSeries(required(flags, "series-id"));
      if (series.sourceKind !== "local_import" || series.provider !== "cryptodatadownload") {
        throw new Error("CDD API backfill requires a cryptodatadownload local_import series.");
      }
      if (series.purpose !== "private_historical_research") {
        throw new Error("CDD API backfill is restricted to private_historical_research series.");
      }
      const fromDate = required(flags, "from");
      const untilDate = required(flags, "until");
      const validDate = (value: string): boolean => {
        if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
        const parsed = Date.parse(value + "T00:00:00.000Z");
        return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
      };
      if (!validDate(fromDate) || !validDate(untilDate) || fromDate > untilDate) {
        throw new Error("--from and --until must be valid UTC dates (YYYY-MM-DD) with from <= until.");
      }
      const pageLimit = Number(flags.get("page-limit") ?? "2000");
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 2000) {
        throw new Error("--page-limit must be an integer from 1 to 2000.");
      }

      // Check the precise provider/product/dataset/channel/purpose entitlement
      // before reading credentials or making a provider request.
      const refusal = await new RightsRepository(db).refusal(series.entitlementId, {
        venue: series.key.venue,
        productType: series.key.productType,
        dataset: "klines",
        channel: "archive_download",
        purpose: "private_historical_research"
      }, now);
      if (refusal !== null) throw new Error("CDD API backfill refused before provider contact: " + refusal + ".");

      const apiToken = process.env.CDD_API_TOKEN;
      if (apiToken === undefined || apiToken.trim() === "") {
        throw new Error("CDD_API_TOKEN is required. Store it as a worker secret; it is never accepted as a CLI argument.");
      }
      const client = new CryptoDataDownloadApiClient({ apiToken });
      const pageReports: {
        endDate: string; sourceChecksum: string; returned: number; inserted: number;
        duplicates: number; conflicts: number; rejected: number; invalid: number; openSkipped: number;
      }[] = [];
      let cursorEndDate = untilDate;
      let totalInserted = 0;
      let totalDuplicates = 0;
      let totalConflicts = 0;
      let totalRejected = 0;
      let totalInvalid = 0;
      let totalOpenSkipped = 0;
      let earliestImportedDate = "";
      let latestImportedDate = "";
      let reachedFromDate = false;

      for (let pageNo = 0; pageNo < 100; pageNo += 1) {
        const response = await client.fetchHistoricalCandlesPage(series.key, {
          endDate: cursorEndDate,
          limit: pageLimit
        });
        const checksum = createHash("sha256").update(response.body).digest("hex");
        const sourceRef = "cryptodatadownload-api:" + series.key.productType + ":" + series.key.symbol + ":" +
          series.key.timeframe + ":enddate=" + cursorEndDate + ":sha256=" + checksum;
        const page = parseCryptoDataDownloadApiResponse(response.body, series.key, now, sourceRef);
        if (page.closed.length === 0) {
          throw new Error("CDD API returned no valid closed candles for " + series.key.symbol + " at enddate " + cursorEndDate + ".");
        }
        const pageEarliest = new Date(page.closed[0]!.openTimeMs).toISOString().slice(0, 10);
        const pageLatest = new Date(page.closed[page.closed.length - 1]!.openTimeMs).toISOString().slice(0, 10);
        if (pageLatest > untilDate) {
          throw new Error("CDD API returned a candle later than the requested --until date.");
        }
        const inRange = page.closed.filter(candle => {
          const day = new Date(candle.openTimeMs).toISOString().slice(0, 10);
          return day >= fromDate && day <= untilDate;
        });
        const result = await repo.insertCandles(series, inRange, sourceRef, now);
        totalInserted += result.inserted;
        totalDuplicates += result.identicalDuplicates;
        totalConflicts += result.conflicts;
        totalRejected += result.rejected.length;
        totalInvalid += page.invalid.length;
        totalOpenSkipped += page.openCandlesSkipped;
        if (inRange.length > 0) {
          const inRangeEarliest = new Date(inRange[0]!.openTimeMs).toISOString().slice(0, 10);
          const inRangeLatest = new Date(inRange[inRange.length - 1]!.openTimeMs).toISOString().slice(0, 10);
          if (earliestImportedDate === "" || inRangeEarliest < earliestImportedDate) earliestImportedDate = inRangeEarliest;
          if (latestImportedDate === "" || inRangeLatest > latestImportedDate) latestImportedDate = inRangeLatest;
        }
        pageReports.push({
          endDate: cursorEndDate, sourceChecksum: checksum, returned: page.closed.length,
          inserted: result.inserted, duplicates: result.identicalDuplicates,
          conflicts: result.conflicts, rejected: result.rejected.length,
          invalid: page.invalid.length, openSkipped: page.openCandlesSkipped
        });
        if (pageEarliest <= fromDate) {
          reachedFromDate = true;
          break;
        }
        const previousDay = new Date(Date.parse(pageEarliest + "T00:00:00.000Z") - 86_400_000).toISOString().slice(0, 10);
        if (previousDay >= cursorEndDate) throw new Error("CDD API pagination made no date progress; stopping without claiming coverage.");
        cursorEndDate = previousDay;
      }
      if (!reachedFromDate) {
        throw new Error("CDD API backfill reached its 100-page safety limit before --from; imported partial pages are retained and coverage remains incomplete.");
      }
      print({
        provider: series.provider, source: "authenticated_api", venue: series.key.venue,
        productType: series.key.productType, symbol: series.key.symbol, timeframe: series.key.timeframe,
        requestedFrom: fromDate, requestedUntil: untilDate,
        earliestImportedDate: earliestImportedDate || null, latestImportedDate: latestImportedDate || null,
        pageCount: pageReports.length,
        inserted: totalInserted, duplicates: totalDuplicates, conflicts: totalConflicts,
        rejected: totalRejected, invalid: totalInvalid, openSkipped: totalOpenSkipped,
        pages: pageReports,
        note: "API token was sent only in the Authorization header. Each response page has a SHA-256 source reference. PostgreSQL re-checks the approved archive_download entitlement on every write."
      });
      return;
    }
    case "candles:status": {
      const repo = new CandleRepository(db);
      const id = flags.get("series-id");
      const list = id === undefined ? await repo.listSeries() : [await repo.getSeries(id)];
      const out = [];
      for (const series of list) out.push({ label: seriesLabel(series), series, status: await repo.seriesStatus(series) });
      print(out);
      return;
    }
    case "baseline:compute": {
      const series = await new CandleRepository(db).getSeries(required(flags, "series-id"));
      print(await computeAndStoreBaseline(db, series, isoMs(required(flags, "at"), "--at"), undefined, flags.get("persist") === "true"));
      return;
    }
    case "research:s05": {
      const series = await new CandleRepository(db).getSeries(required(flags, "series-id"));
      const timeframe = series.key.timeframe;
      if (timeframe !== "1d" && timeframe !== "4h") throw new Error("S05 research runs on 1d (primary) or 4h (research variant) series.");
      const noCosts = flags.get("no-costs") === "true";
      const costFlags = ["fee-bps", "half-spread-bps", "slippage-bps"].map(name => flags.get(name));
      if (!noCosts && costFlags.some(value => value === undefined)) throw new Error("Provide --fee-bps, --half-spread-bps and --slippage-bps, or --no-costs true (gross-only, labelled).");
      const costs = noCosts ? null : costModelFrom({ feeBpsPerSide: costFlags[0]!, halfSpreadBps: costFlags[1]!, slippageBpsPerSide: costFlags[2]!, label: flags.get("cost-label") ?? "operator-declared assumption" });
      const split = flags.get("split");
      const fractions = split === undefined ? null : split.split(",").map(Number);
      const fromMs = isoMs(required(flags, "from"), "--from");
      const toMs = isoMs(required(flags, "to"), "--to");
      const finalOos = flags.get("final-oos") === "true";
      const protocol = await s05RealDataGate(db, series, { protocolPath: flags.get("protocol"), fromMs, toMs, finalOos, phase: finalOos ? "final_oos" : "validation" });
      if (protocol !== null && split !== undefined) throw new Error("--split is not used with a frozen protocol: its windows are fixed.");
      if (protocol !== null && flags.has("config")) throw new Error("Real-data runs use the protocol's configuration, not --config.");
      if (finalOos) {
        await new QualificationRepository(db).claimOutOfSample({ protocolHash: protocolHash(protocol!), seriesId: series.seriesId,
          runKey: "s05:" + series.seriesId + ":final_oos", configHash: s05ConfigHash(protocol!.baseConfig), evaluatedBy: actor });
      }
      print(await runPersistedBacktest(db, {
        series,
        config: protocol === null ? resolveS05Config(flags.get("config") ?? null, timeframe) : protocol.baseConfig,
        costs,
        fill: fillModelFrom(config),
        fromMs,
        toMs,
        split: fractions === null ? null : { trainFraction: fractions[0] ?? NaN, validationFraction: fractions[1] ?? NaN },
        runKeyPrefix: "s05:" + series.seriesId
      }));
      return;
    }
    case "research:walk-forward": {
      const series = await new CandleRepository(db).getSeries(required(flags, "series-id"));
      const timeframe = series.key.timeframe;
      if (timeframe !== "1d" && timeframe !== "4h") throw new Error("S05 research runs on 1d or 4h series.");
      const wfFrom = isoMs(required(flags, "from"), "--from");
      const wfTo = isoMs(required(flags, "to"), "--to");
      // Selection never sees the out-of-sample period.
      const wfProtocol = await s05RealDataGate(db, series, { protocolPath: flags.get("protocol"), fromMs: wfFrom, toMs: wfTo, finalOos: false, phase: "selection" });
      const overrides = (wfProtocol === null ? JSON.parse(readFileSync(required(flags, "grid"), "utf8")) : wfProtocol.grid) as unknown[];
      if (!Array.isArray(overrides) || overrides.length === 0) throw new Error("--grid must be a non-empty JSON array.");
      const base = wfProtocol === null ? resolveS05Config(null, timeframe) : wfProtocol.baseConfig;
      const grid = overrides.map(override => resolveS05ConfigObject(base, override));
      const scenario = wfProtocol?.costs.scenarios.find(c => c.label === wfProtocol.selection.costScenario);
      if (wfProtocol !== null && (flags.has("fee-bps") || flags.has("train-days") || flags.has("grid"))) {
        throw new Error("With --protocol, the grid, fold lengths and selection cost scenario come from the frozen protocol; do not pass --grid/--train-days/--fee-bps.");
      }
      const costs = scenario !== undefined
        ? costModelFrom({ feeBpsPerSide: scenario.feeBpsPerSide, halfSpreadBps: scenario.halfSpreadBps, slippageBpsPerSide: scenario.slippageBpsPerSide, label: scenario.label + " (" + scenario.basis + ")" })
        : costModelFrom({ feeBpsPerSide: required(flags, "fee-bps"), halfSpreadBps: required(flags, "half-spread-bps"), slippageBpsPerSide: required(flags, "slippage-bps"), label: flags.get("cost-label") ?? "operator-declared assumption" });
      print(await runPersistedWalkForward(db, {
        series, grid, costs: costs!, fill: fillModelFrom(config),
        fromMs: wfFrom, toMs: wfTo,
        trainMs: (wfProtocol?.selection.trainDays ?? Number(required(flags, "train-days"))) * 86_400_000,
        testMs: (wfProtocol?.selection.testDays ?? Number(required(flags, "test-days"))) * 86_400_000,
        minimumTrainingTrades: wfProtocol?.selection.minimumTrainingTrades ?? Number(flags.get("min-train-trades") ?? "5"),
        runKeyPrefix: "wf:" + series.seriesId + ":" + Date.now()
      }));
      return;
    }
    case "research:report": {
      const runKey = required(flags, "run-key");
      const run = await db.query("SELECT run_key, run_kind, window_label, window_start, window_end, config_hash, manifest_hash, cost_model, funding_status,
              manifest->'fundingEvidence' AS funding_evidence,
              manifest->>'fundingUnavailableReason' AS funding_unavailable_reason,
              summary FROM vie.research_runs WHERE run_key = $1", [runKey]);
      print({ run: run.rows[0] ?? null, ledgerTotals: await new ResearchRepository(db).ledgerTotals(runKey), label: "RESEARCH BACKTEST — SIMULATED, NOT VALIDATED" });
      return;
    }
    case "forward:run": {
      if (config.research.forwardStartMs === null) throw new Error("Set VIE_S05_FORWARD_START to run forward shadow evaluation.");
      const repo = new CandleRepository(db);
      const id = flags.get("series-id");
      const list = id === undefined ? (await repo.listSeries()).filter(series => series.forwardEvaluationEnabled) : [await repo.getSeries(id)];
      const health = new HealthRegistry(now);
      const out = [];
      for (const series of list) {
        const runner = new ForwardS05Runner(db, {
          config: resolveS05Config(config.research.s05ConfigPath, series.key.timeframe === "4h" ? "4h" : "1d"),
          costs: costModelFrom(config.research.costs), fill: fillModelFrom(config), forwardStartMs: config.research.forwardStartMs,
          freshnessGraceMs: config.research.freshnessGraceMs, now: Date.now, health, logger
        });
        out.push({ series: seriesLabel(series), outcome: await runner.runOnce(series) });
      }
      print({ results: out, health: health.snapshot(Date.now()).components });
      return;
    }
    case "policy:draft":
      print(CANONICAL_BENCHMARK_POLICY_DRAFT);
      return;
    case "policy:register": {
      const policy = validateBenchmarkPolicy(JSON.parse(readFileSync(required(flags, "file"), "utf8")) as BenchmarkPolicy);
      if (policy.purpose === "test_only" && process.env.VIE_ENVIRONMENT === "production") throw new Error("Test-only policies cannot be registered in production.");
      print({ policy: policy.policyId + "@" + policy.version, status: await new BenchmarkPolicyRepository(db).register(policy, actor) });
      return;
    }
    case "policy:list":
      print({ policies: await new BenchmarkPolicyRepository(db).list() });
      return;
    case "reports:generate": {
      const kind = periodKindOf(required(flags, "kind"));
      const asOf = flags.has("as-of") ? isoMs(required(flags, "as-of"), "--as-of") : now;
      const generated = await generateReport(performanceContext(config, db, flags), parsePeriod(kind, required(flags, "label")), asOf, undefined, flags.get("reason"));
      print({ snapshotId: generated.snapshotId, revision: generated.revision, status: generated.status, portfolio: generated.portfolioStatus,
        partial: generated.built.content.partial, limitations: generated.built.content.limitations, label: generated.built.content.label });
      return;
    }
    case "reports:schedule": {
      const asOf = flags.has("as-of") ? isoMs(required(flags, "as-of"), "--as-of") : now;
      const kinds = flags.has("kinds") ? required(flags, "kinds").split(",").map(periodKindOf) : PERIOD_KINDS;
      print(await runReportSchedulerPass(performanceContext(config, db, flags), { asOfMs: asOf, owner: actor + ":" + process.pid, kinds }));
      return;
    }
    case "reports:status": {
      const status = flags.get("status");
      if (status !== undefined && !["pending", "running", "completed", "failed"].includes(status)) throw new Error("Invalid --status.");
      print({ jobs: await new ReportJobRepository(db).list(status as "pending" | undefined) });
      return;
    }
    case "reports:history": {
      const policy = (flags.get("policy") ?? CANONICAL_BENCHMARK_POLICY_DRAFT.policyId + "@" + CANONICAL_BENCHMARK_POLICY_DRAFT.version).split("@");
      if (policy.length !== 2) throw new Error("--policy must be id@version.");
      const key = reportKeyOf("forward_shadow", periodKindOf(required(flags, "kind")), required(flags, "label"), { policyId: policy[0]!, version: policy[1]! });
      print({ reportKey: key, revisions: await new ReportRepository(db).history(key) });
      return;
    }
    case "portfolio:reconcile": {
      const run = (await db.query<{ run_id: string }>("SELECT run_id FROM vie.portfolio_runs WHERE run_key = $1", [required(flags, "run-key")])).rows[0];
      if (run === undefined) throw new Error("Unknown portfolio run.");
      print({ checks: await new PortfolioRepository(db).reconciliation(run.run_id) });
      return;
    }
    case "publication:build": {
      const mode = required(flags, "mode");
      if (mode !== "production" && mode !== "test_demo") throw new Error("--mode must be production or test_demo.");
      const asOf = flags.has("as-of") ? isoMs(required(flags, "as-of"), "--as-of") : now;
      print(await buildPublication(performanceContext(config, db, flags), mode, asOf, actor));
      return;
    }
    case "viewer:grant": {
      const days = Number(required(flags, "days"));
      if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("--days must be an integer from 1 to 365.");
      const grant = await new ViewerAccessRepository(db).grant(required(flags, "label"), now + days * 86_400_000, actor);
      print({ ...grant, note: "Store this token now; only its SHA-256 is kept and it cannot be shown again." });
      return;
    }
    case "viewer:revoke":
      print({ revoked: await new ViewerAccessRepository(db).revoke(required(flags, "grant-id"), required(flags, "reason")) });
      return;
    case "viewer:list":
      print({ grants: await new ViewerAccessRepository(db).list() });
      return;
    case "vie:release:readiness": {
      await runDatabaseReadiness(db, flags, migrationsDirectory());
      return;
    }
    default:
      if (await runQualificationCommand(config, db, logger, command, flags, { required, isoMs, print, actor, now })) return;
      if (await runOperationsCommand(config, db, command, flags, { required, print, actor, now })) return;
      if (await runBaselineCommand(db, command, flags, { required, isoMs, print, actor })) return;
      if (await runS05ResearchCommand(db, command, flags, { required, isoMs, print, actor })) return;
      if (await runVieCommand(db, command, flags, { required, isoMs, print, actor })) return;
      process.stdout.write(USAGE);
      if (command !== "help") process.exitCode = 2;
  }
}

function periodKindOf(value: string): PeriodKind {
  if (!(PERIOD_KINDS as readonly string[]).includes(value)) throw new Error("--kind must be one of " + PERIOD_KINDS.join(", ") + ".");
  return value as PeriodKind;
}

/** Official policy by default; a test-only policy file is accepted outside production only. */
function performanceContext(config: WorkerConfig, db: Database, flags: Map<string, string>): PerformanceContext {
  const testFile = flags.get("test-policy-file");
  let policy: PolicySelection = { mode: "official", policyId: process.env.VIE_BENCHMARK_POLICY_ID ?? CANONICAL_BENCHMARK_POLICY_DRAFT.policyId };
  if (testFile !== undefined) {
    if (process.env.VIE_ENVIRONMENT === "production") throw new Error("--test-policy-file is refused in production.");
    const test = validateBenchmarkPolicy(JSON.parse(readFileSync(testFile, "utf8")) as BenchmarkPolicy);
    if (test.purpose !== "test_only") throw new Error("--test-policy-file must contain a test_only policy.");
    policy = { mode: "test", policy: test };
  }
  return { db, costs: costModelFrom(config.research.costs), fillModelVersion: fillModelFrom(config).version, policy };
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === "help" || command === "--help") {
    process.stdout.write(USAGE);
    return;
  }
  if (isOfflineBaselineCommand(command, flags)) {
    if (!runOfflineBaselineCommand(command, flags, { print })) throw new Error("Unknown offline command " + command);
    return;
  }
  if (isOfflineReadinessCommand(command, flags)) {
    runOfflineReadiness(flags);
    return;
  }
  if (isVie008Command(command)) {
    runVie008(flags);
    return;
  }
  if (isOfflineVieCommand(command, flags)) {
    if (!runOfflineVieCommand(command, flags, { print })) throw new Error("Unknown offline command " + command);
    return;
  }
  if (isOfflineS05Command(command, flags)) {
    if (!runOfflineS05Command(command, flags, { print })) throw new Error("Unknown offline command " + command);
    return;
  }
  const config = loadConfig();
  const logger = new JsonLogger(config.logLevel, { service: "vie-admin" });
  const db = createDatabase(config, logger);
  try {
    await run(config, db, command, flags);
  } finally {
    await db.close();
  }
}

main().catch(error => {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
