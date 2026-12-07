import { TIMEFRAME_MS, decCmp, decDiv, findCandleGaps, seriesKeyString, validateCandle, type Candle } from "@vie-mavi/domain";
import { candleSnapshot, hashObject } from "@vie-mavi/research";
import { stateOfChecks, type Check, type DatasetManifest, type QualificationState, type Thresholds } from "./model.js";

/**
 * Dataset qualification: completeness, continuity, integrity, timestamp alignment,
 * instrument mapping, rights and provenance. Every ratio is exact decimal
 * arithmetic on integer counts; nothing is filled, interpolated or repaired.
 */
export interface DatasetQualification {
  readonly datasetId: string;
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

export function qualifyDataset(m: DatasetManifest, candles: readonly Candle[], t: Thresholds, register: RightsRegisterLike | null): DatasetQualification {
  const checks: Check[] = [];
  const add = (id: string, ok: boolean | "blocked" | "missing" | "na", detail: string, observed?: Check["observed"], threshold?: Check["threshold"]): void => {
    const outcome = ok === true ? "pass" : ok === false ? "fail" : ok === "na" ? "not_applicable" : ok;
    checks.push({ id, outcome, detail, ...(observed === undefined ? {} : { observed }), ...(threshold === undefined ? {} : { threshold }) });
  };
  const synthetic = m.evidenceClass === "synthetic";
  const tf = TIMEFRAME_MS[m.series.timeframe];
  const key = seriesKeyString(m.series);

  // Evidence class and provenance must agree; classes are never relabelled.
  add("evidence_class.known", ["synthetic", "historical", "out_of_sample", "live"].includes(m.evidenceClass), "Evidence class " + m.evidenceClass + ".");
  add("evidence_class.not_live", m.evidenceClass !== "live", "Live/forward data is never Stage 9 evidence.");
  add("evidence_class.matches_source", synthetic === (m.source.kind === "synthetic_fixture"), "A synthetic class needs a synthetic source and vice versa (source " + m.source.kind + ").");
  const foreignSources = [...new Set(candles.map(c => c.source))].filter(s => (s === "synthetic_fixture") !== synthetic);
  add("evidence_class.rows_match", foreignSources.length === 0, "Every row's provenance matches the dataset class.", foreignSources.join(",") || "consistent");
  add("scope.product_type", t.dataset.allowedProductTypes.includes(m.series.productType), "Product type " + m.series.productType + " (crypto Spot and linear perpetuals only).");
  if (!synthetic) add("source.kind_allowed", t.dataset.allowedSourceKinds.includes(m.source.kind), "Source kind " + m.source.kind + ".");

  // Rights: an attributable approval is required for real history; fixtures need none and never qualify.
  if (synthetic) add("rights.approved", "na", "Synthetic fixture: no market data, no rights required; never qualifies.");
  else {
    // The register is authoritative for the permission state; a manifest can never claim more than it.
    const entry = register?.sources.find(x => x.sourceId === m.source.rightsSourceId) ?? null;
    if (register === null) add("rights.register", "missing", "Market-data rights register unavailable.");
    else if (entry === null) add("rights.register", false, "Source " + String(m.source.rightsSourceId) + " is not in the rights register.");
    else {
      add("rights.register", entry.venue === m.series.venue && entry.productType === m.series.productType && entry.dataset === "klines", "Register source " + entry.sourceId + " matches venue, product and dataset.", entry.venue + ":" + entry.productType + ":" + entry.dataset);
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

  // Row-level integrity (domain validation: decimals, OHLC consistency, alignment, close time, finality).
  let invalid = 0;
  const invalidReasons = new Set<string>();
  for (const c of candles) {
    try {
      validateCandle(c);
      if (seriesKeyString(c.series) !== key) throw new Error("foreign_series");
    } catch (e) { invalid += 1; invalidReasons.add(e instanceof Error ? e.message.split(":")[0]! : "invalid"); }
  }
  add("integrity.valid_rows", invalid <= t.dataset.maxInvalidCandles, "Rows failing domain validation: " + ([...invalidReasons].sort().join(",") || "none") + ".", invalid, t.dataset.maxInvalidCandles);
  const ordered = candles.every((c, i) => i === 0 || c.openTimeMs > candles[i - 1]!.openTimeMs);
  add("integrity.ordered_unique", ordered, "Open times strictly increasing (no duplicates).");
  const unaligned = candles.filter(c => c.openTimeMs % tf !== 0 || c.closeTimeMs !== c.openTimeMs + tf).length;
  add("timestamps.aligned", unaligned === 0, "UTC grid alignment and close = open + timeframe.", unaligned, 0);
  const from = dayStart(m.window.from), to = dayStart(m.window.to) + DAY;
  const outside = candles.filter(c => c.openTimeMs < from || c.openTimeMs >= to).length;
  add("timestamps.within_window", Number.isFinite(from) && Number.isFinite(to) && outside === 0, "Rows inside the declared window " + m.window.from + ".." + m.window.to + ".", outside, 0);

  // Completeness and continuity over the declared window (not just first..last).
  const first = candles[0]?.openTimeMs ?? null, last = candles.at(-1)?.openTimeMs ?? null;
  const expected = Number.isFinite(from) && Number.isFinite(to) && to > from ? Math.floor((to - from) / tf) : 0;
  // Gaps are only countable on an ordered, aligned, in-window series; otherwise completeness fails closed.
  const countable = ordered && unaligned === 0 && outside === 0 && expected > 0 && from % tf === 0;
  const gaps = countable && candles.length > 0 ? findCandleGaps([from - tf, ...candles.map(c => c.openTimeMs), to], m.series.timeframe) : [];
  const leadGap = countable && first === null ? expected : 0;
  const missing = countable ? leadGap + gaps.reduce((s, g) => s + g.missingCount, 0) : expected;
  const largest = countable ? Math.max(leadGap, 0, ...gaps.map(g => g.missingCount)) : expected;
  const coverage = !countable ? null : decDiv(String(candles.length * 100), String(expected), 4, "floor");
  add("completeness.coverage", coverage !== null && decCmp(coverage, t.dataset.minCoveragePercent) >= 0, "Coverage of the declared window (exact, floored to 4 dp).", coverage, t.dataset.minCoveragePercent);
  add("completeness.missing", missing <= t.dataset.maxMissingCandles, "Missing candles inside the declared window.", missing, t.dataset.maxMissingCandles);
  add("continuity.largest_gap", largest <= t.dataset.maxSingleGapCandles, "Largest contiguous gap in candles.", largest, t.dataset.maxSingleGapCandles);
  const zero = candles.filter(c => /^0(\.0+)?$/u.test(c.baseVolume)).length;
  const zeroShare = candles.length === 0 ? null : decDiv(String(zero), String(candles.length), 6, "ceil");
  add("integrity.zero_volume_share", zeroShare !== null && decCmp(zeroShare, t.dataset.maxZeroVolumeShare) <= 0, "Share of measured-zero volume candles (exact, ceiled to 6 dp).", zeroShare, t.dataset.maxZeroVolumeShare);

  // Provenance: declared counts and hashes must be reproduced from the delivered rows.
  const snapshot = candleSnapshot(key + ":" + m.source.kind, candles);
  add("provenance.row_count", candles.length === m.declaredRowCount, "Delivered rows equal the declared row count.", candles.length, m.declaredRowCount);
  add("provenance.content_hash", snapshot.contentHash === m.declaredContentHash, "Delivered content hash equals the declared hash.", snapshot.contentHash.slice(0, 16), m.declaredContentHash.slice(0, 16));
  add("provenance.files", m.files.length > 0 && m.files.every(f => /^[0-9a-f]{64}$/u.test(f.sha256) && !f.path.includes("..")), "Every source file is listed with a SHA-256.", m.files.length);
  if (synthetic) add("provenance.fetch_evidence", "na", "Synthetic fixture.");
  else if (m.fetchEvidence === null) add("provenance.fetch_evidence", "missing", "No provider fetch evidence (invalid rows, conflicts).");
  else {
    add("provenance.provider_invalid_rows", m.fetchEvidence.invalidRows <= t.dataset.maxInvalidCandles, "Provider rows rejected at ingestion.", m.fetchEvidence.invalidRows, t.dataset.maxInvalidCandles);
    add("provenance.provider_conflicts", m.fetchEvidence.conflicts <= t.dataset.maxProviderConflicts, "Unresolved provider corrections.", m.fetchEvidence.conflicts, t.dataset.maxProviderConflicts);
  }

  // With no rows there is nothing to reject: data-quality checks become missing evidence, never a pass.
  if (candles.length === 0) {
    for (let i = 0; i < checks.length; i += 1) {
      const c = checks[i]!;
      if (c.outcome === "fail" && /^(completeness|continuity|integrity|timestamps|provenance\.(row_count|content_hash))/u.test(c.id)) checks[i] = { ...c, outcome: "missing", detail: c.detail + " No rows supplied." };
    }
  }
  const manifestHash = hashObject(m);
  return {
    datasetId: m.datasetId, evidenceClass: m.evidenceClass, series: key, state: stateOfChecks(checks, synthetic), checks,
    metrics: { rows: candles.length, expectedCandles: expected, missingCandles: missing, largestGapCandles: largest, gaps: gaps.length + (leadGap > 0 ? 1 : 0), coveragePercent: coverage,
      zeroVolumeShare: zeroShare, invalidCandles: invalid, firstOpenTime: first === null ? null : new Date(first).toISOString(), lastOpenTime: last === null ? null : new Date(last).toISOString() },
    manifestHash,
    datasetHash: hashObject({ manifestHash, contentHash: snapshot.contentHash })
  };
}
