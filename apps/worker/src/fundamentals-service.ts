import {
  FundamentalsError,
  OFFICIAL_FEEDS,
  fetchOfficialFeed,
  grantIngestPermit,
  parseOfficialFeed,
  stripUnlicensedText,
  validateSourceObservation,
  type EventStudyTimeframe,
  type FetchLike,
  type OfficialFeedId
} from "@vie-mavi/fundamentals";
import type { FundamentalsRepository } from "@vie-mavi/persistence";

/**
 * Bounded, owner-invoked ingestion of one official source (Render Free: no background worker, no keep-alive).
 * Order of refusals: unknown source → rights/enablement (no permit, no network) → one run per source → fetch
 * bounds → per-item validation. A refused run is recorded with its reason and nothing is fetched.
 */
export interface IngestResult {
  readonly sourceId: string;
  readonly runId: string | null;
  readonly status: "succeeded" | "failed" | "refused";
  readonly refusalReason?: string;
  readonly fetched: number;
  readonly inserted: number;
  readonly duplicates: number;
  readonly rejected: number;
  readonly events: number;
  readonly rejections: readonly string[];
}

export const MAX_ITEMS_PER_RUN = 500;

export function isOfficialFeedId(value: string): value is OfficialFeedId {
  return Object.prototype.hasOwnProperty.call(OFFICIAL_FEEDS, value);
}

export async function ingestOfficialSource(repo: FundamentalsRepository, sourceId: string, fetchImpl: FetchLike,
  opts: { readonly trigger?: "manual" | "scheduled" | "test"; readonly now?: () => Date } = {}): Promise<IngestResult> {
  const now = opts.now ?? (() => new Date());
  const empty = { fetched: 0, inserted: 0, duplicates: 0, rejected: 0, events: 0, rejections: [] as string[] };
  if (!isOfficialFeedId(sourceId)) return { sourceId, runId: null, status: "refused", refusalReason: "no_adapter_for_source", ...empty };
  const source = await repo.source(sourceId);
  if (source === null) return { sourceId, runId: null, status: "refused", refusalReason: "unknown_source", ...empty };
  const policy = await repo.currentRights(sourceId);

  let permit;
  try {
    permit = grantIngestPermit(policy, source, now());
  } catch (e) {
    const reason = e instanceof FundamentalsError ? e.message.slice(0, 200) : "rights_check_failed";
    // The refusal itself is audited (no network call was made).
    const runId = await repo.startRun(sourceId, opts.trigger ?? "manual");
    await repo.finishRun(runId, { status: "refused", refusalReason: reason });
    return { sourceId, runId, status: "refused", refusalReason: reason, ...empty };
  }

  const runId = await repo.startRun(sourceId, opts.trigger ?? "manual");
  let fetched = 0, inserted = 0, duplicates = 0, rejected = 0, events = 0;
  const rejections: string[] = [];
  let responseSha256: string | null = null;
  try {
    const { body, sha256 } = await fetchOfficialFeed(permit, sourceId, fetchImpl);
    responseSha256 = sha256;
    const items = parseOfficialFeed(sourceId, body, now()).slice(0, MAX_ITEMS_PER_RUN);
    fetched = items.length;
    for (const item of items) {
      try {
        // Rights are re-read per item so a revocation during the run stops further writes (the DB re-checks at its own clock too).
        const current = await repo.currentRights(sourceId);
        const ingestedAt = now();
        const validated = validateSourceObservation(stripUnlicensedText(item.observation, current, ingestedAt, source.enabled), current, source, ingestedAt);
        const stored = await repo.storeObservationWithEvent(validated, item.event, source.sourceClass, runId);
        if (stored.inserted) inserted += 1; else duplicates += 1;
        if (stored.eventVersion !== null) events += 1;
      } catch (e) {
        rejected += 1;
        if (rejections.length < 20) rejections.push(e instanceof FundamentalsError ? e.code : (e as { code?: string }).code ?? "error");
      }
    }
    await repo.finishRun(runId, { status: "succeeded", fetchedCount: fetched, insertedCount: inserted, duplicateCount: duplicates, rejectedCount: rejected, responseSha256 });
    return { sourceId, runId, status: "succeeded", fetched, inserted, duplicates, rejected, events, rejections };
  } catch (e) {
    const errorClass = e instanceof FundamentalsError ? e.code : e instanceof Error ? e.name : "error";
    await repo.finishRun(runId, { status: "failed", fetchedCount: fetched, insertedCount: inserted, duplicateCount: duplicates, rejectedCount: rejected,
      errorClass: errorClass.slice(0, 80), errorMessage: e instanceof Error ? e.message : String(e), responseSha256 });
    return { sourceId, runId, status: "failed", refusalReason: errorClass, fetched, inserted, duplicates, rejected, events, rejections };
  }
}

/** Investigate up to `limit` recent surges that have a verified crosswalk. Bounded; stores context only, never a signal. */
export async function investigatePendingSurges(repo: FundamentalsRepository, opts: { readonly limit?: number; readonly sinceIso: string }): Promise<{
  readonly considered: number; readonly recorded: number; readonly unchanged: number; readonly refused: Readonly<Record<string, number>>;
}> {
  const candidates = await repo.pendingSurges(Math.min(opts.limit ?? 20, 200), opts.sinceIso);
  let recorded = 0, unchanged = 0;
  const refused: Record<string, number> = {};
  for (const c of candidates) {
    try {
      const r = await repo.investigateSurge(c);
      if (r.status === "recorded") recorded += 1;
      else if (r.status === "unchanged") unchanged += 1;
      else refused[r.reason] = (refused[r.reason] ?? 0) + 1;
    } catch (e) {
      const code = "error_" + ((e as { code?: string }).code ?? "unknown");
      refused[code] = (refused[code] ?? 0) + 1;
    }
  }
  return { considered: candidates.length, recorded, unchanged, refused };
}

/**
 * Bounded event-study pass (research only; nothing here is published or alerted). Timeframes are restricted to
 * 5m, 15m and 1h by the engine and the schema, inside the owner's approved trading-timeframe policy.
 */
export async function runPendingEventStudies(repo: FundamentalsRepository, opts: {
  readonly timeframe: EventStudyTimeframe; readonly preBars?: number; readonly postBars?: number; readonly limit?: number;
}): Promise<{ readonly considered: number; readonly recorded: number; readonly unchanged: number; readonly byQuality: Readonly<Record<string, number>>; readonly refused: Readonly<Record<string, number>> }> {
  const preBars = opts.preBars ?? 24;
  const postBars = opts.postBars ?? 12;
  const candidates = await repo.eventStudyCandidates(opts.timeframe, postBars, Math.min(opts.limit ?? 10, 50));
  let recorded = 0, unchanged = 0;
  const byQuality: Record<string, number> = {};
  const refused: Record<string, number> = {};
  for (const c of candidates) {
    try {
      const r = await repo.runEventStudy(c, { timeframe: opts.timeframe, preBars, postBars });
      if (r.status === "recorded") { recorded += 1; byQuality[r.quality] = (byQuality[r.quality] ?? 0) + 1; }
      else if (r.status === "unchanged") unchanged += 1;
      else refused[r.reason.split(":")[0]!] = (refused[r.reason.split(":")[0]!] ?? 0) + 1;
    } catch (e) {
      const code = "error_" + ((e as { code?: string }).code ?? "unknown");
      refused[code] = (refused[code] ?? 0) + 1;
    }
  }
  return { considered: candidates.length, recorded, unchanged, byQuality, refused };
}
