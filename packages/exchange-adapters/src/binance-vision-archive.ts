import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import type { CandleSeriesKey } from "@vie-mavi/domain";

const BASE = "https://data.binance.vision";
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_CSV_BYTES = 256 * 1024 * 1024;

export interface BinanceVisionArchive {
  readonly csv: string;
  readonly archiveSha256: string;
  readonly checksumSha256: string;
  readonly archiveUrl: string;
  readonly checksumUrl: string;
  readonly archiveBytes: number;
  readonly csvBytes: number;
}
export interface BinanceVisionArchiveClientOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}
function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function extractSingleCsvZip(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const min = Math.max(0, bytes.length - 65_557);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= min; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Binance archive is not a valid ZIP (end record missing).");
  const entries = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (entries !== 1 || centralOffset + centralSize > bytes.length) throw new Error("Binance kline archive must contain exactly one file.");
  if (view.getUint32(centralOffset, true) !== 0x02014b50) throw new Error("Binance ZIP central directory is malformed.");
  const method = view.getUint16(centralOffset + 10, true);
  const expectedCrc = view.getUint32(centralOffset + 16, true);
  const compressedSize = view.getUint32(centralOffset + 20, true);
  const uncompressedSize = view.getUint32(centralOffset + 24, true);
  const nameLength = view.getUint16(centralOffset + 28, true);
  const localOffset = view.getUint32(centralOffset + 42, true);
  const name = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(centralOffset + 46, centralOffset + 46 + nameLength));
  if (!name.endsWith(".csv") || name.includes("/") || name.includes("\\\\")) throw new Error("Binance ZIP entry must be a single root-level CSV.");
  if (uncompressedSize > MAX_CSV_BYTES || compressedSize > bytes.length) throw new Error("Binance CSV archive exceeds configured size limits.");
  if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error("Binance ZIP local file header is malformed.");
  const localNameLength = view.getUint16(localOffset + 26, true);
  const localExtraLength = view.getUint16(localOffset + 28, true);
  const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
  const compressed = bytes.subarray(dataOffset, dataOffset + compressedSize);
  if (compressed.length !== compressedSize) throw new Error("Binance ZIP payload is truncated.");
  let output: Uint8Array;
  if (method === 0) output = compressed.slice();
  else if (method === 8) output = new Uint8Array(inflateRawSync(compressed, { maxOutputLength: MAX_CSV_BYTES }));
  else throw new Error("Unsupported Binance ZIP compression method: " + method);
  if (output.length !== uncompressedSize || crc32(output) !== expectedCrc) throw new Error("Binance ZIP entry failed size/CRC integrity verification.");
  return output;
}
async function boundedFetch(fetchImpl: typeof fetch, url: string, timeoutMs: number, maxBytes: number): Promise<Uint8Array> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { method: "GET", redirect: "error", signal: controller.signal });
    if (!response.ok) throw new Error("Binance archive request failed with HTTP " + response.status + " for " + url);
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error("Binance archive response exceeds configured size limit.");
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("Binance archive response body is empty.");
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > maxBytes) { await reader.cancel().catch(() => undefined); throw new Error("Binance archive response exceeds configured size limit."); }
        chunks.push(next.value);
      }
    } finally { reader.releaseLock(); }
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
    return result;
  } finally { clearTimeout(timeout); }
}
function archivePath(series: CandleSeriesKey, year: number, month: number): string {
  if (series.venue !== "binance") throw new RangeError("Binance Vision archive client requires a Binance series.");
  const market = series.productType === "spot" ? "spot" : "futures/um";
  const period = String(month).padStart(2, "0");
  const stem = series.symbol + "-" + series.timeframe + "-" + year + "-" + period;
  return "/data/" + market + "/monthly/klines/" + encodeURIComponent(series.symbol) + "/" +
    encodeURIComponent(series.timeframe) + "/" + stem + ".zip";
}
export class BinanceVisionArchiveClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  public constructor(options: BinanceVisionArchiveClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1_000 || this.timeoutMs > 120_000) throw new RangeError("timeoutMs must be 1000..120000.");
  }
  public async fetchMonthlyKlines(series: CandleSeriesKey, year: number, month: number): Promise<BinanceVisionArchive> {
    if (!Number.isSafeInteger(year) || year < 2017 || year > 2100 || !Number.isSafeInteger(month) || month < 1 || month > 12) {
      throw new RangeError("Invalid Binance Vision archive year/month.");
    }
    const path = archivePath(series, year, month);
    const archiveUrl = BASE + path;
    const checksumUrl = archiveUrl + ".CHECKSUM";
    const archive = await boundedFetch(this.fetchImpl, archiveUrl, this.timeoutMs, MAX_ARCHIVE_BYTES);
    const checksumBytes = await boundedFetch(this.fetchImpl, checksumUrl, this.timeoutMs, 4096);
    const checksumText = new TextDecoder("utf-8", { fatal: true }).decode(checksumBytes).trim();
    const match = /^([a-f0-9]{64})\\s+\\*?([^\\s]+)$/iu.exec(checksumText);
    if (match === null || match[2] !== archiveUrl.split("/").at(-1)) throw new Error("Binance archive checksum file has an unexpected format or filename.");
    const archiveSha256 = sha256(archive);
    if (archiveSha256 !== match[1]!.toLowerCase()) throw new Error("Binance archive SHA-256 checksum mismatch.");
    const csvBytes = extractSingleCsvZip(archive);
    const csv = new TextDecoder("utf-8", { fatal: true }).decode(csvBytes);
    return { csv, archiveSha256, checksumSha256: sha256(checksumBytes), archiveUrl, checksumUrl,
      archiveBytes: archive.length, csvBytes: csvBytes.length };
  }
}
