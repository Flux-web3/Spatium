import { asNonNegativeDecimalString, decCmp, type NonNegativeDecimalString } from "@vie-mavi/domain";

/**
 * Bybit V5 public risk-limit payload validator (GET /v5/market/risk-limit).
 *
 * OFFLINE ONLY. SPATIUM does not fetch this endpoint: its use is pending the
 * Bybit API-terms clarification (register source Y5). The validator exists so
 * that, once a permitted copy exists, nothing is used unless it passes an
 * exact schema check. Field names follow the owner-supplied field list
 * (risk ID, symbol, risk-limit value, initial-margin rate,
 * maintenance-margin rate, maximum leverage, maintenance-margin deduction)
 * and the Bybit V5 naming convention; they have NOT been checked against the
 * live documentation from this build environment.
 *
 * Validation is strict: unknown fields, non-decimal strings, duplicate IDs,
 * non-ascending tiers or IMR < MMR reject the whole payload. An empty
 * mmDeduction is kept as "unknown" (null), never as zero.
 *
 * These fields alone are NOT sufficient to reproduce Bybit liquidation
 * outcomes (position mode, isolated/cross, mark price, fees and the exact
 * liquidation formula are not part of this payload), so the result carries
 * `semanticsVerified: false` and cannot by itself make a perpetual position
 * eligible for the constrained portfolio.
 */
export const BYBIT_RISK_LIMIT_SCHEMA_VERSION = "bybit-v5-risk-limit-v1";

export interface BybitRiskTier {
  readonly riskId: number;
  readonly symbol: string;
  readonly riskLimitValue: NonNegativeDecimalString;
  readonly initialMarginRate: NonNegativeDecimalString;
  readonly maintenanceMarginRate: NonNegativeDecimalString;
  readonly maxLeverage: NonNegativeDecimalString;
  /** null when Bybit sends an empty string: unknown, not zero. */
  readonly maintenanceMarginDeduction: NonNegativeDecimalString | null;
  readonly isLowestRisk: boolean;
}

export interface BybitRiskLimitSet {
  readonly schemaVersion: typeof BYBIT_RISK_LIMIT_SCHEMA_VERSION;
  readonly category: "linear";
  readonly bySymbol: ReadonlyMap<string, readonly BybitRiskTier[]>;
  readonly serverTimeMs: number | null;
  readonly nextPageCursor: string | null;
  readonly semanticsVerified: false;
  readonly fieldSource: string;
}

export class RiskLimitPayloadError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "RiskLimitPayloadError";
  }
}

const TOP_KEYS = new Set(["retCode", "retMsg", "result", "retExtInfo", "time"]);
const RESULT_KEYS = new Set(["category", "list", "nextPageCursor"]);
const TIER_KEYS = new Set(["id", "symbol", "riskLimitValue", "maintenanceMargin", "initialMargin", "isLowestRisk", "maxLeverage", "mmDeduction"]);

function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RiskLimitPayloadError(where + " must be an object");
  return value as Record<string, unknown>;
}

function onlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new RiskLimitPayloadError(where + " has unexpected field '" + key + "' (schema drift: re-verify against the documentation)");
  }
}

function positiveDecimal(value: unknown, where: string): NonNegativeDecimalString {
  if (typeof value !== "string") throw new RiskLimitPayloadError(where + " must be a decimal string");
  let parsed: NonNegativeDecimalString;
  try {
    parsed = asNonNegativeDecimalString(value);
  } catch {
    throw new RiskLimitPayloadError(where + " must be a plain non-negative decimal string, got '" + value + "'");
  }
  if (decCmp(parsed, "0") <= 0) throw new RiskLimitPayloadError(where + " must be greater than zero");
  return parsed;
}

export function parseBybitRiskLimits(payload: unknown): BybitRiskLimitSet {
  const top = record(payload, "payload");
  onlyKeys(top, TOP_KEYS, "payload");
  if (top["retCode"] !== 0) throw new RiskLimitPayloadError("retCode must be 0, got " + String(top["retCode"]));
  const result = record(top["result"], "result");
  onlyKeys(result, RESULT_KEYS, "result");
  if (result["category"] !== "linear") throw new RiskLimitPayloadError("Only category 'linear' is supported");
  const list = result["list"];
  if (!Array.isArray(list) || list.length === 0) throw new RiskLimitPayloadError("result.list must be a non-empty array");
  const cursor = result["nextPageCursor"];
  if (cursor !== undefined && typeof cursor !== "string") throw new RiskLimitPayloadError("nextPageCursor must be a string");
  const time = top["time"];
  if (time !== undefined && (typeof time !== "number" || !Number.isSafeInteger(time) || time <= 0)) throw new RiskLimitPayloadError("time must be a positive integer (ms)");

  const ids = new Set<number>();
  const bySymbol = new Map<string, BybitRiskTier[]>();
  list.forEach((raw, index) => {
    const where = "list[" + index + "]";
    const t = record(raw, where);
    onlyKeys(t, TIER_KEYS, where);
    for (const key of TIER_KEYS) {
      if (!(key in t)) throw new RiskLimitPayloadError(where + " is missing '" + key + "'");
    }
    const id = t["id"];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new RiskLimitPayloadError(where + ".id must be a positive integer");
    if (ids.has(id)) throw new RiskLimitPayloadError(where + ".id " + id + " is duplicated");
    ids.add(id);
    const symbol = t["symbol"];
    if (typeof symbol !== "string" || !/^[A-Z0-9]{2,30}$/u.test(symbol)) throw new RiskLimitPayloadError(where + ".symbol is invalid");
    const lowest = t["isLowestRisk"];
    if (lowest !== 0 && lowest !== 1) throw new RiskLimitPayloadError(where + ".isLowestRisk must be 0 or 1");
    const initialMarginRate = positiveDecimal(t["initialMargin"], where + ".initialMargin");
    const maintenanceMarginRate = positiveDecimal(t["maintenanceMargin"], where + ".maintenanceMargin");
    if (decCmp(initialMarginRate, "1") > 0 || decCmp(maintenanceMarginRate, "1") >= 0) throw new RiskLimitPayloadError(where + " margin rates must be fractions");
    if (decCmp(initialMarginRate, maintenanceMarginRate) < 0) throw new RiskLimitPayloadError(where + " initialMargin is below maintenanceMargin");
    const mmd = t["mmDeduction"];
    let deduction: NonNegativeDecimalString | null = null;
    if (mmd !== "") {
      if (typeof mmd !== "string") throw new RiskLimitPayloadError(where + ".mmDeduction must be a string");
      try {
        deduction = asNonNegativeDecimalString(mmd);
      } catch {
        throw new RiskLimitPayloadError(where + ".mmDeduction must be a non-negative decimal string or empty");
      }
    }
    const tier: BybitRiskTier = {
      riskId: id, symbol, riskLimitValue: positiveDecimal(t["riskLimitValue"], where + ".riskLimitValue"), initialMarginRate, maintenanceMarginRate,
      maxLeverage: positiveDecimal(t["maxLeverage"], where + ".maxLeverage"), maintenanceMarginDeduction: deduction, isLowestRisk: lowest === 1
    };
    const tiers = bySymbol.get(symbol) ?? [];
    tiers.push(tier);
    bySymbol.set(symbol, tiers);
  });

  for (const [symbol, tiers] of bySymbol) {
    tiers.sort((a, b) => decCmp(a.riskLimitValue, b.riskLimitValue));
    for (let i = 1; i < tiers.length; i += 1) {
      const prev = tiers[i - 1]!;
      const cur = tiers[i]!;
      if (decCmp(cur.riskLimitValue, prev.riskLimitValue) === 0) throw new RiskLimitPayloadError(symbol + " has two tiers with riskLimitValue " + cur.riskLimitValue);
      if (decCmp(cur.maintenanceMarginRate, prev.maintenanceMarginRate) < 0) throw new RiskLimitPayloadError(symbol + " maintenance margin decreases with a higher tier");
      if (decCmp(cur.maxLeverage, prev.maxLeverage) > 0) throw new RiskLimitPayloadError(symbol + " max leverage increases with a higher tier");
    }
    const lowest = tiers.filter(t => t.isLowestRisk);
    if (lowest.length !== 1 || lowest[0] !== tiers[0]) throw new RiskLimitPayloadError(symbol + " must have exactly one isLowestRisk tier and it must be the smallest");
  }

  return {
    schemaVersion: BYBIT_RISK_LIMIT_SCHEMA_VERSION,
    category: "linear",
    bySymbol,
    serverTimeMs: typeof time === "number" ? time : null,
    nextPageCursor: typeof cursor === "string" && cursor.length > 0 ? cursor : null,
    semanticsVerified: false,
    fieldSource: "owner-supplied field list + Bybit V5 naming; not verified against live documentation"
  };
}
