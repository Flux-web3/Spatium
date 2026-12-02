import { createHash } from "node:crypto";
import type { Candle } from "@vie-mavi/domain";

/** Canonical JSON: sorted keys, no undefined; stable across runs and platforms. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("Non-finite numbers cannot be hashed.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().filter(key => record[key] !== undefined)
    .map(key => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function hashObject(value: unknown): string {
  return sha256(canonicalJson(value));
}

export interface DataSnapshot {
  readonly seriesKey: string;
  readonly candleCount: number;
  readonly firstOpenTimeMs: number | null;
  readonly lastOpenTimeMs: number | null;
  readonly contentHash: string;
}

/** Content hash of the exact candles used (series, times, OHLCV, provenance source). */
export function candleSnapshot(seriesKey: string, candles: readonly Candle[]): DataSnapshot {
  const rows = candles.map(c => [c.openTimeMs, c.open, c.high, c.low, c.close, c.baseVolume, c.quoteVolume, c.tradeCount, c.source]);
  return {
    seriesKey,
    candleCount: candles.length,
    firstOpenTimeMs: candles[0]?.openTimeMs ?? null,
    lastOpenTimeMs: candles.at(-1)?.openTimeMs ?? null,
    contentHash: sha256(seriesKey + "|" + canonicalJson(rows))
  };
}
