import { readFileSync } from "node:fs";
import type { FeatureDef, FlagDef } from "./access.js";
import type { CommercialTerms } from "./commercial.js";

/**
 * Typed view of config/spatium-product-contract.v1.json: the single source of
 * truth for features, flags, endpoints, bot commands, notifications, screens
 * and commercial terms. The API router, the bot, the notification fan-out and
 * the Mini App navigation are all driven from it.
 */
export interface EndpointDef {
  readonly id: string;
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly auth: "none" | "telegram_init_data" | "session" | "session_step_up" | "webhook_secret";
  readonly feature: string | null;
  readonly rateLimit: "auth" | "read" | "write" | "admin" | "webhook";
  readonly request: string | null;
  readonly response: string;
  readonly roles?: readonly string[];
}

export interface BotCommandDef { readonly command: string; readonly description: string; readonly feature: string | null }
export interface NotificationDef { readonly event: string; readonly template: string; readonly feature: string; readonly priority: "critical" | "high" | "medium" | "summary"; readonly dedupeKey: string }
export interface ScreenDef { readonly id: string; readonly route: string; readonly endpoints: readonly string[]; readonly feature: string | null; readonly states: readonly string[]; readonly description: string }
export interface FlagDefFull extends FlagDef { readonly description: string; readonly authorization: string }
export interface FeatureDefFull extends FeatureDef { readonly description: string; readonly defaultEnabled: boolean }
export interface PaymentProviderDef { readonly id: string; readonly currency: string; readonly status: "enabled" | "disabled" | "test_only"; readonly environments: readonly string[] }

export interface ProductContract {
  readonly contractId: string;
  readonly version: string;
  readonly status: string;
  readonly scope: { readonly markets: readonly string[]; readonly venues: readonly string[]; readonly excluded: readonly string[] };
  readonly telegram: Record<string, unknown>;
  readonly session: { readonly idleTtlSeconds: number; readonly absoluteTtlSeconds: number };
  readonly rateLimits: Readonly<Record<EndpointDef["rateLimit"], { readonly perMinute: number; readonly key: string }>>;
  readonly roles: readonly { readonly id: string }[];
  readonly tiers: readonly { readonly id: string; readonly paid: boolean }[];
  readonly features: readonly FeatureDefFull[];
  readonly flags: readonly FlagDefFull[];
  readonly subscription: { readonly commercialTerms: CommercialTerms } & Record<string, unknown>;
  readonly paymentProviders: readonly PaymentProviderDef[];
  readonly endpoints: readonly EndpointDef[];
  readonly schemas: Record<string, unknown>;
  readonly botCommands: readonly BotCommandDef[];
  readonly notifications: readonly NotificationDef[];
  readonly screens: readonly ScreenDef[];
  readonly acceptance: readonly { readonly id: string; readonly criterion: string }[];
}

export const DEFAULT_CONTRACT_PATH = new URL("../../../config/spatium-product-contract.v1.json", import.meta.url);

export function loadProductContract(path: string | URL = DEFAULT_CONTRACT_PATH): ProductContract {
  const c = JSON.parse(readFileSync(path, "utf8")) as ProductContract;
  if (typeof c.contractId !== "string" || !Array.isArray(c.endpoints) || !Array.isArray(c.features) || !Array.isArray(c.flags)) {
    throw new Error("product contract is malformed");
  }
  return c;
}

export function featureMap(c: ProductContract): ReadonlyMap<string, FeatureDef> {
  return new Map(c.features.map(f => [f.id, f]));
}

export function flagDefs(c: ProductContract): readonly FlagDef[] {
  return c.flags;
}

/** Flags whose values the Mini App may see (no deployment internals). */
export const PUBLIC_FLAGS: readonly string[] = ["registration.open", "market.publication.enabled", "signals.publication.enabled", "performance.publication.enabled", "telegram.delivery.enabled", "payments.enabled", "commercial.automation.enabled"];

export interface EndpointMatch { readonly endpoint: EndpointDef; readonly params: Readonly<Record<string, string>> }

const PARAM_PATTERNS: Readonly<Record<string, RegExp>> = {
  publicId: /^sg_[0-9a-f]{24}$/u,
  kind: /^(daily|iso_week|month|quarter|year)$/u,
  label: /^[0-9A-Za-z-]{4,16}$/u,
  watchlistId: /^wl_[0-9a-f]{24}$/u,
  userId: /^usr_[0-9a-f]{24}$/u,
  grantId: /^gr_[0-9a-f]{24}$/u,
  eventId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
  surgeEventId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
  /** Normalised exchange symbol (BTCUSDT): upper-case letters and digits only. */
  symbol: /^[A-Z0-9]{2,24}$/u
};

/** Match a request against the contract's endpoint table. Path parameters are validated by name. */
export function matchEndpoint(endpoints: readonly EndpointDef[], method: string, pathname: string): EndpointMatch | "method_not_allowed" | null {
  const parts = pathname.split("/");
  let pathMatched = false;
  for (const e of endpoints) {
    const tpl = e.path.split("/");
    if (tpl.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < tpl.length && ok; i++) {
      const t = tpl[i]!, v = parts[i]!;
      if (t.startsWith("{") && t.endsWith("}")) {
        const name = t.slice(1, -1);
        const pattern = PARAM_PATTERNS[name];
        ok = pattern !== undefined && pattern.test(v);
        if (ok) params[name] = v;
      } else ok = t === v;
    }
    if (!ok) continue;
    pathMatched = true;
    if (e.method === method) return { endpoint: e, params };
  }
  return pathMatched ? "method_not_allowed" : null;
}
