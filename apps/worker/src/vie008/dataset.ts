import { TIMEFRAME_MS, decCmp, decDiv, findCandleGaps, seriesKeyString, validateCandle, type Candle, type OneMinuteAggregate } from "@vie-mavi/domain";
import { candleSnapshot, hashObject } from "@vie-mavi/research";
import { validateAggregateRow, validateCandleRow, validateManifest } from "./inputs.js";
import { RIGHTS_DATASET, stateOfChecks, type Check, type DatasetManifest, type QualificationState, type Thresholds } from "./model.js";

/**
 * Dataset qualification for candles (S05 price, VIE-001 volume) and trade-derived
 * one-minute aggregates (VIE-006): manifest validity, evidence class, rights,
 * instrument mapping, row integrity, timestamp alignment, completeness and
 * continuity over the declared window, and provenance. Every ratio is exact
 * decimal arithmetic on integer counts; nothing is filled, interpolated or repaired.
 */
export interface DatasetQualification {
  readonly datasetId: string;
  readonly datasetKind: DatasetManifest["datasetKind"] | "invalid";
  readonly evidenceClass: DatasetManifest["evidenceClass"];
  readonly series: string;
  readonly state: QualificationState;
  readonly checks: readonly Check[];
  readonly metrics: {
    readonly rows: number;
    readonly expectedCandles: number;
    readonly missingCandles: number;
    readonly largestGapCandles: number;
    readonly gaps: number;
    readonly coveragePercent: string | null;
    readonly zeroVolumeShare: string | null;
    /** Trade aggregates only: share (percent, floored) of expected minutes with coverageState complete. */
    readonly completeMinutePercent: string | null;
    readonly invalidCandles: number;
    readonly firstOpenTime: string | null;
    readonly lastOpenTime: string | null;
  };
  readonly manifestHash: string;
  readonly datasetHash: string;
}

const RIGHTS_APPROVED = new Set(["approved_private_historical_research", "approved_internal_derivation", "approved_internal_display", "approved_third_party_display", "approved_commercial_use"]);
const DAY = 86_400_000;
const dayStart = (iso: string): number => Date.parse(iso + "T00:00:00.000Z");

export interface RightsRegisterLike { readonly sources: readonly { readonly sourceId: string; readonly venue: string; readonly productType: string; readonly dataset: string; readonly permissionState: string }[] }

/** Content hash of trade aggregates: canonical hash of the rows in delivery order. */
export const aggregateContentHash = (rows: readonly unknown[]): string => hashObject(rows);

/** A manifest that fails runtime validation: rejected, and nothing else is evaluated. */
function invalidManifest(m: unknown, problems: readonly string[], rows: unknown): DatasetQualification {
  const id = typeof (m as { datasetId?: unknown } | null)?.datasetId === "string" ? (m as { datasetId: string }).datasetId : "invalid-manifest";
  const ec = (m as { evidenceClass?: unknown } | null)?.evidenceClass;
  const manifestHash = hashObject(m ?? null);
  return {
    datasetId: id, datasetKind: "invalid", evidenceClass: ec === "synthetic" || ec === "historical" || ec === "out_of_sample" || ec === "live" ? ec : "historical", series: "invalid",
    state: "rejected", checks: [{ id: "manifest.valid", outcome: "fail", detail: "Manifest failed runtime validation: " + problems.slice(0, 12).join("; ") + "." }],
    metrics: { rows: Array.isArray(rows) ? rows.length : 0, expectedCandles: 0, missingCandles: 0, largestGapCandles: 0, gaps: 0, coveragePercent: null, zeroVolumeShare: null, completeMinutePercent: null, invalidCandles: 0, firstOpenTime: null, lastOpenTime: null },
    manifestHash, datasetHash: hashObject({ manifestHash, contentHash: null })
  };
}

export function qualifyDataset(manifest: unknown, suppliedRows: unknown, t: Thresholds, register: RightsRegisterLike | null): DatasetQualification {
  const problems = validateManifest(manifest);
  if (problems.length > 0) return invalidManifest(manifest, problems, suppliedRows);
  const m = manifest as DatasetManifest;
  const checks: Check[] = [];
  const add = (id: string, ok: boolean | "blocked" | "missing" | "na", detail: string, observed?: Check["observed"], threshold?: Check["threshold"]): void => {
    const outcome = ok === true ? "pass" : ok === false ? "fail" : ok === "na" ? "not_applicable" : ok;
    checks.push({ id, outcome, detail, ...(observed === undefined ? {} : { observed }), ...(threshold === undefined ? {} : { threshold }) });
  };
  const aggregates = m.datasetKind === "trade_aggregates_1m";
  const synthetic = m.evidenceClass === "synthetic";
  const tf = TIMEFRAME_MS[m.series.timeframe];
  const key = seriesKeyString(m.series);

  // Rows must be a JSON array; each row is structurally validated before any semantic use.
  const rowsArray = Array.isArray(suppliedRows);
  add("rows.array", rowsArray, "Supplied rows are a JSON array.");
  const rows: readonly unknown[] = rowsArray ? suppliedRows : [];
  const structural = rows.map(r => (aggregates ? validateAggregateRow(r, m) : validateCandleRow(r)));
  const structurallyValid = structural.every(x => x === null);
  const openTimes = structurallyValid ? rows.map(r => (aggregates ? (r as OneMinuteAggregate).windowStartMs : (r as Candle).openTimeMs)) : [];

  // Evidence class and provenance must agree; classes are never relabelled.
  add("evidence_class.not_live", m.evidenceClass !== "live", "Live/forward data is never Stage 9 evidence.");
  add("evidence_class.matches_source", synthetic === (m.source.kind === "synthetic_fixture"), "A synthetic class needs a synthetic source and vice versa (source " + m.source.kind + ").");
  const rowIsSynthetic = (r: unknown): boolean => (aggregates ? String((r as OneMinuteAggregate).series.mappingId).startsWith("fixture:") : (r as Candle).source === "synthetic_fixture");
  const foreign = structurallyValid ? rows.filter(r => rowIsSynthetic(r) !== synthetic).length : 0;
  add("evidence_class.rows_match", foreign === 0, "Every row's provenance matches the dataset class.", foreign, 0);
  add("scope.product_type", t.dataset.allowedProductTypes.includes(m.series.productType), "Product type " + m.series.productType + " (crypto Spot and linear perpetuals only).");
  if (!synthetic) add("source.kind_allowed", t.dataset.allowedSourceKinds.includes(m.source.kind), "Source kind " + m.source.kind + ".");

  // Rights: the register is authoritative; real history needs an approved_* state and an attributable approval.
  if (synthetic) add("rights.approved", "na", "Synthetic fixture: no market data, no rights required; never qualifies.");
  else {
    const entry = register?.sources.find(x => x.sourceId === m.source.rightsSourceId) ?? null;
    const dataset = RIGHTS_DATASET[m.datasetKind];
    if (register === null) add("rights.register", "missing", "Market-data rights register unavailable or malformed.");
    else if (entry === null) add("rights.register", false, "Source " + String(m.source.rightsSourceId) + " is not in the rights register.");
    else {
      add("rights.register", entry.venue === m.series.venue && entry.productType === m.series.productType && entry.dataset === dataset,
        "Register source " + entry.sourceId + " matches venue, product and the " + dataset + " dataset.", entry.venue + ":" + entry.productType + ":" + entry.dataset, m.series.venue + ":" + m.series.productType + ":" + dataset);
      add("rights.state_consistent", m.source.rightsState === entry.permissionState, "Manifest rights state equals the register state.", m.source.rightsState, entry.permissionState);
    }
    const state = entry?.permissionState ?? m.source.rightsState;
    const approved = RIGHTS_APPROVED.has(state) && m.source.rightsApproval !== null && entry !== null;
    add("rights.approved", approved ? true : "blocked", approved ? "Rights approved by " + m.source.rightsApproval!.approvedBy + "." : "Rights state " + state + " without an attributable approval for " + (m.source.rightsSourceId ?? "an unregistered source") + " (issue #3).", state, "approved_* with approval record");
  }

  // Instrument mapping.
  const mappingOk = m.instrument.mappingStatus === "approved" && m.instrument.mappingEvidence !== null;
  add("mapping.approved", synthetic ? "na" : mappingOk ? true : "blocked", "Mapping " + m.series.venue + ":" + m.series.symbol + " -> " + m.instrument.canonical + " is " + m.instrument.mappingStatus + ".", m.instrument.mappingStatus, "approved");
  add("mapping.symbol_consistent", m.series.symbol === m.instrument.baseAsset + m.instrument.quoteAsset, "Symbol equals base + quote asset.", m.series.symbol, m.instrument.baseAsset + m.instrument.quoteAsset);
  if (m.series.productType === "linear_perpetual") {
    const ok = m.instrument.contractSize !== null && /^(0|[1-9]\d*)(\.\d+)?$/u.test(m.instrument.contractSize) && decCmp(m.instrument.contractSize, "0") > 0 && m.instrument.settlementAsset !== null;
    add("mapping.perpetual_contract", synthetic && !ok ? "na" : ok, "Linear perpetual needs an exact positive contract size and a settlement asset.", m.instrument.contractSize, "> 0");
  } else add("mapping.perpetual_contract", m.instrument.contractSize === null, "Spot has no contract size.", m.instrument.contractSize, null);
  if (aggregates) add("mapping.aggregate_identity", m.instrument.mappingId !== null && m.instrument.mappingVersion !== null, "Trade aggregates name their ingestion mapping and version.", m.instrument.mappingId);
  else add("mapping.candle_identity", m.instrument.mappingId === null && m.instrument.mappingVersion === null, "Candles carry no trade-mapping identity.");

  // Row-level integrity.
  let invalid = 0;
  const invalidReasons = new Set<string>();
  for (const [i, r] of rows.entries()) {
    const s = structural[i];
    if (s !== null) { invalid += 1; invalidReasons.add(s ?? "invalid"); continue; }
    if (aggregates) continue;
    try {
      validateCandle(r as Candle);
      if (seriesKeyString((r as Candle).series) !== key) throw new Error("foreign_series");
    } catch (e) { invalid += 1; invalidReasons.add(e instanceof Error ? e.message.split(":")[0]! : "invalid"); }
  }
  add("integrity.valid_rows", invalid <= t.dataset.maxInvalidCandles, "Rows failing validation: " + ([...invalidReasons].sort().join(",") || "none") + ".", invalid, t.dataset.maxInvalidCandles);
  const ordered = structurallyValid && openTimes.every((x, i) => i === 0 || x > openTimes[i - 1]!);
  add("integrity.ordered_unique", ordered, "Open times strictly increasing (no duplicates).");
  const unaligned = structurallyValid ? (aggregates ? 0 : rows.filter(r => { const c = r as Candle; return c.openTimeMs % tf !== 0 || c.closeTimeMs !== c.openTimeMs + tf; }).length) : rows.length;
  add("timestamps.aligned", structurallyValid && unaligned === 0, "UTC grid alignment and close = open + timeframe.", unaligned, 0);
  const from = dayStart(m.window.from), to = dayStart(m.window.to) + DAY;
  const outside = structurallyValid ? openTimes.filter(x => x < from || x >= to).length : rows.length;
  add("timestamps.within_window", structurallyValid && outside === 0, "Rows inside the declared window " + m.window.from + ".." + m.window.to + ".", outside, 0);

  // Completeness and continuity over the declared window (not just first..last).
  const first = openTimes[0] ?? null, last = openTimes.at(-1) ?? null;
  const expected = to > from ? Math.floor((to - from) / tf) : 0;
  const countable = structurallyValid && ordered && unaligned === 0 && outside === 0 && expected > 0 && from % tf === 0;
  const gaps = countable && openTimes.length > 0 ? findCandleGaps([from - tf, ...openTimes, to], m.series.timeframe) : [];
  const leadGap = countable && first === null ? expected : 0;
  const missing = countable ? leadGap + gaps.reduce((s, g) => s + g.missingCount, 0) : expected;
  const largest = countable ? Math.max(leadGap, 0, ...gaps.map(g => g.missingCount)) : expected;
  const coverage = !countable ? null : decDiv(String(openTimes.length * 100), String(expected), 4, "floor");
  const maxMissing = aggregates ? t.tradeAggregates.maxMissingMinutes : t.dataset.maxMissingCandles;
  const maxGap = aggregates ? t.tradeAggregates.maxSingleGapMinutes : t.dataset.maxSingleGapCandles;
  add("completeness.coverage", coverage !== null && decCmp(coverage, t.dataset.minCoveragePercent) >= 0 || (aggregates && coverage !== null), "Rows present over the declared window (exact, floored to 4 dp).", coverage, aggregates ? "reported" : t.dataset.minCoveragePercent);
  add("completeness.missing", missing <= maxMissing, "Missing " + (aggregates ? "minutes" : "candles") + " inside the declared window.", missing, maxMissing);
  add("continuity.largest_gap", largest <= maxGap, "Largest contiguous gap.", largest, maxGap);
  let zeroShare: string | null = null, completeMinutes: string | null = null;
  if (aggregates) {
    // A minute counts only with proven full coverage; a measured zero inside a covered minute is valid activity data.
    const complete = structurallyValid ? rows.filter(r => (r as OneMinuteAggregate).coverageState === "complete").length : 0;
    completeMinutes = expected === 0 ? null : decDiv(String(complete * 100), String(expected), 4, "floor");
    add("completeness.complete_minutes", completeMinutes !== null && decCmp(completeMinutes, t.tradeAggregates.minCompleteMinutePercent) >= 0, "Expected minutes with coverageState complete (exact, floored).", completeMinutes, t.tradeAggregates.minCompleteMinutePercent);
    const days = Math.floor((to - from) / DAY);
    add("completeness.history_days", days >= t.tradeAggregates.minHistoryDays, "Declared window covers the 7-day baseline plus an evaluation day.", days, t.tradeAggregates.minHistoryDays);
    add("integrity.zero_volume_share", "na", "Measured zero turnover in a covered minute is valid; unknown coverage is never zero.");
  } else {
    const zero = structurallyValid ? rows.filter(r => /^0(\.0+)?$/u.test((r as Candle).baseVolume)).length : 0;
    zeroShare = rows.length === 0 ? null : decDiv(String(zero), String(rows.length), 6, "ceil");
    add("integrity.zero_volume_share", zeroShare !== null && decCmp(zeroShare, t.dataset.maxZeroVolumeShare) <= 0, "Share of measured-zero volume candles (exact, ceiled to 6 dp).", zeroShare, t.dataset.maxZeroVolumeShare);
  }

  // Provenance: declared counts and hashes must be reproduced from the delivered rows.
  const contentHash = !structurallyValid ? null : aggregates ? aggregateContentHash(rows) : candleSnapshot(key + ":" + m.source.kind, rows as readonly Candle[]).contentHash;
  add("provenance.row_count", rows.length === m.declaredRowCount, "Delivered rows equal the declared row count.", rows.length, m.declaredRowCount);
  add("provenance.content_hash", contentHash === m.declaredContentHash, "Delivered content hash equals the declared hash.", contentHash === null ? null : contentHash.slice(0, 16), m.declaredContentHash.slice(0, 16));
  add("provenance.files", m.files.every(f => !f.path.includes("..") && !f.path.startsWith("/")), "Every source file is listed with a SHA-256 and a relative path.", m.files.length);
  if (synthetic) add("provenance.fetch_evidence", "na", "Synthetic fixture.");
  else if (m.fetchEvidence === null) add("provenance.fetch_evidence", "missing", "No provider fetch evidence (invalid rows, conflicts).");
  else {
    add("provenance.provider_invalid_rows", m.fetchEvidence.invalidRows <= t.dataset.maxInvalidCandles, "Provider rows rejected at ingestion.", m.fetchEvidence.invalidRows, t.dataset.maxInvalidCandles);
    add("provenance.provider_conflicts", m.fetchEvidence.conflicts <= t.dataset.maxProviderConflicts, "Unresolved provider corrections.", m.fetchEvidence.conflicts, t.dataset.maxProviderConflicts);
  }

  // With no rows there is nothing to reject: data-quality checks become missing evidence, never a pass.
  if (rowsArray && rows.length === 0) {
    for (let i = 0; i < checks.length; i += 1) {
      const c = checks[i]!;
      if (c.outcome === "fail" && /^(completeness|continuity|integrity|timestamps|provenance\.(row_count|content_hash))/u.test(c.id)) checks[i] = { ...c, outcome: "missing", detail: c.detail + " No rows supplied." };
    }
  }
  const manifestHash = hashObject(m);
  return {
    datasetId: m.datasetId, datasetKind: m.datasetKind, evidenceClass: m.evidenceClass, series: key, state: stateOfChecks(checks, synthetic), checks,
    metrics: { rows: rows.length, expectedCandles: expected, missingCandles: missing, largestGapCandles: largest, gaps: gaps.length + (leadGap > 0 ? 1 : 0), coveragePercent: coverage,
      zeroVolumeShare: zeroShare, completeMinutePercent: completeMinutes, invalidCandles: invalid, firstOpenTime: first === null ? null : new Date(first).toISOString(), lastOpenTime: last === null ? null : new Date(last).toISOString() },
    manifestHash,
    datasetHash: hashObject({ manifestHash, contentHash })
  };
}
