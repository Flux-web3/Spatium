/** Deterministic synthetic candle fixtures (no randomness). */
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const T0 = Date.UTC(2024, 0, 1);

const TF = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": HOUR, "4h": 4 * HOUR, "1d": DAY };

export function series(overrides = {}) {
  return { venue: "binance", productType: "spot", symbol: "BTCUSDT", timeframe: "1d", ...overrides };
}

/** Build candles from a close-price list; open = previous close, high/low bracket open/close. */
export function candlesFromCloses(closes, { seriesKey = series(), start = T0, volume = () => "100", quoteVolume = (i, c) => c, highPad = "1", lowPad = "1" } = {}) {
  const tf = TF[seriesKey.timeframe];
  const out = [];
  let previous = closes[0];
  closes.forEach((close, i) => {
    const open = String(previous);
    const c = String(close);
    const hi = Math.max(Number(open), Number(c)) + Number(highPad);
    const lo = Math.max(0.01, Math.min(Number(open), Number(c)) - Number(lowPad));
    out.push({
      series: seriesKey,
      openTimeMs: start + i * tf,
      closeTimeMs: start + (i + 1) * tf,
      open, high: String(hi), low: String(Number(lo.toFixed(8))), close: c,
      baseVolume: String(volume(i)), quoteVolume: String(quoteVolume(i, c)), tradeCount: 10,
      isFinal: true, source: "fixture"
    });
    previous = close;
  });
  return out;
}

/** Trend: flat chop, then a steady rise, then a decline. Integers only to keep fixtures exact. */
export function trendCloses(warmup = 380, rise = 60, fall = 60) {
  const closes = [];
  for (let i = 0; i < warmup; i += 1) closes.push(100 + (i % 7) - 3);
  let p = 100;
  for (let i = 0; i < rise; i += 1) { p += 2; closes.push(p); }
  for (let i = 0; i < fall; i += 1) { p -= 3; closes.push(p); }
  return closes;
}

export const COSTS = { version: "test-costs-v1", source: "assumption", label: "fixture costs", feeBpsPerSide: "10", halfSpreadBps: "1", slippageBpsPerSide: "2" };
export const FILL = { version: "next-open-v1", latencyMs: 60_000 };

/** Rise, then a choppy decline (ensemble agreement falls gradually), then a steady fall. */
export function choppyDeclineCloses() {
  const closes = [];
  for (let i = 0; i < 380; i += 1) closes.push(100 + (i % 7) - 3);
  let p = 100;
  for (let i = 0; i < 60; i += 1) { p += 2; closes.push(p); }
  for (let i = 0; i < 40; i += 1) { p += i % 2 === 0 ? -4 : 2; closes.push(p); }
  for (let i = 0; i < 40; i += 1) { p -= 3; closes.push(p); }
  return closes;
}
