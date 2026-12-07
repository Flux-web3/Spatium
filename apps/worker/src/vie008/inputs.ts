import { COVERAGE_STATES, ONE_MINUTE_MS, decAdd, decCmp, isCandleTimeframe, type Candle, type OneMinuteAggregate } from "@vie-mavi/domain";
import { DATASET_KINDS, DATASET_SCHEMA, EVIDENCE_CLASSES, SOURCE_KINDS, type DatasetManifest } from "./model.js";
import type { CostRegister } from "./costs.js";
import type { RightsRegisterLike } from "./dataset.js";

/**
 * Runtime validation of everything supplied from outside the build: dataset
 * manifests, candle rows, trade-aggregate rows and the rights/cost registers.
 * TypeScript types are not trusted at runtime; every validator returns the
 * list of problems (empty = structurally valid) and never throws. Callers
 * fail closed on any problem.
 */
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown, max = 512): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max;
const DEC = /^(0|[1-9]\d*)(\.\d+)?$/u;
const isDec = (v: unknown): v is string => typeof v === "string" && DEC.test(v);
const isDecOrNull = (v: unknown): boolean => v === null || isDec(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isCountOrNull = (v: unknown): boolean => v === null || isCount(v);
const isMs = (v: unknown): v is number => isCount(v);
const HEX64 = /^[0-9a-f]{64}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
/** A real calendar date: the regex alone accepts 2026-02-30, which Date.parse silently rolls over. */
const isCalendarDate = (x: string): boolean => { if (!DATE.test(x)) return false; const ms = Date.parse(x + "T00:00:00Z"); return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === x; };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/u;
const SYMBOL = /^[A-Z0-9]{2,30}$/u;

function exactKeys(o: Obj, allowed: readonly string[], where: string, p: string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) p.push(where + ": unexpected field " + k);
}

export function validateManifest(x: unknown): string[] {
  const p: string[] = [];
  if (!isObj(x)) return ["manifest is not a JSON object"];
  exactKeys(x, ["schema", "datasetId", "datasetKind", "evidenceClass", "series", "source", "instrument", "window", "files", "declaredRowCount", "declaredContentHash", "fetchEvidence"], "manifest", p);
  if (x["schema"] !== DATASET_SCHEMA) p.push("manifest.schema must be " + DATASET_SCHEMA);
  if (!isStr(x["datasetId"], 128) || !/^[A-Za-z0-9._:-]+$/u.test(x["datasetId"] as string)) p.push("manifest.datasetId must be a short identifier");
  if (!(DATASET_KINDS as readonly unknown[]).includes(x["datasetKind"])) p.push("manifest.datasetKind must be one of " + DATASET_KINDS.join(", "));
  if (!(EVIDENCE_CLASSES as readonly unknown[]).includes(x["evidenceClass"])) p.push("manifest.evidenceClass must be one of " + EVIDENCE_CLASSES.join(", "));
  const s = x["series"];
  if (!isObj(s)) p.push("manifest.series must be an object");
  else {
    exactKeys(s, ["venue", "productType", "symbol", "timeframe"], "manifest.series", p);
    if (s["venue"] !== "binance" && s["venue"] !== "bybit") p.push("manifest.series.venue must be binance or bybit");
    if (s["productType"] !== "spot" && s["productType"] !== "linear_perpetual") p.push("manifest.series.productType must be spot or linear_perpetual");
    if (!isStr(s["symbol"], 30) || !SYMBOL.test(s["symbol"] as string)) p.push("manifest.series.symbol is invalid");
    if (typeof s["timeframe"] !== "string" || !isCandleTimeframe(s["timeframe"])) p.push("manifest.series.timeframe is invalid");
    if (x["datasetKind"] === "trade_aggregates_1m" && s["timeframe"] !== "1m") p.push("trade_aggregates_1m needs timeframe 1m");
  }
  const src = x["source"];
  if (!isObj(src)) p.push("manifest.source must be an object");
  else {
    exactKeys(src, ["kind", "provider", "endpointOrArchive", "rightsSourceId", "rightsState", "rightsApproval"], "manifest.source", p);
    if (!(SOURCE_KINDS as readonly unknown[]).includes(src["kind"])) p.push("manifest.source.kind is invalid");
    if (!isStr(src["provider"], 128) || !isStr(src["endpointOrArchive"], 512) || !isStr(src["rightsState"], 128)) p.push("manifest.source provider, endpointOrArchive and rightsState are required strings");
    if (src["rightsSourceId"] !== null && !isStr(src["rightsSourceId"], 128)) p.push("manifest.source.rightsSourceId must be a string or null");
    const a = src["rightsApproval"];
    if (a !== null && !(isObj(a) && isStr(a["approvedBy"], 128) && typeof a["approvedAt"] === "string" && ISO.test(a["approvedAt"]) && isStr(a["evidenceRef"], 512) && Object.keys(a).length === 3)) {
      p.push("manifest.source.rightsApproval must be null or {approvedBy, approvedAt (ISO UTC), evidenceRef}");
    }
  }
  const ins = x["instrument"];
  if (!isObj(ins)) p.push("manifest.instrument must be an object");
  else {
    exactKeys(ins, ["canonical", "mappingStatus", "mappingEvidence", "baseAsset", "quoteAsset", "contractSize", "settlementAsset", "mappingId", "mappingVersion"], "manifest.instrument", p);
    if (!isStr(ins["canonical"], 128) || !isStr(ins["baseAsset"], 20) || !isStr(ins["quoteAsset"], 20)) p.push("manifest.instrument canonical, baseAsset and quoteAsset are required");
    if (!["approved", "proposed", "unverified"].includes(ins["mappingStatus"] as string)) p.push("manifest.instrument.mappingStatus is invalid");
    for (const k of ["mappingEvidence", "contractSize", "settlementAsset", "mappingId", "mappingVersion"]) if (ins[k] !== null && !isStr(ins[k], 512)) p.push("manifest.instrument." + k + " must be a string or null");
    if (x["datasetKind"] === "trade_aggregates_1m" && (!isStr(ins["mappingId"]) || !isStr(ins["mappingVersion"]))) p.push("trade aggregates need instrument.mappingId and mappingVersion");
  }
  const w = x["window"];
  if (!isObj(w) || typeof w["from"] !== "string" || typeof w["to"] !== "string" || !isCalendarDate(w["from"]) || !isCalendarDate(w["to"]) || w["from"] > w["to"]) {
    p.push("manifest.window must be {from, to} UTC dates with from <= to");
  }
  const files = x["files"];
  if (!Array.isArray(files) || files.length === 0 || files.length > 10_000 || !files.every(f => isObj(f) && isStr(f["path"], 1024) && typeof f["sha256"] === "string" && HEX64.test(f["sha256"]) && Object.keys(f).length === 2)) {
    p.push("manifest.files must be a non-empty list of {path, sha256}");
  }
  if (!isCount(x["declaredRowCount"])) p.push("manifest.declaredRowCount must be a non-negative integer");
  if (typeof x["declaredContentHash"] !== "string" || !HEX64.test(x["declaredContentHash"])) p.push("manifest.declaredContentHash must be a SHA-256 hex digest");
  const fe = x["fetchEvidence"];
  if (fe !== null && !(isObj(fe) && isCount(fe["invalidRows"]) && isCount(fe["conflicts"]) && Object.keys(fe).length === 2)) p.push("manifest.fetchEvidence must be null or {invalidRows, conflicts}");
  return p;
}

/** Structural row check for candles (semantic checks run later through domain validateCandle). */
const CANDLE_KEYS = "baseVolume,close,closeTimeMs,high,isFinal,low,open,openTimeMs,quoteVolume,series,source,tradeCount";
const CANDLE_SERIES_KEYS = "productType,symbol,timeframe,venue";
const AGGREGATE_KEYS = ["adapterVersions", "aggregationVersion", "aggressorBuyQuoteTurnover", "aggressorBuyTradeCount", "aggressorClassificationStatus", "aggressorSellQuoteTurnover",
  "aggressorSellTradeCount", "aggressorUnknownQuoteTurnover", "aggressorUnknownTradeCount", "baseQuantity", "blockTradeClassificationStatus", "blockTradeQuoteTurnover",
  "blockTradeUnclassifiedQuoteTurnover", "closePrice", "coverageState", "coveredDurationMs", "duplicateEventCount", "firstSourceEventId", "firstSourceEventTimeMs", "highPrice",
  "lastReceivedAtMs", "lastSourceEventId", "lastSourceEventTimeMs", "lowPrice", "nonBlockTradeQuoteTurnover", "nonRpiQuoteTurnover", "openPrice", "qualityReasons", "quoteTurnover",
  "rpiClassificationStatus", "rpiQuoteTurnover", "rpiUnclassifiedQuoteTurnover", "series", "takerBuyQuoteTurnover", "takerSellQuoteTurnover", "tradeCount", "windowEndMs", "windowStartMs"].join(",");
const AGGREGATE_SERIES_KEYS = "canonicalInstrumentId,mappingId,mappingVersion,productType,quoteAsset,venue,venueInstrumentId";
const keysOf = (o: Record<string, unknown>): string => Object.keys(o).sort().join(",");

/** Structural check of one supplied candle: exact field set and types (semantics follow in the domain validator). */
export function validateCandleRow(c: unknown): string | null {
  if (!isObj(c)) return "row is not an object";
  if (keysOf(c) !== CANDLE_KEYS) return "fields";
  const s = c["series"];
  if (!isObj(s) || keysOf(s) !== CANDLE_SERIES_KEYS || typeof s["venue"] !== "string" || typeof s["productType"] !== "string" || typeof s["symbol"] !== "string" || typeof s["timeframe"] !== "string") return "series";
  if (!isMs(c["openTimeMs"]) || !isMs(c["closeTimeMs"])) return "times";
  for (const k of ["open", "high", "low", "close", "baseVolume"]) if (!isDec(c[k])) return k;
  if (!isDecOrNull(c["quoteVolume"])) return "quoteVolume";
  if (c["tradeCount"] !== null && !isCount(c["tradeCount"])) return "tradeCount";
  if (c["isFinal"] !== true) return "isFinal";
  if (typeof c["source"] !== "string") return "source";
  return null;
}

/**
 * Structural and semantic check of one trade-derived one-minute aggregate against the manifest's mapping.
 * A complete minute needs prices, turnover and a trade count, consistent OHLC and an exact aggressor
 * breakdown (buy + sell + unknown = turnover). Returns the first problem, or null.
 */
export function validateAggregateRow(a: unknown, m: DatasetManifest): string | null {
  if (!isObj(a)) return "row is not an object";
  if (keysOf(a) !== AGGREGATE_KEYS) return "fields";
  const s = a["series"];
  if (!isObj(s) || keysOf(s) !== AGGREGATE_SERIES_KEYS) return "series";
  if (s["mappingId"] !== m.instrument.mappingId || s["mappingVersion"] !== m.instrument.mappingVersion || s["venue"] !== m.series.venue || s["productType"] !== m.series.productType ||
    s["venueInstrumentId"] !== m.series.symbol || s["quoteAsset"] !== m.instrument.quoteAsset || typeof s["canonicalInstrumentId"] !== "string") return "foreign_series";
  if (!isMs(a["windowStartMs"]) || (a["windowStartMs"] as number) % ONE_MINUTE_MS !== 0 || a["windowEndMs"] !== (a["windowStartMs"] as number) + ONE_MINUTE_MS) return "window";
  if (!(COVERAGE_STATES as readonly unknown[]).includes(a["coverageState"])) return "coverageState";
  if (!isCount(a["coveredDurationMs"]) || (a["coveredDurationMs"] as number) > ONE_MINUTE_MS) return "coveredDurationMs";
  for (const k of ["openPrice", "highPrice", "lowPrice", "closePrice", "baseQuantity", "quoteTurnover", "takerBuyQuoteTurnover", "takerSellQuoteTurnover",
    "aggressorBuyQuoteTurnover", "aggressorSellQuoteTurnover", "aggressorUnknownQuoteTurnover", "rpiQuoteTurnover", "nonRpiQuoteTurnover", "rpiUnclassifiedQuoteTurnover",
    "blockTradeQuoteTurnover", "nonBlockTradeQuoteTurnover", "blockTradeUnclassifiedQuoteTurnover"]) if (!isDecOrNull(a[k])) return k;
  for (const k of ["tradeCount", "aggressorBuyTradeCount", "aggressorSellTradeCount", "aggressorUnknownTradeCount"]) if (!isCountOrNull(a[k])) return k;
  if (!isCount(a["duplicateEventCount"])) return "duplicateEventCount";
  for (const k of ["aggressorClassificationStatus", "rpiClassificationStatus", "blockTradeClassificationStatus"]) if (!["not_reported", "partial", "complete"].includes(a[k] as string)) return k;
  if (!Array.isArray(a["qualityReasons"]) || !(a["qualityReasons"] as unknown[]).every(r => typeof r === "string")) return "qualityReasons";
  if (!Array.isArray(a["adapterVersions"]) || typeof a["aggregationVersion"] !== "string") return "versions";
  if (a["coverageState"] === "complete") {
    if (a["coveredDurationMs"] !== ONE_MINUTE_MS) return "complete_without_full_coverage";
    if (a["quoteTurnover"] === null || a["baseQuantity"] === null || a["tradeCount"] === null) return "complete_without_measurements";
    if ((a["tradeCount"] as number) > 0) {
      const o = a["openPrice"] as string | null, h = a["highPrice"] as string | null, l = a["lowPrice"] as string | null, c = a["closePrice"] as string | null;
      if (o === null || h === null || l === null || c === null) return "complete_without_prices";
      if (decCmp(h, l) < 0 || decCmp(h, o) < 0 || decCmp(h, c) < 0 || decCmp(l, o) > 0 || decCmp(l, c) > 0) return "ohlc";
    }
    if (a["aggressorClassificationStatus"] !== "not_reported") {
      const parts = [a["aggressorBuyQuoteTurnover"], a["aggressorSellQuoteTurnover"], a["aggressorUnknownQuoteTurnover"]] as (string | null)[];
      if (parts.some(x => x === null) || decCmp(decAdd(decAdd(parts[0]!, parts[1]!), parts[2]!), a["quoteTurnover"] as string) !== 0) return "aggressor_breakdown";
    }
  }
  return null;
}

export function validateRightsRegister(x: unknown): string[] {
  if (!isObj(x)) return ["rights register is not a JSON object"];
  const src = x["sources"];
  if (!Array.isArray(src) || src.length === 0) return ["rights register has no sources list"];
  const p: string[] = [];
  const ids = new Set<string>();
  for (const [i, e] of src.entries()) {
    if (!isObj(e) || !isStr(e["sourceId"]) || !isStr(e["venue"]) || !isStr(e["productType"]) || !isStr(e["dataset"]) || !isStr(e["permissionState"])) { p.push("rights register source " + i + " is malformed"); continue; }
    if (ids.has(e["sourceId"] as string)) p.push("duplicate rights source " + String(e["sourceId"]));
    ids.add(e["sourceId"] as string);
  }
  return p;
}

export function validateCostRegister(x: unknown): string[] {
  if (!isObj(x)) return ["cost register is not a JSON object"];
  if (!isStr(x["registerVersion"])) return ["cost register has no registerVersion"];
  const src = x["sources"];
  if (!Array.isArray(src) || src.length === 0) return ["cost register has no sources list"];
  const p: string[] = [];
  for (const [i, e] of src.entries()) {
    if (!isObj(e) || !isStr(e["item"]) || !Array.isArray(e["venues"]) || !(e["venues"] as unknown[]).every(v => isStr(v)) || !isStr(e["status"])) p.push("cost register source " + i + " is malformed");
  }
  return p;
}

/** Narrowing helpers once validated. */
export const asRights = (x: unknown): RightsRegisterLike | null => (validateRightsRegister(x).length === 0 ? x as RightsRegisterLike : null);
export const asCosts = (x: unknown): CostRegister | null => (validateCostRegister(x).length === 0 ? x as CostRegister : null);
export type SuppliedRows = readonly Candle[] | readonly OneMinuteAggregate[];
