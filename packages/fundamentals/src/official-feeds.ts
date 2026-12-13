import { FundamentalsError, sha256Hex, stableJson, type SourceClass } from "./common.js";
import type { CanonicalEventInput } from "./events.js";
import type { SourceObservationInput } from "./observations.js";
import { assertRights, type SourceRightsPolicy } from "./rights.js";

/**
 * Official public macro calendars (BLS release calendar, Federal Reserve monetary-policy press releases).
 * Provenance: adapted from Synodos PR #10 publicOfficialAdapters.ts; the USGS hazard feed is not ported.
 *
 * Both sources are seeded DISABLED with NO rights (migration 042). Public availability is not permission:
 * nothing here can fetch without an IngestPermit, and a permit exists only when the owner has recorded an
 * approved rights version and enabled the source.
 */
export const OFFICIAL_FEEDS = Object.freeze({
  "bls-release-calendar": { url: "https://www.bls.gov/schedule/news_release/bls.ics", domain: "bls.gov", publisher: "U.S. Bureau of Labor Statistics" },
  "fed-board-monetary-policy": { url: "https://www.federalreserve.gov/feeds/press_monetary.xml", domain: "federalreserve.gov", publisher: "Board of Governors of the Federal Reserve System" },
} as const);
export type OfficialFeedId = keyof typeof OFFICIAL_FEEDS;

const PERMIT = Symbol("cfie-ingest-permit");
export interface IngestPermit {
  readonly [PERMIT]: true;
  readonly sourceId: string;
  readonly rightsVersion: number;
  readonly issuedAt: string;
}

/** The only way to obtain a permit: current approved INGEST + HISTORY rights on an enabled source. */
export function grantIngestPermit(policy: SourceRightsPolicy | null, source: { readonly sourceId: string; readonly sourceClass: SourceClass; readonly enabled: boolean }, at: Date): IngestPermit {
  const p = assertRights(policy, at, "INGEST", source.enabled);
  assertRights(p, at, "HISTORY", source.enabled);
  if (p.sourceId !== source.sourceId) throw new FundamentalsError("SOURCE_ID_MISMATCH", "Rights and source differ.");
  return Object.freeze({ [PERMIT]: true as const, sourceId: source.sourceId, rightsVersion: p.version, issuedAt: at.toISOString() });
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export function safeHttpsUrl(value: unknown, domain: string): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && (url.hostname === domain || url.hostname.endsWith("." + domain)) ? url.toString() : null;
  } catch { return null; }
}

/** Bounded GET: 15 s timeout, no redirects, size cap, permit required. Returns the body and its SHA-256. */
export async function fetchOfficialFeed(permit: IngestPermit, feedId: OfficialFeedId, fetchImpl: FetchLike, opts: { readonly maxBytes?: number; readonly signal?: AbortSignal } = {}): Promise<{ readonly body: string; readonly sha256: string }> {
  if (permit === null || typeof permit !== "object" || permit[PERMIT] !== true) throw new FundamentalsError("NO_INGEST_PERMIT", "Fetching requires an ingest permit.");
  if (permit.sourceId !== feedId) throw new FundamentalsError("PERMIT_SOURCE_MISMATCH", "The permit is for a different source.");
  const feed = OFFICIAL_FEEDS[feedId];
  const maxBytes = opts.maxBytes ?? 2_000_000;
  const signals = [AbortSignal.timeout(15_000), ...(opts.signal === undefined ? [] : [opts.signal])];
  const res = await fetchImpl(feed.url, {
    method: "GET", redirect: "error", signal: AbortSignal.any(signals),
    headers: { accept: "text/calendar, application/rss+xml, application/xml, text/xml", "user-agent": "SPATIUM-CFIE/0.1" },
  });
  if (!res.ok) throw new FundamentalsError("SOURCE_HTTP_" + res.status, "Official source responded with HTTP " + res.status + ".");
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw new FundamentalsError("SOURCE_RESPONSE_TOO_LARGE", "Response exceeds the size limit.");
  const body = await res.text();
  if (Buffer.byteLength(body, "utf8") > maxBytes) throw new FundamentalsError("SOURCE_RESPONSE_TOO_LARGE", "Response exceeds the size limit.");
  return { body, sha256: sha256Hex(body) };
}

export interface ParsedOfficialItem {
  readonly observation: SourceObservationInput;
  readonly event: Omit<CanonicalEventInput, "sourceObservations" | "facts"> & { readonly factText: string };
}

const hash = (v: unknown): string => sha256Hex(stableJson(v));

function cleanIcsText(v: string): string {
  return v.replace(/\\n/giu, "\n").replace(/\\,/gu, ",").replace(/\\;/gu, ";").replace(/\\\\/gu, "\\");
}

/** iCalendar wall time in TZID → UTC instant (BLS publishes Eastern time). */
export function parseIcsInstant(raw: string, timezone: string): { readonly at: string; readonly precision: "EXACT" | "DATE" } | null {
  const d = /^(\d{4})(\d{2})(\d{2})$/u.exec(raw);
  if (d) return { at: new Date(Date.UTC(+d[1]!, +d[2]! - 1, +d[3]!)).toISOString(), precision: "DATE" };
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/u.exec(raw);
  if (!m) return null;
  const [y, mo, da, h, mi, s] = [+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? "0")];
  const wanted = Date.UTC(y, mo - 1, da, h, mi, s);
  if (m[7]) return { at: new Date(wanted).toISOString(), precision: "EXACT" };
  let tz = timezone;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { tz = "America/New_York"; }
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(wanted));
  const read = (t: string): number => Number(parts.find(p => p.type === t)?.value);
  const represented = Date.UTC(read("year"), read("month") - 1, read("day"), read("hour"), read("minute"), read("second"));
  return { at: new Date(wanted + (wanted - represented)).toISOString(), precision: "EXACT" };
}

function icsProperties(block: string): Map<string, { readonly params: string; readonly value: string }> {
  const map = new Map<string, { params: string; value: string }>();
  for (const line of block.replace(/\r?\n[ \t]/gu, "").split(/\r?\n/u)) {
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const left = line.slice(0, colon);
    const sep = left.indexOf(";");
    map.set((sep < 0 ? left : left.slice(0, sep)).toUpperCase(), { params: sep < 0 ? "" : left.slice(sep + 1), value: line.slice(colon + 1) });
  }
  return map;
}

function refuseMarkup(body: string, name: string): void {
  if (body.length > 2_000_000 || /<!DOCTYPE|<!ENTITY/iu.test(body)) throw new FundamentalsError("SOURCE_PAYLOAD_INVALID", name + " payload is invalid or too large.");
}

/** BLS calendar entries are SCHEDULED events; the calendar has no publication time, so attribution timing is UNKNOWN. */
export function parseBlsCalendar(body: string, firstSeenAt: Date): ParsedOfficialItem[] {
  refuseMarkup(body, "BLS calendar");
  const feed = OFFICIAL_FEEDS["bls-release-calendar"];
  const out: ParsedOfficialItem[] = [];
  for (const block of body.replace(/\r?\n[ \t]/gu, "").match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/giu) ?? []) {
    const f = icsProperties(block);
    const summary = f.get("SUMMARY")?.value, uid = f.get("UID")?.value, start = f.get("DTSTART");
    if (!summary || !uid || !start) continue;
    const tz = /(?:^|;)TZID=([^;]+)/iu.exec(start.params)?.[1]?.replace(/^"|"$/gu, "") ?? "America/New_York";
    const scheduled = parseIcsInstant(start.value, tz);
    if (scheduled === null) continue;
    const url = safeHttpsUrl(f.get("URL")?.value, feed.domain) ?? feed.url;
    const updatedRaw = f.get("LAST-MODIFIED")?.value ?? f.get("DTSTAMP")?.value;
    const updated = updatedRaw === undefined ? null : parseIcsInstant(updatedRaw, "UTC")?.at ?? null;
    const cancelled = f.get("STATUS")?.value.toUpperCase() === "CANCELLED";
    const title = cleanIcsText(summary).slice(0, 500);
    const status = cancelled ? "RETRACTED" as const : "SCHEDULED" as const;
    out.push({
      observation: { sourceId: "bls-release-calendar", sourceEventId: uid.slice(0, 240), canonicalUrl: url, publisher: feed.publisher, headline: title,
        contentSha256: hash({ uid, title, scheduledAt: scheduled.at, status, url }), language: "en", observedCategory: "MACRO", publishedAt: null,
        eventOccurredAt: scheduled.at, sourceUpdatedAt: updated !== null && Date.parse(updated) <= firstSeenAt.getTime() ? updated : null,
        firstSeenAt: firstSeenAt.toISOString(), dataClass: "PUBLIC_EXTERNAL" },
      event: { category: "MACRO", status, severity: "UNKNOWN", title, summary: null, eventOccurredAt: scheduled.at, timePrecision: scheduled.precision,
        geographies: ["United States"], assetIdsForFingerprint: [], factText: title },
    });
  }
  return out;
}

function decodeXml(v: string): string {
  return v.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/u, "$1").replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/giu, (_m, e: string) => {
    const k = e.toLowerCase();
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
    if (named[k] !== undefined) return named[k]!;
    const code = k.startsWith("#x") ? Number.parseInt(k.slice(2), 16) : Number.parseInt(k.slice(1), 10);
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  }).trim();
}
function xmlTag(item: string, tag: string): string | null {
  const m = new RegExp("<" + tag + "\\b[^>]*>([\\s\\S]*?)</" + tag + "\\s*>", "iu").exec(item);
  return m ? decodeXml(m[1]!) : null;
}

/** Fed press releases are primary official announcements with an exact publication time. */
export function parseFedMonetaryRss(body: string, firstSeenAt: Date): ParsedOfficialItem[] {
  refuseMarkup(body, "Federal Reserve RSS");
  const feed = OFFICIAL_FEEDS["fed-board-monetary-policy"];
  const out: ParsedOfficialItem[] = [];
  for (const item of body.match(/<item\b[\s\S]*?<\/item>/giu) ?? []) {
    const title = xmlTag(item, "title")?.slice(0, 500) ?? null;
    const url = safeHttpsUrl(xmlTag(item, "link"), feed.domain);
    const guid = xmlTag(item, "guid") ?? url;
    const pub = xmlTag(item, "pubDate");
    const published = pub === null ? NaN : new Date(pub).getTime();
    if (!title || !url || !guid || !Number.isFinite(published)) continue;
    if (published > firstSeenAt.getTime()) continue; // a future-dated item cannot have been published yet
    const publishedAt = new Date(published).toISOString();
    out.push({
      observation: { sourceId: "fed-board-monetary-policy", sourceEventId: guid.slice(0, 240), canonicalUrl: url, publisher: feed.publisher, headline: title,
        contentSha256: hash({ title, url, guid, publishedAt }), language: "en", observedCategory: "MACRO", publishedAt, eventOccurredAt: publishedAt,
        sourceUpdatedAt: null, firstSeenAt: firstSeenAt.toISOString(), dataClass: "PUBLIC_EXTERNAL" },
      event: { category: "MACRO", status: "CORROBORATED", severity: "UNKNOWN", title, summary: null, eventOccurredAt: publishedAt, timePrecision: "EXACT",
        geographies: ["United States"], assetIdsForFingerprint: [], factText: title },
    });
  }
  return out;
}

export function parseOfficialFeed(feedId: OfficialFeedId, body: string, firstSeenAt: Date): ParsedOfficialItem[] {
  return feedId === "bls-release-calendar" ? parseBlsCalendar(body, firstSeenAt) : parseFedMonetaryRss(body, firstSeenAt);
}
