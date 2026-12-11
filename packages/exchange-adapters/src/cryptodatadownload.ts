import {
  CandleValidationError,
  TIMEFRAME_MS,
  validateCandle,
  type Candle,
  type CandleSeriesKey
} from "@vie-mavi/domain";
import type { CandlePage } from "./candles.js";

function headerKey(value: string): string {
  return value.replace(/^\uFEFF/u, "").trim().toLowerCase().replace(/[^a-z0-9]/gu, "");
}
function csvCells(line: string): string[] | null {
  const cells: string[] = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { value += '"'; i += 1; }
      else if (quoted) quoted = false;
      else if (value.length === 0) quoted = true;
      else return null;
    } else if (ch === "," && !quoted) { cells.push(value.trim()); value = ""; }
    else value += ch;
  }
  if (quoted) return null;
  cells.push(value.trim());
  return cells;
}
function timestampMs(value: string): number | null {
  const raw = value.trim();
  if (!/^\d+$/u.test(raw)) return null;
  let epoch: bigint;
  try { epoch = BigInt(raw); }
  catch { return null; }
  if (epoch <= 0n) return null;

  // CDD exports may encode Unix seconds, milliseconds, microseconds or
  // nanoseconds. Keep the integer exact until unit conversion is complete;
  // coercing nanoseconds to Number first loses precision beyond 2^53.
  let milliseconds: bigint;
  if (epoch >= 100_000_000_000_000_000n) {
    if (epoch % 1_000_000n !== 0n) return null;
    milliseconds = epoch / 1_000_000n;
  } else if (epoch >= 100_000_000_000_000n) {
    if (epoch % 1_000n !== 0n) return null;
    milliseconds = epoch / 1_000n;
  } else if (epoch >= 100_000_000_000n) {
    milliseconds = epoch;
  } else if (epoch >= 1_000_000_000n) {
    milliseconds = epoch * 1_000n;
  } else {
    return null;
  }

  const result = Number(milliseconds);
  return Number.isSafeInteger(result) ? result : null;
}
function utcDateMs(value: string): number | null {
  const raw = value.trim();
  if (raw === "") return null;
  const normalized = /^\d{4}-\d{2}-\d{2}$/u.test(raw) ? raw + "T00:00:00.000Z"
    : /(?:Z|[+-]\d{2}:?\d{2})$/iu.test(raw) ? raw : raw.replace(" ", "T") + "Z";
  const n = Date.parse(normalized);
  return Number.isFinite(n) ? n : null;
}
function utcDateMatchesOpen(value: string, openTimeMs: number): boolean {
  const raw = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/u.test(raw)) {
    return new Date(openTimeMs).toISOString().slice(0, 10) === raw;
  }
  const parsed = utcDateMs(raw);
  return parsed !== null && Math.abs(parsed - openTimeMs) <= 1000;
}

function normalizedSymbol(value: string): string { return value.trim().toUpperCase().replace(/[^A-Z0-9]/gu, ""); }
function pairAssets(symbol: string): { base: string; quote: string } {
  const s = normalizedSymbol(symbol);
  for (const quote of ["USDT", "USDC", "BUSD", "FDUSD", "TUSD", "USDP", "USD", "BTC", "ETH", "BNB"]) {
    if (s.endsWith(quote) && s.length > quote.length) return { base: s.slice(0, -quote.length), quote };
  }
  return { base: "", quote: "" };
}
function asText(value: string | undefined): string | null { return value === undefined || value === "" ? null : value; }
function asInteger(value: string): number | null {
  if (!/^\d+$/u.test(value.trim())) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

/** Parse CryptoDataDownload Binance Spot or USDⓈ-M UM historical OHLCV CSV. */
export function parseCryptoDataDownloadCsv(textContent: string, series: CandleSeriesKey, importedAtMs: number, source: string): CandlePage {
  if (series.venue !== "binance") throw new RangeError("CryptoDataDownload parser requires a Binance series.");
  if (series.productType !== "spot" && series.productType !== "linear_perpetual") {
    throw new RangeError("Only Binance Spot and USDⓈ-M linear perpetual data are supported; COIN-M is excluded.");
  }
  const assets = pairAssets(series.symbol);
  if (series.productType === "linear_perpetual" && assets.quote !== "USDT") {
    throw new RangeError("Binance UM imports must use a USDT-quoted symbol; COIN-M contracts are not supported.");
  }
  const lines = textContent.replace(/^\uFEFF/u, "").split(/\r?\n/u).filter(line => line.trim() !== "");
  if (lines.length < 2) throw new TypeError("CSV must contain a header and at least one data row.");
  // Legacy CDD downloads prepend the file URL on line 1. Locate the first
  // actual schema header within the first three non-empty lines.
  const headerIndex = lines.slice(0, 3).findIndex(line => {
    const cells = csvCells(line);
    if (cells === null) return false;
    const keys = new Set(cells.map(headerKey));
    return keys.has("symbol") && keys.has("date") &&
      (keys.has("unixtimestamp") || keys.has("unix") || keys.has("unixopen") || keys.has("timestamp")) &&
      ["open", "high", "low", "close"].every(key => keys.has(key));
  });
  if (headerIndex < 0) throw new TypeError("CryptoDataDownload CSV schema header not found in the first three non-empty lines.");
  const header = csvCells(lines[headerIndex]!);
  if (header === null) throw new TypeError("Malformed CryptoDataDownload CSV header.");
  const columns = new Map<string, number>();
  header.forEach((name, index) => {
    const key = headerKey(name);
    if (key !== "" && columns.has(key)) throw new TypeError("Duplicate CryptoDataDownload column: " + name);
    if (key !== "") columns.set(key, index);
  });
  const column = (label: string, aliases: readonly string[], required = true): number | null => {
    for (const alias of aliases) { const index = columns.get(alias); if (index !== undefined) return index; }
    if (required) throw new TypeError("CryptoDataDownload CSV is missing " + label + ".");
    return null;
  };
  const timestampIndex = column("Unix Timestamp", ["unixtimestamp", "unix", "unixopen", "timestamp"])!;
  const dateIndex = column("UTC Date", ["date", "dateutc", "dateopen"])!;
  const symbolIndex = column("Symbol", ["symbol"])!;
  const openIndex = column("Open", ["open"])!;
  const highIndex = column("High", ["high"])!;
  const lowIndex = column("Low", ["low"])!;
  const closeIndex = column("Close", ["close"])!;
  const baseVolumeIndex = column("Volume (Crypto)", ["volumecrypto", "volumebase", ...(assets.base ? ["volume" + assets.base.toLowerCase()] : [])])!;
  const quoteVolumeIndex = column("Volume Base Ccy", ["volumebaseccy", "volumebasecurrency", "dollarvolume", ...(assets.quote ? ["volume" + assets.quote.toLowerCase()] : [])])!;
  const tradeCountIndex = column("Trade Count", ["tradecount", "numbertrades", "trades", "count"], false);
  const targetSymbol = normalizedSymbol(series.symbol);
  const rows: { openTimeMs: number | null; candle: Candle | null; reason: string | null }[] = [];

  for (const line of lines.slice(headerIndex + 1)) {
    const cells = csvCells(line);
    if (cells === null) { rows.push({ openTimeMs: null, candle: null, reason: "malformed_csv_row" }); continue; }
    const openTimeMs = timestampMs(cells[timestampIndex] ?? "");
    if (openTimeMs === null) { rows.push({ openTimeMs: null, candle: null, reason: "malformed_timestamp" }); continue; }
    if (normalizedSymbol(cells[symbolIndex] ?? "") !== targetSymbol) {
      rows.push({ openTimeMs, candle: null, reason: "symbol_mismatch" }); continue;
    }
    if (!utcDateMatchesOpen(cells[dateIndex] ?? "", openTimeMs)) {
      rows.push({ openTimeMs, candle: null, reason: "date_timestamp_mismatch" }); continue;
    }
    const tradeText = tradeCountIndex === null ? "" : (cells[tradeCountIndex] ?? "");
    const tradeCount = tradeText.trim() === "" ? null : asInteger(tradeText);
    if (tradeText.trim() !== "" && tradeCount === null) {
      rows.push({ openTimeMs, candle: null, reason: "invalid_trade_count" }); continue;
    }
    const openValue = asText(cells[openIndex]);
    const highValue = asText(cells[highIndex]);
    const lowValue = asText(cells[lowIndex]);
    const closeValue = asText(cells[closeIndex]);
    const baseVolumeValue = asText(cells[baseVolumeIndex]);
    const quoteVolumeValue = asText(cells[quoteVolumeIndex]);
    if (openValue === null || highValue === null || lowValue === null || closeValue === null || baseVolumeValue === null) {
      rows.push({ openTimeMs, candle: null, reason: "missing_field" });
      continue;
    }
    try {
      const candle = validateCandle({
        series, openTimeMs, closeTimeMs: openTimeMs + TIMEFRAME_MS[series.timeframe],
        open: openValue, high: highValue, low: lowValue, close: closeValue,
        baseVolume: baseVolumeValue, quoteVolume: quoteVolumeValue, tradeCount,
        isFinal: true, source
      });
      rows.push({ openTimeMs, candle, reason: null });
    } catch (error) {
      rows.push({ openTimeMs, candle: null, reason: error instanceof CandleValidationError ? "invalid:" + error.message : "invalid" });
    }
  }

  const times = rows.map(row => row.openTimeMs).filter((n): n is number => n !== null);
  const order = times.length > 1 && times[0]! > times[times.length - 1]! ? "descending" : "ascending";
  let previous: number | null = null;
  let outOfOrder = 0;
  let openCandlesSkipped = 0;
  let duplicatesInResponse = 0;
  const byTime = new Map<number, Candle[]>();
  const invalid: { openTimeMs: number | null; reason: string }[] = [];
  for (const row of rows) {
    if (row.candle === null) { invalid.push({ openTimeMs: row.openTimeMs, reason: row.reason ?? "invalid" }); continue; }
    if (previous !== null && (order === "ascending" ? row.candle.openTimeMs <= previous : row.candle.openTimeMs >= previous)) outOfOrder += 1;
    previous = row.candle.openTimeMs;
    if (row.candle.closeTimeMs > importedAtMs) { openCandlesSkipped += 1; continue; }
    const sameTime = byTime.get(row.candle.openTimeMs) ?? [];
    sameTime.push(row.candle);
    byTime.set(row.candle.openTimeMs, sameTime);
  }
  const closed: Candle[] = [];
  for (const [openTimeMs, candles] of [...byTime.entries()].sort(([a], [b]) => a - b)) {
    const first = candles[0]!;
    if (candles.some(candle => JSON.stringify(candle) !== JSON.stringify(first))) {
      invalid.push({ openTimeMs, reason: "conflicting_duplicate_in_response" });
      continue;
    }
    duplicatesInResponse += candles.length - 1;
    closed.push(first);
  }
  return { closed, openCandlesSkipped, invalid, duplicatesInResponse, outOfOrderInResponse: outOfOrder };
}
