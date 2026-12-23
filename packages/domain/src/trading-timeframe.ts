import type { CandleTimeframe } from "./candle.js";

/**
 * SPATIUM intraday trade contract.
 *
 * Five-minute candles are the canonical raw collection interval. Fifteen
 * minutes is the default signal decision cadence; five minutes remains the
 * execution/confirmation cadence. No trade decision may use 4h, daily or any
 * slower interval, under any policy version.
 *
 * The allowlist is versioned. Exactly one version is active. The 1m
 * candidate is registered so that enabling it is a recorded policy switch,
 * not a rewrite of the replay engine, but it stays disabled until the owner
 * records the decision (Notion "Binding owner rule — 12 December 2026"
 * prohibits 1m; a later chat allowed 1m–1h; the conflict is unresolved).
 * 1m can never be derived from 5m: a 1m policy requires a native 1m source.
 */

/** Every interval any policy version may ever allow. The ceiling is 1h. */
export type TradeTimeframe = "1m" | "5m" | "10m" | "15m" | "30m" | "45m" | "1h";

export type TradeTimeframePolicyStatus = "active" | "pending_owner_decision" | "superseded";

export interface TradeTimeframePolicy {
  readonly version: string;
  readonly status: TradeTimeframePolicyStatus;
  readonly timeframes: readonly TradeTimeframe[];
  readonly baseTimeframe: TradeTimeframe;
  readonly primaryDecisionTimeframe: TradeTimeframe;
  readonly executionTimeframe: TradeTimeframe;
  /** How 1m candles may be sourced: never, or only from a native 1m exchange series. */
  readonly oneMinuteSource: "prohibited" | "native_1m_only";
  readonly authority: string;
}

const CEILING_MS = 60 * 60 * 1000;
const TIMEFRAME_MINUTES: Readonly<Record<TradeTimeframe, number>> = {
  "1m": 1, "5m": 5, "10m": 10, "15m": 15, "30m": 30, "45m": 45, "1h": 60
};

export const TRADE_TIMEFRAME_POLICIES: readonly TradeTimeframePolicy[] = Object.freeze([
  Object.freeze({
    version: "spatium-intraday-trade-timeframes-v2",
    status: "active",
    timeframes: Object.freeze(["5m", "10m", "15m", "30m", "45m", "1h"] as const),
    baseTimeframe: "5m",
    primaryDecisionTimeframe: "15m",
    executionTimeframe: "5m",
    oneMinuteSource: "prohibited",
    authority: "Notion: Binding owner rule — 12 December 2026 (5m, 10m, 15m, 30m, 45m, 1h; 1m prohibited)"
  }),
  Object.freeze({
    version: "spatium-intraday-trade-timeframes-v3-1m-candidate",
    status: "pending_owner_decision",
    timeframes: Object.freeze(["1m", "5m", "10m", "15m", "30m", "45m", "1h"] as const),
    baseTimeframe: "5m",
    primaryDecisionTimeframe: "15m",
    executionTimeframe: "5m",
    oneMinuteSource: "native_1m_only",
    authority: "Candidate only. Needs a recorded owner decision and a rights review for native 1m collection."
  })
] satisfies readonly TradeTimeframePolicy[]);

/** Validate every registered policy. Runs at module load, so a bad edit fails fast. */
export function assertTradeTimeframePolicyRegistry(policies: readonly TradeTimeframePolicy[]): void {
  const active = policies.filter(p => p.status === "active");
  if (active.length !== 1) throw new Error("Exactly one trade timeframe policy must be active; found " + active.length + ".");
  const versions = new Set<string>();
  for (const policy of policies) {
    if (versions.has(policy.version)) throw new Error("Duplicate trade timeframe policy version " + policy.version + ".");
    versions.add(policy.version);
    if (policy.timeframes.length === 0) throw new Error(policy.version + " allows no timeframes.");
    for (const timeframe of policy.timeframes) {
      const minutes = TIMEFRAME_MINUTES[timeframe];
      if (minutes === undefined || minutes * 60_000 > CEILING_MS) {
        throw new Error(policy.version + " allows " + String(timeframe) + "; no trade decision may use an interval slower than 1h.");
      }
    }
    for (const role of [policy.baseTimeframe, policy.primaryDecisionTimeframe, policy.executionTimeframe]) {
      if (!policy.timeframes.includes(role)) throw new Error(policy.version + " role timeframe " + role + " is not in its allowlist.");
    }
    if (policy.baseTimeframe !== "5m") throw new Error(policy.version + " must keep 5m as the canonical base; 1m cannot be derived from 5m.");
    const allowsOneMinute = policy.timeframes.includes("1m");
    if (allowsOneMinute && policy.oneMinuteSource !== "native_1m_only") throw new Error(policy.version + " allows 1m without requiring a native 1m source.");
    if (!allowsOneMinute && policy.oneMinuteSource !== "prohibited") throw new Error(policy.version + " must mark 1m as prohibited.");
  }
}

assertTradeTimeframePolicyRegistry(TRADE_TIMEFRAME_POLICIES);

export const ACTIVE_TRADE_TIMEFRAME_POLICY: TradeTimeframePolicy = TRADE_TIMEFRAME_POLICIES.find(p => p.status === "active")!;

/** Look up a policy version for evidence replay. Only the active version may govern new decisions. */
export function tradeTimeframePolicy(version: string): TradeTimeframePolicy {
  const policy = TRADE_TIMEFRAME_POLICIES.find(p => p.version === version);
  if (policy === undefined) throw new RangeError("Unknown trade timeframe policy version " + version + ".");
  return policy;
}

export const TRADE_TIMEFRAME_POLICY_VERSION = ACTIVE_TRADE_TIMEFRAME_POLICY.version;
export const TRADE_BASE_TIMEFRAME = "5m" as const;
export const PRIMARY_DECISION_TIMEFRAME = "15m" as const;
export const EXECUTION_TIMEFRAME = "5m" as const;

/** The active allowlist. Today: 5m, 10m, 15m, 30m, 45m, 1h. */
export const TRADE_TIMEFRAMES: readonly TradeTimeframe[] = ACTIVE_TRADE_TIMEFRAME_POLICY.timeframes;
export const MAX_TRADE_TIMEFRAME: TradeTimeframe = "1h";

export function isTradeTimeframe(value: unknown, policy: TradeTimeframePolicy = ACTIVE_TRADE_TIMEFRAME_POLICY): value is TradeTimeframe {
  return typeof value === "string" && (policy.timeframes as readonly string[]).includes(value);
}

/** Parse an interval for a trade decision under the active policy; rejects 1m (until enabled), 4h, daily and all others. */
export function assertTradeTimeframe(value: unknown, policy: TradeTimeframePolicy = ACTIVE_TRADE_TIMEFRAME_POLICY): TradeTimeframe {
  if (!isTradeTimeframe(value, policy)) {
    throw new RangeError(
      "Trade timeframe must be one of: " + policy.timeframes.join(", ") +
      " (policy " + policy.version + "). The maximum is 1h; 4h, daily and slower intervals are never trade inputs."
    );
  }
  return value;
}

/** True for any interval slower than the 1h trade ceiling. */
export function exceedsTradeTimeframeCeiling(timeframe: CandleTimeframe): boolean {
  return timeframe === "4h" || timeframe === "1d";
}
