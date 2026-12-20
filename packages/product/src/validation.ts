/**
 * Strict request validation (AC-API-01): bodies are parsed by a small JSON
 * parser that rejects duplicate keys, excessive depth and trailing data;
 * every body and query string is checked against an exact allowlist, so
 * unknown or duplicated parameters are a 400, never silently ignored.
 */
export class RequestValidationError extends Error {
  public constructor(public readonly detail: string) {
    super(detail);
    this.name = "RequestValidationError";
  }
}

const bad = (detail: string): never => { throw new RequestValidationError(detail); };

export const MAX_BODY_BYTES = 16_384;
const MAX_DEPTH = 8;

/** Parse JSON, rejecting duplicate object keys, depth > 8 and anything after the value. */
export function parseStrictJson(text: string): unknown {
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) bad("body_too_large");
  let i = 0;
  const ws = (): void => { while (i < text.length && " \t\n\r".includes(text[i]!)) i++; };
  const str = (): string => {
    const start = i;
    if (text[i] !== "\"") bad("expected_string");
    i++;
    while (i < text.length && text[i] !== "\"") {
      if (text[i] === "\\") i++;
      else if (text.charCodeAt(i) < 0x20) bad("control_character_in_string");
      i++;
    }
    if (text[i] !== "\"") bad("unterminated_string");
    i++;
    try { return JSON.parse(text.slice(start, i)) as string; } catch { return bad("invalid_string"); }
  };
  const value = (depth: number): unknown => {
    if (depth > MAX_DEPTH) bad("too_deep");
    ws();
    const ch = text[i];
    if (ch === "{") {
      i++;
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      ws();
      if (text[i] === "}") { i++; return out; }
      for (;;) {
        ws();
        const key = str();
        if (Object.prototype.hasOwnProperty.call(out, key)) bad("duplicate_key:" + key);
        ws();
        if (text[i] !== ":") bad("expected_colon");
        i++;
        out[key] = value(depth + 1);
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return out; }
        bad("expected_comma_or_brace");
      }
    }
    if (ch === "[") {
      i++;
      const out: unknown[] = [];
      ws();
      if (text[i] === "]") { i++; return out; }
      for (;;) {
        out.push(value(depth + 1));
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return out; }
        bad("expected_comma_or_bracket");
      }
    }
    if (ch === "\"") return str();
    const m = /^(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/u.exec(text.slice(i));
    if (m === null) return bad("invalid_value");
    i += m[0].length;
    return JSON.parse(m[0]) as unknown;
  };
  const v = value(0);
  ws();
  if (i !== text.length) bad("trailing_data");
  return v;
}

export type Obj = Readonly<Record<string, unknown>>;

/** Require a plain object with exactly the allowed keys (required ⊆ keys ⊆ allowed). */
export function exactObject(v: unknown, required: readonly string[], optional: readonly string[] = []): Obj {
  if (v === null || typeof v !== "object" || Array.isArray(v)) bad("expected_object");
  const o = v as Obj;
  const allowed = new Set([...required, ...optional]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) bad("unknown_field:" + k);
  for (const k of required) if (!(k in o)) bad("missing_field:" + k);
  return o;
}

export function str(o: Obj, k: string, min: number, max: number, pattern?: RegExp): string {
  const v = o[k];
  if (typeof v !== "string" || v.length < min || v.length > max || (pattern !== undefined && !pattern.test(v))) bad("invalid_field:" + k);
  return v as string;
}

export function bool(o: Obj, k: string): boolean {
  const v = o[k];
  if (typeof v !== "boolean") bad("invalid_field:" + k);
  return v as boolean;
}

export function int(o: Obj, k: string, min: number, max: number): number {
  const v = o[k];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) bad("invalid_field:" + k);
  return v as number;
}

/** Query string: allowlisted names only, each at most once, values bounded. */
export function strictQuery(search: URLSearchParams, allowed: Readonly<Record<string, RegExp>>): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of search) {
    const pattern = allowed[k];
    if (pattern === undefined) bad("unknown_parameter:" + k);
    if (k in out) bad("duplicate_parameter:" + k);
    if (v.length > 128 || !pattern!.test(v)) bad("invalid_parameter:" + k);
    out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Request schemas (contract `schemas`)
// ---------------------------------------------------------------------------
export const PLAN_ID = /^(monthly|quarterly|annual)$/u;
export const REASON_MIN = 3, REASON_MAX = 500;
const SYMBOL = /^[A-Z0-9]{2,20}$/u;
const IANA_TZ = /^(UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2})$/u;

export interface InvoiceRequest { readonly planId: string; readonly offer: "first_month" | null }
export function parseInvoiceRequest(v: unknown): InvoiceRequest {
  const o = exactObject(v, ["planId"], ["offer"]);
  const planId = str(o, "planId", 1, 16, PLAN_ID);
  if (o["offer"] !== undefined && o["offer"] !== "first_month") bad("invalid_field:offer");
  if (o["offer"] === "first_month" && planId !== "monthly") bad("offer_applies_to_monthly_only");
  return { planId, offer: o["offer"] === "first_month" ? "first_month" : null };
}

export function parseSessionCreate(v: unknown): { readonly initData: string } {
  const o = exactObject(v, ["initData"]);
  return { initData: str(o, "initData", 1, 4096) };
}

export function parseReason(v: unknown): { readonly reason: string } {
  const o = exactObject(v, ["reason"]);
  return { reason: str(o, "reason", REASON_MIN, REASON_MAX).trim() };
}

/** Coupon redemption body: { code }. The code is normalised and checked by the service (normalizeCouponCode). */
export function parseCouponRedeem(v: unknown): { readonly code: string } {
  const o = exactObject(v, ["code"]);
  return { code: str(o, "code", 4, 40, /^[A-Za-z0-9 _-]+$/u) };
}

export function parseEmpty(v: unknown): Record<string, never> {
  exactObject(v, []);
  return {};
}

export interface GrantRequest { readonly tier: "pro"; readonly endsAt: string | null; readonly reason: string }
export function parseGrantRequest(v: unknown, nowMs: number): GrantRequest {
  const o = exactObject(v, ["tier", "endsAt", "reason"]);
  if (o["tier"] !== "pro") bad("invalid_field:tier");
  let endsAt: string | null = null;
  if (o["endsAt"] !== null) {
    const e = str(o, "endsAt", 20, 30, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/u);
    const ms = Date.parse(e);
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== e.slice(0, 19)) bad("invalid_field:endsAt");
    if (ms <= nowMs) bad("endsAt_must_be_future");
    endsAt = new Date(ms).toISOString();
  }
  return { tier: "pro", endsAt, reason: str(o, "reason", REASON_MIN, REASON_MAX).trim() };
}

export interface VolumeTarget {
  readonly windowMinutes: number;
  readonly enabled: boolean;
  readonly minMultiple: number;
  readonly minTurnoverUsdt: number;
  readonly minBaselineSamples: number;
  readonly scope: "all" | "watchlists";
  readonly cooldownMinutes: number;
}
export const VOLUME_WINDOWS = [30, 60, 240, 1440] as const;
export const DEFAULT_VOLUME_TARGETS: readonly VolumeTarget[] = [
  { windowMinutes: 30, enabled: true, minMultiple: 3, minTurnoverUsdt: 0, minBaselineSamples: 3, scope: "all", cooldownMinutes: 120 },
  { windowMinutes: 60, enabled: true, minMultiple: 3, minTurnoverUsdt: 0, minBaselineSamples: 3, scope: "all", cooldownMinutes: 180 },
  { windowMinutes: 240, enabled: true, minMultiple: 3, minTurnoverUsdt: 0, minBaselineSamples: 14, scope: "all", cooldownMinutes: 480 },
  { windowMinutes: 1440, enabled: true, minMultiple: 3, minTurnoverUsdt: 0, minBaselineSamples: 90, scope: "all", cooldownMinutes: 1440 }
];
export interface Preferences {
  readonly alerts: {
    readonly signalLifecycle: boolean; readonly reports: boolean;
    readonly volumeSurges: boolean; readonly watchlistOnly: boolean;
    readonly quietHoursUtc: { readonly start: number; readonly end: number } | null;
    readonly volumeTargets: readonly VolumeTarget[];
    /** Maximum per-user volume notifications per rolling UTC hour; excess events are summarized once. */
    readonly maxVolumeAlertsPerHour: number;
  };
  readonly display: { readonly timezone: string; readonly compact: boolean; readonly theme?: DisplayTheme };
  readonly availableVolumeProfiles?: readonly { readonly windowMinutes: number; readonly label: string; readonly baselineMode: string;
    readonly baselineLookbackMinutes: number | null; readonly baselineLookbackDays: number | null; readonly minBaselineSamples: number;
    readonly alertMultiple: number; readonly cooldownMinutes: number; readonly minBaselineTurnover: number }[];
}
/** Mini App appearance: follow Telegram's scheme, or force light/dark. */
export type DisplayTheme = "system" | "light" | "dark";
export const DISPLAY_THEMES: readonly DisplayTheme[] = ["system", "light", "dark"];
export const DEFAULT_PREFERENCES: Preferences = { alerts: { signalLifecycle: true, reports: true, volumeSurges: true, watchlistOnly: false, quietHoursUtc: null, volumeTargets: DEFAULT_VOLUME_TARGETS, maxVolumeAlertsPerHour: 20 }, display: { timezone: "UTC", compact: false } };

/** Stored preferences completed with defaults for keys added after they were saved. */
export function withPreferenceDefaults(stored: { readonly alerts: Partial<Preferences["alerts"]>; readonly display: Preferences["display"] }): Preferences {
  const supplied = stored.alerts.volumeTargets;
  const targets = supplied === undefined ? DEFAULT_VOLUME_TARGETS : [
    ...DEFAULT_VOLUME_TARGETS.map(defaults => ({ ...defaults, ...(supplied.find(t => t.windowMinutes === defaults.windowMinutes) ?? {}) })),
    ...supplied.filter(t => !(VOLUME_WINDOWS as readonly number[]).includes(t.windowMinutes) && t.windowMinutes >= 30)
  ].sort((a,b) => a.windowMinutes-b.windowMinutes);
  return { alerts: { ...DEFAULT_PREFERENCES.alerts, ...stored.alerts, volumeTargets: targets }, display: stored.display };
}

export function parsePreferences(v: unknown): Preferences {
  const o = exactObject(v, ["alerts", "display"]);
  const a = exactObject(o["alerts"], ["signalLifecycle", "reports", "watchlistOnly", "quietHoursUtc"], ["volumeSurges", "volumeTargets", "maxVolumeAlertsPerHour"]);
  let quiet: Preferences["alerts"]["quietHoursUtc"] = null;
  if (a["quietHoursUtc"] !== null) {
    const q = exactObject(a["quietHoursUtc"], ["start", "end"]);
    quiet = { start: int(q, "start", 0, 23), end: int(q, "end", 0, 23) };
    if (quiet.start === quiet.end) bad("quiet_hours_empty");
  }
  const d = exactObject(o["display"], ["timezone", "compact"], ["theme"]);
  if (d["theme"] !== undefined && !(DISPLAY_THEMES as readonly unknown[]).includes(d["theme"])) bad("invalid_field:theme");
  return {
    alerts: { signalLifecycle: bool(a, "signalLifecycle"), reports: bool(a, "reports"), volumeSurges: a["volumeSurges"] === undefined ? true : bool(a, "volumeSurges"),
      watchlistOnly: bool(a, "watchlistOnly"), quietHoursUtc: quiet,
      volumeTargets: parseVolumeTargets(a["volumeTargets"]), maxVolumeAlertsPerHour: a["maxVolumeAlertsPerHour"] === undefined ? 20 : int(a, "maxVolumeAlertsPerHour", 1, 100) },
    display: { timezone: str(d, "timezone", 3, 64, IANA_TZ), compact: bool(d, "compact"), ...(d["theme"] === undefined ? {} : { theme: d["theme"] as DisplayTheme }) }
  };
}

function parseVolumeTargets(v: unknown): readonly VolumeTarget[] {
  if (v === undefined) return DEFAULT_VOLUME_TARGETS;
  if (!Array.isArray(v) || v.length < VOLUME_WINDOWS.length || v.length > 20) bad("invalid_field:volumeTargets");
  const list = v as unknown[];
  const seen = new Set<number>();
  const targets: VolumeTarget[] = list.map((raw: unknown) => {
    const o = exactObject(raw, ["windowMinutes", "enabled", "minMultiple", "minTurnoverUsdt", "minBaselineSamples", "scope", "cooldownMinutes"]);
    const windowMinutes = int(o, "windowMinutes", 5, 1440);
    if (windowMinutes < 30 || windowMinutes % 5 !== 0 || seen.has(windowMinutes)) bad("invalid_volume_window");
    seen.add(windowMinutes);
    if (typeof o["minMultiple"] !== "number" || !Number.isFinite(o["minMultiple"]) || o["minMultiple"] < 1.5 || o["minMultiple"] > 20) bad("invalid_field:minMultiple");
    if (typeof o["minTurnoverUsdt"] !== "number" || !Number.isFinite(o["minTurnoverUsdt"]) || o["minTurnoverUsdt"] < 0 || o["minTurnoverUsdt"] > 1_000_000_000_000) bad("invalid_field:minTurnoverUsdt");
    const minMultiple = o["minMultiple"] as number;
    const minTurnoverUsdt = o["minTurnoverUsdt"] as number;
    const scopeValue = o["scope"];
    if (scopeValue !== "all" && scopeValue !== "watchlists") bad("invalid_field:scope");
    const scope = scopeValue as "all" | "watchlists";
    return { windowMinutes, enabled: bool(o, "enabled"), minMultiple, minTurnoverUsdt,
      minBaselineSamples: int(o, "minBaselineSamples", 1, 1000), scope, cooldownMinutes: int(o, "cooldownMinutes", 0, 1440) };
  });
  for (const w of VOLUME_WINDOWS) if (!seen.has(w)) bad("missing_default_volume_window:" + w);
  return targets.sort((a,b) => a.windowMinutes-b.windowMinutes);
}

export interface InstrumentRef { readonly venue: "binance" | "bybit"; readonly productType: "spot" | "linear_perpetual"; readonly symbol: string }
export interface WatchlistUpsert { readonly name: string; readonly instruments: readonly InstrumentRef[] }
export const MAX_WATCHLIST_INSTRUMENTS = 50;
export const MAX_WATCHLISTS_PER_USER = 10;

export function parseWatchlistUpsert(v: unknown): WatchlistUpsert {
  const o = exactObject(v, ["name", "instruments"]);
  const name = str(o, "name", 1, 40, /^[\p{L}\p{N} _.-]+$/u).trim();
  const list = o["instruments"];
  if (!Array.isArray(list) || list.length > MAX_WATCHLIST_INSTRUMENTS) bad("invalid_field:instruments");
  const seen = new Set<string>();
  const instruments = (list as unknown[]).map(x => {
    const i = exactObject(x, ["venue", "productType", "symbol"]);
    const venue = str(i, "venue", 5, 7, /^(binance|bybit)$/u) as InstrumentRef["venue"];
    const productType = str(i, "productType", 4, 16, /^(spot|linear_perpetual)$/u) as InstrumentRef["productType"];
    const symbol = str(i, "symbol", 2, 20, SYMBOL);
    const key = venue + ":" + productType + ":" + symbol;
    if (seen.has(key)) bad("duplicate_instrument:" + key);
    seen.add(key);
    return { venue, productType, symbol };
  });
  return { name, instruments };
}

/** Query allowlists per endpoint id. Endpoints not listed accept no query parameters. */
export const QUERY_ALLOWLISTS: Readonly<Record<string, Readonly<Record<string, RegExp>>>> = {
  "signals.list": {
    view: /^(active|history)$/u, venue: /^(binance|bybit)$/u, productType: /^(spot|linear_perpetual)$/u, symbol: SYMBOL,
    strategy: /^[a-z0-9_.-]{1,64}$/u, outcome: /^(win|loss|breakeven|open|not_filled|closed_net_unavailable)$/u,
    cursor: /^[A-Za-z0-9_-]{1,96}$/u, limit: /^([1-9]|[1-4]\d|50)$/u
  },
  "reports.list": { kind: /^(daily|iso_week|month|quarter|year)$/u, cursor: /^[A-Za-z0-9_-]{1,96}$/u, limit: /^([1-9]|[1-4]\d|50)$/u },
  "performance.breakdown": { by: /^(strategy|instrument|venue|productType)$/u },
  "admin.users.search": { q: /^[A-Za-z0-9_@ .-]{1,64}$/u, cursor: /^[A-Za-z0-9_-]{1,96}$/u, limit: /^([1-9]|[1-4]\d|50)$/u },
  "admin.audit.list": { cursor: /^[A-Za-z0-9_-]{1,96}$/u, limit: /^([1-9]|[1-4]\d|50)$/u },
  "fundamentals.events": {
    category: /^[A-Z][A-Z_]{1,47}$/u, asset: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    cursor: /^[A-Za-z0-9_-]{1,128}$/u, limit: /^([1-9]|[1-4]\d|50)$/u
  }
};
