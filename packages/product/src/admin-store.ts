import { randomBytes } from "node:crypto";
import type { Database, Queryable } from "@vie-mavi/persistence";
import type { AlertRetention, AuditEntry, PostgresProductStore } from "./store.js";

/**
 * Persistence for the admin website and coupon codes (migration 015). Every query is parameterised.
 * Tokens, OAuth states and browser bindings are stored only as SHA-256 hashes.
 */
const d = (ms: number): Date => new Date(ms);

/** What the admin website shows about the market scanner; rows are the vie_app views as returned. */
export interface ScannerStatus {
  readonly settings: Readonly<Record<string, unknown>>;
  readonly venues: readonly Readonly<Record<string, unknown>>[];
  readonly rules: readonly Readonly<Record<string, unknown>>[];
  readonly engine: Readonly<Record<string, unknown>> | null;
  readonly surges: readonly Readonly<Record<string, unknown>>[];
  readonly log: readonly Readonly<Record<string, unknown>>[];
  /** Alert counts since records began, and the retention of individual records. Null until migration 052 is applied. */
  readonly alertTotals: { readonly alerts: number; readonly reached: number; readonly expired: number; readonly symbols: number; readonly delivered: number; readonly undelivered: number;
    readonly retention: AlertRetention; readonly topSymbols: readonly { readonly symbol: string; readonly alerts: number }[] } | null;
  readonly alerts: { readonly pending: number; readonly fannedOut24h: number; readonly recipients24h: number; readonly public24h: number };
}
const ms = (v: Date | null): number | null => (v === null ? null : v.getTime());

export type AdminProvider = "telegram" | "github";

export interface AdminSessionRecord {
  readonly tokenHash: string; readonly userId: string; readonly provider: AdminProvider;
  readonly createdAtMs: number; readonly lastSeenAtMs: number; readonly revokedAtMs: number | null; readonly userAgent: string | null;
}

export interface LoginRequest {
  readonly provider: AdminProvider; readonly purpose: "login" | "link"; readonly linkUserId: string | null; readonly codeVerifier: string; readonly bindingHash: string;
}

export interface CouponRecord {
  readonly couponId: string; readonly code: string; readonly promotion: string; readonly proDays: number; readonly maxRedemptions: number | null; readonly redeemedCount: number;
  readonly validFromMs: number; readonly validUntilMs: number | null; readonly note: string | null; readonly createdBy: string; readonly createdAtMs: number;
  readonly updatedBy: string | null; readonly updatedAtMs: number | null;
  /** Paused: no redemptions until resumed. */
  readonly disabledAtMs: number | null; readonly disabledBy: string | null; readonly disableReason: string | null;
}

/** Editable coupon terms (the code itself never changes). */
export interface CouponTerms {
  readonly promotion: string; readonly proDays: number; readonly maxRedemptions: number | null;
  readonly validFromMs: number; readonly validUntilMs: number | null; readonly note: string | null;
}

export type RedeemOutcome =
  | { readonly ok: true; readonly grantId: string; readonly endsAtMs: number; readonly proDays: number }
  | { readonly ok: false; readonly reason: "too_many_attempts" | "unknown_code" | "coupon_disabled" | "coupon_not_started" | "coupon_expired" | "coupon_exhausted" | "already_redeemed" | "user_not_active" };

interface CouponRow {
  coupon_id: string; code: string; promotion: string; pro_days: number; max_redemptions: number | null; redeemed_count: number; valid_from: Date; valid_until: Date | null;
  note: string | null; created_by: string; created_at: Date; updated_by: string | null; updated_at: Date | null; disabled_at: Date | null; disabled_by: string | null; disable_reason: string | null;
}

const COUPON_COLUMNS = "coupon_id, code, promotion, pro_days, max_redemptions, redeemed_count, valid_from, valid_until, note, created_by, created_at, updated_by, updated_at, disabled_at, disabled_by, disable_reason";

function couponOf(r: CouponRow): CouponRecord {
  return { couponId: r.coupon_id, code: r.code, promotion: r.promotion, proDays: r.pro_days, maxRedemptions: r.max_redemptions, redeemedCount: r.redeemed_count, validFromMs: r.valid_from.getTime(),
    validUntilMs: ms(r.valid_until), note: r.note, createdBy: r.created_by, createdAtMs: r.created_at.getTime(),
    updatedBy: r.updated_by, updatedAtMs: ms(r.updated_at), disabledAtMs: ms(r.disabled_at), disabledBy: r.disabled_by, disableReason: r.disable_reason };
}

export const REDEEM_FAILURES_PER_HOUR = 10;
export const COUPON_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{2,30}[A-Z0-9]$/u;
/** Unambiguous alphabet for generated codes (no 0/O, 1/I/L). */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

/** A generated code: SPX-XXXX-XXXX (8 random symbols from 31, about 40 bits). */
export function generateCouponCode(): string {
  const bytes = randomBytes(16);
  let s = "";
  for (const b of bytes) {
    if (b >= 248) continue; // 248 = 8 * 31: reject to keep the distribution uniform
    s += CODE_ALPHABET[b % 31];
    if (s.length === 8) break;
  }
  if (s.length < 8) return generateCouponCode();
  return "SPX-" + s.slice(0, 4) + "-" + s.slice(4);
}

/** Normalise user input: trim, uppercase, spaces and underscores to hyphens. Null when it cannot be a code. */
export function normalizeCouponCode(raw: string): string | null {
  const c = raw.trim().toUpperCase().replace(/[\s_]+/gu, "-");
  return COUPON_CODE_PATTERN.test(c) ? c : null;
}

export class AdminStore {
  public constructor(public readonly db: Database, private readonly product: PostgresProductStore) {}

  private audit(e: AuditEntry, q: Queryable, nowMs: number): Promise<void> {
    return this.product.audit(e, q, nowMs);
  }

  // -------------------------------------------------------------------------
  // Sign-in requests (OAuth state + PKCE verifier), single use, bound to one browser
  // -------------------------------------------------------------------------
  public async createLoginRequest(r: { readonly stateHash: string; readonly bindingHash: string; readonly provider: AdminProvider; readonly purpose: "login" | "link"; readonly linkUserId: string | null; readonly codeVerifier: string; readonly nowMs: number; readonly ttlMs: number }): Promise<void> {
    await this.db.query(
      `INSERT INTO vie_app.admin_login_requests (state_hash, binding_hash, provider, purpose, link_user_id, code_verifier, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [r.stateHash, r.bindingHash, r.provider, r.purpose, r.linkUserId, r.codeVerifier, d(r.nowMs), d(r.nowMs + r.ttlMs)]);
  }

  /** Consume a pending request once. A state that is unknown, used, expired or for another provider returns null. */
  public async consumeLoginRequest(stateHash: string, provider: AdminProvider, nowMs: number): Promise<LoginRequest | null> {
    const r = (await this.db.query<{ provider: AdminProvider; purpose: "login" | "link"; link_user_id: string | null; code_verifier: string; binding_hash: string }>(
      `UPDATE vie_app.admin_login_requests SET consumed_at = $2
        WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > $2 AND provider = $3
        RETURNING provider, purpose, link_user_id, code_verifier, binding_hash`, [stateHash, d(nowMs), provider])).rows[0];
    return r === undefined ? null : { provider: r.provider, purpose: r.purpose, linkUserId: r.link_user_id, codeVerifier: r.code_verifier, bindingHash: r.binding_hash };
  }

  // -------------------------------------------------------------------------
  // Linked identities
  // -------------------------------------------------------------------------
  public async userIdByIdentity(provider: "github", subject: string): Promise<string | null> {
    return (await this.db.query<{ user_id: string }>("SELECT user_id FROM vie_app.admin_identities WHERE provider = $1 AND subject = $2", [provider, subject])).rows[0]?.user_id ?? null;
  }

  public async identities(userId: string): Promise<readonly { readonly provider: string; readonly subject: string; readonly login: string | null; readonly linkedAtMs: number; readonly linkedBy: string }[]> {
    return (await this.db.query<{ provider: string; subject: string; login: string | null; linked_at: Date; linked_by: string }>(
      "SELECT provider, subject, login, linked_at, linked_by FROM vie_app.admin_identities WHERE user_id = $1 ORDER BY provider", [userId])).rows
      .map(r => ({ provider: r.provider, subject: r.subject, login: r.login, linkedAtMs: r.linked_at.getTime(), linkedBy: r.linked_by }));
  }

  /** Link (or re-link) a GitHub account to a user. Refused when that GitHub account belongs to another user. */
  public async linkIdentity(o: { readonly provider: "github"; readonly subject: string; readonly login: string | null; readonly userId: string; readonly actorKind: AuditEntry["actorKind"]; readonly actor: string; readonly requestId: string | null; readonly nowMs: number }):
    Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: "linked_to_another_user" | "unknown_user" }> {
    return this.product.tx(async q => {
      await q.query("SELECT pg_advisory_xact_lock(hashtextextended('vie_app.admin_identity:' || $1 || ':' || $2, 0))", [o.provider, o.subject]);
      const user = (await q.query<{ user_id: string }>("SELECT user_id FROM vie_app.users WHERE user_id = $1 FOR UPDATE", [o.userId])).rows[0];
      if (user === undefined) return { ok: false as const, reason: "unknown_user" as const };
      const owner = (await q.query<{ user_id: string }>("SELECT user_id FROM vie_app.admin_identities WHERE provider = $1 AND subject = $2", [o.provider, o.subject])).rows[0]?.user_id;
      if (owner !== undefined && owner !== o.userId) {
        await this.audit({ actorKind: o.actorKind, actorId: o.actor, action: "identity.link_refused", entity: "user", entityId: o.userId, requestId: o.requestId, detail: { provider: o.provider, reason: "linked_to_another_user" } }, q, o.nowMs);
        return { ok: false as const, reason: "linked_to_another_user" as const };
      }
      await q.query("DELETE FROM vie_app.admin_identities WHERE provider = $1 AND user_id = $2", [o.provider, o.userId]);
      await q.query("INSERT INTO vie_app.admin_identities (provider, subject, user_id, login, linked_at, linked_by) VALUES ($1, $2, $3, $4, $5, $6)",
        [o.provider, o.subject, o.userId, o.login, d(o.nowMs), o.actor]);
      await this.audit({ actorKind: o.actorKind, actorId: o.actor, action: "identity.linked", entity: "user", entityId: o.userId, requestId: o.requestId, detail: { provider: o.provider, subject: o.subject, login: o.login } }, q, o.nowMs);
      return { ok: true as const };
    });
  }

  public async unlinkIdentity(provider: "github", userId: string, actor: string, requestId: string | null, nowMs: number): Promise<boolean> {
    return this.product.tx(async q => {
      const r = await q.query("DELETE FROM vie_app.admin_identities WHERE provider = $1 AND user_id = $2", [provider, userId]);
      const changed = (r.rowCount ?? 0) > 0;
      if (changed) await this.audit({ actorKind: "admin", actorId: actor, action: "identity.unlinked", entity: "user", entityId: userId, requestId, detail: { provider } }, q, nowMs);
      return changed;
    });
  }

  // -------------------------------------------------------------------------
  // Admin website sessions
  // -------------------------------------------------------------------------
  public async createSession(tokenHash: string, userId: string, provider: AdminProvider, userAgent: string | null, requestId: string, nowMs: number): Promise<void> {
    await this.product.tx(async q => {
      await q.query("INSERT INTO vie_app.admin_sessions (token_hash, user_id, provider, created_at, last_seen_at, user_agent) VALUES ($1, $2, $3, $4, $4, $5)",
        [tokenHash, userId, provider, d(nowMs), userAgent === null ? null : userAgent.slice(0, 200)]);
      await this.audit({ actorKind: "admin", actorId: userId, action: "admin.signed_in", entity: "admin_session", entityId: tokenHash.slice(0, 12), requestId, detail: { provider } }, q, nowMs);
    });
  }

  public async session(tokenHash: string): Promise<AdminSessionRecord | null> {
    const r = (await this.db.query<{ user_id: string; provider: AdminProvider; created_at: Date; last_seen_at: Date; revoked_at: Date | null; user_agent: string | null }>(
      "SELECT user_id, provider, created_at, last_seen_at, revoked_at, user_agent FROM vie_app.admin_sessions WHERE token_hash = $1", [tokenHash])).rows[0];
    return r === undefined ? null : { tokenHash, userId: r.user_id, provider: r.provider, createdAtMs: r.created_at.getTime(), lastSeenAtMs: r.last_seen_at.getTime(), revokedAtMs: ms(r.revoked_at), userAgent: r.user_agent };
  }

  /** Slide the idle window, at most once every 30 seconds per session. */
  public async touchSession(tokenHash: string, nowMs: number): Promise<void> {
    await this.db.query("UPDATE vie_app.admin_sessions SET last_seen_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL AND last_seen_at < $2::timestamptz - interval '30 seconds'", [tokenHash, d(nowMs)]);
  }

  public async revokeSession(tokenHash: string, reason: string, nowMs: number): Promise<boolean> {
    return ((await this.db.query("UPDATE vie_app.admin_sessions SET revoked_at = $2, revoke_reason = $3 WHERE token_hash = $1 AND revoked_at IS NULL", [tokenHash, d(nowMs), reason])).rowCount ?? 0) > 0;
  }

  /** Revoke every admin session of a user except `keep` (sign out elsewhere; role or status changes). */
  public async revokeUserSessions(userId: string, reason: string, nowMs: number, keep: string | null = null, q: Queryable = this.db): Promise<number> {
    return (await q.query("UPDATE vie_app.admin_sessions SET revoked_at = $2, revoke_reason = $3 WHERE user_id = $1 AND revoked_at IS NULL AND ($4::text IS NULL OR token_hash <> $4)",
      [userId, d(nowMs), reason, keep])).rowCount ?? 0;
  }

  public async activeSessions(userId: string, sinceMs: number): Promise<readonly AdminSessionRecord[]> {
    return (await this.db.query<{ token_hash: string; provider: AdminProvider; created_at: Date; last_seen_at: Date; user_agent: string | null }>(
      "SELECT token_hash, provider, created_at, last_seen_at, user_agent FROM vie_app.admin_sessions WHERE user_id = $1 AND revoked_at IS NULL AND last_seen_at > $2 ORDER BY created_at DESC LIMIT 20",
      [userId, d(sinceMs)])).rows.map(r => ({ tokenHash: r.token_hash, userId, provider: r.provider, createdAtMs: r.created_at.getTime(), lastSeenAtMs: r.last_seen_at.getTime(), revokedAtMs: null, userAgent: r.user_agent }));
  }

  // -------------------------------------------------------------------------
  // Roles (owner only, from the admin website)
  // -------------------------------------------------------------------------
  /**
   * Grant or remove support/admin. The actor must be an active owner at the time of the change (checked in the
   * same transaction). The owner role itself is never changed here. Removing a role ends the target's admin sessions.
   */
  public async ownerSetRole(o: { readonly ownerUserId: string; readonly userId: string; readonly role: "support" | "admin"; readonly on: boolean; readonly reason: string; readonly requestId: string; readonly nowMs: number }):
    Promise<{ readonly ok: true; readonly changed: boolean } | { readonly ok: false; readonly reason: "owner_not_authorized" | "unknown_user" | "user_not_active" }> {
    return this.product.tx(async q => {
      const owner = (await q.query<{ ok: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM vie_app.users u JOIN vie_app.user_roles r ON r.user_id = u.user_id AND r.role = 'owner' WHERE u.user_id = $1 AND u.status = 'active') AS ok", [o.ownerUserId])).rows[0]?.ok === true;
      if (!owner) return { ok: false as const, reason: "owner_not_authorized" as const };
      const target = (await q.query<{ status: string }>("SELECT status FROM vie_app.users WHERE user_id = $1 FOR UPDATE", [o.userId])).rows[0];
      if (target === undefined) return { ok: false as const, reason: "unknown_user" as const };
      if (o.on && target.status !== "active") return { ok: false as const, reason: "user_not_active" as const };
      const r = o.on
        ? await q.query("INSERT INTO vie_app.user_roles (user_id, role, granted_at, granted_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [o.userId, o.role, d(o.nowMs), "owner:" + o.ownerUserId])
        : await q.query("DELETE FROM vie_app.user_roles WHERE user_id = $1 AND role = $2", [o.userId, o.role]);
      const changed = (r.rowCount ?? 0) > 0;
      if (changed && !o.on) await this.revokeUserSessions(o.userId, "role_removed", o.nowMs, null, q);
      await this.audit({ actorKind: "admin", actorId: o.ownerUserId, action: o.on ? "role.granted" : "role.removed", entity: "user", entityId: o.userId, requestId: o.requestId, detail: { role: o.role, reason: o.reason, changed } }, q, o.nowMs);
      return { ok: true as const, changed };
    });
  }

  // -------------------------------------------------------------------------
  // Flags (from the admin website; release locks are enforced by the caller)
  // -------------------------------------------------------------------------
  public async setFlag(flagId: string, enabled: boolean, reason: string, actorUserId: string, requestId: string, nowMs: number): Promise<void> {
    await this.product.tx(async q => {
      await q.query(`INSERT INTO vie_app.feature_flags (flag_id, enabled, reason, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5)
                     ON CONFLICT (flag_id) DO UPDATE SET enabled = EXCLUDED.enabled, reason = EXCLUDED.reason, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [flagId, enabled, reason, "admin:" + actorUserId, d(nowMs)]);
      await this.audit({ actorKind: "admin", actorId: actorUserId, action: "flag.set", entity: "feature_flag", entityId: flagId, requestId, detail: { enabled, reason } }, q, nowMs);
    });
  }

  public async flagRows(): Promise<ReadonlyMap<string, { readonly enabled: boolean; readonly reason: string; readonly updatedBy: string; readonly updatedAtMs: number }>> {
    const rows = (await this.db.query<{ flag_id: string; enabled: boolean; reason: string; updated_by: string; updated_at: Date }>("SELECT flag_id, enabled, reason, updated_by, updated_at FROM vie_app.feature_flags")).rows;
    return new Map(rows.map(r => [r.flag_id, { enabled: r.enabled, reason: r.reason, updatedBy: r.updated_by, updatedAtMs: r.updated_at.getTime() }]));
  }

  // -------------------------------------------------------------------------
  // Coupons
  // -------------------------------------------------------------------------
  public async createCoupon(c: { readonly code: string; readonly promotion: string; readonly proDays: number; readonly maxRedemptions: number | null; readonly validFromMs: number; readonly validUntilMs: number | null; readonly note: string | null; readonly actorUserId: string; readonly requestId: string; readonly nowMs: number }):
    Promise<{ readonly ok: true; readonly couponId: string } | { readonly ok: false; readonly reason: "code_exists" }> {
    const couponId = "cpn_" + randomBytes(12).toString("hex");
    return this.product.tx(async q => {
      const r = await q.query(
        `INSERT INTO vie_app.coupons (coupon_id, code, promotion, pro_days, max_redemptions, valid_from, valid_until, note, created_by, created_at)
         VALUES ($1, $2, $10, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (code) DO NOTHING`,
        [couponId, c.code, c.proDays, c.maxRedemptions, d(c.validFromMs), c.validUntilMs === null ? null : d(c.validUntilMs), c.note, "admin:" + c.actorUserId, d(c.nowMs), c.promotion]);
      if ((r.rowCount ?? 0) === 0) return { ok: false as const, reason: "code_exists" as const };
      await this.audit({ actorKind: "admin", actorId: c.actorUserId, action: "coupon.created", entity: "coupon", entityId: couponId, requestId: c.requestId,
        detail: { promotion: c.promotion, proDays: c.proDays, maxRedemptions: c.maxRedemptions, validFrom: new Date(c.validFromMs).toISOString(), validUntil: c.validUntilMs === null ? null : new Date(c.validUntilMs).toISOString() } }, q, c.nowMs);
      return { ok: true as const, couponId };
    });
  }

  public async coupons(limit: number, beforeCreatedId: string | null): Promise<readonly CouponRecord[]> {
    return (await this.db.query<CouponRow>(
      `SELECT ${COUPON_COLUMNS} FROM vie_app.coupons WHERE ($1::text IS NULL OR (created_at, coupon_id) < (SELECT created_at, coupon_id FROM vie_app.coupons WHERE coupon_id = $1))
        ORDER BY created_at DESC, coupon_id DESC LIMIT $2`, [beforeCreatedId, limit])).rows.map(couponOf);
  }

  public async coupon(couponId: string): Promise<CouponRecord | null> {
    const r = (await this.db.query<CouponRow>(`SELECT ${COUPON_COLUMNS} FROM vie_app.coupons WHERE coupon_id = $1`, [couponId])).rows[0];
    return r === undefined ? null : couponOf(r);
  }

  public async redemptions(couponId: string, limit: number): Promise<readonly { readonly userId: string; readonly grantId: string; readonly redeemedAtMs: number; readonly endsAtMs: number | null; readonly revokedAtMs: number | null }[]> {
    return (await this.db.query<{ user_id: string; grant_id: string; redeemed_at: Date; ends_at: Date | null; revoked_at: Date | null }>(
      `SELECT r.user_id, r.grant_id, r.redeemed_at, g.ends_at, g.revoked_at FROM vie_app.coupon_redemptions r JOIN vie_app.entitlement_grants g ON g.grant_id = r.grant_id
        WHERE r.coupon_id = $1 ORDER BY r.redeemed_at DESC LIMIT $2`, [couponId, limit])).rows
      .map(r => ({ userId: r.user_id, grantId: r.grant_id, redeemedAtMs: r.redeemed_at.getTime(), endsAtMs: ms(r.ends_at), revokedAtMs: ms(r.revoked_at) }));
  }

  public async hasRedeemed(couponId: string, userId: string): Promise<boolean> {
    return (await this.db.query("SELECT 1 FROM vie_app.coupon_redemptions WHERE coupon_id = $1 AND user_id = $2", [couponId, userId])).rows.length > 0;
  }

  /**
   * Edit a coupon's terms. Changes apply to future redemptions only (access already granted keeps its end date).
   * The limit cannot go below the redemptions already made, and the end must follow the start. Every changed field
   * is audited with its old and new value.
   */
  public async updateCoupon(couponId: string, t: CouponTerms, reason: string, actorUserId: string, requestId: string, nowMs: number):
    Promise<{ readonly ok: true; readonly changed: readonly string[] } | { readonly ok: false; readonly reason: "not_found" | "below_redeemed" | "invalid_window" }> {
    return this.product.tx(async q => {
      const row = (await q.query<CouponRow>(`SELECT ${COUPON_COLUMNS} FROM vie_app.coupons WHERE coupon_id = $1 FOR UPDATE`, [couponId])).rows[0];
      if (row === undefined) return { ok: false as const, reason: "not_found" as const };
      const c = couponOf(row);
      if (t.maxRedemptions !== null && t.maxRedemptions < c.redeemedCount) return { ok: false as const, reason: "below_redeemed" as const };
      if (t.validUntilMs !== null && t.validUntilMs <= t.validFromMs) return { ok: false as const, reason: "invalid_window" as const };
      const iso = (v: number | null): string | null => (v === null ? null : new Date(v).toISOString());
      const before: Record<string, unknown> = { promotion: c.promotion, proDays: c.proDays, maxRedemptions: c.maxRedemptions, validFrom: iso(c.validFromMs), validUntil: iso(c.validUntilMs), note: c.note };
      const after: Record<string, unknown> = { promotion: t.promotion, proDays: t.proDays, maxRedemptions: t.maxRedemptions, validFrom: iso(t.validFromMs), validUntil: iso(t.validUntilMs), note: t.note };
      const changed = Object.keys(after).filter(k => before[k] !== after[k]);
      if (changed.length === 0) return { ok: true as const, changed };
      await q.query(`UPDATE vie_app.coupons SET promotion = $2, pro_days = $3, max_redemptions = $4, valid_from = $5, valid_until = $6, note = $7, updated_by = $8, updated_at = $9 WHERE coupon_id = $1`,
        [couponId, t.promotion, t.proDays, t.maxRedemptions, d(t.validFromMs), t.validUntilMs === null ? null : d(t.validUntilMs), t.note, "admin:" + actorUserId, d(nowMs)]);
      await this.audit({ actorKind: "admin", actorId: actorUserId, action: "coupon.updated", entity: "coupon", entityId: couponId, requestId,
        detail: { reason, changes: Object.fromEntries(changed.map(k => [k, { from: before[k], to: after[k] }])) } }, q, nowMs);
      return { ok: true as const, changed };
    });
  }

  /** Pause (no redemptions) or resume a coupon. Access already granted is kept either way. */
  public async setCouponPaused(couponId: string, paused: boolean, reason: string, actorUserId: string, requestId: string, nowMs: number): Promise<boolean> {
    return this.product.tx(async q => {
      const r = paused
        ? await q.query("UPDATE vie_app.coupons SET disabled_at = $2, disabled_by = $3, disable_reason = $4 WHERE coupon_id = $1 AND disabled_at IS NULL", [couponId, d(nowMs), "admin:" + actorUserId, reason])
        : await q.query("UPDATE vie_app.coupons SET disabled_at = NULL, disabled_by = NULL, disable_reason = NULL WHERE coupon_id = $1 AND disabled_at IS NOT NULL", [couponId]);
      const changed = (r.rowCount ?? 0) > 0;
      if (changed) await this.audit({ actorKind: "admin", actorId: actorUserId, action: paused ? "coupon.paused" : "coupon.resumed", entity: "coupon", entityId: couponId, requestId, detail: { reason } }, q, nowMs);
      return changed;
    });
  }

  /**
   * Redeem a code for a user: one transaction holds the coupon row lock, so the limit holds under concurrency, and
   * the (coupon, user) key makes a second redemption by the same user impossible. The grant is a promotional Pro
   * grant from now for pro_days days. Refusals are audited without the code.
   */
  public async redeemCoupon(code: string, userId: string, nowMs: number): Promise<RedeemOutcome & { readonly couponId: string | null }> {
    return this.product.tx(async q => {
      // Guessing is bounded per user: at most REDEEM_FAILURES_PER_HOUR unknown codes in any hour (bot and Mini App).
      // Refusals of a real code (paused, used up, already redeemed …) reveal nothing new and do not count.
      await q.query("SELECT pg_advisory_xact_lock(hashtextextended('vie_app.redeem:' || $1, 0))", [userId]);
      const failures = Number((await q.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM vie_app.audit_log WHERE action = 'coupon.redeem_refused' AND actor_id = $1 AND detail->>'reason' = 'unknown_code' AND at > $2::timestamptz - interval '1 hour'", [userId, d(nowMs)])).rows[0]!.n);
      if (failures >= REDEEM_FAILURES_PER_HOUR) return { ok: false, reason: "too_many_attempts", couponId: null };
      const row = (await q.query<CouponRow>(`SELECT ${COUPON_COLUMNS} FROM vie_app.coupons WHERE code = $1 FOR UPDATE`, [code])).rows[0];
      const refuse = async (reason: Extract<RedeemOutcome, { ok: false }>["reason"], couponId: string | null): Promise<RedeemOutcome & { readonly couponId: string | null }> => {
        await this.audit({ actorKind: "user", actorId: userId, action: "coupon.redeem_refused", entity: "coupon", entityId: couponId, requestId: null, detail: { reason } }, q, nowMs);
        return { ok: false, reason, couponId };
      };
      if (row === undefined) return refuse("unknown_code", null);
      const c = couponOf(row);
      const status = (await q.query<{ status: string }>("SELECT status FROM vie_app.users WHERE user_id = $1", [userId])).rows[0]?.status;
      if (status !== "active") return refuse("user_not_active", c.couponId);
      if (c.disabledAtMs !== null) return refuse("coupon_disabled", c.couponId); // paused
      if (nowMs < c.validFromMs) return refuse("coupon_not_started", c.couponId);
      if (c.validUntilMs !== null && nowMs >= c.validUntilMs) return refuse("coupon_expired", c.couponId);
      const already = (await q.query("SELECT 1 FROM vie_app.coupon_redemptions WHERE coupon_id = $1 AND user_id = $2", [c.couponId, userId])).rowCount ?? 0;
      if (already > 0) return refuse("already_redeemed", c.couponId);
      if (c.maxRedemptions !== null && c.redeemedCount >= c.maxRedemptions) return refuse("coupon_exhausted", c.couponId);
      const endsAtMs = nowMs + c.proDays * 86_400_000;
      const grantId = await this.product.insertGrant(userId, { kind: "promotional_grant", startsAtMs: nowMs, endsAtMs, reason: "coupon " + c.code, grantedBy: "coupon:" + c.couponId, orderId: null }, q, nowMs);
      await q.query("INSERT INTO vie_app.coupon_redemptions (coupon_id, user_id, grant_id, redeemed_at) VALUES ($1, $2, $3, $4)", [c.couponId, userId, grantId, d(nowMs)]);
      await q.query("UPDATE vie_app.coupons SET redeemed_count = redeemed_count + 1 WHERE coupon_id = $1", [c.couponId]);
      await this.audit({ actorKind: "user", actorId: userId, action: "coupon.redeemed", entity: "coupon", entityId: c.couponId, requestId: null, detail: { grantId, proDays: c.proDays } }, q, nowMs);
      return { ok: true, grantId, endsAtMs, proDays: c.proDays, couponId: c.couponId };
    });
  }

  // -------------------------------------------------------------------------
  // Overview
  // -------------------------------------------------------------------------
  public async overview(nowMs: number): Promise<{ readonly users: number; readonly activeUsers: number; readonly suspendedUsers: number; readonly newUsers7d: number; readonly consented: number; readonly proUsers: number; readonly activeCoupons: number; readonly redemptions7d: number; readonly pendingUpdates: number; readonly staff: number }> {
    const r = (await this.db.query<Record<string, string>>(
      `SELECT (SELECT count(*) FROM vie_app.users)::text AS users,
              (SELECT count(*) FROM vie_app.users WHERE status = 'active')::text AS active,
              (SELECT count(*) FROM vie_app.users WHERE status = 'suspended')::text AS suspended,
              (SELECT count(*) FROM vie_app.users WHERE created_at > $1::timestamptz - interval '7 days')::text AS new7,
              (SELECT count(*) FROM vie_app.users WHERE consent_version IS NOT NULL)::text AS consented,
              (SELECT count(DISTINCT user_id) FROM vie_app.entitlement_grants WHERE revoked_at IS NULL AND starts_at <= $1 AND (ends_at IS NULL OR ends_at > $1))::text AS pro,
              (SELECT count(*) FROM vie_app.coupons WHERE disabled_at IS NULL AND (valid_until IS NULL OR valid_until > $1) AND (max_redemptions IS NULL OR redeemed_count < max_redemptions))::text AS coupons,
              (SELECT count(*) FROM vie_app.coupon_redemptions WHERE redeemed_at > $1::timestamptz - interval '7 days')::text AS red7,
              (SELECT count(*) FROM vie_app.telegram_updates WHERE state = 'pending')::text AS pending,
              (SELECT count(DISTINCT user_id) FROM vie_app.user_roles)::text AS staff`, [d(nowMs)])).rows[0]!;
    return { users: Number(r["users"]), activeUsers: Number(r["active"]), suspendedUsers: Number(r["suspended"]), newUsers7d: Number(r["new7"]), consented: Number(r["consented"]),
      proUsers: Number(r["pro"]), activeCoupons: Number(r["coupons"]), redemptions7d: Number(r["red7"]), pendingUpdates: Number(r["pending"]), staff: Number(r["staff"]) };
  }

  // -------------------------------------------------------------------------
  // Market scanner (migration 016). The web service reads vie_app views and calls the SECURITY DEFINER controls;
  // it never reaches schema vie or the rights register.
  // -------------------------------------------------------------------------
  public async scanner(): Promise<ScannerStatus | null> {
    try {
      const settings = (await this.db.query<Record<string, unknown>>("SELECT * FROM vie_app.v_scan_settings")).rows[0];
      if (settings === undefined) return null;
      const venues = (await this.db.query<Record<string, unknown>>(
        `SELECT v.*, r.collection_owner_risk_accepted, r.display_owner_risk_accepted,
                  r.ticker_collection_rights, r.ticker_owner_risk_accepted
           FROM vie_app.v_scan_venues v
           LEFT JOIN vie_app.v_scan_venue_risk r USING (venue, product_type)
          ORDER BY v.venue, v.product_type`)).rows;
      const rules = (await this.db.query<Record<string, unknown>>(
        "SELECT * FROM vie_app.v_scan_surge_rules ORDER BY window_minutes, rule_id")).rows;
      const engine = (await this.db.query<Record<string, unknown>>("SELECT * FROM vie_app.v_engine_status")).rows[0] ?? null;
      const surges = (await this.db.query<Record<string, unknown>>(
        `SELECT venue, product_type, symbol, window_end, window_turnover, baseline_turnover, multiple, severity,
                price_change_pct, detected_at, rule_id, window_minutes, baseline_mode, baseline_lookback_minutes,
                baseline_lookback_days, baseline_samples
           FROM vie_app.v_volume_surges ORDER BY detected_at DESC LIMIT 20`)).rows;
      const log = (await this.db.query<Record<string, unknown>>(
        `SELECT at, venue, product_type, level, event, detail FROM vie_app.v_scan_log WHERE level <> 'info' OR event IN ('settings_changed', 'venue_enabled', 'venue_disabled', 'forward_start_set')
          ORDER BY at DESC LIMIT 20`)).rows;
      const alerts = (await this.db.query<Record<string, string>>(
        `SELECT count(*) FILTER (WHERE fanned_out_at IS NULL)::text AS pending,
                count(*) FILTER (WHERE fanned_out_at > now() - interval '24 hours')::text AS sent24,
                coalesce(sum(recipients) FILTER (WHERE fanned_out_at > now() - interval '24 hours'), 0)::text AS recipients24,
                count(*) FILTER (WHERE fanned_out_at > now() - interval '24 hours' AND audience = 'public')::text AS public24
           FROM vie_app.market_alerts`)).rows[0]!;
      return { settings, venues, rules, engine, surges, log, alertTotals: await this.alertTotals(),
        alerts: { pending: Number(alerts["pending"]), fannedOut24h: Number(alerts["sent24"]), recipients24h: Number(alerts["recipients24"]), public24h: Number(alerts["public24"]) } };
    } catch (e) {
      if ((e as { code?: string }).code === "42P01") return null; // migration 016 not applied yet
      throw e;
    }
  }

  /** Permanent counts (migration 052): deleted and stored alert records together, so a purge never changes them. */
  public async alertTotals(): Promise<ScannerStatus["alertTotals"]> {
    const retention = await this.product.alertRetention();
    if (retention === null) return null;
    const m = (await this.db.query<Record<string, string>>(
      `SELECT coalesce(sum(alerts), 0)::text AS alerts, coalesce(sum(reached), 0)::text AS reached, coalesce(sum(expired), 0)::text AS expired,
              count(DISTINCT symbol)::text AS symbols FROM vie_app.v_alert_market_counts`)).rows[0]!;
    const u = (await this.db.query<Record<string, string>>(
      `SELECT coalesce(sum(delivered), 0)::text AS delivered, coalesce(sum(skipped + failed + expired), 0)::text AS undelivered FROM vie_app.v_alert_user_counts`)).rows[0]!;
    const top = (await this.db.query<{ symbol: string; alerts: string }>(
      "SELECT symbol, sum(alerts)::text AS alerts FROM vie_app.v_alert_market_counts GROUP BY symbol ORDER BY sum(alerts) DESC, symbol LIMIT 10")).rows;
    return { alerts: Number(m["alerts"]), reached: Number(m["reached"]), expired: Number(m["expired"]), symbols: Number(m["symbols"]),
      delivered: Number(u["delivered"]), undelivered: Number(u["undelivered"]), retention, topSymbols: top.map(t => ({ symbol: t.symbol, alerts: Number(t.alerts) })) };
  }

  public async setScanVenue(venue: string, productType: string, enabled: boolean, reason: string, actorUserId: string, requestId: string, nowMs: number): Promise<void> {
    await this.product.tx(async q => {
      await q.query("SELECT vie_app.scan_set_venue_enabled($1, $2, $3, $4)", [venue, productType, enabled, "admin:" + actorUserId]);
      await this.audit({ actorKind: "admin", actorId: actorUserId, action: "scanner.venue.set", entity: "scan_venue", entityId: venue + "/" + productType, requestId, detail: { enabled, reason } }, q, nowMs);
    });
  }

  public async updateScanSettings(changes: Readonly<Record<string, number | boolean>>, reason: string, actorUserId: string, requestId: string, nowMs: number): Promise<void> {
    await this.product.tx(async q => {
      await q.query("SELECT vie_app.scan_update_settings($1::jsonb, $2)", [JSON.stringify(changes), "admin:" + actorUserId]);
      await this.audit({ actorKind: "admin", actorId: actorUserId, action: "scanner.settings.update", entity: "scan_settings", entityId: null, requestId, detail: { changes, reason } }, q, nowMs);
    });
  }

  public async createScanSurgeRule(input: { ruleId: string; label: string; windowMinutes: number; baselineDays: number; alertMultiple: number; highMultiple: number; cooldownMinutes: number; minBaselineTurnover: number }, reason: string, actorUserId: string, requestId: string, nowMs: number): Promise<void> {
    await this.product.tx(async q => {
      await q.query("SELECT vie_app.scan_create_surge_rule($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
        input.ruleId, input.label, input.windowMinutes, input.baselineDays, input.alertMultiple,
        input.highMultiple, input.cooldownMinutes, input.minBaselineTurnover, "admin:" + actorUserId
      ]);
      await this.audit({ actorKind: "admin", actorId: actorUserId, action: "scanner.surge_rule.create", entity: "scan_surge_rule", entityId: input.ruleId,
        requestId, detail: { ...input, reason } }, q, nowMs);
    });
  }

  public async updateScanSurgeRule(ruleId: string, changes: Readonly<Record<string, number | boolean>>, reason: string, actorUserId: string, requestId: string, nowMs: number): Promise<void> {
    await this.product.tx(async q => {
      await q.query("SELECT vie_app.scan_update_surge_rule($1,$2::jsonb,$3)", [ruleId, JSON.stringify(changes), "admin:" + actorUserId]);
      await this.audit({ actorKind: "admin", actorId: actorUserId, action: "scanner.surge_rule.update", entity: "scan_surge_rule", entityId: ruleId,
        requestId, detail: { changes, reason } }, q, nowMs);
    });
  }

  /** Fixes the forward-shadow start at the next 00:00 UTC (database clock), once. */
  public async startForward(reason: string, actorUserId: string, requestId: string, nowMs: number): Promise<{ readonly started: boolean; readonly reason: string | null; readonly forwardStartAt: string | null }> {
    return this.product.tx(async q => {
      const r = (await q.query<{ r: { started: boolean; reason: string | null; forward_start_at: string | null } }>("SELECT vie_app.scan_start_forward($1) AS r", ["admin:" + actorUserId])).rows[0]!.r;
      if (r.started) await this.audit({ actorKind: "admin", actorId: actorUserId, action: "scanner.forward.start", entity: "scan_settings", entityId: null, requestId, detail: { forwardStartAt: r.forward_start_at, reason } }, q, nowMs);
      return { started: r.started, reason: r.reason, forwardStartAt: r.forward_start_at };
    });
  }
}
