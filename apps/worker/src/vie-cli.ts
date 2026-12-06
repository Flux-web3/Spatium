import { TIMEFRAME_MS } from "@vie-mavi/domain";
import {
  FEATURE_DEFINITIONS,
  FEATURE_ENGINE_VERSION,
  FEATURE_TIMEFRAMES,
  FIXTURE_DAYS,
  FIXTURE_EVAL_DAY_START,
  FIXTURE_T0,
  MARKET_ANOMALY_CLASSES,
  DATA_QUALITY_ANOMALY_CLASSES,
  anomalyPolicyHash,
  barsFromAggregates,
  featureDefinitionHash,
  featureRegistryHash,
  fixtureAggregates,
  fixtureIdentity,
  proposedAnomalyPolicy,
  runStage7,
  stage7FixtureUniverse,
  stage7Report,
  validateRegistry,
  type DataClass,
  type FeatureSeries,
  type FeatureTimeframe,
  type Stage7Result
} from "@vie-mavi/features";
import { AggregateReader, AnomalyRepository, FeatureRepository, type Database } from "@vie-mavi/persistence";
import type { CliHelpers } from "./baseline-cli.js";

/**
 * VIE-006 Stage 7 commands: feature registry, feature computation, replay,
 * anomaly scanning and readiness. Offline fixture commands never open a
 * network or database connection. Nothing here contacts an exchange, enables
 * collection, Telegram or publication; anomaly events are research
 * observations with notification permanently suppressed.
 */
export const VIE_USAGE = `VIE-006 volume intelligence (RESEARCH OBSERVATIONS ONLY; no exchange access; notification disabled)
  vie:features:registry                                   Feature definitions, versions and hashes (offline)
  vie:features:compute --timeframe <1m|5m|15m|1h|4h> (--fixture stage7 | --mapping-id <id>[,<id>...] --from <iso> --to <iso>) [--persist true]
                                                          Compute features (fixture: offline unless --persist); prints the report and hashes
  vie:features:replay  --timeframe <tf> (--fixture stage7 | --mapping-id <ids> --from <iso> --to <iso>)   Recompute twice and compare result hashes (and stored observations)
  vie:features:report  --scope-key <key> --timeframe <tf> --from <iso> --to <iso>          Stored observations for one scope (needs DB)
  vie:anomalies:scan   --timeframe <tf> (--fixture stage7 | --mapping-id <ids> --from <iso> --to <iso>) [--persist true] [--correction true]
  vie:anomalies:report [--scope-key <key>] [--class <class>]                                Stored anomaly events with projection check (needs DB)
  vie:anomalies:history --event-id <id>                                                     Append-only lifecycle history of one event (needs DB)
  vie:stage7:readiness [--offline true]                                                     What is implemented vs blocked (no performance claims)`;

const LABEL = "VIE market intelligence — RESEARCH OBSERVATIONS ONLY; not trading signals; provisional thresholds; notification disabled";

export function isOfflineVieCommand(command: string, flags: Map<string, string>): boolean {
  if (command === "vie:features:registry") return true;
  if (command === "vie:stage7:readiness") return flags.get("offline") === "true";
  if (["vie:features:compute", "vie:features:replay", "vie:anomalies:scan"].includes(command)) return flags.get("fixture") !== undefined && flags.get("persist") !== "true";
  return false;
}

function timeframeOf(flags: Map<string, string>): FeatureTimeframe {
  const tf = flags.get("timeframe") ?? "1h";
  if (!(FEATURE_TIMEFRAMES as readonly string[]).includes(tf)) throw new Error("--timeframe must be one of " + FEATURE_TIMEFRAMES.join(", ") + " (1d is not a VIE feature timeframe).");
  return tf as FeatureTimeframe;
}

function fixtureRun(flags: Map<string, string>): Stage7Result {
  if (flags.get("fixture") !== "stage7") throw new Error("--fixture must be 'stage7'.");
  const tf = timeframeOf(flags);
  const range = { fromMs: FIXTURE_T0, toMs: FIXTURE_T0 + FIXTURE_DAYS * 86_400_000 };
  const series = stage7FixtureUniverse().map(s => barsFromAggregates(fixtureIdentity(s), fixtureAggregates(s), tf, range));
  return runStage7({ series, fromMs: FIXTURE_EVAL_DAY_START, toMs: range.toMs });
}

function registryView(): Record<string, unknown> {
  validateRegistry();
  return {
    label: "VIE feature registry — every parameter is PROVISIONAL (not owner-approved)",
    engineVersion: FEATURE_ENGINE_VERSION, registryHash: featureRegistryHash(), anomalyPolicy: { version: proposedAnomalyPolicy().version, hash: anomalyPolicyHash(proposedAnomalyPolicy()), status: "provisional", notificationAllowed: false },
    features: FEATURE_DEFINITIONS.map(d => ({ featureId: d.featureId, version: d.version, group: d.group, hash: featureDefinitionHash(d), inputKinds: d.inputKinds, timeframes: d.timeframes,
      parameters: d.parameters, parameterStatus: d.parameterStatus, use: d.use, formula: d.formula, suppressionReasons: d.suppressionReasons })),
    anomalyClasses: { market: MARKET_ANOMALY_CLASSES, dataQuality: DATA_QUALITY_ANOMALY_CLASSES }
  };
}

export function runOfflineVieCommand(command: string, flags: Map<string, string>, h: Pick<CliHelpers, "print">): boolean {
  switch (command) {
    case "vie:features:registry":
      h.print(registryView());
      return true;
    case "vie:features:compute":
    case "vie:anomalies:scan": {
      const r = fixtureRun(flags);
      const report = stage7Report(r);
      h.print({ label: LABEL + " — DETERMINISTIC SYNTHETIC FIXTURES (not market data; not evidence)", persisted: false,
        ...(command === "vie:features:compute" ? { ...report, anomalies: { total: r.events.length, byClass: (report["anomalies"] as Record<string, unknown>)["byClass"] } } : report) });
      return true;
    }
    case "vie:features:replay": {
      const a = fixtureRun(flags);
      const b = fixtureRun(flags);
      h.print({ label: LABEL + " — fixture replay", identical: a.resultHash === b.resultHash, resultHash: a.resultHash, observations: a.observations.length, events: a.events.length });
      if (a.resultHash !== b.resultHash) process.exitCode = 1;
      return true;
    }
    case "vie:stage7:readiness":
      h.print(readiness(null));
      return true;
    default:
      return false;
  }
}

function readiness(db: { mappings: number; approvedMappings: number; aggregates: number; nonFixtureAggregates: number; withBreakdown: number; observations: number; events: number } | null): Record<string, unknown> {
  return {
    schema: "vie-stage7-readiness-v1",
    label: "Stage 7 readiness — software status is not market-data approval",
    codeImplemented: { featureRegistry: true, features: FEATURE_DEFINITIONS.length, anomalyClasses: MARKET_ANOMALY_CLASSES.length + DATA_QUALITY_ANOMALY_CLASSES.length, persistence: "migrations 011-012", cli: true },
    testsPassed: "see CI for this commit (unit, PostgreSQL 17 integration, migrations); not asserted by this command",
    sourceMappingsEligible: db === null ? "unknown_offline" : { mappings: db.mappings, approved: db.approvedMappings },
    dataRightsApproved: "no_source_approved_for_collection (rights register v2; see rights:list)",
    realDataAvailable: db === null ? "unknown_offline" : { tradeAggregates: db.aggregates, withAggressorBreakdown: db.withBreakdown, notFixtureLabelled: db.nonFixtureAggregates, note: "no qualified real-market history has been collected" },
    featureCoverage: db === null ? "fixture_only" : { storedObservations: db.observations },
    operationalDependencies: { exchangeCollection: "disabled", liveStreams: "not_started", telegram: "disabled", deployment: "none" },
    anomalyEvidenceQuality: db === null ? "fixture_only: software behaviour, not evidence" : { storedEvents: db.events, evidence: "fixture or unqualified; not validated" },
    publicationPermitted: false,
    thresholds: "provisional; no owner decision recorded",
    blockers: ["rights-approved trade source and instrument allowlist", "authorized live feed validation and regional connectivity", "real-data coverage for BTCUSDT/ETHUSDT/SOLUSDT", "owner decisions on VIE-001 and anomaly thresholds"]
  };
}

async function dbSeries(db: Database, flags: Map<string, string>, h: CliHelpers): Promise<{ series: FeatureSeries[]; fromMs: number; toMs: number }> {
  const tf = timeframeOf(flags);
  const tfMs = TIMEFRAME_MS[tf];
  const fromMs = h.isoMs(h.required(flags, "from"), "--from");
  const toMs = h.isoMs(h.required(flags, "to"), "--to");
  if (fromMs % tfMs !== 0 || toMs % tfMs !== 0 || toMs <= fromMs || toMs - fromMs > 31 * 86_400_000) throw new Error("--from/--to must be aligned to " + tf + " and span (0, 31] days.");
  const reader = new AggregateReader(db);
  const historyFrom = fromMs - 8 * 86_400_000; // seven-day baseline + session scope
  const series: FeatureSeries[] = [];
  for (const id of h.required(flags, "mapping-id").split(",").map(s => s.trim()).filter(Boolean)) {
    const info = await reader.mapping(id);
    if (!info.approved) throw new Error("Mapping " + id + " is not approved; features are computed only for approved mappings.");
    const aggregates = await reader.load(info, historyFrom, toMs);
    // Data class: aggregates written by the fixture adapter are fixtures; everything else is treated as exchange-derived and UNQUALIFIED.
    const fixture = aggregates.length > 0 && aggregates.every(a => a.adapterVersions.every(v => v.startsWith("fixture")));
    const dataClass: DataClass = fixture ? "fixture" : "exchange";
    series.push(barsFromAggregates({ seriesKind: "trade_aggregate", seriesRef: info.mappingId, venue: info.venue, productType: info.productType, instrument: info.venueInstrumentId,
      quoteAsset: info.quoteAsset, mappingVersion: info.mappingVersion, dataClass }, aggregates, tf, { fromMs: historyFrom, toMs }));
  }
  return { series, fromMs, toMs };
}

export async function runVieCommand(db: Database, command: string, flags: Map<string, string>, h: CliHelpers): Promise<boolean> {
  if (!command.startsWith("vie:")) return false;
  const features = new FeatureRepository(db);
  const anomalies = new AnomalyRepository(db);
  const compute = async (): Promise<Stage7Result> => {
    if (flags.get("fixture") !== undefined) return fixtureRun(flags);
    const s = await dbSeries(db, flags, h);
    return runStage7({ series: s.series, fromMs: s.fromMs, toMs: s.toMs });
  };
  const persist = async (r: Stage7Result, withEvents: boolean): Promise<Record<string, unknown>> => {
    const defs = await features.registerDefinitions(FEATURE_DEFINITIONS, h.actor);
    const obs = await features.saveObservations(r.observations);
    if (!withEvents) return { definitions: defs, observations: obs };
    await anomalies.registerPolicy(proposedAnomalyPolicy(), h.actor);
    return { definitions: defs, observations: obs, events: await anomalies.persistEvents(r.events, { correction: flags.get("correction") === "true" }) };
  };
  switch (command) {
    case "vie:features:registry":
      h.print(registryView());
      return true;
    case "vie:features:compute":
    case "vie:anomalies:scan": {
      const r = await compute();
      const stored = flags.get("persist") === "true" ? await persist(r, command === "vie:anomalies:scan") : "not_persisted";
      h.print({ label: LABEL, persisted: stored, ...stage7Report(r) });
      return true;
    }
    case "vie:features:replay": {
      const a = await compute();
      const b = await compute();
      let storedMatches: number | null = null;
      let storedDiffers: number | null = null;
      if (flags.get("fixture") === undefined) {
        storedMatches = 0;
        storedDiffers = 0;
        for (const o of a.observations) {
          const row = (await db.query<{ observation_hash: string }>("SELECT observation_hash FROM vie.feature_observations WHERE identity_hash = $1", [o.identityHash])).rows[0];
          if (row === undefined) continue;
          if (row.observation_hash === o.observationHash) storedMatches += 1; else storedDiffers += 1;
        }
      }
      h.print({ label: LABEL + " — replay", identical: a.resultHash === b.resultHash, resultHash: a.resultHash, storedObservationsMatching: storedMatches, storedObservationsDiffering: storedDiffers });
      if (a.resultHash !== b.resultHash || (storedDiffers ?? 0) > 0) process.exitCode = 1;
      return true;
    }
    case "vie:features:report": {
      const tf = timeframeOf(flags);
      h.print({ label: LABEL, scopeKey: h.required(flags, "scope-key"), timeframe: tf,
        observations: await features.loadObservations(h.required(flags, "scope-key"), tf, h.isoMs(h.required(flags, "from"), "--from"), h.isoMs(h.required(flags, "to"), "--to")) });
      return true;
    }
    case "vie:anomalies:report": {
      const filter: { scopeKey?: string; anomalyClass?: string } = {};
      const sk = flags.get("scope-key");
      const cl = flags.get("class");
      if (sk !== undefined) filter.scopeKey = sk;
      if (cl !== undefined) filter.anomalyClass = cl;
      h.print({ label: LABEL, events: await anomalies.list(filter) });
      return true;
    }
    case "vie:anomalies:history":
      h.print({ label: LABEL, eventId: h.required(flags, "event-id"), history: await anomalies.history(h.required(flags, "event-id")) });
      return true;
    case "vie:stage7:readiness": {
      const q = async (sql: string): Promise<number> => Number((await db.query<{ n: string }>(sql)).rows[0]!.n);
      h.print(readiness({
        mappings: await q("SELECT count(*)::text AS n FROM vie.venue_instrument_mappings"),
        approvedMappings: await q("SELECT count(*)::text AS n FROM vie.venue_instrument_mappings WHERE approved_at IS NOT NULL"),
        aggregates: await q("SELECT count(*)::text AS n FROM vie.market_aggregates_1m WHERE provenance = 'trade_derived'"),
        nonFixtureAggregates: await q("SELECT count(*)::text AS n FROM vie.market_aggregates_1m WHERE provenance = 'trade_derived' AND NOT adapter_versions::text LIKE '%fixture%'"),
        withBreakdown: await q("SELECT count(*)::text AS n FROM vie.market_aggregates_1m WHERE aggressor_classification_status IS NOT NULL"),
        observations: await q("SELECT count(*)::text AS n FROM vie.feature_observations"),
        events: await q("SELECT count(*)::text AS n FROM vie.anomaly_events")
      }));
      return true;
    }
    default:
      return false;
  }
}
