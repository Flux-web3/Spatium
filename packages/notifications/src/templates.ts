import { createHash } from "node:crypto";

/**
 * Versioned, deterministic Telegram message templates (HTML parse mode).
 * Every untrusted value (symbols, venues, error strings, reasons) is
 * HTML-escaped; only the fixed tags <b>, <i> and <code> are emitted by the
 * template itself. Signal outcomes always carry "SHADOW / SIMULATED", and
 * observations are labelled so they cannot be mistaken for qualified signals.
 * No internal database identifiers, secrets or owner preferences appear.
 */
export const TEMPLATE_VERSION = "spatium-telegram-templates-v1";
/** Telegram sendMessage text limit (1-4096 characters after entity parsing). Configurable at send time. */
export const TELEGRAM_TEXT_LIMIT = 4096;

export const NOTIFICATION_TYPES = [
  "system_status", "feed_health", "developing_setup", "qualified_signal", "triggered_signal", "signal_invalidated", "signal_expired",
  "stop_adjusted", "partial_exit", "rule_exit", "stop_exit", "final_outcome", "suppression_notice", "test_message"
] as const;
export type NotificationType = typeof NOTIFICATION_TYPES[number];

export interface InstrumentRef {
  readonly venue: string;
  readonly productType: string;
  readonly symbol: string;
  readonly timeframe: string;
}

export interface RenderInput {
  readonly type: NotificationType;
  readonly occurredAtMs: number;
  readonly instrument?: InstrumentRef;
  readonly strategy?: { readonly id: string; readonly version: string };
  readonly evidenceRef?: string;
  /** Typed scalar fields per notification type (all rendered escaped). */
  readonly fields: Readonly<Record<string, string | number | null>>;
  readonly testOnly: boolean;
}

export function escapeHtml(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

const TITLES: Readonly<Record<NotificationType, string>> = {
  system_status: "System status",
  feed_health: "Feed health",
  developing_setup: "OBSERVATION — developing setup (not a signal)",
  qualified_signal: "Qualified signal — SHADOW / SIMULATED",
  triggered_signal: "Signal triggered — SHADOW / SIMULATED entry",
  signal_invalidated: "Signal invalidated — SHADOW / SIMULATED",
  signal_expired: "Signal expired — SHADOW / SIMULATED",
  stop_adjusted: "Stop adjusted — SHADOW / SIMULATED",
  partial_exit: "Partial exit — SHADOW / SIMULATED",
  rule_exit: "Rule-based exit — SHADOW / SIMULATED",
  stop_exit: "Stop-based exit — SHADOW / SIMULATED",
  final_outcome: "Final simulated outcome — SHADOW / SIMULATED",
  suppression_notice: "Suppressed (research / data quality)",
  test_message: "TEST MESSAGE — adapter check"
};

const SIGNAL_TYPES: readonly NotificationType[] = ["qualified_signal", "triggered_signal", "signal_invalidated", "signal_expired", "stop_adjusted",
  "partial_exit", "rule_exit", "stop_exit", "final_outcome"];

const FIELD_LABELS: Readonly<Record<string, string>> = {
  state: "State", reason: "Reason", component: "Component", entry: "Entry reference", stop: "Stop", newStop: "New stop", previousStop: "Previous stop",
  fraction: "Fraction closed", exitPrice: "Exit price", grossReturn: "Gross return", netReturn: "Net return", rMultiple: "R multiple",
  detail: "Detail", lagCandles: "Lag (candles)", backlog: "Backlog", outcome: "Outcome", note: "Note"
};

export class TemplateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

/** Render deterministically. Same input → byte-identical text. */
export function renderMessage(input: RenderInput, limit = TELEGRAM_TEXT_LIMIT): { readonly text: string; readonly truncated: boolean; readonly sha256: string } {
  if (!(NOTIFICATION_TYPES as readonly string[]).includes(input.type)) throw new TemplateError("Unknown notification type " + String(input.type));
  if (!Number.isSafeInteger(input.occurredAtMs)) throw new TemplateError("occurredAtMs must be an integer");
  if (SIGNAL_TYPES.includes(input.type) && (input.instrument === undefined || input.strategy === undefined)) {
    throw new TemplateError(input.type + " needs instrument and strategy");
  }
  const lines: string[] = [];
  if (input.testOnly) lines.push("<b>[TEST ONLY — SYNTHETIC]</b>");
  lines.push("<b>" + escapeHtml(TITLES[input.type]) + "</b>");
  if (input.instrument !== undefined) {
    const i = input.instrument;
    lines.push(escapeHtml(i.symbol) + " · " + escapeHtml(i.venue) + " " + escapeHtml(i.productType) + " · " + escapeHtml(i.timeframe));
  }
  lines.push("Time: <code>" + new Date(input.occurredAtMs).toISOString().replace(".000Z", "Z") + "</code>");
  for (const key of Object.keys(input.fields).sort()) {
    const value = input.fields[key];
    if (value === null || value === undefined) continue;
    lines.push(escapeHtml(FIELD_LABELS[key] ?? key) + ": " + escapeHtml(String(value)));
  }
  if (input.strategy !== undefined) lines.push("<i>Strategy " + escapeHtml(input.strategy.id) + " " + escapeHtml(input.strategy.version) + " (research only)</i>");
  if (input.evidenceRef !== undefined) lines.push("<i>Evidence: " + escapeHtml(input.evidenceRef) + "</i>");
  if (SIGNAL_TYPES.includes(input.type)) lines.push("<i>Not a real trade. No order was placed.</i>");
  const full = lines.join("\n");
  const out = fitToLimit(full, limit, input.evidenceRef);
  return { text: out.text, truncated: out.truncated, sha256: createHash("sha256").update(out.text).digest("hex") };
}

/**
 * Controlled truncation: keep the head (title, instrument, time and the
 * SHADOW / SIMULATED label) and the footer; drop whole middle lines only,
 * never cutting inside a tag or an escape sequence, and say so explicitly.
 */
function fitToLimit(text: string, limit: number, evidenceRef: string | undefined): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const lines = text.split("\n");
  const notice = "… (truncated; full details: " + escapeHtml(evidenceRef ?? "operator report") + ")";
  const head = lines.slice(0, 3);
  const tail = lines.filter(l => l.startsWith("<i>"));
  const middle = lines.slice(3).filter(l => !l.startsWith("<i>"));
  const kept: string[] = [];
  const base = [...head, notice, ...tail].join("\n").length + 1;
  let used = base;
  for (const line of middle) {
    if (used + line.length + 1 > limit) break;
    kept.push(line);
    used += line.length + 1;
  }
  const result = [...head, ...kept, notice, ...tail].join("\n");
  if (result.length > limit) throw new TemplateError("Message header alone exceeds the text limit");
  return { text: result, truncated: true };
}
