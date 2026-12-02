/**
 * Canonical report periods (UTC only; interface localisation never changes
 * these bounds). Periods are half-open [startMs, endMs).
 * - daily: calendar day, label YYYY-MM-DD
 * - iso_week: ISO-8601 week Monday–Sunday, label YYYY-Www (ISO week-year)
 * - month: YYYY-MM; quarter: YYYY-Qn; year: YYYY
 */
export type PeriodKind = "daily" | "iso_week" | "month" | "quarter" | "year";
export const PERIOD_KINDS: readonly PeriodKind[] = ["daily", "iso_week", "month", "quarter", "year"];
export const PERIOD_CALENDAR_VERSION = "vie-utc-periods-v1";

export interface Period {
  readonly kind: PeriodKind;
  readonly label: string;
  readonly startMs: number;
  readonly endMs: number;
}

const DAY = 86_400_000;

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

function dayStart(ms: number): number {
  return Math.floor(ms / DAY) * DAY;
}

function isoWeekStart(ms: number): number {
  const d = dayStart(ms);
  const weekday = (new Date(d).getUTCDay() + 6) % 7; // Monday = 0
  return d - weekday * DAY;
}

function isoWeekLabel(weekStartMs: number): string {
  const thursday = new Date(weekStartMs + 3 * DAY);
  const isoYear = thursday.getUTCFullYear();
  const jan1 = Date.UTC(isoYear, 0, 1);
  const week = Math.floor((thursday.getTime() - jan1) / DAY / 7) + 1;
  return isoYear + "-W" + pad(week);
}

export function periodOf(kind: PeriodKind, atMs: number): Period {
  const d = new Date(atMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  switch (kind) {
    case "daily": {
      const start = dayStart(atMs);
      return { kind, label: y + "-" + pad(m + 1) + "-" + pad(d.getUTCDate()), startMs: start, endMs: start + DAY };
    }
    case "iso_week": {
      const start = isoWeekStart(atMs);
      return { kind, label: isoWeekLabel(start), startMs: start, endMs: start + 7 * DAY };
    }
    case "month":
      return { kind, label: y + "-" + pad(m + 1), startMs: Date.UTC(y, m, 1), endMs: Date.UTC(y, m + 1, 1) };
    case "quarter": {
      const q = Math.floor(m / 3);
      return { kind, label: y + "-Q" + (q + 1), startMs: Date.UTC(y, q * 3, 1), endMs: Date.UTC(y, q * 3 + 3, 1) };
    }
    case "year":
      return { kind, label: String(y), startMs: Date.UTC(y, 0, 1), endMs: Date.UTC(y + 1, 0, 1) };
  }
}

const LABEL_PATTERNS: Record<PeriodKind, RegExp> = {
  daily: /^(\d{4})-(\d{2})-(\d{2})$/,
  iso_week: /^(\d{4})-W(\d{2})$/,
  month: /^(\d{4})-(\d{2})$/,
  quarter: /^(\d{4})-Q([1-4])$/,
  year: /^(\d{4})$/
};

export class PeriodLabelError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PeriodLabelError";
  }
}

/** Parse a canonical label; the result must round-trip exactly. */
export function parsePeriod(kind: PeriodKind, label: string): Period {
  const match = LABEL_PATTERNS[kind]?.exec(label);
  if (match === null || match === undefined) throw new PeriodLabelError("Invalid " + kind + " label: " + label);
  const year = Number(match[1]);
  let anchor: number;
  switch (kind) {
    case "daily": anchor = Date.UTC(year, Number(match[2]) - 1, Number(match[3])); break;
    case "iso_week": {
      const jan4 = Date.UTC(year, 0, 4);
      anchor = isoWeekStart(jan4) + (Number(match[2]) - 1) * 7 * DAY;
      break;
    }
    case "month": anchor = Date.UTC(year, Number(match[2]) - 1, 1); break;
    case "quarter": anchor = Date.UTC(year, (Number(match[2]) - 1) * 3, 1); break;
    case "year": anchor = Date.UTC(year, 0, 1); break;
  }
  const period = periodOf(kind, anchor);
  if (period.label !== label) throw new PeriodLabelError("Label does not round-trip: " + label);
  return period;
}

/** Every period of a kind intersecting [fromMs, toMs), in order. */
export function periodsBetween(kind: PeriodKind, fromMs: number, toMs: number): readonly Period[] {
  if (toMs <= fromMs) return [];
  const out: Period[] = [];
  let period = periodOf(kind, fromMs);
  while (period.startMs < toMs) {
    out.push(period);
    period = periodOf(kind, period.endMs);
  }
  return out;
}

/** Periods fully completed at `asOfMs` (end ≤ asOf) and intersecting [fromMs, asOf). */
export function completedPeriods(kind: PeriodKind, fromMs: number, asOfMs: number): readonly Period[] {
  return periodsBetween(kind, fromMs, asOfMs).filter(p => p.endMs <= asOfMs);
}
