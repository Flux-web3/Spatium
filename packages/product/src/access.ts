import { createHash, randomBytes } from "node:crypto";

/**
 * Sessions, roles, feature flags, entitlements and the subscription and grant
 * state machines. Pure; the same evaluator serves the API, the bot and alert
 * fan-out (there is no second implementation).
 */

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
export const SESSION_IDLE_TTL_SECONDS = 3600;
export const SESSION_ABSOLUTE_TTL_SECONDS = 43_200;
export const STEP_UP_MAX_AGE_SECONDS = 300;

/** A new opaque 256-bit session token. Only its SHA-256 is ever stored. */
export function newSessionToken(): { readonly token: string; readonly tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: sessionTokenHash(token) };
}

export function sessionTokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export interface SessionTimes { readonly createdAtMs: number; readonly lastSeenAtMs: number; readonly authDateMs: number; readonly revokedAtMs: number | null }

/** Valid while not revoked, within the idle window and within the absolute window. */
export function sessionValid(s: SessionTimes, nowMs: number): boolean {
  return s.revokedAtMs === null && nowMs < s.lastSeenAtMs + SESSION_IDLE_TTL_SECONDS * 1000 && nowMs < s.createdAtMs + SESSION_ABSOLUTE_TTL_SECONDS * 1000;
}

/** Admin mutations need a session created from initData no older than 300 s. */
export function stepUpFresh(s: SessionTimes, nowMs: number): boolean {
  return nowMs - s.authDateMs <= STEP_UP_MAX_AGE_SECONDS * 1000;
}

// ---------------------------------------------------------------------------
// Roles, tiers, flags, features
// ---------------------------------------------------------------------------
export const ROLES = ["user", "support", "admin", "owner"] as const;
export type Role = (typeof ROLES)[number];
export type Tier = "free" | "pro";

export interface FeatureDef { readonly id: string; readonly tiers: readonly string[]; readonly requiresFlags: readonly string[]; readonly dataGate: string }
export interface FlagDef { readonly id: string; readonly default: boolean }

export interface DataGates { readonly publicationRights: boolean }

export interface Grant { readonly grantId: string; readonly kind: "admin_grant" | "promotional_grant" | "trial" | "purchase"; readonly tier: Tier; readonly startsAtMs: number; readonly endsAtMs: number | null; readonly revokedAtMs: number | null }
export interface SubscriptionFacts { readonly state: SubscriptionState; readonly periodStartMs: number | null; readonly periodEndMs: number | null }

export interface UserFacts {
  readonly status: "active" | "suspended";
  readonly roles: readonly Role[];
  readonly grants: readonly Grant[];
  readonly subscriptions: readonly SubscriptionFacts[];
}

/** Half-open validity [start, end): granted at end − 1 ms, denied at end. No grace period. */
export function within(startMs: number, endMs: number | null, nowMs: number): boolean {
  return nowMs >= startMs && (endMs === null || nowMs < endMs);
}

export function grantActive(g: Grant, nowMs: number): boolean {
  return (g.revokedAtMs === null || nowMs < g.revokedAtMs) && within(g.startsAtMs, g.endsAtMs, nowMs);
}

export const ENTITLED_SUBSCRIPTION_STATES: ReadonlySet<SubscriptionState> = new Set(["active", "cancelled"]);

/** Effective tier: pro if an entitled subscription period or an active grant covers now; otherwise free. */
export function effectiveTier(u: UserFacts, nowMs: number): Tier {
  if (u.status !== "active") return "free";
  for (const s of u.subscriptions) {
    if (ENTITLED_SUBSCRIPTION_STATES.has(s.state) && s.periodStartMs !== null && s.periodEndMs !== null && within(s.periodStartMs, s.periodEndMs, nowMs)) return "pro";
  }
  for (const g of u.grants) if (g.tier === "pro" && grantActive(g, nowMs)) return "pro";
  return "free";
}

/** Effective flag values: stored overrides on top of contract defaults; an unreadable store means every flag is off. */
export function effectiveFlags(defs: readonly FlagDef[], stored: ReadonlyMap<string, boolean> | null): ReadonlySet<string> {
  const on = new Set<string>();
  if (stored === null) return on;
  for (const f of defs) if (stored.get(f.id) ?? f.default) on.add(f.id);
  return on;
}

export type EntitlementRefusal = "feature_unknown" | "user_suspended" | `flag_disabled:${string}` | "tier_required" | "data_gate:publication_rights";
export type EntitlementResult = { readonly ok: true } | { readonly ok: false; readonly reason: EntitlementRefusal };

export function entitled(features: ReadonlyMap<string, FeatureDef>, flags: ReadonlySet<string>, gates: DataGates, user: UserFacts, featureId: string, nowMs: number): EntitlementResult {
  const f = features.get(featureId);
  if (f === undefined) return { ok: false, reason: "feature_unknown" };
  if (user.status !== "active") return { ok: false, reason: "user_suspended" };
  for (const fl of f.requiresFlags) if (!flags.has(fl)) return { ok: false, reason: `flag_disabled:${fl}` };
  if (!f.tiers.includes(effectiveTier(user, nowMs))) return { ok: false, reason: "tier_required" };
  if (f.dataGate === "publication_rights" && !gates.publicationRights) return { ok: false, reason: "data_gate:publication_rights" };
  return { ok: true };
}

export function effectiveFeatures(features: ReadonlyMap<string, FeatureDef>, flags: ReadonlySet<string>, gates: DataGates, user: UserFacts, nowMs: number): string[] {
  return [...features.keys()].filter(id => entitled(features, flags, gates, user, id, nowMs).ok).sort();
}

export function hasRole(u: UserFacts, ...roles: Role[]): boolean {
  return u.roles.some(r => roles.includes(r));
}

// ---------------------------------------------------------------------------
// Subscription state machine (contract `subscription.transitions`)
// ---------------------------------------------------------------------------
export const SUBSCRIPTION_STATES = ["none", "pending_payment", "active", "cancelled", "expired", "refunded", "suspended", "revoked"] as const;
export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number];
export const TERMINAL_SUBSCRIPTION_STATES: ReadonlySet<SubscriptionState> = new Set(["expired", "refunded", "revoked"]);

export const SUBSCRIPTION_TRANSITIONS: readonly { readonly from: SubscriptionState; readonly to: SubscriptionState; readonly trigger: string }[] = [
  { from: "none", to: "pending_payment", trigger: "invoice_created" },
  { from: "pending_payment", to: "none", trigger: "invoice_expired_or_declined" },
  { from: "pending_payment", to: "active", trigger: "successful_payment_verified" },
  { from: "none", to: "active", trigger: "admin_grant" },
  { from: "active", to: "active", trigger: "renewal_payment_verified" },
  { from: "active", to: "cancelled", trigger: "renewal_cancelled" },
  { from: "cancelled", to: "active", trigger: "renewal_reenabled" },
  { from: "active", to: "expired", trigger: "period_end_reached" },
  { from: "cancelled", to: "expired", trigger: "period_end_reached" },
  { from: "active", to: "refunded", trigger: "refund_recorded" },
  { from: "cancelled", to: "refunded", trigger: "refund_recorded" },
  { from: "active", to: "suspended", trigger: "admin_suspend" },
  { from: "cancelled", to: "suspended", trigger: "admin_suspend" },
  { from: "suspended", to: "active", trigger: "admin_reinstate" },
  { from: "active", to: "revoked", trigger: "admin_revoke" },
  { from: "cancelled", to: "revoked", trigger: "admin_revoke" },
  { from: "suspended", to: "revoked", trigger: "admin_revoke" }
];

export class TransitionError extends Error {
  public constructor(public readonly from: string, public readonly trigger: string) {
    super("No transition from " + from + " on " + trigger + ".");
    this.name = "TransitionError";
  }
}

export function subscriptionTransition(from: SubscriptionState, trigger: string): SubscriptionState {
  const t = SUBSCRIPTION_TRANSITIONS.find(x => x.from === from && x.trigger === trigger);
  if (t === undefined) throw new TransitionError(from, trigger);
  return t.to;
}

/** Entitlement grant lifecycle (admin, promotional, trial and one-time purchase grants). Revocation is a new event, never a deletion. */
export const GRANT_STATES = ["active", "expired", "revoked"] as const;
export type GrantState = (typeof GRANT_STATES)[number];
export function grantState(g: Grant, nowMs: number): GrantState {
  if (g.revokedAtMs !== null && nowMs >= g.revokedAtMs) return "revoked";
  if (g.endsAtMs !== null && nowMs >= g.endsAtMs) return "expired";
  return "active";
}
