import { writeFileSync } from "node:fs";
import {
  compareNonNegativeDecimalStrings,
  subtractNonNegativeDecimalStrings,
  type NonNegativeDecimalString,
  type ProductType,
  type Venue,
  type VenueInstrumentIdentity
} from "@vie-mavi/domain";
import {
  HealthRegistry,
  IngestionRuntime,
  activityRefusal,
  systemClock,
  type AggregateSink,
  type WindowCommit
} from "@vie-mavi/ingestion";
import { RightsRepository, streamKindFor } from "@vie-mavi/persistence";
import { loadConfig } from "./config.js";
import { JsonLogger, wsFactory } from "./runtime-support.js";
import { createDatabase, createPublicDataClients } from "./services.js";

/**
 * OPT-IN, NON-PRODUCTION live verification. It connects to the real public
 * exchange endpoints, runs the production pipeline code with an in-memory
 * sink (no database writes), and reconciles fully covered one-minute windows
 * against the exchange's own 1m klines. The output is evidence for owner
 * review (e.g. the trade_kline_reconciliation quantity-unit approval); it is
 * not an approval and does not enable ingestion.
 */

function signedDifference(a: NonNegativeDecimalString, b: NonNegativeDecimalString): string {
  return compareNonNegativeDecimalStrings(a, b) >= 0
    ? subtractNonNegativeDecimalStrings(a, b)
    : "-" + subtractNonNegativeDecimalStrings(b, a);
}

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf("--" + name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (value !== undefined) return value;
  if (fallback !== undefined) return fallback;
  throw new Error("--" + name + " is required.");
}

async function main(): Promise<void> {
  if (process.env.VIE_LIVE_VERIFICATION !== "1") {
    throw new Error("Refusing to run: set VIE_LIVE_VERIFICATION=1 to confirm an opt-in live public-data check.");
  }
  const venue = arg("venue") as Venue;
  const productType = arg("product") as ProductType;
  const symbol = arg("symbol");
  const durationSeconds = Number(arg("duration-seconds", "180"));
  if (venue !== "binance" && venue !== "bybit") throw new Error("--venue must be binance or bybit.");
  if (productType !== "spot" && productType !== "linear_perpetual") throw new Error("--product must be spot or linear_perpetual.");
  if (!Number.isInteger(durationSeconds) || durationSeconds < 90 || durationSeconds > 3_600) throw new Error("--duration-seconds must be 90..3600.");

  // Rights gate before any connection: a live public stream is forward data. It needs a current, approved
  // private_forward_research trades entitlement for this venue/product (and, for Bybit, the API-terms
  // written permission for data-integrity observation). A reachable endpoint is never a licence.
  if (process.env.DATABASE_URL === undefined || process.env.DATABASE_URL === "") {
    throw new Error("Refusing to run: DATABASE_URL is required to check the rights register before contacting the exchange.");
  }
  const rightsConfig = loadConfig({ ...process.env, VIE_MODE: "safe" });
  const rightsDb = createDatabase(rightsConfig, new JsonLogger(rightsConfig.logLevel, { service: "vie-verify-live" }));
  try {
    const snapshots = await new RightsRepository(rightsDb).sourceSnapshots();
    for (const activity of ["trade_stream_validation", "feed_quality_observation"] as const) {
      const refusal = activityRefusal({ activity, provider: venue, venue, productType, atMs: Date.now() }, snapshots);
      if (refusal !== null) throw new Error("Refusing to run (" + activity + "): " + refusal + ". No connection was opened.");
    }
  } finally {
    await rightsDb.close();
  }

  const config = loadConfig({ ...process.env, VIE_MODE: "safe", DATABASE_URL: "" });
  const logger = new JsonLogger(config.logLevel, { service: "vie-verify-live" });
  const clients = createPublicDataClients(config, logger);
  const startedAt = new Date().toISOString();

  const metadata = (await clients.metadata.getCandidates([{ venue, productType, symbol }])).get(venue + ":" + productType + ":" + symbol);
  if (metadata === undefined || metadata.status === "error") {
    throw new Error("Metadata retrieval failed: " + (metadata?.status === "error" ? metadata.errorKind + ": " + metadata.message : "no result"));
  }
  const candidate = metadata.candidate;
  // Verification-only identity. Source quantity is ASSUMED base-asset for the
  // purpose of measuring it against the exchange kline base volume.
  const identity: VenueInstrumentIdentity = {
    venue, productType, venueInstrumentId: symbol,
    canonicalInstrumentId: candidate.canonicalInstrumentId,
    baseAsset: candidate.baseAsset, quoteAsset: candidate.quoteAsset, settlementAsset: candidate.settlementAsset,
    sourceQuantityUnit: "base_asset", contractSizeInBaseAsset: null,
    mappingVersion: "verification-only-not-approved"
  };

  const commits: WindowCommit[] = [];
  const sink: AggregateSink = {
    commitWindow: async commit => { commits.push(commit); return "inserted"; },
    markLateEvent: async () => undefined
  };
  const health = new HealthRegistry(Date.now());
  const runtime = new IngestionRuntime({
    mappings: [{ mappingId: "verification", identity, streamKind: streamKindFor(venue, productType), checkpoint: null }],
    endpoints: config.streams,
    socketFactory: wsFactory,
    history: clients.history,
    sink,
    clock: systemClock,
    health,
    logger,
    pipelineConfig: { finalizeGraceMs: 10_000 },
    onFatal: reason => logger.log("error", "verification_fatal", { reason })
  });
  runtime.start();
  await new Promise(resolve => setTimeout(resolve, durationSeconds * 1_000 + 15_000));
  const connection = runtime.connection(streamKindFor(venue, productType));
  const connectionSummary = {
    finalState: connection?.state ?? "none",
    reconnects: connection?.reconnectCount ?? 0,
    lastDisconnectReason: connection?.disconnectReason ?? null
  };
  await runtime.stop(5_000);

  const complete = commits.filter(commit => commit.aggregate.coverageState === "complete");
  const windows = [];
  if (complete.length > 0) {
    const first = complete[0]?.aggregate.windowStartMs ?? 0;
    const last = complete.at(-1)?.aggregate.windowStartMs ?? 0;
    const klines = await clients.history.getOneMinuteKlines(venue, productType, symbol, first, last);
    for (const commit of complete) {
      const aggregate = commit.aggregate;
      const kline = klines.find(item => item.openTimeMs === aggregate.windowStartMs);
      const tradeBase = aggregate.baseQuantity;
      const tradeQuote = aggregate.quoteTurnover;
      windows.push({
        windowStart: new Date(aggregate.windowStartMs).toISOString(),
        tradeCount: aggregate.tradeCount,
        klineTradeCount: kline?.tradeCount ?? null,
        tradeDerivedSourceQuantity: tradeBase,
        klineBaseVolume: kline?.baseVolume ?? null,
        sourceQuantityMinusKlineBase: tradeBase !== null && kline !== undefined ? signedDifference(tradeBase, kline.baseVolume) : null,
        tradeDerivedQuoteTurnover: tradeQuote,
        klineQuoteTurnover: kline?.quoteTurnover ?? null,
        quoteMinusKlineQuote: tradeQuote !== null && kline !== undefined ? signedDifference(tradeQuote, kline.quoteTurnover) : null,
        rpiClassification: aggregate.rpiClassificationStatus,
        exactBaseMatch: tradeBase !== null && kline !== undefined && compareNonNegativeDecimalStrings(tradeBase, kline.baseVolume) === 0
      });
    }
  }

  const report = {
    label: "LIVE PUBLIC-DATA VERIFICATION - opt-in, non-production, owner review required",
    startedAt,
    finishedAt: new Date().toISOString(),
    venue, productType, symbol,
    endpoints: { rest: config.rest, streams: config.streams },
    metadataCandidate: candidate,
    assumedSourceQuantityUnitForMeasurement: "base_asset",
    connection: connectionSummary,
    health: health.snapshot(Date.now()).mappings,
    windowsFinalized: commits.map(commit => ({
      windowStart: new Date(commit.aggregate.windowStartMs).toISOString(),
      coverage: commit.aggregate.coverageState,
      coveredMs: commit.aggregate.coveredDurationMs,
      tradeCount: commit.aggregate.tradeCount,
      reasons: commit.aggregate.qualityReasons
    })),
    gaps: commits.flatMap(commit => commit.gaps),
    klineReconciliation: windows,
    summary: {
      completeWindows: complete.length,
      exactBaseMatches: windows.filter(window => window.exactBaseMatch).length
    }
  };
  const out = process.argv.includes("--out") ? arg("out") : null;
  const text = JSON.stringify(report, null, 2);
  if (out !== null) writeFileSync(out, text + "\n");
  process.stdout.write(text + "\n");
}

main().catch(error => {
  process.stderr.write("verify-live failed: " + (error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
