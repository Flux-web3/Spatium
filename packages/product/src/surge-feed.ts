/**
 * Volume-surge feed (Build 20): groups recent public-audience scanner surges for the Mini App dashboard
 * and the /surges command. One group = one instrument (symbol normalised across venue spellings + product
 * class) whose surge windows overlap in time, across every venue and every scanner interval. Each venue
 * keeps its own measurement; nothing is pooled. The fundamental status is reduced to what a list can say
 * honestly: "no driver established", "context available" (open the explanation) or "not checked".
 */
export interface SurgeFeedRow {
  readonly eventId: string;
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly windowMinutes: number;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly multiple: number;
  readonly severity: string;
  readonly priceChangePct: number | null;
  readonly detectedAt: string;
  /** Latest investigation status, or null when not investigated / not shown to this user. */
  readonly investigationStatus: string | null;
}

export type FundamentalContextSummary = "no_driver_established" | "context_available" | "not_checked" | "hidden";

export interface SurgeFeedGroup {
  readonly groupId: string;
  readonly symbol: string;
  readonly productType: string;
  readonly firstWindowStart: string;
  readonly lastWindowEnd: string;
  readonly latestDetectedAt: string;
  readonly severity: string;
  readonly venueCount: number;
  readonly timeframes: ReadonlyArray<{
    readonly windowMinutes: number;
    readonly venues: ReadonlyArray<{ readonly venue: string; readonly multiple: number; readonly severity: string; readonly priceChangePct: number | null; readonly eventId: string; readonly windowEnd: string }>;
  }>;
  /** The event to open for the explanation: the highest-multiple surge of the shortest window. */
  readonly primaryEventId: string;
  readonly fundamentalContext: FundamentalContextSummary;
}

export const normaliseSymbol = (symbol: string): string => symbol.toUpperCase().replace(/[-_/:. ]/gu, "");
/** Scanner severities are 'alert' and 'high' (volume_surge_events CHECK). */
const severityRank = (s: string): number => (s === "high" ? 2 : 1);

function contextSummary(statuses: readonly (string | null)[], contextVisible: boolean): FundamentalContextSummary {
  if (!contextVisible) return "hidden";
  if (statuses.some(s => s === "POTENTIAL_CATALYST_CANDIDATE" || s === "RELATED_CONTEXT_ONLY")) return "context_available";
  if (statuses.length > 0 && statuses.every(s => s === "NO_MATCHING_EVENT_CONTEXT")) return "no_driver_established";
  if (statuses.some(s => s === "NO_MATCHING_EVENT_CONTEXT")) return "no_driver_established";
  return "not_checked";
}

/**
 * Deterministic grouping. Rows are clustered per instrument by overlapping windows (an interval graph:
 * sorted by start, a row joins the current cluster while it starts before the cluster's latest end).
 * Duplicate event ids are dropped. Groups are ordered newest first.
 */
export function groupSurgeFeed(rows: readonly SurgeFeedRow[], opts: { readonly contextVisible: boolean; readonly limit?: number }): SurgeFeedGroup[] {
  const seen = new Set<string>();
  const unique = rows.filter(r => (seen.has(r.eventId) ? false : (seen.add(r.eventId), true)))
    .filter(r => Number.isFinite(Date.parse(r.windowStart)) && Number.isFinite(Date.parse(r.windowEnd)) && Number.isFinite(r.multiple));
  const byInstrument = new Map<string, SurgeFeedRow[]>();
  for (const r of unique) {
    const key = normaliseSymbol(r.symbol) + "|" + r.productType;
    byInstrument.set(key, [...(byInstrument.get(key) ?? []), r]);
  }
  const groups: SurgeFeedGroup[] = [];
  for (const [key, list] of byInstrument) {
    list.sort((a, b) => Date.parse(a.windowStart) - Date.parse(b.windowStart) || a.eventId.localeCompare(b.eventId));
    let cluster: SurgeFeedRow[] = [];
    let clusterEnd = -Infinity;
    const flush = (): void => {
      if (cluster.length === 0) return;
      const windows = [...new Set(cluster.map(r => r.windowMinutes))].sort((a, b) => a - b);
      const timeframes = windows.map(w => ({
        windowMinutes: w,
        venues: cluster.filter(r => r.windowMinutes === w)
          .sort((a, b) => b.multiple - a.multiple || a.venue.localeCompare(b.venue))
          .map(r => ({ venue: r.venue, multiple: r.multiple, severity: r.severity, priceChangePct: r.priceChangePct, eventId: r.eventId, windowEnd: r.windowEnd })),
      }));
      const primary = timeframes[0]!.venues[0]!;
      const severity = cluster.reduce((s, r) => (severityRank(r.severity) > severityRank(s) ? r.severity : s), "alert");
      const firstStart = cluster.map(r => r.windowStart).sort()[0]!;
      groups.push({
        groupId: key + "|" + firstStart,
        symbol: normaliseSymbol(cluster[0]!.symbol), productType: cluster[0]!.productType,
        firstWindowStart: new Date(Date.parse(firstStart)).toISOString(),
        lastWindowEnd: new Date(Math.max(...cluster.map(r => Date.parse(r.windowEnd)))).toISOString(),
        latestDetectedAt: new Date(Math.max(...cluster.map(r => Date.parse(r.detectedAt)))).toISOString(),
        severity, venueCount: new Set(cluster.map(r => r.venue)).size, timeframes, primaryEventId: primary.eventId,
        fundamentalContext: contextSummary(cluster.map(r => r.investigationStatus), opts.contextVisible),
      });
      cluster = [];
      clusterEnd = -Infinity;
    };
    for (const r of list) {
      const start = Date.parse(r.windowStart), end = Date.parse(r.windowEnd);
      if (cluster.length > 0 && start >= clusterEnd) flush();
      cluster.push(r);
      clusterEnd = Math.max(clusterEnd, end);
    }
    flush();
  }
  groups.sort((a, b) => b.latestDetectedAt.localeCompare(a.latestDetectedAt) || a.groupId.localeCompare(b.groupId));
  return groups.slice(0, Math.max(1, Math.min(100, opts.limit ?? 50)));
}

export const CONTEXT_LABELS: Readonly<Record<FundamentalContextSummary, string>> = {
  no_driver_established: "No fundamental driver established",
  context_available: "Fundamental context available (not a cause)",
  not_checked: "Not checked against fundamental events",
  hidden: "",
};
