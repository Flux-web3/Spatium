import type { CoverageState, NonNegativeDecimalString, OneMinuteAggregate, ProductType, Venue } from "@vie-mavi/domain";
import type { SeriesIdentity } from "./bars.js";

/**
 * Deterministic SYNTHETIC one-minute trade aggregates for software tests and
 * offline demonstrations. Every value is generated from a seeded PRNG and
 * integer arithmetic (exact decimal strings). These are not market data and
 * never real-market evidence. Data class: "fixture".
 */
export const FIXTURE_T0 = Date.UTC(2024, 0, 22); // Monday
export const FIXTURE_DAYS = 8; // seven days of baseline history + the evaluation day
export const FIXTURE_EVAL_DAY_START = FIXTURE_T0 + 7 * 86_400_000;
const MIN = 60_000;
const HOUR = 3_600_000;

export type ScenarioKind =
  | "high_turnover_rising_price" | "high_turnover_falling_price" | "low_turnover_rising_price" | "low_turnover_falling_price"
  | "buy_imbalance" | "sell_imbalance" | "positive_delta_declining_price" | "negative_delta_rising_price"
  | "volume_spike" | "sustained_expansion" | "fading_activity" | "failed_bursts"
  | "missing_trade_side" | "rpi_heavy" | "incomplete_capture" | "zero_turnover" | "outage_then_recovery";

/** A scenario applied to the evaluation day from startHour for `hours` hours (UTC). */
export interface ScenarioWindow { readonly kind: ScenarioKind; readonly startHour: number; readonly hours: number }

export interface FixtureSeriesSpec {
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly instrument: "BTCUSDT" | "ETHUSDT" | "SOLUSDT";
  readonly seed: number;
  readonly scenarios: readonly ScenarioWindow[];
  /** Whether the source reports RPI / block classification (Bybit-like). */
  readonly reportsRpi?: boolean;
  readonly reportsBlock?: boolean;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BASE_PRICE_CENTS: Record<FixtureSeriesSpec["instrument"], number> = { BTCUSDT: 6_000_000, ETHUSDT: 300_000, SOLUSDT: 15_000 };
const BASE_TURNOVER: Record<FixtureSeriesSpec["instrument"], number> = { BTCUSDT: 50_000, ETHUSDT: 20_000, SOLUSDT: 8_000 };
const cents = (c: number): NonNegativeDecimalString => {
  const s = String(Math.max(1, Math.round(c)));
  const whole = s.length > 2 ? s.slice(0, -2) : "0";
  const frac = s.padStart(3, "0").slice(-2).replace(/0+$/u, "");
  return (frac === "" ? whole : whole + "." + frac) as NonNegativeDecimalString;
};
const int = (n: number): NonNegativeDecimalString => String(Math.max(0, Math.round(n))) as NonNegativeDecimalString;

export function fixtureIdentity(spec: FixtureSeriesSpec): SeriesIdentity {
  return { seriesKind: "trade_aggregate", seriesRef: "fixture:" + spec.venue + ":" + spec.productType + ":" + spec.instrument, venue: spec.venue, productType: spec.productType,
    instrument: spec.instrument, quoteAsset: "USDT", mappingVersion: "fixture-v1", dataClass: "fixture" };
}

interface MinuteShape { turnoverMult: number; driftBps: number; buyShare: number; unknownShare: number; coverage: CoverageState | "absent"; zero: boolean; rpiShare: number }

function shapeAt(spec: FixtureSeriesSpec, t: number): MinuteShape {
  const shape: MinuteShape = { turnoverMult: 1, driftBps: 0, buyShare: 0.5, unknownShare: 0, coverage: "complete", zero: false, rpiShare: 0.1 };
  if (t < FIXTURE_EVAL_DAY_START) return shape;
  const hourOfDay = (t - FIXTURE_EVAL_DAY_START) / HOUR;
  for (const w of spec.scenarios) {
    if (hourOfDay < w.startHour || hourOfDay >= w.startHour + w.hours) continue;
    const into = hourOfDay - w.startHour; // hours into the scenario
    switch (w.kind) {
      case "high_turnover_rising_price": shape.turnoverMult = 4; shape.driftBps = 4; shape.buyShare = 0.6; break;
      case "high_turnover_falling_price": shape.turnoverMult = 4; shape.driftBps = -4; shape.buyShare = 0.4; break;
      case "low_turnover_rising_price": shape.turnoverMult = 0.2; shape.driftBps = 4; break;
      case "low_turnover_falling_price": shape.turnoverMult = 0.2; shape.driftBps = -4; break;
      case "buy_imbalance": shape.buyShare = 0.85; break;
      case "sell_imbalance": shape.buyShare = 0.15; break;
      case "positive_delta_declining_price": shape.buyShare = 0.85; shape.driftBps = -4; break;
      case "negative_delta_rising_price": shape.buyShare = 0.15; shape.driftBps = 4; break;
      case "volume_spike": if (into < 1) shape.turnoverMult = 6; break;
      case "sustained_expansion": shape.turnoverMult = 3; break;
      case "fading_activity": shape.turnoverMult = Math.max(1, 4 - 1.5 * Math.floor(into)); break;
      case "failed_bursts": shape.turnoverMult = Math.floor(into) % 2 === 0 ? 3 : 1; break;
      case "missing_trade_side": shape.unknownShare = 0.3; break;
      case "rpi_heavy": shape.rpiShare = 0.6; break;
      case "incomplete_capture": if (Math.floor((t - FIXTURE_EVAL_DAY_START) / MIN) % 7 === 0) shape.coverage = "incomplete"; break;
      case "zero_turnover": shape.zero = true; break;
      case "outage_then_recovery":
        if (into < 1) shape.coverage = "absent";
        else if (into < 1 + 1 / 6) shape.coverage = "stale";
        break;
    }
  }
  return shape;
}

/** Generate the minute aggregates of one fixture series (8 days). */
export function fixtureAggregates(spec: FixtureSeriesSpec): OneMinuteAggregate[] {
  const rnd = mulberry32(spec.seed);
  const id = fixtureIdentity(spec);
  const out: OneMinuteAggregate[] = [];
  let price = BASE_PRICE_CENTS[spec.instrument] * (spec.productType === "linear_perpetual" ? 1.0005 : 1);
  for (let t = FIXTURE_T0; t < FIXTURE_T0 + FIXTURE_DAYS * 86_400_000; t += MIN) {
    const s = shapeAt(spec, t);
    const noise = rnd();
    const hour = new Date(t).getUTCHours();
    const session = hour >= 13 && hour <= 15 ? 2 : 1;
    const open = price;
    price = Math.max(100, open * (1 + (s.driftBps + (noise - 0.5) * 2) / 10_000));
    const close = price;
    if (s.coverage === "absent") { rnd(); continue; }
    const trades = s.zero ? 0 : Math.max(1, Math.round((40 + noise * 20) * session * s.turnoverMult));
    const quote = s.zero ? 0 : Math.round(BASE_TURNOVER[spec.instrument] * session * s.turnoverMult * (0.9 + rnd() * 0.2));
    const unknown = Math.round(quote * s.unknownShare);
    const buy = Math.round((quote - unknown) * s.buyShare);
    const sell = quote - unknown - buy;
    const unknownTrades = s.unknownShare > 0 && trades > 0 ? Math.max(1, Math.round(trades * s.unknownShare)) : 0;
    const buyTrades = Math.round((trades - unknownTrades) * s.buyShare);
    const sellTrades = trades - unknownTrades - buyTrades;
    const hi = Math.max(open, close) * 1.0003;
    const lo = Math.min(open, close) * 0.9997;
    const complete = s.coverage === "complete";
    const partialSide = unknown > 0;
    const coverageState: CoverageState = !complete ? (s.coverage as CoverageState) : partialSide ? "degraded" : "complete";
    const reasons = [...(partialSide ? ["aggressor_partially_unknown"] : []), ...(s.coverage === "stale" ? ["feed_stale"] : []), ...(s.coverage === "incomplete" ? ["partial_coverage"] : [])].sort();
    const rpi = Math.round(quote * s.rpiShare);
    const block = Math.round(quote * 0.02);
    out.push({
      series: { mappingId: id.seriesRef, venue: spec.venue, productType: spec.productType, venueInstrumentId: spec.instrument, canonicalInstrumentId: spec.instrument.replace("USDT", "/USDT"), quoteAsset: "USDT", mappingVersion: "fixture-v1" },
      windowStartMs: t, windowEndMs: t + MIN, coverageState, coveredDurationMs: complete ? MIN : 30_000,
      openPrice: trades === 0 ? null : cents(open), highPrice: trades === 0 ? null : cents(hi), lowPrice: trades === 0 ? null : cents(lo), closePrice: trades === 0 ? null : cents(close),
      baseQuantity: int(quote / (close / 100)), quoteTurnover: int(quote), tradeCount: trades,
      takerBuyQuoteTurnover: partialSide ? null : int(buy), takerSellQuoteTurnover: partialSide ? null : int(sell),
      aggressorClassificationStatus: partialSide ? "partial" : "complete", aggressorBuyQuoteTurnover: int(buy), aggressorSellQuoteTurnover: int(sell), aggressorUnknownQuoteTurnover: int(unknown),
      aggressorBuyTradeCount: buyTrades, aggressorSellTradeCount: sellTrades, aggressorUnknownTradeCount: unknownTrades, duplicateEventCount: 0,
      rpiClassificationStatus: spec.reportsRpi === true && trades > 0 ? "complete" : "not_reported",
      rpiQuoteTurnover: spec.reportsRpi === true && trades > 0 ? int(rpi) : null, nonRpiQuoteTurnover: spec.reportsRpi === true && trades > 0 ? int(quote - rpi) : null,
      rpiUnclassifiedQuoteTurnover: spec.reportsRpi === true && trades > 0 ? int(0) : null,
      blockTradeClassificationStatus: spec.reportsBlock === true && trades > 0 ? "complete" : "not_reported",
      blockTradeQuoteTurnover: spec.reportsBlock === true && trades > 0 ? int(block) : null, nonBlockTradeQuoteTurnover: spec.reportsBlock === true && trades > 0 ? int(quote - block) : null,
      blockTradeUnclassifiedQuoteTurnover: spec.reportsBlock === true && trades > 0 ? int(0) : null,
      firstSourceEventTimeMs: trades === 0 ? null : t, lastSourceEventTimeMs: trades === 0 ? null : t + 59_000, firstSourceEventId: trades === 0 ? null : String(t), lastSourceEventId: trades === 0 ? null : String(t + 1),
      lastReceivedAtMs: t + 59_100, adapterVersions: ["fixture-v1"], aggregationVersion: "vie-agg-1m-v1", qualityReasons: reasons
    });
  }
  return out;
}

/** The canonical Stage 7 fixture universe: one series per scenario family, plus cross-market sets. */
export function stage7FixtureUniverse(): readonly FixtureSeriesSpec[] {
  const s = (venue: Venue, productType: ProductType, instrument: FixtureSeriesSpec["instrument"], seed: number, scenarios: ScenarioWindow[], extra: Partial<FixtureSeriesSpec> = {}): FixtureSeriesSpec =>
    ({ venue, productType, instrument, seed, scenarios, ...extra });
  return [
    // Binance Spot BTC: price/activity combinations through the day.
    s("binance", "spot", "BTCUSDT", 11, [
      { kind: "high_turnover_rising_price", startHour: 2, hours: 2 }, { kind: "high_turnover_falling_price", startHour: 5, hours: 2 },
      { kind: "low_turnover_rising_price", startHour: 8, hours: 2 }, { kind: "low_turnover_falling_price", startHour: 11, hours: 2 },
      { kind: "volume_spike", startHour: 17, hours: 1 }, { kind: "sustained_expansion", startHour: 19, hours: 4 }
    ]),
    // Binance USD-M BTC (perpetual): flow scenarios; diverges from spot around 19:00-23:00 (no expansion there).
    s("binance", "linear_perpetual", "BTCUSDT", 12, [
      { kind: "buy_imbalance", startHour: 2, hours: 2 }, { kind: "sell_imbalance", startHour: 5, hours: 2 },
      { kind: "positive_delta_declining_price", startHour: 8, hours: 2 }, { kind: "negative_delta_rising_price", startHour: 11, hours: 2 },
      { kind: "missing_trade_side", startHour: 15, hours: 2 }
    ], { reportsRpi: true }),
    // Bybit linear BTC: venue counterpart; same expansion as Binance spot? No: fading + bursts + RPI-heavy.
    s("bybit", "linear_perpetual", "BTCUSDT", 13, [
      { kind: "fading_activity", startHour: 2, hours: 4 }, { kind: "failed_bursts", startHour: 8, hours: 6 },
      { kind: "rpi_heavy", startHour: 15, hours: 2 }, { kind: "sustained_expansion", startHour: 19, hours: 4 }
    ], { reportsRpi: true, reportsBlock: true }),
    // Bybit spot BTC: data-quality scenarios.
    s("bybit", "spot", "BTCUSDT", 14, [
      { kind: "incomplete_capture", startHour: 2, hours: 2 }, { kind: "zero_turnover", startHour: 5, hours: 1 }, { kind: "outage_then_recovery", startHour: 8, hours: 3 }
    ], { reportsRpi: true, reportsBlock: true }),
    // ETH / SOL on Binance spot: synchronised expansion with BTC spot at 19:00-23:00.
    s("binance", "spot", "ETHUSDT", 15, [{ kind: "sustained_expansion", startHour: 19, hours: 4 }]),
    s("binance", "spot", "SOLUSDT", 16, [{ kind: "sustained_expansion", startHour: 19, hours: 4 }, { kind: "volume_spike", startHour: 3, hours: 1 }])
  ];
}
