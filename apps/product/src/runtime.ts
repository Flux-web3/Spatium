import { Database } from "@vie-mavi/persistence";
import { FakePaymentProvider, FixedWindowLimiter, PostgresProductData, PostgresProductStore, ProductionPublicationsOnly, ProductService, SendPacer, loadProductContract, type PaymentProvider } from "@vie-mavi/product";
import { BotApi, TelegramStarsProvider } from "./bot-api.js";
import type { RuntimeConfig } from "./config.js";
import { createAdminWeb } from "./admin-web/handler.js";
import { clientIpOf, createProductServer, deployedCommit, loadStaticBundle } from "./server.js";
import { deliver, loop, POLL, processUpdates, type Log, type PollPolicy } from "./workers.js";
import { EngineRunner } from "./engine-runner.js";

/** Wire the product runtime: one service instance shared by the HTTP API, the webhook processor and the alert loops. */
export function buildService(config: RuntimeConfig, db: Database, now: () => number = Date.now): { service: ProductService; api: BotApi | null } {
  const contract = loadProductContract();
  const api = config.product.botToken === null ? null : new BotApi(config.product.botToken, config.product.environment === "telegram_test");
  const payments: PaymentProvider | null = api !== null ? new TelegramStarsProvider(api) : config.product.environment === "test" ? new FakePaymentProvider("test") : null;
  const service = new ProductService(contract, new PostgresProductStore(db), publicationSource(config, db), payments, config.product, api, now);
  return { service, api };
}

/** Staging and production read only production-mode (exchange) publications; see ProductionPublicationsOnly. */
function publicationSource(config: RuntimeConfig, db: Database): PostgresProductData | ProductionPublicationsOnly {
  const data = new PostgresProductData(db);
  return config.product.environment === "staging" || config.product.environment === "production" ? new ProductionPublicationsOnly(data) : data;
}

/** Connection options shared by the runtime, the preflight role check and the operator CLI. */
export function databaseOptions(config: RuntimeConfig, applicationName: string, maxConnections: number): ConstructorParameters<typeof Database>[0] {
  return { connectionString: config.databaseUrl, sslMode: config.sslMode, maxConnections, applicationName,
    ...(config.sslRootCertificate === undefined ? {} : { sslRootCertificate: config.sslRootCertificate }) };
}

export interface RuntimeOptions {
  /** Tests only: run every timer this many times faster, to observe an hour of idle polling in a minute. */
  readonly timeScale?: number;
}

export function startRuntime(config: RuntimeConfig, log: Log, onFatal: (exitCode: number) => void = code => process.exit(code), options: RuntimeOptions = {}): { stop(): Promise<void> } {
  const scale = options.timeScale ?? 1;
  const paced = (p: PollPolicy): PollPolicy => ({ minMs: p.minMs / scale, maxMs: p.maxMs / scale, factor: p.factor ?? 2, holdMs: (p.holdMs ?? 0) / scale });
  const db = new Database({ ...databaseOptions(config, "vie-product", 8), idleTimeoutMs: 30_000 / scale, onPoolError: e => log("pool_error", { error: e.message.slice(0, 200) }) });
  const { service, api } = buildService(config, db);
  const abort = new AbortController();
  const pacer = new SendPacer();
  let updates: ReturnType<typeof loop> | null = null;
  let delivery: ReturnType<typeof loop> | null = null;
  let fanOut: ReturnType<typeof loop> | null = null;
  let marketAlerts: ReturnType<typeof loop> | null = null;
  let sweep: ReturnType<typeof loop> | null = null;
  let engineLoop: ReturnType<typeof loop> | null = null;
  let baselineLoop: ReturnType<typeof loop> | null = null;
  const engine = new EngineRunner(config, db, log);
  let singleton: Singleton | null = null;
  const adminCfg = config.admin ?? null;
  const adminWeb = adminCfg === null ? undefined : createAdminWeb({ service, config: adminCfg, fetch: (url, init) => fetch(url, init), clientIp: clientIpOf(config), log, runtime: { webhookIntake: config.webhookIntake, engineConfigured: config.engine !== null } });
  const server = createProductServer({ service, limiter: new FixedWindowLimiter(service.contract.rateLimits), webhookSecret: config.webhookSecret, bundle: loadStaticBundle(config.staticDir),
    trustProxy: config.trustProxy, proxyHops: config.proxyHops, commit: deployedCommit(process.env), onUpdateStored: () => updates?.kick(),
    onWake: () => { updates?.kick(); delivery?.kick(); marketAlerts?.kick(); }, log, ...(adminWeb === undefined ? {} : { adminWeb }) });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.listen(config.port, config.host, () => log("product_listening", { host: config.host, port: config.port, environment: config.product.environment, botConfigured: api !== null,
    adminWeb: adminCfg === null ? "off" : { telegramSignIn: adminCfg.telegram !== null, githubSignIn: adminCfg.github !== null } }));
  // One runtime instance owns the background loops (and, with one instance per deployment, the in-process rate
  // limiter). During a rolling deploy the new instance serves HTTP and waits for the old one to release the lock.
  const ready = (async () => {
    singleton = await holdSingleton(db, log, abort.signal, SINGLETON_WAIT_MS, () => { log("singleton_lost", {}); onFatal(1); });
    if (singleton === null) {
      if (!abort.signal.aborted) { log("singleton_not_acquired", { waitedMs: SINGLETON_WAIT_MS, hint: "another SPATIUM product instance is running; run exactly one instance" }); onFatal(3); }
      return;
    }
    log("singleton_acquired", {});
    updates = config.loops.updates ? loop("updates", paced(POLL.updates), async () => {
      const n = await processUpdates(service, log);
      if (n > 0) delivery?.kick(); // the reply is in the outbox
      return n;
    }, log, abort.signal) : null;
    delivery = config.loops.delivery ? loop("delivery", paced(POLL.delivery), async () => {
      const r = await deliver(service, api, pacer, log);
      return r.sent + r.skipped + r.failed + r.deferred;
    }, log, abort.signal) : null;
    fanOut = config.loops.fanOut ? loop("fanout", paced(POLL.fanOut), async () => {
      const r = await service.fanOut();
      if (r.queued > 0) delivery?.kick();
      return r.signalEvents + r.reportEvents;
    }, log, abort.signal) : null;
    // Market alerts queued by the database scanner (volume surges, owner-only shadow-signal updates). The scanner
    // wakes this service when one is queued, so the first pass runs at start.
    marketAlerts = config.loops.fanOut ? loop("market-alerts", paced(POLL.marketAlerts), async () => {
      const r = await service.fanOutMarketAlerts();
      if (r.alerts > 0) log("market_alerts_fanned_out", r);
      if (r.queued > 0) delivery?.kick();
      return r.alerts + r.queued + r.waiting;
    }, log, abort.signal) : null;
    sweep = config.loops.sweep ? loop("sweep", paced(POLL.sweep), () => service.sweep(), log, abort.signal) : null;
    // Forward-shadow engine: the scanner wakes this service after new daily candles; the first check runs at start.
    engineLoop = config.engine !== null && config.strategyEngineEnabled ? loop("engine", 5 * 60_000, async () => {
      const r = await engine.tick();
      if (r.started || (r.reason !== "not_due" && r.reason !== "running_here")) log("engine_check", r);
    }, log, abort.signal) : null;
    // VIE-001 V2 baseline observations (research): off unless SPATIUM_BASELINE_ENGINE_ENABLED=true. The child uses the dedicated engine DB login; the product role remains unable to access schema vie.
    baselineLoop = config.engine !== null && config.baselineEngineEnabled ? loop("baseline", 5 * 60_000, async () => {
      const r = await engine.baselineTick();
      if (r.started) log("baseline_engine_check", r);
    }, log, abort.signal) : null;
    if (config.engine === null) log("engine_disabled", { reason: "SPATIUM_ENGINE_DB_USER/PASSWORD not set" });
    else if (!config.strategyEngineEnabled) log("strategy_engine_disabled", { reason: "SPATIUM_STRATEGY_ENGINE_ENABLED is false (default); retired S05 strategy is not executed" });
    if (config.engine !== null && !config.baselineEngineEnabled) log("baseline_engine_disabled", { reason: "SPATIUM_BASELINE_ENGINE_ENABLED is false (default)" });
  })();
  return {
    async stop(): Promise<void> {
      abort.abort();
      await new Promise<void>(r => server.close(() => r()));
      await ready;
      await Promise.all([updates?.done, delivery?.done, fanOut?.done, marketAlerts?.done, sweep?.done, engineLoop?.done, baselineLoop?.done]);
      await engine.stop();
      await (singleton as Singleton | null)?.release();
      await db.close();
    }
  };
}

export const SINGLETON_WAIT_MS = 180_000;
const SINGLETON_LOCK = "vie_app.product_runtime";

export interface Singleton { release(): Promise<void> }

/**
 * Hold a session-level advisory lock on a dedicated connection for the life of the process. Returns null if the
 * lock is not obtained within waitMs (or on abort). If the connection holding the lock fails, onLost is called so
 * the process exits and the platform restarts it; another instance can then take over.
 */
export async function holdSingleton(db: Database, log: Log, signal: AbortSignal, waitMs: number, onLost: () => void, retryMs = 5000): Promise<Singleton | null> {
  const deadline = Date.now() + waitMs;
  let logged = false;
  while (!signal.aborted) {
    try {
      const client = await db.pool.connect();
      const got = (await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS ok", [SINGLETON_LOCK])).rows[0]?.ok === true;
      if (got) {
        let released = false;
        client.on("error", () => { if (!released) onLost(); });
        return {
          async release(): Promise<void> {
            released = true;
            try { await client.query("SELECT pg_advisory_unlock(hashtext($1))", [SINGLETON_LOCK]); } catch { /* the session ends below either way */ }
            client.release();
          }
        };
      }
      client.release();
      if (!logged) { log("singleton_waiting", { retryMs }); logged = true; }
    } catch (e) {
      log("singleton_error", { error: (e instanceof Error ? e.message : String(e)).slice(0, 200) });
    }
    if (Date.now() + retryMs > deadline) return null;
    await new Promise<void>(resolve => { const t = setTimeout(resolve, retryMs); signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true }); });
  }
  return null;
}

/**
 * Staging and production refuse to start with a database role that is a superuser, can use the research schema
 * `vie`, or is not a member of vie_product_app (migration 013): the runtime must use its own least-privilege login.
 */
export async function verifyRuntimeRole(db: Database): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const r = (await db.query<{ su: boolean; vie: boolean; member: boolean }>(
    `SELECT r.rolsuper AS su,
            CASE WHEN EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'vie') THEN has_schema_privilege('vie', 'USAGE') ELSE false END AS vie,
            CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN pg_has_role(current_user, 'vie_product_app', 'MEMBER') ELSE false END AS member
       FROM pg_roles r WHERE r.rolname = current_user`)).rows[0];
  if (r === undefined) return { ok: false, reason: "current role not found" };
  if (r.su) return { ok: false, reason: "the runtime role is a superuser" };
  if (r.vie) return { ok: false, reason: "the runtime role can use schema vie (research data); use the vie_product_app login role" };
  if (!r.member) return { ok: false, reason: "the runtime role is not a member of vie_product_app (apply migration 013 and create the login role)" };
  return { ok: true };
}
