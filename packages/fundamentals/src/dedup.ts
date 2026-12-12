import { parseInstant } from "./common.js";

/**
 * Near-duplicate detection across observations. A match is only ever a POSSIBLE duplicate for review:
 * two similar reports are never assumed to be independent corroboration (syndication is common).
 */
export function normalizeTitleTokens(title: string): string[] {
  return title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(t => t.length > 1);
}

export function titleSimilarity(a: string, b: string): number {
  const x = new Set(normalizeTitleTokens(a));
  const y = new Set(normalizeTitleTokens(b));
  if (x.size === 0 || y.size === 0) return 0;
  let inter = 0;
  for (const t of x) if (y.has(t)) inter += 1;
  return inter / (x.size + y.size - inter);
}

export interface DedupCandidate {
  readonly observationId: string;
  readonly sourceId: string;
  readonly headline: string;
  readonly firstSeenAt: string;
  readonly contentSha256: string;
}
export interface PossibleDuplicate {
  readonly a: string;
  readonly b: string;
  readonly similarity: number;
  readonly relation: "SAME_CONTENT" | "POSSIBLE_SYNDICATION" | "POSSIBLE_SAME_EVENT";
  readonly independenceAssumed: false;
}

export function findPossibleDuplicates(items: readonly DedupCandidate[], windowMs = 6 * 3_600_000, threshold = 0.6): PossibleDuplicate[] {
  const sorted = [...items].sort((l, r) => parseInstant(l.firstSeenAt, "firstSeenAt") - parseInstant(r.firstSeenAt, "firstSeenAt") || l.observationId.localeCompare(r.observationId));
  const out: PossibleDuplicate[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i]!;
    const ta = parseInstant(a.firstSeenAt, "firstSeenAt");
    for (let j = i + 1; j < sorted.length; j += 1) {
      const b = sorted[j]!;
      if (parseInstant(b.firstSeenAt, "firstSeenAt") - ta > windowMs) break;
      if (a.contentSha256 === b.contentSha256) { out.push({ a: a.observationId, b: b.observationId, similarity: 1, relation: "SAME_CONTENT", independenceAssumed: false }); continue; }
      const s = titleSimilarity(a.headline, b.headline);
      if (s >= threshold) out.push({ a: a.observationId, b: b.observationId, similarity: s, relation: a.sourceId === b.sourceId ? "POSSIBLE_SAME_EVENT" : "POSSIBLE_SYNDICATION", independenceAssumed: false });
    }
  }
  return out;
}
