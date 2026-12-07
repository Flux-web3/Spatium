import { hashObject } from "@vie-mavi/research";
import { validateCommercialTerms, type CommercialTerms } from "@vie-mavi/product";

/**
 * SPATIUM product contract (VIE-007): the machine-readable specification of
 * the Stage 10 Telegram bot, Mini App and shared backend. It is data, not an
 * implementation. The validator enforces the structural and fail-closed
 * invariants every later stage relies on; it never treats the contract as
 * approved unless an owner approval record is present.
 */
export const PRODUCT_CONTRACT_SCHEMA = "spatium-product-contract-v1";

export type Surface = "bot" | "miniapp" | "backend" | "security" | "entitlements" | "payments" | "operations";
export const SURFACES: readonly Surface[] = ["bot", "miniapp", "backend", "security", "entitlements", "payments", "operations"];

export interface ContractEndpoint {
  readonly id: string;
  readonly method: string;
  readonly path: string;
  readonly auth: "none" | "telegram_init_data" | "session" | "session_step_up" | "webhook_secret";
  readonly roles: readonly string[];
  readonly feature: string | null;
  readonly rateLimit: string;
  readonly request: string | null;
  readonly response: string | null;
  readonly audit: boolean;
}

export interface ContractComponent {
  readonly id: string;
  readonly surface: Surface;
  readonly title: string;
  readonly stage: number;
  readonly modules: readonly string[];
  readonly tests: readonly string[];
  readonly acceptance: readonly string[];
}

export interface ProductContract {
  readonly schema: string;
  readonly contractId: string;
  readonly version: string;
  readonly status: string;
  readonly approval: { readonly approvedBy: string; readonly approvedAt: string; readonly evidenceRef: string } | null;
  readonly scope: { readonly excluded: readonly string[] } & Record<string, unknown>;
  readonly telegram: {
    readonly initData: {
      readonly validation: string; readonly sessionMaxAgeSeconds: number; readonly stepUpMaxAgeSeconds: number; readonly futureSkewSeconds: number;
      readonly requireUser: boolean; readonly rejectBots: boolean; readonly trustInitDataUnsafe: boolean;
    };
    readonly webhook: { readonly secretHeader: string; readonly idempotencyKey: string };
    readonly sendLimits: { readonly perChatPerSecond: number; readonly broadcastPerSecond: number };
  } & Record<string, unknown>;
  readonly session: { readonly tokenBytes: number; readonly storage: string; readonly idleTtlSeconds: number; readonly absoluteTtlSeconds: number; readonly clientStorage: string };
  readonly rateLimits: Readonly<Record<string, { readonly perMinute: number; readonly key: string }>>;
  readonly roles: readonly { readonly id: string }[];
  readonly tiers: readonly { readonly id: string; readonly paid: boolean }[];
  readonly features: readonly { readonly id: string; readonly defaultEnabled: boolean; readonly tiers: readonly string[]; readonly requiresFlags: readonly string[]; readonly dataGate: string }[];
  readonly flags: readonly { readonly id: string; readonly default: boolean; readonly authorization: string; readonly description?: string }[];
  readonly subscription: { readonly states: readonly string[]; readonly terminal: readonly string[]; readonly entitledStates: readonly string[];
    readonly transitions: readonly { readonly from: string; readonly to: string; readonly trigger: string }[]; readonly gracePeriodSeconds: number;
    readonly commercialTerms: CommercialTerms };
  readonly paymentProviders: readonly { readonly id: string; readonly currency: string; readonly status: string; readonly environments: readonly string[];
    readonly subscriptionPeriodSeconds?: number; readonly maxSubscriptionPriceStars?: number }[];
  readonly endpoints: readonly ContractEndpoint[];
  readonly schemas: Readonly<Record<string, unknown>>;
  readonly botCommands: readonly { readonly command: string; readonly feature: string | null }[];
  readonly notifications: readonly { readonly event: string; readonly feature: string; readonly priority: string; readonly dedupeKey: string }[];
  readonly screens: readonly { readonly id: string; readonly endpoints: readonly string[]; readonly feature: string | null; readonly states: readonly string[] }[];
  readonly components: readonly ContractComponent[];
  readonly acceptance: readonly { readonly id: string; readonly metric: string; readonly threshold: string; readonly verification: string }[];
}

/** Flags that may default on once the owner authorizes the commercial terms (they stay inert while product.enabled is false). */
const COMMERCIAL_DEFAULT_ON_FLAGS: ReadonlySet<string> = new Set(["payments.enabled", "commercial.automation.enabled"]);
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const REQUIRED_SCREEN_STATES = ["loading", "empty", "error", "offline"];
const REQUIRED_EXCLUSIONS = ["private exchange-account connections", "personal position synchronization", "order execution", "withdrawals"];
const STARS_SUBSCRIPTION_PERIOD_SECONDS = 2_592_000;
const STARS_MAX_SUBSCRIPTION_PRICE = 10_000;

function dupes(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out = new Set<string>();
  for (const id of ids) (seen.has(id) ? out : seen).add(id);
  return [...out].sort();
}

/**
 * Structural and fail-closed checks. Returns problems (empty = valid); never
 * throws on content so the readiness report can show every problem at once.
 */
export function validateProductContract(c: ProductContract): string[] {
  const p: string[] = [];
  const need = (ok: boolean, message: string): void => { if (!ok) p.push(message); };
  if (c === null || typeof c !== "object") return ["contract is not an object"];
  need(c.schema === PRODUCT_CONTRACT_SCHEMA, "unknown contract schema");
  need(c.status !== "approved" || (c.approval !== null && typeof c.approval === "object"), "status approved without an approval record");
  need(c.approval === null || c.status === "approved", "approval record present but status is not approved");
  for (const field of ["roles", "tiers", "features", "flags", "endpoints", "botCommands", "notifications", "screens", "components", "acceptance"] as const) {
    if (!Array.isArray(c[field])) { p.push(field + " must be an array"); return p; }
  }

  // Scope boundaries are part of the contract and may not be dropped.
  for (const ex of REQUIRED_EXCLUSIONS) need(Array.isArray(c.scope?.excluded) && c.scope.excluded.includes(ex), "scope must exclude " + ex);

  // Telegram authentication invariants (official Mini App documentation).
  const init = c.telegram?.initData;
  need(init !== undefined && init.validation === "hmac-sha256-webappdata", "initData must be validated with HMAC-SHA256 on the server");
  need(init !== undefined && init.trustInitDataUnsafe === false, "initDataUnsafe must never be trusted");
  need(init !== undefined && init.requireUser === true && init.rejectBots === true, "initData must carry a non-bot user");
  need(init !== undefined && Number.isInteger(init.sessionMaxAgeSeconds) && init.sessionMaxAgeSeconds > 0 && init.sessionMaxAgeSeconds <= 3600, "initData session freshness must be 1..3600 s");
  need(init !== undefined && Number.isInteger(init.stepUpMaxAgeSeconds) && init.stepUpMaxAgeSeconds > 0 && init.stepUpMaxAgeSeconds <= 600, "step-up freshness must be 1..600 s");
  need(init !== undefined && Number.isInteger(init.futureSkewSeconds) && init.futureSkewSeconds >= 0 && init.futureSkewSeconds <= 120, "future skew must be 0..120 s");
  need(c.telegram?.webhook?.secretHeader === "X-Telegram-Bot-Api-Secret-Token" && c.telegram.webhook.idempotencyKey === "update_id", "webhook must check the secret-token header and deduplicate on update_id");
  need((c.telegram?.sendLimits?.perChatPerSecond ?? 99) <= 1 && (c.telegram?.sendLimits?.broadcastPerSecond ?? 99) <= 30, "send limits exceed Telegram's documented free limits");
  need(c.session?.tokenBytes >= 32 && c.session.storage === "sha256_hash_only" && c.session.clientStorage === "memory_only", "sessions must be >= 256-bit, stored hashed and kept in client memory only");
  need(c.session?.idleTtlSeconds > 0 && c.session.idleTtlSeconds <= c.session.absoluteTtlSeconds && c.session.absoluteTtlSeconds <= 86_400, "session TTLs must satisfy 0 < idle <= absolute <= 86400 s");

  const roles = new Set(c.roles.map(r => r.id));
  const tiers = new Set(c.tiers.map(t => t.id));
  const features = new Map(c.features.map(f => [f.id, f]));
  const flags = new Map(c.flags.map(f => [f.id, f]));
  const endpoints = new Map(c.endpoints.map(e => [e.id, e]));
  const acceptance = new Set(c.acceptance.map(a => a.id));
  for (const [name, ids] of [["role", c.roles.map(r => r.id)], ["tier", c.tiers.map(t => t.id)], ["feature", c.features.map(f => f.id)], ["flag", c.flags.map(f => f.id)],
    ["endpoint", c.endpoints.map(e => e.id)], ["screen", c.screens.map(s => s.id)], ["component", c.components.map(k => k.id)], ["acceptance", c.acceptance.map(a => a.id)],
    ["bot command", c.botCommands.map(b => b.command)], ["notification", c.notifications.map(n => n.event)]] as const) {
    for (const d of dupes(ids)) p.push("duplicate " + name + " id " + d);
  }
  need(roles.has("anonymous") && roles.has("user") && roles.has("admin"), "roles must include anonymous, user and admin");
  need(c.tiers.some(t => !t.paid), "a free tier is required: the product must function without payments");

  // Fail-closed flags and features.
  // Only the payments-authorized commercial flags may default on, and only once the owner has authorized the commercial terms.
  const termsAuthorized = c.subscription?.commercialTerms?.status === "authorized" && c.subscription.commercialTerms.authorization !== null;
  for (const f of c.flags) {
    const commercial = COMMERCIAL_DEFAULT_ON_FLAGS.has(f.id) && f.authorization === "payments" && termsAuthorized;
    need(f.default === false || commercial, "flag " + f.id + " must default to false" + (COMMERCIAL_DEFAULT_ON_FLAGS.has(f.id) ? " until the commercial terms are authorized" : ""));
  }
  need(c.flags.find(f => f.id === "subscriptions.recurring.enabled")?.default !== true, "flag subscriptions.recurring.enabled must default to false (recurring subscriptions are disabled)");
  need(c.flags.find(f => f.id === "product.enabled")?.default === false, "flag product.enabled must default to false: release is authorized separately");
  for (const required of ["product.enabled", "payments.enabled", "telegram.delivery.enabled"]) need(flags.has(required), "flag " + required + " is required");
  for (const f of c.features) {
    need(f.defaultEnabled === false, "feature " + f.id + " must be default-deny");
    need(f.tiers.length > 0 && f.tiers.every(t => tiers.has(t)), "feature " + f.id + " references an unknown tier or none");
    need(f.requiresFlags.includes("product.enabled"), "feature " + f.id + " must require product.enabled");
    for (const fl of f.requiresFlags) need(flags.has(fl), "feature " + f.id + " requires unknown flag " + fl);
  }
  need(features.get("payments.purchase")?.requiresFlags.includes("payments.enabled") === true, "payments.purchase must require payments.enabled");
  for (const f of c.features) if (f.id.startsWith("signals.") || f.id.startsWith("market.") || f.id === "alerts.signal_lifecycle") need(f.dataGate === "publication_rights", "feature " + f.id + " must pass the publication-rights gate");

  // Endpoints: authenticated by default, audited writes, role-gated admin, authenticated webhook.
  for (const e of c.endpoints) {
    for (const r of e.roles) need(roles.has(r), "endpoint " + e.id + " references unknown role " + r);
    if (e.feature !== null) need(features.has(e.feature), "endpoint " + e.id + " references unknown feature " + e.feature);
    need(c.rateLimits?.[e.rateLimit] !== undefined, "endpoint " + e.id + " references unknown rate-limit class " + e.rateLimit);
    if (e.auth === "none") need(e.method === "GET" && e.id === "health", "only the health endpoint may be unauthenticated (" + e.id + ")");
    if (e.auth === "telegram_init_data") need(e.id === "session.create", "only session.create accepts raw initData (" + e.id + ")");
    if (e.auth === "webhook_secret") need(e.path.startsWith("/telegram/"), "webhook endpoints live under /telegram/ (" + e.id + ")");
    if (e.path.includes("/admin/")) {
      need(!e.roles.includes("user") && !e.roles.includes("anonymous"), "admin endpoint " + e.id + " must not be open to users");
      need(e.audit, "admin endpoint " + e.id + " must be audited");
      if (MUTATING.has(e.method)) need(e.auth === "session_step_up" && e.roles.every(r => r === "admin" || r === "owner"), "admin mutation " + e.id + " needs admin/owner and step-up authentication");
    }
    if (MUTATING.has(e.method) && e.auth !== "webhook_secret") need(e.audit, "mutating endpoint " + e.id + " must be audited");
    if (e.response !== null) need(c.schemas?.[e.response] !== undefined, "endpoint " + e.id + " references unknown response schema " + e.response);
    if (e.request !== null) need(c.schemas?.[e.request] !== undefined, "endpoint " + e.id + " references unknown request schema " + e.request);
  }
  for (const b of c.botCommands) if (b.feature !== null) need(features.has(b.feature), "bot command /" + b.command + " references unknown feature " + b.feature);
  for (const required of ["start", "stop", "terms", "support", "paysupport"]) need(c.botCommands.some(b => b.command === required), "bot command /" + required + " is required");
  for (const n of c.notifications) {
    need(features.has(n.feature), "notification " + n.event + " references unknown feature " + n.feature);
    need(n.dedupeKey.includes("recipient"), "notification " + n.event + " must deduplicate per recipient");
  }
  for (const s of c.screens) {
    for (const e of s.endpoints) need(endpoints.has(e), "screen " + s.id + " references unknown endpoint " + e);
    if (s.feature !== null) need(features.has(s.feature), "screen " + s.id + " references unknown feature " + s.feature);
    for (const st of REQUIRED_SCREEN_STATES) need(s.states.includes(st), "screen " + s.id + " lacks the " + st + " state");
  }

  // Subscriptions and payments.
  const states = new Set(c.subscription?.states ?? []);
  for (const t of c.subscription?.transitions ?? []) {
    need(states.has(t.from) && states.has(t.to), "subscription transition " + t.from + "->" + t.to + " uses an unknown state");
    need(!(c.subscription.terminal ?? []).includes(t.from), "subscription transition leaves terminal state " + t.from);
  }
  for (const s of c.subscription?.entitledStates ?? []) need(states.has(s) && !(c.subscription.terminal ?? []).includes(s), "entitled subscription state " + s + " is unknown or terminal");
  need(Number.isInteger(c.subscription?.gracePeriodSeconds) && c.subscription.gracePeriodSeconds >= 0, "grace period must be a non-negative integer");
  for (const pp of c.paymentProviders ?? []) {
    need(pp.status === "disabled" || pp.status === "test_only" || (pp.status === "enabled" && pp.id === "telegram_stars" && termsAuthorized),
      "payment provider " + pp.id + " must be disabled or test-only until the commercial terms are authorized (only telegram_stars may then be enabled)");
    if (pp.status === "test_only") need(pp.environments.length > 0 && pp.environments.every(e => e === "test"), "test provider " + pp.id + " must be restricted to the test environment");
    if (pp.id === "telegram_stars") {
      need(pp.currency === "XTR", "Telegram Stars payments use currency XTR");
      need(pp.subscriptionPeriodSeconds === STARS_SUBSCRIPTION_PERIOD_SECONDS, "Telegram Stars subscriptions must use a 2592000 s period");
      need(pp.maxSubscriptionPriceStars !== undefined && pp.maxSubscriptionPriceStars <= STARS_MAX_SUBSCRIPTION_PRICE, "Telegram Stars subscription price must not exceed 10000");
    }
  }

  // Commercial terms (pricing, offers, trial): exact-integer, fail-closed and distinct from authorized functionality.
  for (const m of validateCommercialTerms(c.subscription?.commercialTerms, { flags, tiers: new Map(c.tiers.map(t => [t.id, t])), acceptanceIds: acceptance })) p.push(m);

  // Components and acceptance criteria.
  for (const k of c.components) {
    need(SURFACES.includes(k.surface), "component " + k.id + " has unknown surface " + k.surface);
    need(k.acceptance.length > 0, "component " + k.id + " has no acceptance criteria");
    for (const a of k.acceptance) need(acceptance.has(a), "component " + k.id + " references unknown acceptance criterion " + a);
    for (const f of [...k.modules, ...k.tests]) need(/^(apps|packages|test|db)\/[A-Za-z0-9._/-]+$/u.test(f) && !f.includes(".."), "component " + k.id + " has an invalid path " + f);
    need(k.tests.length === 0 || k.modules.length > 0, "component " + k.id + " declares tests without modules");
  }
  for (const a of c.acceptance) need([a.metric, a.threshold, a.verification].every(v => typeof v === "string" && v.trim().length > 0), "acceptance criterion " + a.id + " must state metric, threshold and verification");
  const referenced = new Set(c.components.flatMap(k => k.acceptance));
  for (const a of c.acceptance) need(referenced.has(a.id), "acceptance criterion " + a.id + " is not linked to any component");
  return p;
}

export function productContractHash(c: ProductContract): string {
  return hashObject(c as unknown as Record<string, unknown>);
}
