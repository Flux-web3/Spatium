import { createHash } from "node:crypto";

/**
 * Crypto Fundamental Intelligence Engine (CFIE) shared vocabulary.
 * Provenance: adapted from Synodos PR #10 (apps/api/src/intel/fundamentalEvents.ts) without zod;
 * SPATIUM uses hand-written validators to avoid new runtime dependencies.
 */
export const FUNDAMENTAL_EVENT_CATEGORIES = [
  "CEX_LISTING", "CEX_DELISTING", "CEX_RESTRICTION", "TOKEN_LAUNCH", "TOKEN_UNLOCK", "TOKEN_EMISSION",
  "TOKEN_BURN", "TOKEN_BUYBACK", "TREASURY_ACTIVITY", "PROTOCOL_LAUNCH", "PROTOCOL_UPGRADE", "INTEGRATION",
  "GOVERNANCE", "EXPLOIT", "OUTAGE", "REGULATORY", "MACRO", "INSTITUTIONAL_FLOW", "ONCHAIN_FLOW",
  "DERIVATIVES_POSITIONING", "GEOPOLITICAL", "NATURAL_HAZARD", "OTHER",
] as const;
export type FundamentalEventCategory = (typeof FUNDAMENTAL_EVENT_CATEGORIES)[number];

export const EVENT_LIFECYCLE_STATES = [
  "SCHEDULED", "REPORTED_UNCONFIRMED", "CORROBORATED", "ESCALATED", "UPDATED", "RESOLVED", "RETRACTED", "SUPERSEDED",
] as const;
export type EventLifecycleState = (typeof EVENT_LIFECYCLE_STATES)[number];

export const SOURCE_LINEAGE_TYPES = [
  "ORIGINATES", "SYNDICATED_COPY", "INDEPENDENT_CORROBORATION", "UPDATES", "CORRECTS", "RETRACTS",
] as const;
export type SourceLineageType = (typeof SOURCE_LINEAGE_TYPES)[number];

export const SOURCE_CLASSES = [
  "OFFICIAL_PRIMARY", "LICENSED_NEWS", "AGGREGATOR", "ONCHAIN_PROVIDER", "MACRO_OFFICIAL", "HAZARD_OFFICIAL",
  "USER_SUBMITTED", "SYNTHETIC_FIXTURE",
] as const;
export type SourceClass = (typeof SOURCE_CLASSES)[number];

export const OBSERVATION_DATA_CLASSES = ["SYNTHETIC", "REPLAY", "LICENSED_EXTERNAL", "PUBLIC_EXTERNAL", "USER_SUBMITTED"] as const;
export type ObservationDataClass = (typeof OBSERVATION_DATA_CLASSES)[number];

export const SOURCE_CONFIDENCE = ["UNVERIFIED", "SINGLE_SOURCE", "INDEPENDENTLY_CORROBORATED", "PRIMARY_CONFIRMED"] as const;
export type SourceConfidence = (typeof SOURCE_CONFIDENCE)[number];

/** Source classes whose ORIGINATES lineage counts as primary confirmation. */
export const PRIMARY_SOURCE_CLASSES: ReadonlySet<string> = new Set(["OFFICIAL_PRIMARY", "MACRO_OFFICIAL", "HAZARD_OFFICIAL"]);

export class FundamentalsError extends Error {
  public readonly code: string;
  public constructor(code: string, message: string) {
    super(message);
    this.name = "FundamentalsError";
    this.code = code;
  }
}

const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u;

/** Parse an ISO-8601 instant that carries an explicit zone; anything else is refused. */
export function parseInstant(value: string | Date, field: string): number {
  if (value instanceof Date) {
    const t = value.getTime();
    if (!Number.isFinite(t)) throw new FundamentalsError("INVALID_TIMESTAMP", field + " is not a valid date.");
    return t;
  }
  if (typeof value !== "string" || !ZONED_ISO.test(value)) {
    throw new FundamentalsError("INVALID_TIMESTAMP", field + " must be ISO-8601 with an explicit timezone.");
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new FundamentalsError("INVALID_TIMESTAMP", field + " must be a valid ISO-8601 instant.");
  return parsed;
}

export function optionalInstant(value: string | Date | null | undefined, field: string): number | null {
  return value === null || value === undefined ? null : parseInstant(value, field);
}

export function toIso(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value instanceof Date ? value.getTime() : Date.parse(value)).toISOString();
}

/** Deterministic JSON with sorted object keys (hash input). */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().filter(k => record[k] !== undefined)
      .map(k => JSON.stringify(k) + ":" + stableJson(record[k])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,79}$/u;
export const ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,159}$/u;
export const SHA256 = /^[a-f0-9]{64}$/u;

export function oneOf<T extends string>(values: readonly T[], value: unknown, field: string): T {
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
    throw new FundamentalsError("INVALID_FIELD", field + " must be one of " + values.join(", ") + ".");
  }
  return value as T;
}

export function boundedText(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== "string") throw new FundamentalsError("INVALID_FIELD", field + " must be text.");
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max) {
    throw new FundamentalsError("INVALID_FIELD", field + " must be " + min + "–" + max + " characters.");
  }
  return trimmed;
}

export function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === null || value === undefined) return null;
  return boundedText(value, field, 1, max);
}

export function httpsUrl(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || value.length > 2048) throw new FundamentalsError("INVALID_FIELD", field + " must be an https URL.");
  let url: URL;
  try { url = new URL(value); } catch { throw new FundamentalsError("INVALID_FIELD", field + " must be an https URL."); }
  if (url.protocol !== "https:") throw new FundamentalsError("INVALID_FIELD", field + " must be an https URL.");
  return url.toString();
}
