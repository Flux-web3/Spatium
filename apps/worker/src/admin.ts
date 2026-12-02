import type { ProductType, Venue } from "@vie-mavi/domain";
import { asNonNegativeDecimalString } from "@vie-mavi/domain";
import {
  applyMigrations,
  loadMigrationFiles,
  RegistryRepository,
  validateSchema,
  type Database
} from "@vie-mavi/persistence";
import { loadConfig, type WorkerConfig } from "./config.js";
import { JsonLogger } from "./runtime-support.js";
import { createDatabase, createPublicDataClients, metadataEndpoint, migrationsDirectory, refreshMappingMetadata } from "./services.js";

const USAGE = `VIE operator CLI (read-only exchange access; writes only to the VIE database)

  migrate                                   Apply pending migrations
  schema-status                             Validate schema version/checksums
  list                                      List instrument mappings
  discover --venue <binance|bybit> --product <spot|linear_perpetual> --symbol <SYM> --mapping-version <ver>
  verify-unit --mapping-id <id> --unit <base_asset|contracts> [--contract-size <dec>]
              --evidence-kind <official_documentation|trade_kline_reconciliation> --evidence-uri <uri>
  record-entitlement --venue <v> --product <p> --terms-version <t> --status <pending|approved|rejected>
              --territory <CC> [--evidence-uri <uri>] [--dataset trades] [--channel public_websocket_and_rest]
              [--purpose private_research] [--expires-at <iso>] [--notes <text>]
  review-rights --mapping-id <id> --entitlement-id <id>
  approve --mapping-id <id>
  refresh-metadata [--mapping-id <id>]
  activate --mapping-id <id>                Enable ingestion for this mapping (restart worker to apply)
  deactivate --mapping-id <id>              Disable ingestion (restart worker to apply)
  suspend --mapping-id <id> --reason <text>
  retire --mapping-id <id>
  gaps --mapping-id <id> [--limit 20]
  aggregates --mapping-id <id> [--limit 10]
`;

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
    case "schema-status": {
      const result = await validateSchema(db, await loadMigrationFiles(migrationsDirectory()));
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
      if (status !== "pending" && status !== "approved" && status !== "rejected") throw new Error("Invalid --status.");
      const expires = flags.get("expires-at");
      print({
        entitlementId: await registry.recordEntitlement({
          provider: flags.get("provider") ?? required(flags, "venue"),
          venue: venueOf(required(flags, "venue")),
          productType: productOf(required(flags, "product")),
          dataset: flags.get("dataset") ?? "trades",
          accessChannel: flags.get("channel") ?? "public_websocket_and_rest",
          purpose: flags.get("purpose") ?? "private_research",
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
    default:
      process.stdout.write(USAGE);
      if (command !== "help") process.exitCode = 2;
  }
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === "help" || command === "--help") {
    process.stdout.write(USAGE);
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
