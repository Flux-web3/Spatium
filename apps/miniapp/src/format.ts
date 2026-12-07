/** Display formatting. Values arrive as strings from the API and are not re-computed here. */
export const SHADOW = "SHADOW / SIMULATED — NOT LIVE TRADING PERFORMANCE";
export const NOT_ADVICE = "Informational only. Not financial advice. Hypothetical, simulated outcomes; no trades are executed.";

export function pctText(v: unknown): string {
  if (typeof v !== "string" || v === "" || !Number.isFinite(Number(v))) return "—";
  const n = Number(v);
  return (n > 0 ? "+" : "") + n.toFixed(2) + "%";
}

/** Win rate arrives either as a fraction ("0.5") or as a percent string ("50.00") depending on the view. */
export function rateText(v: unknown, fraction: boolean): string {
  if (typeof v !== "string" || !Number.isFinite(Number(v))) return "—";
  return (fraction ? Number(v) * 100 : Number(v)).toFixed(1) + "%";
}

export function dateTime(iso: unknown, timeZone = "UTC"): string {
  if (typeof iso !== "string" || !Number.isFinite(Date.parse(iso))) return "—";
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso)) + (timeZone === "UTC" ? " UTC" : "");
  } catch {
    return iso.slice(0, 16).replace("T", " ") + " UTC";
  }
}

export function dateOnly(iso: unknown): string {
  if (typeof iso !== "string" || !Number.isFinite(Date.parse(iso))) return "—";
  return new Date(iso).toISOString().slice(0, 10);
}

export const productLabel = (p: unknown): string => (p === "linear_perpetual" ? "Perp" : p === "spot" ? "Spot" : String(p ?? ""));
export const venueLabel = (v: unknown): string => (v === "binance" ? "Binance" : v === "bybit" ? "Bybit" : String(v ?? ""));
export const periodLabel = (k: unknown): string => ({ daily: "Daily", iso_week: "Weekly", month: "Monthly", quarter: "Quarterly", year: "Yearly" } as Record<string, string>)[String(k)] ?? String(k ?? "");
export const statusLabel = (s: unknown): string => ({ qualified: "Qualified", active: "Active", stopped: "Stopped", exited: "Exited", expired: "Expired", invalidated: "Invalidated", cancelled: "Cancelled" } as Record<string, string>)[String(s)] ?? String(s ?? "");
export const outcomeLabel = (o: unknown): string => ({ win: "Win", loss: "Loss", breakeven: "Breakeven", open: "Open", not_filled: "Not filled", closed_net_unavailable: "Closed (net n/a)" } as Record<string, string>)[String(o)] ?? "—";

export function stars(n: unknown): string {
  return typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US") + " Stars" : "—";
}

export const str = (v: unknown): string => (typeof v === "string" ? v : "");
export const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
export const arr = <T = Record<string, unknown>>(v: unknown): readonly T[] => (Array.isArray(v) ? (v as T[]) : []);
export const obj = (v: unknown): Readonly<Record<string, unknown>> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
