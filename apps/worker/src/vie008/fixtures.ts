import { TIMEFRAME_MS, seriesKeyString, type Candle, type CandleSeriesKey } from "@vie-mavi/domain";
import { candleSnapshot, canonicalJson, sha256, syntheticS05Fixture } from "@vie-mavi/research";
import type { DatasetManifest, EvidenceClass, SourceKind } from "./model.js";

/**
 * Labelled offline inputs for the Stage 9 pipeline. Synthetic fixtures are generated
 * in-process (no market data); the `real-*` scenarios describe how a real dataset
 * is presented WITHOUT any rows, because no rights-cleared data exists and none is
 * collected. Nothing here is evidence of performance.
 */
export const VIE008_FIXTURES = ["synthetic-cycles", "synthetic-whipsaw", "synthetic-perpetual", "synthetic-defective", "real-unapproved"] as const;
export type Vie008Fixture = (typeof VIE008_FIXTURES)[number];

export interface DatasetInput { readonly manifest: DatasetManifest; readonly candles: readonly Candle[] }
export interface Vie008Inputs { readonly price: DatasetInput; readonly volume: DatasetInput | null; readonly label: string }

const PRICE_START = Date.UTC(2019, 0, 1), PRICE_END = Date.UTC(2026, 11, 1);
const VOLUME_START = Date.UTC(2026, 9, 1), VOLUME_END = Date.UTC(2026, 9, 31);
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Build a manifest that declares exactly the rows supplied (so provenance checks reproduce it). */
export function manifestFor(candles: readonly Candle[], o: {
  readonly datasetId: string; readonly evidenceClass: EvidenceClass; readonly series: CandleSeriesKey; readonly kind: SourceKind; readonly fromMs: number; readonly toMs: number;
  readonly declared?: readonly Candle[];
}): DatasetManifest {
  const declared = o.declared ?? candles;
  const synthetic = o.kind === "synthetic_fixture";
  const perp = o.series.productType === "linear_perpetual";
  const body = canonicalJson(declared.map(c => [c.openTimeMs, c.open, c.high, c.low, c.close, c.baseVolume, c.quoteVolume]));
  return {
    schema: "spatium-vie008-dataset-v1",
    datasetId: o.datasetId,
    evidenceClass: o.evidenceClass,
    series: o.series,
    source: synthetic
      ? { kind: o.kind, provider: "vie-synthetic-generator", endpointOrArchive: "in-process", rightsSourceId: null, rightsState: "not_applicable_synthetic", rightsApproval: null }
      : { kind: o.kind, provider: o.series.venue, endpointOrArchive: o.series.venue + " public " + (perp ? "USD-M/linear" : "spot") + " klines archive", rightsSourceId: RIGHTS_SOURCE[o.series.venue + ":" + o.series.productType]?.[0] ?? null,
        rightsState: RIGHTS_SOURCE[o.series.venue + ":" + o.series.productType]?.[1] ?? "unknown", rightsApproval: null },
    instrument: { canonical: o.series.symbol.replace(/USDT$/u, "") + "/USDT" + (perp ? " linear perpetual" : " spot"), mappingStatus: synthetic ? "proposed" : "unverified", mappingEvidence: null,
      baseAsset: o.series.symbol.replace(/USDT$/u, ""), quoteAsset: "USDT", contractSize: perp ? "1" : null, settlementAsset: perp ? "USDT" : null },
    window: { from: iso(o.fromMs), to: iso(o.toMs - 86_400_000) },
    files: [{ path: "fixtures/" + o.datasetId + ".jsonl", sha256: sha256(body) }],
    declaredRowCount: declared.length,
    declaredContentHash: candleSnapshot(seriesKeyString(o.series) + ":" + o.kind, declared).contentHash,
    fetchEvidence: synthetic ? null : { invalidRows: 0, conflicts: 0 }
  };
}

/** Kline sources and their permission states in config/market-data-rights-register.v2.json as of 2026-12-07 (archives where they exist). */
const RIGHTS_SOURCE: Readonly<Record<string, readonly [string, string]>> = {
  "binance:spot": ["B6-binance-vision-spot-klines-archive", "owner_acceptance_required"], "binance:linear_perpetual": ["B7-binance-vision-futures-klines-archive", "owner_acceptance_required"],
  "bybit:spot": ["Y1-bybit-spot-klines-rest", "pending_written_clarification"], "bybit:linear_perpetual": ["Y2-bybit-linear-klines-rest", "pending_written_clarification"]
};

const relabel = (candles: readonly Candle[], series: CandleSeriesKey): Candle[] => candles.map(c => ({ ...c, series }));

export function vie008Fixture(name: Vie008Fixture): Vie008Inputs {
  const volumeSeries: CandleSeriesKey = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };
  const volumeCandles = syntheticS05Fixture("cycles", "BTCUSDT", "1h", VOLUME_START, VOLUME_END);
  const volume = (cls: EvidenceClass, kind: SourceKind): DatasetInput => ({ candles: volumeCandles,
    manifest: manifestFor(volumeCandles, { datasetId: "vie001-volume-" + name, evidenceClass: cls, series: volumeSeries, kind, fromMs: VOLUME_START, toMs: VOLUME_END }) });
  switch (name) {
    case "synthetic-cycles":
    case "synthetic-whipsaw": {
      const kind = name === "synthetic-cycles" ? "cycles" : "whipsaw";
      const candles = syntheticS05Fixture(kind, "BTCUSDT", "1d", PRICE_START, PRICE_END);
      const series = candles[0]!.series;
      return { label: "synthetic " + kind + " path (fixture_not_evidence)", volume: volume("synthetic", "synthetic_fixture"),
        price: { candles, manifest: manifestFor(candles, { datasetId: "s05-price-" + name, evidenceClass: "synthetic", series, kind: "synthetic_fixture", fromMs: PRICE_START, toMs: PRICE_END }) } };
    }
    case "synthetic-perpetual": {
      const series: CandleSeriesKey = { venue: "bybit", productType: "linear_perpetual", symbol: "ETHUSDT", timeframe: "1d" };
      const candles = relabel(syntheticS05Fixture("cycles", "ETHUSDT", "1d", PRICE_START, PRICE_END), series);
      return { label: "synthetic linear perpetual path; funding history unavailable by design (fixture_not_evidence)", volume: null,
        price: { candles, manifest: manifestFor(candles, { datasetId: "s05-price-" + name, evidenceClass: "synthetic", series, kind: "synthetic_fixture", fromMs: PRICE_START, toMs: PRICE_END }) } };
    }
    case "synthetic-defective": {
      const clean = syntheticS05Fixture("cycles", "BTCUSDT", "1d", PRICE_START, PRICE_END);
      const tf = TIMEFRAME_MS["1d"];
      // Defects: a 3-candle gap, a duplicated row, one misaligned timestamp, one high below low; declared rows are the clean set.
      const broken: Candle[] = clean.filter((_, i) => i < 400 || i > 402);
      broken.splice(500, 0, { ...broken[500]! });
      broken[600] = { ...broken[600]!, openTimeMs: broken[600]!.openTimeMs + 3_600_000, closeTimeMs: broken[600]!.openTimeMs + 3_600_000 + tf };
      broken[700] = { ...broken[700]!, high: broken[700]!.low, low: broken[700]!.high };
      const series = clean[0]!.series;
      return { label: "synthetic path with injected defects (must be rejected)", volume: null,
        price: { candles: broken, manifest: manifestFor(broken, { datasetId: "s05-price-" + name, evidenceClass: "synthetic", series, kind: "synthetic_fixture", fromMs: PRICE_START, toMs: PRICE_END, declared: clean }) } };
    }
    case "real-unapproved": {
      // How a real archive would be declared; no rows are supplied because none may be collected.
      const series: CandleSeriesKey = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1d" };
      return { label: "real historical dataset declaration without rights approval and without rows (no data collected)", volume: null,
        price: { candles: [], manifest: { ...manifestFor([], { datasetId: "s05-price-binance-spot-btcusdt-1d", evidenceClass: "historical", series, kind: "exchange_archive", fromMs: PRICE_START, toMs: PRICE_END }), declaredRowCount: 2891 } } };
    }
  }
}
