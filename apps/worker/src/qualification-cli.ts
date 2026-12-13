import { readFileSync } from "node:fs";
import { TIMEFRAME_MS, type Candle, type ProductType, type TradeObservation, type Venue } from "@vie-mavi/domain";
import {
  CandleCollector,
  SharedRatePacer,
  activityRefusal,
  buildTradeFeedReport,
  reconcileTradesWithKlines,
  systemClock,
  type CollectionMode,
  type QualificationActivity
} from "@vie-mavi/ingestion";
import {
  CandleRepository,
  PERMISSION_KEYS,
  QualificationRepository,
  RightsRepository,
  type CandleSeriesRecord,
  type Database,
  type Permission,
  type PermissionKey,
  type Purpose,
  type RightsStatus
} from "@vie-mavi/persistence";
import {
  assertProtocolWindow,
  assessS05Eligibility,
  buildCoverageReport,
  hashObject,
  protocolHash,
  protocolWindows,
  validateProtocol,
  type S05Protocol
} from "@vie-mavi/research";
import type { WorkerConfig } from "./config.js";
import { dataClassOf, OFFICIAL_KLINE_ENDPOINT_PREFIXES } from "./performance-service.js";
import type { JsonLogger } from "./runtime-support.js";
import { createCandleClient, createPublicDataClients } from "./services.js";

/**
 * Market-data rights and real-data qualification commands (SPATIUM Phase 3).
 * NON-PRODUCTION. Every command that would contact a provider prints its plan
 * (provider, venue, product, dataset, entitlement, purpose, mode, terms
 * version, persistence) and refuses unless the exact entitlement is approved
 * and current. Nothing here approves anything on its own.
 */
export interface CliHelpers {
  readonly required: (flags: Map<string, string>, name: string) => string;
  readonly isoMs: (value: string, name: string) => number;
  readonly print: (value: unknown) => void;
  readonly actor: string;
  readonly now: number;
}

export const QUALIFICATION_USAGE = `Market-data rights and qualification (NON-PRODUCTION; nothing here enables collection by itself)
  rights:operating-profile --territory <CC> --location-label <text> --location-kind <owner_local|cloud_region|ci|test>
  rights:sync-register --file config/market-data-rights-register.v2.json --territory <CC>   Record each source's CURRENT state (never approves)
  rights:list | rights:history --entitlement-id <id> | rights:show --entitlement-id <id>
  rights:record-terms-review --entitlement-id <id> --reviewer <name> --terms-document <title@version> --terms-retrieved-at <iso>
              --document-hash <sha256> --status <pending_terms_review|pending_written_clarification|owner_acceptance_required|restricted>
              --note <text> [--<permission> <value> ...]
  rights:record-clarification --entitlement-id <id> --reference <stored-correspondence-ref> --received-at <iso> --summary <text>
  rights:decide --entitlement-id <id> --status <approved|restricted|rejected|revoked|suspended|expired|...> --reviewer <name> --note <text>
              [--review-due-days <1-366>] [--evidence-uri <uri>] [--terms-document <t>] [--terms-retrieved-at <iso>] [--document-hash <sha256>]
              [--storage|--retention|--historical-backtesting|--forward-research|--internal-signal|--derived-data|--internal-display|
               --third-party-display|--redistribution|--commercial-use|--service-monitoring <permission>]
  rights:accept-risk --entitlement-id <id> --owner <name> --statement <text> --review-due-days <1-366> --evidence-uri <uri>
              Owner risk acceptance (migration 017): approves a scanner source (binance/bybit klines public_rest) for
              private_forward_research, internal_display or third_party_display on the owner's written decision WITHOUT a
              terms review; recorded and shown as such, never as a terms approval
  rights:revoke --entitlement-id <id> --reason <text>        Revoke and disable every series using it (source disable)
  rights:check --series-id <id> [--mode historical|forward]  Collection and publication refusals for a series
  rights:activity --activity <historical_collection|forward_collection|trade_stream_validation|connectivity_probe|feed_quality_observation|service_benchmark>
              --venue <v> --product <p>                       Provider-specific activity policy (Bybit API Terms 6.6 etc.)
  candles:series ... [--purpose historical|forward]          (historical and forward collection are separate series)
  candles:plan --series-id <id> --mode historical|forward    What a collection would contact, under which entitlement (no request sent)
  candles:backfill --series-id <id> --from <iso> --until <iso> [--max-pages <n>]   Resumable historical backfill (re-run to resume)
  candles:collect --series-id <id> --mode historical|forward [--from <iso>] [--until <iso>]
  qualify:coverage --series-id <id>                          Deterministic coverage report + data snapshot (stored once per content)
  snapshot:create --series-id <id>                           Alias of qualify:coverage
  s05:readiness --series-id <id> --protocol config/s05-real-data-protocol.v1.json
  qualify:trades --file <trades.jsonl> [--klines-series-id <id> --capture-start <iso> --capture-end <iso>]   Offline trade-feed report
  qualify:connectivity --venue <v> --product <p>             Refuses unless the register permits connectivity testing for that source
  qualify:benchmark --venue <v> --product <p>                API service benchmarking: refused without written permission; not implemented
  quality:daily --date <YYYY-MM-DD>                          Daily forward data-quality report (stored, hashed)
  endpoint:blocks | endpoint:clear-block --origin <https://host> --reason <text>
`;

const RIGHTS_STATUSES: readonly RightsStatus[] = ["unknown", "pending", "pending_terms_review", "pending_written_clarification", "owner_acceptance_required",
  "approved", "restricted", "rejected", "suspended", "expired", "revoked"];
const PERMISSION_VALUES: readonly Permission[] = ["permitted", "not_permitted", "pending_terms_review", "pending_written_clarification", "owner_acceptance_required", "not_assessed"];

function flagName(key: PermissionKey): string {
  return key.replace(/[A-Z]/gu, c => "-" + c.toLowerCase());
}

function permissionFlags(flags: Map<string, string>): Partial<Record<PermissionKey, Permission>> {
  const out: Partial<Record<PermissionKey, Permission>> = {};
  for (const key of PERMISSION_KEYS) {
    const value = flags.get(flagName(key));
    if (value === undefined) continue;
    if (!(PERMISSION_VALUES as readonly string[]).includes(value)) throw new Error("--" + flagName(key) + " must be one of " + PERMISSION_VALUES.join(", "));
    out[key] = value as Permission;
  }
  return out;
}

function sha256Flag(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (!/^[0-9a-f]{64}$/u.test(value)) throw new Error("--document-hash must be a lowercase SHA-256 hex digest.");
  return value;
}

function modeOf(value: string | undefined): CollectionMode {
  if (value !== "historical" && value !== "forward") throw new Error("--mode must be historical or forward.");
  return value;
}

// ---------------------------------------------------------------------------
// Register sync (v2)
// ---------------------------------------------------------------------------
interface RegisterDocument { readonly documentId: string; readonly title: string; readonly version?: string; readonly lastUpdated?: string; readonly retrievedAt?: string; readonly status: string }
interface RegisterSource {
  readonly sourceId: string; readonly provider: string; readonly legalEntity: string; readonly venue: string; readonly productType: string; readonly dataset: string;
  readonly dataType: string; readonly accessChannel: string; readonly endpoints: readonly string[]; readonly termsDocuments: readonly string[];
  readonly intendedPurposes: readonly string[]; readonly permissionState: string; readonly permissions: Record<string, string>;
  readonly geographicRestrictions: string | null; readonly attributionObligations: string | null; readonly clarificationRequired: string | null;
}
export interface RightsRegisterFile {
  readonly registerVersion: string;
  readonly documents: readonly RegisterDocument[];
  readonly sources: readonly RegisterSource[];
}

/** Map a register permission state onto an entitlement status. "approved_*" is refused: approvals are owner decisions. */
export function registerStateToStatus(state: string): RightsStatus {
  if (state.startsWith("approved")) throw new Error("Register sync never approves (" + state + "); use rights:decide with evidence.");
  if (state === "revoked" || state === "expired" || state === "restricted" || state === "unknown" || state === "pending_terms_review"
    || state === "pending_written_clarification" || state === "owner_acceptance_required") return state;
  throw new Error("Unknown register permission state " + state);
}

export async function syncRightsRegister(db: Database, file: RightsRegisterFile, territory: string): Promise<{ recorded: number; existing: number; skipped: readonly string[]; rows: readonly { sourceId: string; purpose: string; status: string; entitlementId: string }[] }> {
  if (file.registerVersion !== "spatium-rights-register-v2") throw new Error("Unknown register version (expected spatium-rights-register-v2).");
  if (!/^[A-Z]{2}$/u.test(territory)) throw new Error("--territory must be an ISO 3166-1 alpha-2 code.");
  const repo = new RightsRepository(db);
  const docs = new Map(file.documents.map(d => [d.documentId, d]));
  let recorded = 0;
  let existing = 0;
  const skipped: string[] = [];
  const rows: { sourceId: string; purpose: string; status: string; entitlementId: string }[] = [];
  for (const source of file.sources) {
    const status = registerStateToStatus(source.permissionState);
    if (source.intendedPurposes.length === 0) {
      skipped.push(source.sourceId + " (no purpose requested: " + source.permissionState + ")");
      continue;
    }
    const read = source.termsDocuments.map(id => docs.get(id)).filter((d): d is RegisterDocument => d !== undefined && d.status === "retrieved");
    const termsVersion = read.length === 0
      ? "terms-not-retrieved:" + file.registerVersion
      : read.map(d => d.documentId + "@" + (d.version ?? "?") + ":" + (d.lastUpdated ?? "?")).join("+");
    for (const purpose of source.intendedPurposes) {
      const found = (await db.query<{ entitlement_id: string; rights_status: string }>(
        `SELECT entitlement_id, rights_status FROM vie.provider_entitlements WHERE provider = $1 AND venue = $2 AND product_type = $3 AND dataset = $4
           AND access_channel = $5 AND purpose = $6 AND territory_code = $7 AND terms_version = $8`,
        [source.provider, source.venue, source.productType, source.dataset, source.accessChannel, purpose, territory, termsVersion]
      )).rows[0];
      if (found !== undefined) {
        existing += 1;
        rows.push({ sourceId: source.sourceId, purpose, status: found.rights_status, entitlementId: found.entitlement_id });
        continue;
      }
      const p = source.permissions;
      const permissions = Object.fromEntries(PERMISSION_KEYS.map(k => [k, (p[k] ?? "not_assessed") as Permission])) as Record<PermissionKey, Permission>;
      const id = await repo.record({
        provider: source.provider, legalEntity: source.legalEntity, venue: source.venue as Venue, productType: source.productType as ProductType,
        dataset: source.dataset as "klines", dataType: source.dataType, accessChannel: source.accessChannel as "public_rest", endpoint: source.endpoints.join(" | "),
        purpose: purpose as Purpose, territoryCode: territory, termsVersion, termsDocument: read.length === 0 ? null : read.map(d => d.title).join("; "),
        termsEffectiveAtMs: read[0]?.lastUpdated === undefined ? null : Date.parse(read[0].lastUpdated + "T00:00:00Z"),
        termsRetrievedAtMs: read[0]?.retrievedAt === undefined ? null : Date.parse(read[0].retrievedAt + "T00:00:00Z"), documentHash: null,
        relevantClauses: [], registerSourceId: source.sourceId, status, permissions,
        territorialConstraints: source.geographicRestrictions, attributionObligations: source.attributionObligations, clarificationRequired: source.clarificationRequired,
        evidenceUri: "config/market-data-rights-register.v2.json#" + source.sourceId, reviewer: null, reviewedAtMs: null, reviewDueAtMs: null,
        effectiveAtMs: null, expiresAtMs: null, notes: "Recorded from " + file.registerVersion + " (not an approval)."
      });
      recorded += 1;
      rows.push({ sourceId: source.sourceId, purpose, status, entitlementId: id });
    }
  }
  return { recorded, existing, skipped, rows };
}

// ---------------------------------------------------------------------------
// Collection plan
// ---------------------------------------------------------------------------
export async function collectionPlan(db: Database, config: WorkerConfig, logger: JsonLogger, series: CandleSeriesRecord, mode: CollectionMode, atMs: number): Promise<Record<string, unknown>> {
  const entitlement = series.entitlementId === null ? null : await new RightsRepository(db).get(series.entitlementId);
  const endpoint = series.sourceKind === "exchange_rest" ? createCandleClient(config, createPublicDataClients(config, logger)).endpointFor(series.key) : null;
  return {
    provider: series.provider,
    venue: series.key.venue,
    product: series.key.productType,
    symbol: series.key.symbol,
    timeframe: series.key.timeframe,
    dataset: "klines",
    endpoint,
    mode,
    seriesPurpose: series.purpose,
    entitlementId: series.entitlementId,
    entitlementPermissionState: entitlement?.["permission_state"] ?? null,
    entitlementPurpose: entitlement?.["purpose"] ?? null,
    termsVersion: entitlement?.["terms_version"] ?? null,
    persistsData: true,
    refusal: await new RightsRepository(db).seriesCollectionRefusal(series.seriesId, mode, atMs),
    label: "NON-PRODUCTION qualification collection"
  };
}

// ---------------------------------------------------------------------------
// Coverage report + data snapshot
// ---------------------------------------------------------------------------
export async function generateCoverage(db: Database, seriesId: string): Promise<{ reportId: string; status: string; reportHash: string; report: unknown }> {
  const repo = new CandleRepository(db);
  const qual = new QualificationRepository(db);
  const series = await repo.getSeries(seriesId);
  const candles = await repo.loadCandles(series);
  const official = (await db.query<{ official: boolean | null; endpoints: string[] | null; as_of: Date | null }>(
    `SELECT bool_and(source_endpoint = ANY($2::text[])) AS official, array_agg(DISTINCT source_endpoint) AS endpoints, max(fetched_at) AS as_of
       FROM vie.market_candles WHERE series_id = $1`, [seriesId, OFFICIAL_KLINE_ENDPOINT_PREFIXES]
  )).rows[0];
  const conflicts = (await db.query<{ open_time: Date }>("SELECT DISTINCT open_time FROM vie.candle_conflicts WHERE series_id = $1 ORDER BY open_time", [seriesId])).rows;
  const entitlement = series.entitlementId === null ? null : await new RightsRepository(db).get(series.entitlementId);
  const totals = await qual.fetchTotals(seriesId);
  const dataClass = dataClassOf(series.sourceKind, official?.official === true);
  const { report, reportHash } = buildCoverageReport({
    seriesId, series: series.key, sourceKind: series.sourceKind, dataClass, provider: series.provider,
    rightsStatus: (entitlement?.["permission_state"] as string | undefined) ?? null,
    candles, fetchTotals: totals.pages === 0 ? null : totals, conflictOpenTimesMs: conflicts.map(c => c.open_time.getTime()),
    endpoints: official?.endpoints ?? [],
    // As-of is data-derived (latest fetch time), so identical data gives a byte-identical report.
    asOfMs: official?.as_of?.getTime() ?? 0
  });
  const saved = await qual.saveCoverageReport({ seriesId, reportVersion: report.reportVersion, asOfMs: official?.as_of?.getTime() ?? 0,
    integrityStatus: report.integrity.status, dataClass, dataSnapshotHash: report.dataSnapshotHash, report, reportHash });
  return { reportId: saved.reportId, status: saved.status, reportHash, report };
}

// ---------------------------------------------------------------------------
// S05 real-data gate (frozen protocol, coverage integrity, OOS guard)
// ---------------------------------------------------------------------------
export function loadProtocol(path: string): S05Protocol {
  const protocol = validateProtocol(JSON.parse(readFileSync(path, "utf8")) as S05Protocol);
  if (protocol.status !== "frozen") throw new Error("Real-data S05 runs need a frozen protocol (status 'frozen').");
  return protocol;
}

export async function s05Readiness(db: Database, series: CandleSeriesRecord, protocol: S05Protocol): Promise<Record<string, unknown>> {
  const qual = new QualificationRepository(db);
  const latest = await qual.latestCoverageReport(series.seriesId);
  const candles = await new CandleRepository(db).loadCandles(series);
  const currentSnapshot = latest === null ? null : buildCoverageReport({
    seriesId: series.seriesId, series: series.key, sourceKind: series.sourceKind, dataClass: "synthetic", provider: series.provider, rightsStatus: null,
    candles, fetchTotals: null, conflictOpenTimesMs: [], endpoints: [], asOfMs: 0
  }).report.dataSnapshotHash;
  const report = latest?.report as { integrity?: { status: "pass" | "fail"; failures: string[] }; dataClass?: string } | undefined;
  const reasons: string[] = [];
  if (latest === null) reasons.push("no_coverage_report:run_qualify_coverage_first");
  else if (latest.dataSnapshotHash !== currentSnapshot) reasons.push("coverage_report_stale:candles_changed_since_report");
  const eligibility = assessS05Eligibility(protocol, {
    integrityStatus: report?.integrity?.status ?? "fail", integrityFailures: report?.integrity?.failures ?? ["no_report"],
    dataClass: report?.dataClass ?? "unknown", firstCandleMs: candles[0]?.openTimeMs ?? null, lastCandleMs: candles.at(-1)?.openTimeMs ?? null,
    timeframe: series.key.timeframe
  });
  const windows = protocolWindows(protocol);
  return {
    seriesId: series.seriesId, venue: series.key.venue, product: series.key.productType, symbol: series.key.symbol, timeframe: series.key.timeframe,
    protocolId: protocol.protocolId, protocolHash: protocolHash(protocol),
    eligible: reasons.length === 0 && eligibility.eligible, reasons: [...reasons, ...eligibility.reasons],
    candles: eligibility.candles, evaluableFrom: eligibility.evaluableFromMs === null ? null : new Date(eligibility.evaluableFromMs).toISOString(),
    windows: { trainEnd: new Date(windows.train.endMs).toISOString(), validation: [new Date(windows.validation.startMs).toISOString(), new Date(windows.validation.endMs).toISOString()],
      oos: [new Date(windows.oos.startMs).toISOString(), new Date(windows.oos.endMs).toISOString()] },
    dataSnapshotHash: latest?.dataSnapshotHash ?? null,
    note: series.key.timeframe === protocol.timeframe ? "primary timeframe" : "research-only timeframe: not eligible under this protocol"
  };
}

/**
 * Gate applied to research:s05 and research:walk-forward. Synthetic fixture
 * series stay available for engineering tests (labelled synthetic). Exchange
 * and archive series need a frozen protocol, a current passing coverage
 * report, the protocol's history minimums, and a window that never touches
 * the out-of-sample period unless this is the one-shot final OOS run.
 */
export async function s05RealDataGate(db: Database, series: CandleSeriesRecord, input: { protocolPath: string | undefined; fromMs: number; toMs: number; finalOos: boolean; phase: "selection" | "validation" | "final_oos" }): Promise<S05Protocol | null> {
  if (series.sourceKind === "fixture") {
    if (input.finalOos) throw new Error("--final-oos applies to real-data series only.");
    return null;
  }
  if (input.protocolPath === undefined) throw new Error("Real-data S05 runs require --protocol <frozen protocol JSON> (no ad-hoc windows on real data).");
  const protocol = loadProtocol(input.protocolPath);
  const readiness = await s05Readiness(db, series, protocol);
  if (readiness["eligible"] !== true) throw new Error("S05 evaluation refused: " + (readiness["reasons"] as string[]).join("; "));
  assertProtocolWindow(protocol, { startMs: input.fromMs, endMs: input.toMs }, input.phase);
  return protocol;
}

// ---------------------------------------------------------------------------
// Daily forward data-quality report
// ---------------------------------------------------------------------------
export const DAILY_QUALITY_VERSION = "spatium-feed-quality-daily-v1";

export async function buildDailyQuality(db: Database, date: string): Promise<{ report: Record<string, unknown>; reportHash: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error("--date must be YYYY-MM-DD.");
  const start = new Date(date + "T00:00:00.000Z");
  const end = new Date(start.getTime() + 86_400_000);
  const snapshots = await new RightsRepository(db).sourceSnapshots();
  const mappings = (await db.query<{ mapping_id: string; venue: string; product_type: string; venue_instrument_id: string; lifecycle_state: string }>(
    "SELECT mapping_id, venue, product_type, venue_instrument_id, lifecycle_state FROM vie.venue_instrument_mappings ORDER BY venue, product_type, venue_instrument_id"
  )).rows;
  const perMapping = [];
  for (const m of mappings) {
    const refusal = activityRefusal({ activity: "feed_quality_observation", provider: m.venue, venue: m.venue, productType: m.product_type, atMs: start.getTime() }, snapshots);
    if (refusal !== null) {
      perMapping.push({ mapping: m.venue + ":" + m.product_type + ":" + m.venue_instrument_id, status: "not_observed", reason: refusal });
      continue;
    }
    const agg = (await db.query<Record<string, string | null>>(
      `SELECT count(*)::text AS windows, count(*) FILTER (WHERE quality_status = 'valid')::text AS complete,
              count(*) FILTER (WHERE quality_status = 'degraded')::text AS degraded, count(*) FILTER (WHERE quality_status = 'invalid')::text AS invalid,
              coalesce(sum(trade_count), 0)::text AS trades
         FROM vie.market_aggregates_1m WHERE mapping_id = $1 AND window_start >= $2 AND window_start < $3`, [m.mapping_id, start, end]
    )).rows[0];
    const gaps = (await db.query<{ n: string; unrecoverable: string }>(
      `SELECT count(*)::text AS n, count(*) FILTER (WHERE recovery_status = 'unrecoverable')::text AS unrecoverable
         FROM vie.ingestion_gaps WHERE mapping_id = $1 AND gap_start < $3 AND gap_end >= $2`, [m.mapping_id, start, end]
    )).rows[0];
    perMapping.push({ mapping: m.venue + ":" + m.product_type + ":" + m.venue_instrument_id, status: "observed", minuteWindows: Number(agg?.["windows"] ?? 0),
      validWindows: Number(agg?.["complete"] ?? 0), degradedWindows: Number(agg?.["degraded"] ?? 0), invalidWindows: Number(agg?.["invalid"] ?? 0),
      expectedWindows: 1440, missingWindows: 1440 - Number(agg?.["windows"] ?? 0), trades: agg?.["trades"] ?? "0",
      gaps: Number(gaps?.n ?? 0), unrecoverableGaps: Number(gaps?.unrecoverable ?? 0) });
  }
  const series = (await db.query<{ series_id: string; venue: string; product_type: string; symbol: string; timeframe: string; purpose: string; n: string }>(
    `SELECT s.series_id, s.venue, s.product_type, s.symbol, s.timeframe, s.purpose,
            (SELECT count(*) FROM vie.market_candles c WHERE c.series_id = s.series_id AND c.ingested_at >= $1 AND c.ingested_at < $2)::text AS n
       FROM vie.candle_series s WHERE s.purpose = 'private_forward_research' ORDER BY s.venue, s.product_type, s.symbol, s.timeframe`, [start, end]
  )).rows;
  const report = {
    reportVersion: DAILY_QUALITY_VERSION,
    date,
    label: "SPATIUM internal data-integrity observation — not an exchange service benchmark, not a strategy result",
    thresholds: "none approved (proposed only after reviewing observed evidence)",
    mappings: perMapping,
    forwardCandleSeries: series.map(s => ({ series: [s.venue, s.product_type, s.symbol, s.timeframe].join(":"), candlesIngested: Number(s.n) }))
  };
  return { report, reportHash: hashObject(report) };
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------
export async function runQualificationCommand(config: WorkerConfig, db: Database, logger: JsonLogger, command: string, flags: Map<string, string>, h: CliHelpers): Promise<boolean> {
  const { required, isoMs, print, actor, now } = h;
  const rights = new RightsRepository(db);
  switch (command) {
    case "rights:operating-profile": {
      const kind = required(flags, "location-kind");
      if (!["owner_local", "cloud_region", "ci", "test"].includes(kind)) throw new Error("Invalid --location-kind.");
      await rights.recordOperatingProfile({ territoryCode: required(flags, "territory").toUpperCase(), locationLabel: required(flags, "location-label"),
        locationKind: kind as "owner_local", recordedBy: actor });
      print({ territory: await rights.currentTerritory() });
      return true;
    }
    case "rights:sync-register":
      print(await syncRightsRegister(db, JSON.parse(readFileSync(required(flags, "file"), "utf8")) as RightsRegisterFile, required(flags, "territory").toUpperCase()));
      return true;
    case "rights:list":
      print({ territory: await rights.currentTerritory(), entitlements: await rights.list() });
      return true;
    case "rights:show":
      print(await rights.get(required(flags, "entitlement-id")));
      return true;
    case "rights:history":
      print({ history: await rights.history(required(flags, "entitlement-id")) });
      return true;
    case "rights:record-terms-review": {
      const status = required(flags, "status");
      const allowed = ["pending_terms_review", "pending_written_clarification", "owner_acceptance_required", "restricted"];
      if (!allowed.includes(status)) throw new Error("--status must be one of " + allowed.join(", ") + " (approval is rights:decide).");
      const id = required(flags, "entitlement-id");
      await rights.decide({ entitlementId: id, status: status as RightsStatus, reviewer: required(flags, "reviewer"), reviewDueAtMs: null, evidenceUri: flags.get("evidence-uri") ?? null,
        termsRetrievedAtMs: isoMs(required(flags, "terms-retrieved-at"), "--terms-retrieved-at"), termsDocument: required(flags, "terms-document"),
        documentHash: sha256Flag(required(flags, "document-hash")), permissions: permissionFlags(flags), note: "Terms review: " + required(flags, "note") });
      print(await rights.get(id));
      return true;
    }
    case "rights:record-clarification": {
      const id = required(flags, "entitlement-id");
      await rights.recordWrittenClarification(id, required(flags, "reference"), isoMs(required(flags, "received-at"), "--received-at"), required(flags, "summary"));
      print({ ...(await rights.get(id)), note: "Recorded the reference only; nothing is approved until rights:decide." });
      return true;
    }
    case "rights:decide": {
      const status = required(flags, "status");
      if (!(RIGHTS_STATUSES as readonly string[]).includes(status)) throw new Error("--status must be one of " + RIGHTS_STATUSES.join(", "));
      const days = flags.has("review-due-days") ? Number(required(flags, "review-due-days")) : null;
      if (days !== null && (!Number.isInteger(days) || days < 1 || days > 366)) throw new Error("--review-due-days must be 1..366.");
      const id = required(flags, "entitlement-id");
      await rights.decide({
        entitlementId: id, status: status as RightsStatus, reviewer: required(flags, "reviewer"),
        reviewDueAtMs: days === null ? null : now + days * 86_400_000, evidenceUri: flags.get("evidence-uri") ?? null,
        termsRetrievedAtMs: flags.has("terms-retrieved-at") ? isoMs(required(flags, "terms-retrieved-at"), "--terms-retrieved-at") : null,
        termsDocument: flags.get("terms-document") ?? null, documentHash: sha256Flag(flags.get("document-hash")), permissions: permissionFlags(flags),
        note: required(flags, "note")
      });
      print({ entitlement: await rights.get(id), history: await rights.history(id) });
      return true;
    }
    case "rights:accept-risk": {
      const days = Number(required(flags, "review-due-days"));
      if (!Number.isInteger(days) || days < 1 || days > 366) throw new Error("--review-due-days must be 1..366.");
      const id = required(flags, "entitlement-id");
      const result = await rights.acceptOwnerRisk({ entitlementId: id, owner: required(flags, "owner"), statement: required(flags, "statement"),
        reviewDueDays: days, actor, evidenceUri: required(flags, "evidence-uri") });
      print({ result, entitlement: await rights.get(id),
        note: "Owner risk acceptance: the provider's terms were NOT reviewed; this approval rests on the owner's written decision." });
      return true;
    }
    case "rights:revoke": {
      const id = required(flags, "entitlement-id");
      await rights.setStatus(id, "revoked", "Revoked by " + actor + ": " + required(flags, "reason"));
      const disabled = (await db.query<{ series_id: string }>(
        "UPDATE vie.candle_series SET collection_enabled = false, forward_evaluation_enabled = false WHERE entitlement_id = $1 AND collection_enabled RETURNING series_id", [id]
      )).rows.map(r => r.series_id);
      print({ entitlementId: id, status: "revoked", seriesDisabled: disabled, note: "Every further write is refused by the database at write time." });
      return true;
    }
    case "rights:check": {
      const id = required(flags, "series-id");
      const mode = flags.has("mode") ? modeOf(flags.get("mode")) : null;
      print({
        seriesId: id,
        historicalRefusal: mode === null || mode === "historical" ? await rights.seriesCollectionRefusal(id, "historical", now) : undefined,
        forwardRefusal: mode === null || mode === "forward" ? await rights.seriesCollectionRefusal(id, "forward", now) : undefined,
        publicationRefusal: await rights.publicationRefusal(id)
      });
      return true;
    }
    case "rights:activity": {
      const activity = required(flags, "activity") as QualificationActivity;
      const venue = required(flags, "venue");
      const refusal = activityRefusal({ activity, provider: venue, venue, productType: required(flags, "product"), atMs: now }, await rights.sourceSnapshots());
      print({ activity, venue, product: flags.get("product"), permitted: refusal === null, refusal });
      return true;
    }
    case "candles:plan": {
      const series = await new CandleRepository(db).getSeries(required(flags, "series-id"));
      print(await collectionPlan(db, config, logger, series, modeOf(flags.get("mode")), now));
      return true;
    }
    case "candles:collect":
    case "candles:backfill": {
      const repo = new CandleRepository(db);
      const series = await repo.getSeries(required(flags, "series-id"));
      const mode = command === "candles:backfill" ? "historical" : modeOf(flags.get("mode"));
      if (command === "candles:backfill" && (!flags.has("from") || !flags.has("until"))) throw new Error("candles:backfill needs --from and --until (the run key for resuming).");
      const plan = await collectionPlan(db, config, logger, series, mode, now);
      if (plan["refusal"] !== null) {
        print({ plan, status: "refused_rights", note: "No request was sent." });
        process.exitCode = 3;
        return true;
      }
      const clients = createPublicDataClients(config, logger);
      const pacer = new SharedRatePacer({ budget: clients.governor, minIntervalMs: config.research.collectorMinIntervalMs });
      const maxPages = flags.has("max-pages") ? Number(required(flags, "max-pages")) : undefined;
      const collector = new CandleCollector({ source: createCandleClient(config, clients), store: repo, clock: systemClock, logger, pacer,
        ...(maxPages === undefined ? {} : { maxPagesPerRun: maxPages }) });
      const from = flags.get("from");
      const until = flags.get("until");
      print({ plan, report: await collector.collect(series, {
        mode,
        ...(from === undefined ? {} : { fromMs: isoMs(from, "--from") }),
        ...(until === undefined ? {} : { untilMs: isoMs(until, "--until") })
      }) });
      return true;
    }
    case "qualify:coverage":
    case "snapshot:create":
      print(await generateCoverage(db, required(flags, "series-id")));
      return true;
    case "s05:readiness": {
      const series = await new CandleRepository(db).getSeries(required(flags, "series-id"));
      print(await s05Readiness(db, series, loadProtocol(required(flags, "protocol"))));
      return true;
    }
    case "qualify:trades": {
      const lines = readFileSync(required(flags, "file"), "utf8").split("\n").filter(l => l.trim().length > 0);
      const trades = lines.map(l => JSON.parse(l) as TradeObservation);
      const report = buildTradeFeedReport(trades);
      let reconciliation: unknown = null;
      if (flags.has("klines-series-id")) {
        const repo = new CandleRepository(db);
        const series = await repo.getSeries(required(flags, "klines-series-id"));
        const start = isoMs(required(flags, "capture-start"), "--capture-start");
        const end = isoMs(required(flags, "capture-end"), "--capture-end");
        const klines: readonly Candle[] = await repo.loadCandles(series, start - TIMEFRAME_MS[series.key.timeframe], end);
        reconciliation = { note: "Differences are expected and documented, not forced to zero.", rows: reconcileTradesWithKlines(trades, klines, series.key.timeframe, { startMs: start, endMs: end }) };
      }
      print({ report, reportHash: hashObject(report), reconciliation });
      return true;
    }
    case "qualify:connectivity":
    case "qualify:benchmark": {
      const venue = required(flags, "venue");
      const product = required(flags, "product");
      const activity: QualificationActivity = command === "qualify:benchmark" ? "service_benchmark" : "connectivity_probe";
      const refusal = activityRefusal({ activity, provider: venue, venue, productType: product, atMs: now }, await rights.sourceSnapshots());
      if (refusal !== null) {
        print({ activity, venue, product, status: "refused", refusal, note: "No request was sent. Connectivity stays unverified for this source." });
        process.exitCode = 3;
        return true;
      }
      if (activity === "service_benchmark") throw new Error("API service benchmarking is not implemented; it needs an owner-approved design under the written permission.");
      print({ activity, venue, product, status: "permitted", next: "Run scripts/qualify-region.sh from the location being qualified (low impact; no retries on 403/418/429/451)." });
      return true;
    }
    case "quality:daily": {
      const { report, reportHash } = await buildDailyQuality(db, required(flags, "date"));
      const status = await new QualificationRepository(db).saveDailyReport({ reportDate: required(flags, "date"), reportVersion: DAILY_QUALITY_VERSION, report, reportHash });
      print({ status, reportHash, report });
      return true;
    }
    case "endpoint:blocks":
      print({ events: (await db.query("SELECT origin, event, http_status, reason, location_label, recorded_by, recorded_at FROM vie.endpoint_access_events ORDER BY event_id")).rows });
      return true;
    case "endpoint:clear-block": {
      const qual = new QualificationRepository(db);
      await qual.recordEndpointEvent({ origin: required(flags, "origin"), event: "cleared", httpStatus: null, reason: required(flags, "reason"), locationLabel: null, recordedBy: actor });
      print({ origin: flags.get("origin"), blocked: await qual.endpointBlockReason(required(flags, "origin")) });
      return true;
    }
    case "candles:entitle-import":
      print(await new CandleRepository(db).setImportEntitlement(required(flags, "series-id"), required(flags, "entitlement-id")));
      return true;
    default:
      return false;
  }
}
