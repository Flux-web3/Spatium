import {
  HealthRegistry,
  IngestionRuntime,
  systemClock,
  type Logger
} from "@vie-mavi/ingestion";
import {
  IngestionLease,
  loadMigrationFiles,
  PostgresAggregateSink,
  redactConnectionSecrets,
  RegistryRepository,
  validateSchema,
  type Database
} from "@vie-mavi/persistence";
import { ConfigError, describeConfig, loadConfig, type WorkerConfig } from "./config.js";
import { JsonLogger, startHealthServer, wsFactory } from "./runtime-support.js";
import { createDatabase, createPublicDataClients, migrationsDirectory, refreshMappingMetadata } from "./services.js";

interface Shutdownable {
  stop(): Promise<void>;
}

async function checkDatabase(db: Database, health: HealthRegistry, logger: Logger): Promise<boolean> {
  try {
    await db.ping();
    const validation = await validateSchema(db, await loadMigrationFiles(migrationsDirectory()));
    if (validation.status !== "ok") {
      health.databaseFailed(Date.now(), "schema_invalid:" + validation.problems.join(","));
      logger.log("error", "database_schema_invalid", { problems: validation.problems });
      return false;
    }
    health.databaseOk(Date.now());
    return true;
  } catch (error) {
    const message = redactConnectionSecrets(error instanceof Error ? error.message : String(error));
    health.databaseFailed(Date.now(), message);
    logger.log("error", "database_check_failed", { error: message });
    return false;
  }
}

async function runIngest(config: WorkerConfig, logger: Logger, health: HealthRegistry, db: Database): Promise<Shutdownable> {
  if (!(await checkDatabase(db, health, logger))) {
    throw new Error("Database unavailable or schema not at the expected version; run `npm run migrate` first. Ingestion not started.");
  }
  // Exactly one ingestion worker may run: wait in standby until the lease is free.
  const lease = new IngestionLease(db);
  const fatal = (reason: string): void => {
    logger.log("error", "fatal_condition", { reason });
    process.exitCode = 1;
    process.kill(process.pid, "SIGTERM");
  };
  while (!(await lease.tryAcquire(reason => fatal("ingestion_lease_lost:" + reason)))) {
    health.mode = "standby_lease_held_elsewhere";
    logger.log("warn", "ingestion_lease_held_elsewhere", { retryInMs: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 5_000));
  }
  logger.log("info", "ingestion_lease_acquired", {});

  const registry = new RegistryRepository(db);
  const clients = createPublicDataClients(config, logger);

  const approved = await registry.listApprovedOrActive();
  health.approvedMappings = approved.length;
  const active = approved.filter(record => record.lifecycleState === "active");
  if (active.length > 0) {
    // Re-confirm listing/status/contract before connecting; suspends on change.
    const refreshed = await refreshMappingMetadata(config, registry, clients.metadata, active, logger);
    for (const record of active) {
      const outcome = refreshed.get(record.mappingId);
      if (outcome?.status.startsWith("error") === true) {
        logger.log("warn", "metadata_unconfirmed_at_startup", { mappingId: record.mappingId, status: outcome.status });
      }
    }
  }
  const specs = await registry.loadActiveMappings();
  health.ingestionEnabled = true;
  health.mode = "ingest";
  if (specs.length === 0) {
    logger.log("warn", "no_active_mappings", { message: "Ingestion enabled but no mapping is active; nothing to ingest." });
  }

  const runtime = new IngestionRuntime({
    mappings: specs,
    endpoints: config.streams,
    socketFactory: wsFactory,
    history: clients.history,
    sink: new PostgresAggregateSink(db),
    clock: systemClock,
    health,
    logger,
    pipelineConfig: {
      finalizeGraceMs: config.finalizeGraceMs,
      recoveryWaitMs: config.recoveryWaitMs,
      maxRecoveryAgeMs: config.maxRecoveryAgeMs
    },
    queueCapacity: config.persistenceQueueCapacity,
    databaseOutageFatalAfterMs: config.databaseOutageFatalAfterMs,
    onFatal: fatal
  });
  runtime.start();

  const metadataTimer = setInterval(() => {
    void (async () => {
      try {
        const records = (await registry.listApprovedOrActive()).filter(record => specs.some(spec => spec.mappingId === record.mappingId));
        const refreshed = await refreshMappingMetadata(config, registry, clients.metadata, records, logger);
        for (const [mappingId, outcome] of refreshed) {
          const entry = health.mappings.get(mappingId);
          if (entry !== undefined) {
            entry.metadataStatus = outcome.suspended ? "suspended" : outcome.status;
            entry.metadataCheckedAtMs = Date.now();
          }
          if (outcome.suspended) runtime.pipeline(mappingId)?.setEligible(false);
        }
      } catch (error) {
        logger.log("error", "metadata_refresh_cycle_failed", { error: error instanceof Error ? error.message : String(error) });
      }
    })();
  }, config.metadataRefreshIntervalMs);
  metadataTimer.unref();

  const dbTimer = setInterval(() => {
    void db.ping().then(() => health.databaseOk(Date.now()), error => {
      health.databaseFailed(Date.now(), redactConnectionSecrets(error instanceof Error ? error.message : String(error)));
    });
    void lease.verify().then(alive => { if (!alive) fatal("ingestion_lease_unverifiable"); });
  }, 30_000);
  dbTimer.unref();

  return {
    stop: async () => {
      clearInterval(metadataTimer);
      clearInterval(dbTimer);
      const { undrained } = await runtime.stop(10_000);
      if (undrained > 0) logger.log("warn", "shutdown_with_undrained_commits", { undrained, note: "Recovered from checkpoint on restart where the source allows." });
      await lease.release().catch(() => undefined);
    }
  };
}

async function main(): Promise<void> {
  let config: WorkerConfig;
  try {
    config = loadConfig();
  } catch (error) {
    const logger = new JsonLogger("info", { service: "vie-worker" });
    logger.log("error", "configuration_invalid", { error: error instanceof ConfigError ? error.message : String(error) });
    process.exitCode = 1;
    return;
  }
  const logger = new JsonLogger(config.logLevel, { service: "vie-worker", pid: process.pid });
  const health = new HealthRegistry(Date.now(), config.feedStaleAfterMs);
  health.databaseConfigured = config.database !== null;
  logger.log("info", "worker_starting", { config: describeConfig(config), liveExecution: "not_implemented", privateApis: "none" });

  const db = config.database === null ? null : createDatabase(config, logger);
  let service: Shutdownable | null = null;

  if (config.mode === "safe") {
    health.mode = "safe_mode";
    logger.log("info", "safe_mode", { marketData: "disabled", signals: "disabled", notifications: "disabled" });
    if (db !== null) await checkDatabase(db, health, logger);
  } else {
    if (db === null) throw new Error("unreachable: ingest mode requires a database");
    try {
      service = await runIngest(config, logger, health, db);
    } catch (error) {
      logger.log("error", "ingestion_start_failed", { error: redactConnectionSecrets(error instanceof Error ? error.message : String(error)) });
      await db.close().catch(() => undefined);
      process.exitCode = 1;
      return;
    }
  }

  if (process.argv.includes("--once")) {
    logger.log("info", "health_snapshot", { health: health.snapshot(Date.now()) });
    await service?.stop();
    await db?.close();
    return;
  }

  const server = config.health === null ? null : startHealthServer(config.health.host, config.health.port, health, Date.now, logger);
  const healthTimer = setInterval(() => logger.log("info", "health_snapshot", { health: health.snapshot(Date.now()) }), config.healthLogIntervalMs);

  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logger.log("info", "worker_stopping", { signal });
    clearInterval(healthTimer);
    void (async () => {
      try {
        await service?.stop();
      } finally {
        server?.close();
        await db?.close().catch(() => undefined);
        logger.log("info", "worker_stopped", { exitCode: process.exitCode ?? 0 });
      }
    })();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

await main();
