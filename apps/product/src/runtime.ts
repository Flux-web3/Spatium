import { Database } from "@vie-mavi/persistence";
import { FakePaymentProvider, FixedWindowLimiter, PostgresProductData, PostgresProductStore, ProductService, SendPacer, loadProductContract, type PaymentProvider } from "@vie-mavi/product";
import { BotApi, TelegramStarsProvider } from "./bot-api.js";
import type { RuntimeConfig } from "./config.js";
import { createProductServer, loadStaticBundle } from "./server.js";
import { deliver, loop, processUpdates, type Log } from "./workers.js";

/** Wire the product runtime: one service instance shared by the HTTP API, the webhook processor and the alert loops. */
export function buildService(config: RuntimeConfig, db: Database, now: () => number = Date.now): { service: ProductService; api: BotApi | null } {
  const contract = loadProductContract();
  const api = config.product.botToken === null ? null : new BotApi(config.product.botToken, config.product.environment === "telegram_test");
  const payments: PaymentProvider | null = api !== null ? new TelegramStarsProvider(api) : config.product.environment === "test" ? new FakePaymentProvider("test") : null;
  const service = new ProductService(contract, new PostgresProductStore(db), new PostgresProductData(db), payments, config.product, api, now);
  return { service, api };
}

export function startRuntime(config: RuntimeConfig, log: Log): { stop(): Promise<void> } {
  const db = new Database({ connectionString: config.databaseUrl, sslMode: config.sslMode, maxConnections: 8, applicationName: "vie-product", onPoolError: e => log("pool_error", { error: e.message.slice(0, 200) }) });
  const { service, api } = buildService(config, db);
  const abort = new AbortController();
  const pacer = new SendPacer();
  const updates = config.loops.updates ? loop("updates", 500, () => processUpdates(service, log), log, abort.signal) : null;
  const delivery = config.loops.delivery ? loop("delivery", 1000, () => deliver(service, api, pacer, log), log, abort.signal) : null;
  const fanOut = config.loops.fanOut ? loop("fanout", 30_000, () => service.fanOut(), log, abort.signal) : null;
  const sweep = config.loops.sweep ? loop("sweep", 60_000, () => service.sweep(), log, abort.signal) : null;
  const server = createProductServer({ service, limiter: new FixedWindowLimiter(service.contract.rateLimits), webhookSecret: config.webhookSecret, bundle: loadStaticBundle(config.staticDir),
    trustProxy: config.trustProxy, onUpdateStored: () => updates?.kick(), log });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.listen(config.port, config.host, () => log("product_listening", { host: config.host, port: config.port, environment: config.product.environment, botConfigured: api !== null }));
  return {
    async stop(): Promise<void> {
      abort.abort();
      await new Promise<void>(r => server.close(() => r()));
      await Promise.all([updates?.done, delivery?.done, fanOut?.done, sweep?.done]);
      await db.close();
    }
  };
}
