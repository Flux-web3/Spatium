import { seriesKeyString, type Candle, type CandleSeriesKey, type OneMinuteAggregate } from "@vie-mavi/domain";
import { candleSnapshot, canonicalJson, sha256, syntheticS05Fixture } from "@vie-mavi/research";
import { FIXTURE_DAYS, FIXTURE_T0, fixtureAggregates, stage7FixtureUniverse } from "@vie-mavi/features";
import { aggregateContentHash } from "./dataset.js";
import { DATASET_SCHEMA, type DatasetKind, type DatasetManifest, type EvidenceClass, type SourceKind } from "./model.js";

/**
 * Labelled offline inputs for the Stage 9 pipeline. Synthetic fixtures are generated
 * in-process (no market data); the `real-*` scenario describes how a real archive
 * is presented WITHOUT any rows, because no rights-cleared data exists and none is
 * collected. Nothing here is evidence of performance.
 */
export const VIE008_FIXTURES = ["synthetic-cycles", "synthetic-whipsaw", "synthetic-perpetual", "synthetic-defective", "real-unapproved"] as const;
export type Vie008Fixture = (typeof VIE008_FIXTURES)[number];

/** A supplied dataset: manifest and rows are `unknown` until runtime validation. */
export interface DatasetInput { readonly manifest: unknown; readonly rows: unknown }
/** S05 price candles, VIE-001 volume candles and VIE-006 trade-derived one-minute aggregates; each may be absent (missing evidence). */
export interface Vie008Inputs { readonly price: DatasetInput; readonly volume: DatasetInput | null; readonly trades: DatasetInput | null; readonly label: string }

const PRICE_START = Date.UTC(2019, 0, 1), PRICE_END = Date.UTC(2026, 11, 1);
const VOLUME_START = Date.UTC(2026, 9, 1), VOLUME_END = Date.UTC(2026, 9, 31);
const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Kline/trade sources and their permission states in config/market-data-rights-register.v2.json as of 2026-12-07 (archives where they exist). */
const RIGHTS_SOURCE: Readonly<Record<string, readonly [string, string]>> = {
  "candles:binance:spot": ["B6-binance-vision-spot-klines-archive", "owner_acceptance_required"], "candles:binance:linear_perpetual": ["B7-binance-vision-futures-klines-archive", "owner_acceptance_required"],
  "candles:bybit:spot": ["Y1-bybit-spot-klines-rest", "pending_written_clarification"], "candles:bybit:linear_perpetual": ["Y2-bybit-linear-klines-rest", "pending_written_clarification"],
  "trade_aggregates_1m:binance:spot": ["B8-binance-vision-trade-archives", "owner_acceptance_required"], "trade_aggregates_1m:binance:linear_perpetual": ["B5-binance-usdm-aggtrade-ws", "pending_terms_review"],
  "trade_aggregates_1m:bybit:spot": ["Y3-bybit-spot-publictrade-ws", "pending_written_clarification"], "trade_aggregates_1m:bybit:linear_perpetual": ["Y4-bybit-linear-publictrade-ws", "pending_written_clarification"]
};

/** Build a manifest that declares exactly the rows supplied (so provenance checks reproduce it). */
export function manifestFor(rows: readonly Candle[] | readonly OneMinuteAggregate[], o: {
  readonly datasetId: string; readonly evidenceClass: EvidenceClass; readonly series: CandleSeriesKey; readonly kind: SourceKind; readonly fromMs: number; readonly toMs: number;
  readonly datasetKind?: DatasetKind; readonly declared?: readonly Candle[] | readonly OneMinuteAggregate[]; readonly mapping?: { readonly id: string; readonly version: string };
}): DatasetManifest {
  const datasetKind = o.datasetKind ?? "candles";
  const declared = o.declared ?? rows;
  const synthetic = o.kind === "synthetic_fixture";
  const perp = o.series.productType === "linear_perpetual";
  const rights = RIGHTS_SOURCE[datasetKind + ":" + o.series.venue + ":" + o.series.productType];
  const contentHash = datasetKind === "candles"
    ? candleSnapshot(seriesKeyString(o.series) + ":" + o.kind, declared as readonly Candle[]).contentHash
    : aggregateContentHash(declared);
  return {
    schema: DATASET_SCHEMA,
    datasetId: o.datasetId,
    datasetKind,
    evidenceClass: o.evidenceClass,
    series: o.series,
    source: synthetic
      ? { kind: o.kind, provider: "vie-synthetic-generator", endpointOrArchive: "in-process", rightsSourceId: null, rightsState: "not_applicable_synthetic", rightsApproval: null }
      : { kind: o.kind, provider: o.series.venue, endpointOrArchive: o.series.venue + " public " + (perp ? "USD-M/linear" : "spot") + (datasetKind === "candles" ? " klines" : " trades") + " archive",
        rightsSourceId: rights?.[0] ?? null, rightsState: rights?.[1] ?? "unknown", rightsApproval: null },
    instrument: { canonical: o.series.symbol.replace(/USDT$/u, "") + "/USDT" + (perp ? " linear perpetual" : " spot"), mappingStatus: synthetic ? "proposed" : "unverified", mappingEvidence: null,
      baseAsset: o.series.symbol.replace(/USDT$/u, ""), quoteAsset: "USDT", contractSize: perp ? "1" : null, settlementAsset: perp ? "USDT" : null,
      mappingId: o.mapping?.id ?? null, mappingVersion: o.mapping?.version ?? null },
    window: { from: iso(o.fromMs), to: iso(o.toMs - 86_400_000) },
    files: [{ path: "fixtures/" + o.datasetId + ".jsonl", sha256: sha256(canonicalJson(declared)) }],
    declaredRowCount: declared.length,
    declaredContentHash: contentHash,
    fetchEvidence: synthetic ? null : { invalidRows: 0, conflicts: 0 }
  };
}

const relabel = (candles: readonly Candle[], series: CandleSeriesKey): Candle[] => candles.map(c => ({ ...c, series }));

/** Synthetic VIE-001 volume input: 1h candles (1d is unsupported under the VIE-001 policy). */
function syntheticVolume(name: string): DatasetInput {
  const series: CandleSeriesKey = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1h" };
  const rows = syntheticS05Fixture("cycles", "BTCUSDT", "1h", VOLUME_START, VOLUME_END);
  return { rows, manifest: manifestFor(rows, { datasetId: "vie001-volume-" + name, evidenceClass: "synthetic", series, kind: "synthetic_fixture", fromMs: VOLUME_START, toMs: VOLUME_END }) };
}

/** Synthetic VIE-006 input: the Stage 7 fixture aggregates for Binance Spot BTCUSDT (8 days of one-minute rows). */
export function syntheticTrades(name: string): DatasetInput {
  const spec = stage7FixtureUniverse().find(s => s.venue === "binance" && s.productType === "spot" && s.instrument === "BTCUSDT")!;
  const rows = fixtureAggregates(spec);
  const first = rows[0]!.series;
  const series: CandleSeriesKey = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1m" };
  return { rows, manifest: manifestFor(rows, { datasetId: "vie006-trades-" + name, datasetKind: "trade_aggregates_1m", evidenceClass: "synthetic", series, kind: "synthetic_fixture",
    fromMs: FIXTURE_T0, toMs: FIXTURE_T0 + FIXTURE_DAYS * 86_400_000, mapping: { id: first.mappingId, version: first.mappingVersion } }) };
}

export function vie008Fixture(name: Vie008Fixture): Vie008Inputs {
  switch (name) {
    case "synthetic-cycles":
    case "synthetic-whipsaw": {
      const kind = name === "synthetic-cycles" ? "cycles" : "whipsaw";
      const rows = syntheticS05Fixture(kind, "BTCUSDT", "1d", PRICE_START, PRICE_END);
      const series = rows[0]!.series;
      return { label: "synthetic " + kind + " path (fixture_not_evidence)", volume: syntheticVolume(name), trades: syntheticTrades(name),
        price: { rows, manifest: manifestFor(rows, { datasetId: "s05-price-" + name, evidenceClass: "synthetic", series, kind: "synthetic_fixture", fromMs: PRICE_START, toMs: PRICE_END }) } };
    }
    case "synthetic-perpetual": {
      const series: CandleSeriesKey = { venue: "bybit", productType: "linear_perpetual", symbol: "ETHUSDT", timeframe: "1d" };
      const rows = relabel(syntheticS05Fixture("cycles", "ETHUSDT", "1d", PRICE_START, PRICE_END), series);
      return { label: "synthetic linear perpetual path; funding history, volume and trade inputs unavailable by design (fixture_not_evidence)", volume: null, trades: null,
        price: { rows, manifest: manifestFor(rows, { datasetId: "s05-price-" + name, evidenceClass: "synthetic", series, kind: "synthetic_fixture", fromMs: PRICE_START, toMs: PRICE_END }) } };
    }
    case "synthetic-defective": {
      const clean = syntheticS05Fixture("cycles", "BTCUSDT", "1d", PRICE_START, PRICE_END);
      // Defects: a 3-candle gap, a duplicated row, one misaligned timestamp, one high below low; declared rows are the clean set.
      const broken: Candle[] = clean.filter((_, i) => i < 400 || i > 402);
      broken.splice(500, 0, { ...broken[500]! });
      broken[600] = { ...broken[600]!, openTimeMs: broken[600]!.openTimeMs + 3_600_000, closeTimeMs: broken[600]!.closeTimeMs + 3_600_000 };
      broken[700] = { ...broken[700]!, high: broken[700]!.low, low: broken[700]!.high };
      const series = clean[0]!.series;
      return { label: "synthetic path with injected defects (must be rejected)", volume: null, trades: null,
        price: { rows: broken, manifest: manifestFor(broken, { datasetId: "s05-price-" + name, evidenceClass: "synthetic", series, kind: "synthetic_fixture", fromMs: PRICE_START, toMs: PRICE_END, declared: clean }) } };
    }
    case "real-unapproved": {
      // How real archives would be declared; no rows are supplied because none may be collected.
      const price: CandleSeriesKey = { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1d" };
      const volume: CandleSeriesKey = { ...price, timeframe: "1h" };
      const trades: CandleSeriesKey = { ...price, timeframe: "1m" };
      const decl = (series: CandleSeriesKey, id: string, fromMs: number, toMs: number, rows: number, datasetKind: DatasetKind = "candles"): DatasetInput =>
        ({ rows: [], manifest: { ...manifestFor([], { datasetId: id, evidenceClass: "historical", series, kind: "exchange_archive", fromMs, toMs, datasetKind,
          ...(datasetKind === "trade_aggregates_1m" ? { mapping: { id: "binance-spot-btcusdt", version: "unapproved" } } : {}) }), declaredRowCount: rows } });
      return { label: "real historical dataset declarations without rights approval and without rows (no data collected)",
        price: decl(price, "s05-price-binance-spot-btcusdt-1d", PRICE_START, PRICE_END, 2891),
        volume: decl(volume, "vie001-volume-binance-spot-btcusdt-1h", VOLUME_START, VOLUME_END, 720),
        trades: decl(trades, "vie006-trades-binance-spot-btcusdt-1m", VOLUME_START, VOLUME_END, 43_200, "trade_aggregates_1m") };
    }
  }
}
