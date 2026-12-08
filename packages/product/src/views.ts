/**
 * The single mapping from published records (vie_pub views) to what users see.
 * The Mini App API, the bot commands and the alert fan-out all call these
 * functions, so a signal reads the same everywhere (AC-DATA-01, AC-BOT-04).
 *
 * Nothing is invented: a contract field that the published record does not
 * carry is returned as null or an empty list, never estimated.
 */
export const SHADOW_DISCLOSURE = "SHADOW / SIMULATED — NOT LIVE TRADING PERFORMANCE";
export const NOT_ADVICE = "Informational only. Not financial advice. Hypothetical, simulated outcomes; no trades are executed.";
export const TERMINAL_STATES: ReadonlySet<string> = new Set(["stopped", "exited", "expired", "invalidated", "cancelled"]);
export const ACTIVE_STATES: ReadonlySet<string> = new Set(["qualified", "active"]);

export type Rec = Readonly<Record<string, unknown>>;

const s = (v: unknown): string | null => (typeof v === "string" ? v : null);
const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Decimal fraction string → percent string with two decimals (exact string arithmetic is not needed for display; values stay strings). */
export function pct(fraction: unknown): string | null {
  const f = typeof fraction === "string" ? Number(fraction) : n(fraction);
  if (f === null || !Number.isFinite(f)) return null;
  return (Math.round(f * 10_000) / 100).toFixed(2);
}

export interface SignalSummary {
  readonly publicId: string; readonly strategy: string; readonly strategyVersion: string; readonly venue: string; readonly productType: string;
  readonly symbol: string; readonly timeframe: string; readonly direction: string; readonly status: string; readonly issuedAt: string;
  readonly updatedAt: string; readonly outcome: string; readonly delayed: boolean; readonly label: string;
}

export function signalSummary(r: Rec, delayed: boolean): SignalSummary {
  return {
    publicId: s(r["publicId"]) ?? "", strategy: s(r["strategyId"]) ?? "", strategyVersion: s(r["strategyVersion"]) ?? "",
    venue: s(r["venue"]) ?? "", productType: s(r["productType"]) ?? "", symbol: s(r["symbol"]) ?? "", timeframe: s(r["timeframe"]) ?? "",
    direction: s(r["direction"]) ?? "", status: s(r["lifecycleState"]) ?? "", issuedAt: s(r["issuedAt"]) ?? "",
    updatedAt: s(r["exitAt"]) ?? s(r["entryAt"]) ?? s(r["asOf"]) ?? s(r["issuedAt"]) ?? "", outcome: s(r["outcome"]) ?? "",
    delayed, label: s(r["label"]) ?? SHADOW_DISCLOSURE
  };
}

export function isActive(r: Rec): boolean {
  return ACTIVE_STATES.has(s(r["lifecycleState"]) ?? "");
}

/**
 * Free-tier visibility of active signals: an active signal becomes visible
 * `delaySeconds` after issuance. Resolved signals are always visible.
 */
export function visibleTo(r: Rec, realTime: boolean, delaySeconds: number, nowMs: number): { readonly visible: boolean; readonly delayed: boolean } {
  if (!isActive(r) || realTime) return { visible: true, delayed: false };
  const issued = Date.parse(s(r["issuedAt"]) ?? "");
  if (!Number.isFinite(issued)) return { visible: false, delayed: true };
  return { visible: nowMs >= issued + delaySeconds * 1000, delayed: true };
}

export function signalDetail(r: Rec, delayed: boolean): Record<string, unknown> {
  const entry = s(r["entryReferencePrice"]);
  const resolved = TERMINAL_STATES.has(s(r["lifecycleState"]) ?? "");
  return {
    signal: signalSummary(r, delayed),
    entryZone: entry === null ? null : { low: entry, high: entry },
    stopLoss: s(r["initialStopPrice"]),
    targets: [],
    invalidation: { ruleVersion: s(r["strategyVersion"]) ?? "", description: "Strategy rules of " + (s(r["strategyId"]) ?? "the strategy") + " " + (s(r["strategyVersion"]) ?? "") + "; see Methodology." },
    riskReward: null,
    evidence: { snapshotRef: s(r["configHashPrefix"]) ?? "", dataClass: s(r["dataClass"]) ?? "", coverage: s(r["netCompleteness"]) ?? "", fillModel: s(r["fillModel"]) ?? "", flags: Array.isArray(r["flags"]) ? r["flags"] : [] },
    outcome: resolved || s(r["outcome"]) === "open"
      ? { kind: "hypothetical_simulated", grossReturnPct: pct(r["grossReturn"]), netReturnPct: pct(r["netReturn"]), costScenario: s(r["netCompleteness"]) ?? "unknown",
        exitReason: s(r["exitReason"]), resolvedAt: s(r["exitAt"]), rMultiple: s(r["rMultiple"]), holdingHours: n(r["holdingHours"]) }
      : null,
    label: s(r["label"]) ?? SHADOW_DISCLOSURE,
    disclaimer: NOT_ADVICE
  };
}

/** Lifecycle timeline derived from the published record's timestamps (the publication carries no per-event log). */
export function lifecycleTimeline(r: Rec): { readonly publicId: string; readonly events: readonly { sequence: number; type: string; at: string; fields: Record<string, string> }[]; readonly note: string } {
  const events: { sequence: number; type: string; at: string; fields: Record<string, string> }[] = [];
  const push = (type: string, at: string | null, fields: Record<string, string | null>): void => {
    if (at === null) return;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(fields)) if (v !== null) clean[k] = v;
    events.push({ sequence: events.length + 1, type, at, fields: clean });
  };
  push("issued", s(r["issuedAt"]), { entryReferencePrice: s(r["entryReferencePrice"]), initialStopPrice: s(r["initialStopPrice"]) });
  push("entry_filled", s(r["entryAt"]), { fillModel: s(r["fillModel"]) });
  const state = s(r["lifecycleState"]);
  const terminalType: Record<string, string> = { stopped: "stop_hit", exited: "rule_exit", expired: "expired", invalidated: "invalidated", cancelled: "cancelled" };
  if (state !== null && terminalType[state] !== undefined) push(terminalType[state]!, s(r["exitAt"]) ?? s(r["asOf"]), { exitReason: s(r["exitReason"]), outcome: s(r["outcome"]) });
  return { publicId: s(r["publicId"]) ?? "", events, note: "Derived from the published signal record; " + SHADOW_DISCLOSURE };
}

export function reportSnapshot(r: Rec): Record<string, unknown> {
  const ind = (r["independent"] ?? {}) as Rec;
  return {
    kind: s(r["periodKind"]), label: s(r["periodLabel"]), periodStart: s(r["periodStart"]), periodEnd: s(r["periodEnd"]), partial: r["partial"] === true,
    revision: n(r["revision"]), generatedAt: s(r["generatedAt"]),
    metrics: {
      completed: n(ind["completed"]), open: n(ind["open"]), wins: n(ind["wins"]), losses: n(ind["losses"]), breakeven: n(ind["breakeven"]),
      winRate: s(ind["winRate"]), expectancy: s(ind["expectancy"]), profitFactor: s(ind["profitFactor"]), netReturnSum: s(ind["netReturnSum"]),
      grossReturnSum: s(ind["grossReturnSum"]), maxDrawdownCumulativeReturn: s(ind["maxDrawdownCumulativeReturn"]), averageR: s(ind["averageR"]),
      netCompleteness: s(ind["netCompleteness"]), sampleAdequacy: s(ind["sampleAdequacy"])
    },
    funnel: r["funnel"] ?? null,
    portfolio: r["portfolio"] ?? null,
    limitations: Array.isArray(r["limitations"]) ? r["limitations"] : [],
    dataClass: s(r["dataClass"]),
    snapshotHash: s(r["contentHash"]) ?? "",
    snapshotId: s(r["snapshotPublicId"]) ?? "",
    disclosure: SHADOW_DISCLOSURE,
    dataLabel: s(r["label"]) ?? SHADOW_DISCLOSURE
  };
}

/** Performance summary = the latest snapshot of each period kind (the same records the Reports screen shows: AC-DATA-02). */
export function performanceSummary(latest: readonly Rec[]): Record<string, unknown> {
  const order = ["daily", "iso_week", "month", "quarter", "year"];
  const periods = [...latest].sort((a, b) => order.indexOf(s(a["periodKind"]) ?? "") - order.indexOf(s(b["periodKind"]) ?? "")).map(r => {
    const ind = (r["independent"] ?? {}) as Rec;
    return { kind: s(r["periodKind"]), label: s(r["periodLabel"]), netReturnPct: pct(ind["netReturnSum"]), maxDrawdownPct: pct(ind["maxDrawdownCumulativeReturn"]),
      trades: n(ind["completed"]) ?? 0, partial: r["partial"] === true, winRate: s(ind["winRate"]), sampleAdequacy: s(ind["sampleAdequacy"]), snapshotId: s(r["snapshotPublicId"]) };
  });
  return { label: SHADOW_DISCLOSURE, periods };
}

/** Breakdown over published signals (resolved only). Win rate and mean net return are computed from the same records. */
export function performanceBreakdown(signals: readonly Rec[], by: "strategy" | "instrument" | "venue" | "productType"): Record<string, unknown> {
  const groups = new Map<string, { trades: number; wins: number; netSum: number; netCount: number }>();
  for (const r of signals) {
    const outcome = s(r["outcome"]);
    if (outcome === null || outcome === "open" || outcome === "not_filled") continue;
    const key = by === "strategy" ? s(r["strategyId"]) : by === "venue" ? s(r["venue"]) : by === "productType" ? s(r["productType"])
      : (s(r["venue"]) ?? "") + ":" + (s(r["productType"]) ?? "") + ":" + (s(r["symbol"]) ?? "");
    if (key === null) continue;
    const g = groups.get(key) ?? { trades: 0, wins: 0, netSum: 0, netCount: 0 };
    g.trades++;
    if (outcome === "win") g.wins++;
    const net = typeof r["netReturn"] === "string" ? Number(r["netReturn"]) : NaN;
    if (Number.isFinite(net)) { g.netSum += net; g.netCount++; }
    groups.set(key, g);
  }
  const rows = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, g]) => ({
    key, trades: g.trades, winRate: (Math.round((g.wins / g.trades) * 10_000) / 100).toFixed(2),
    netExpectancyPct: g.netCount === 0 ? null : pct(g.netSum / g.netCount), netAvailable: g.netCount
  }));
  return { by, rows, label: SHADOW_DISCLOSURE };
}

/** Market overview without prices: instruments seen in the publication, with their data-quality badge. Prices need market-data publication rights. */
export function marketOverview(signals: readonly Rec[], asOf: string | null, dataClass: string): Record<string, unknown> {
  const seen = new Map<string, { venue: string; productType: string; symbol: string; active: number; lastIssuedAt: string; dataQuality: string }>();
  for (const r of signals) {
    const key = (s(r["venue"]) ?? "") + ":" + (s(r["productType"]) ?? "") + ":" + (s(r["symbol"]) ?? "");
    const cur = seen.get(key) ?? { venue: s(r["venue"]) ?? "", productType: s(r["productType"]) ?? "", symbol: s(r["symbol"]) ?? "", active: 0, lastIssuedAt: "", dataQuality: "complete" };
    if (isActive(r)) cur.active++;
    if ((s(r["issuedAt"]) ?? "") > cur.lastIssuedAt) cur.lastIssuedAt = s(r["issuedAt"]) ?? "";
    const flags = Array.isArray(r["flags"]) ? (r["flags"] as unknown[]) : [];
    if (flags.some(f => typeof f === "string" && /gap|unavailable|incomplete/u.test(f))) cur.dataQuality = "degraded";
    seen.set(key, cur);
  }
  return {
    asOf, dataClass,
    instruments: [...seen.values()].sort((a, b) => (a.symbol < b.symbol ? -1 : 1)).map(i => ({ ...i, lastClose: null, change24h: null, quoteVolume24h: null })),
    pricesAvailable: false,
    label: SHADOW_DISCLOSURE
  };
}

/** Keyset cursor (issuedAt, publicId) encoded as base64url. */
export function encodeCursor(at: string, id: string): string {
  return Buffer.from(at + "|" + id, "utf8").toString("base64url");
}
export function decodeCursor(c: string | undefined): { readonly at: string; readonly id: string } | null {
  if (c === undefined) return null;
  const raw = Buffer.from(c, "base64url").toString("utf8");
  const [at, id] = raw.split("|");
  if (at === undefined || id === undefined || !Number.isFinite(Date.parse(at)) || !/^(sg|rp)_[0-9a-f]{24}$/u.test(id)) return null;
  return { at, id };
}
