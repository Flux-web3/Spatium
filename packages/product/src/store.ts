import { randomBytes } from "node:crypto";
import type { Database, Queryable } from "@vie-mavi/persistence";
import type { Grant, Role, SubscriptionFacts, SessionTimes } from "./access.js";
import type { CommercialHistory, Entitlement, OfferRouteId, TrialState } from "./commercial.js";
import { storableUpdate } from "./bot.js";
import type { OrderState, PaymentOrder } from "./payments.js";
import { DEFAULT_PREFERENCES, withPreferenceDefaults, type Preferences, type WatchlistUpsert } from "./validation.js";
import type { TelegramUser } from "./init-data.js";
import { volumeSurgeGroupKey, type MarketAlert } from "./notifications.js";

/**
 * PostgreSQL persistence for schema vie_app (migration 013). Every query is
 * parameterised; every user-scoped read or write filters by user_id, so one
 * user can never address another user's rows (AC-API-03).
 */
/**
 * How long an alert message may wait in the outbox (retries, quiet hours, a sleeping service) and still be sent. An
 * alert older than this is no longer news. Notices about access or payments and bot replies have no such limit.
 */
export const ALERT_SEND_WITHIN_MS = 24 * 3_600_000;

/**
 * The scanner may queue an old surge again when it reassesses its liquidity. One detected longer ago than this is
 * closed instead of announced: the records that show it was announced before may already be deleted. It must not
 * exceed the shortest retention period that vie_app.alert_lifecycle accepts (2 hours).
 */
export const EVENT_ANNOUNCE_WITHIN_MS = 2 * 3_600_000;

/** Which outbox rows are alerts: the same rule as vie_app.is_alert_message (migration 052), in SQL that needs no migration. */
export const ALERT_MESSAGE_SQL = `(event = 'market.volume_surge' OR event LIKE 'signal.%' OR event = 'report.published'
  OR (event = 'bot.reply' AND (dedupe_key LIKE 'volume-cap|%' OR dedupe_key LIKE 'volume-digest|%')))`;

export const newId = (prefix: "usr" | "gr" | "wl" | "sub"): string => prefix + "_" + randomBytes(12).toString("hex");
const d = (ms: number): Date => new Date(ms);
const ms = (v: Date | null): number | null => (v === null ? null : v.getTime());

export interface UserRecord {
  readonly userId: string;
  readonly status: "active" | "suspended";
  readonly displayName: string;
  readonly languageCode: string | null;
  readonly consentVersion: string | null;
  readonly createdAtMs: number;
  readonly roles: readonly Role[];
  readonly grants: readonly (Grant & { readonly reason: string; readonly grantedBy: string })[];
  readonly subscriptions: readonly SubscriptionFacts[];
  readonly telegram: { readonly telegramUserId: string; readonly chatId: string | null; readonly botBlocked: boolean; readonly username: string | null } | null;
}

export interface SessionRecord extends SessionTimes { readonly userId: string; readonly tokenHash: string }

export interface AlertRetention {
  readonly hours: number; readonly purgeEnabled: boolean; readonly updatedAt: string; readonly updatedBy: string;
  readonly lastPurgeAt: string | null; readonly lastPurge: Record<string, unknown> | null;
}

export interface AuditEntry {
  readonly actorKind: "user" | "admin" | "system" | "telegram" | "operator_cli";
  readonly actorId: string | null;
  readonly action: string;
  readonly entity: string;
  readonly entityId: string | null;
  readonly requestId: string | null;
  readonly detail?: Record<string, unknown>;
}

export interface OutboxRow { readonly messageId: string; readonly userId: string | null; readonly chatId: string; readonly event: string; readonly feature: string | null; readonly priority: string; readonly body: Record<string, unknown>; readonly attempts: number }

export class PostgresProductStore {
  public constructor(public readonly db: Database) {}

  public tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.db.withTransaction(client => fn(client));
  }

  // -------------------------------------------------------------------------
  // Identity and sessions
  // -------------------------------------------------------------------------
  /** Find or create the user for a Telegram id. Serialised per Telegram id, so concurrent first sign-ins create one user (AC-AUTH-04). */
  public async ensureUser(tg: TelegramUser, o: { readonly registrationOpen: boolean; readonly nowMs: number }): Promise<{ readonly userId: string; readonly created: boolean } | { readonly refused: "registration_closed" }> {
    return this.tx(async q => {
      await q.query("SELECT pg_advisory_xact_lock(hashtextextended('vie_app.tg:' || $1, 0))", [tg.telegramUserId]);
      const existing = (await q.query<{ user_id: string }>("SELECT user_id FROM vie_app.telegram_identities WHERE telegram_user_id = $1", [tg.telegramUserId])).rows[0];
      if (existing !== undefined) {
        // An erased account keeps no display data: it is not refreshed from Telegram while erased.
        const erased = (await q.query<{ erased: boolean }>("SELECT erased_at IS NOT NULL AS erased FROM vie_app.users WHERE user_id = $1", [existing.user_id])).rows[0]?.erased === true;
        if (!erased) {
          await q.query("UPDATE vie_app.telegram_identities SET username = $2, updated_at = $3 WHERE telegram_user_id = $1", [tg.telegramUserId, tg.username, d(o.nowMs)]);
          await q.query("UPDATE vie_app.users SET display_name = $2, language_code = $3, updated_at = $4 WHERE user_id = $1", [existing.user_id, tg.firstName.slice(0, 256), tg.languageCode, d(o.nowMs)]);
        }
        return { userId: existing.user_id, created: false };
      }
      if (!o.registrationOpen) return { refused: "registration_closed" as const };
      const userId = newId("usr");
      await q.query("INSERT INTO vie_app.users (user_id, display_name, language_code, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)", [userId, tg.firstName.slice(0, 256), tg.languageCode, d(o.nowMs)]);
      await q.query("INSERT INTO vie_app.telegram_identities (telegram_user_id, user_id, username, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)", [tg.telegramUserId, userId, tg.username, d(o.nowMs)]);
      await q.query("INSERT INTO vie_app.commercial_state (user_id, updated_at) VALUES ($1, $2)", [userId, d(o.nowMs)]);
      await this.audit({ actorKind: "telegram", actorId: userId, action: "user.created", entity: "user", entityId: userId, requestId: null }, q, o.nowMs);
      return { userId, created: true };
    });
  }

  public async userIdByTelegram(telegramUserId: string): Promise<string | null> {
    return (await this.db.query<{ user_id: string }>("SELECT user_id FROM vie_app.telegram_identities WHERE telegram_user_id = $1", [telegramUserId])).rows[0]?.user_id ?? null;
  }

  public async setChat(telegramUserId: string, chatId: string, nowMs: number): Promise<void> {
    await this.db.query("UPDATE vie_app.telegram_identities SET chat_id = $2, bot_blocked = false, updated_at = $3 WHERE telegram_user_id = $1", [telegramUserId, chatId, d(nowMs)]);
  }

  public async setBotBlocked(telegramUserId: string, blocked: boolean, nowMs: number): Promise<void> {
    await this.db.query("UPDATE vie_app.telegram_identities SET bot_blocked = $2, updated_at = $3 WHERE telegram_user_id = $1", [telegramUserId, blocked, d(nowMs)]);
  }

  public async setBotBlockedByChat(chatId: string, nowMs: number): Promise<void> {
    await this.db.query("UPDATE vie_app.telegram_identities SET bot_blocked = true, updated_at = $2 WHERE chat_id = $1", [chatId, d(nowMs)]);
  }

  public async setConsent(userId: string, version: string, nowMs: number): Promise<boolean> {
    return this.tx(async q => {
      const r = await q.query("UPDATE vie_app.users SET consent_version = $2, consented_at = $3, updated_at = $3 WHERE user_id = $1 AND consent_version IS DISTINCT FROM $2", [userId, version, d(nowMs)]);
      if ((r.rowCount ?? 0) > 0) await this.audit({ actorKind: "user", actorId: userId, action: "consent.accepted", entity: "user", entityId: userId, requestId: null, detail: { version } }, q, nowMs);
      return (r.rowCount ?? 0) > 0;
    });
  }

  public async loadUser(userId: string, q: Queryable = this.db): Promise<UserRecord | null> {
    const u = (await q.query<{ user_id: string; status: "active" | "suspended"; display_name: string; language_code: string | null; consent_version: string | null; created_at: Date; telegram_user_id: string | null; chat_id: string | null; bot_blocked: boolean | null; username: string | null }>(
      `SELECT u.user_id, u.status, u.display_name, u.language_code, u.consent_version, u.created_at, t.telegram_user_id::text, t.chat_id::text, t.bot_blocked, t.username
         FROM vie_app.users u LEFT JOIN vie_app.telegram_identities t ON t.user_id = u.user_id WHERE u.user_id = $1`, [userId])).rows[0];
    if (u === undefined) return null;
    const roles = (await q.query<{ role: Role }>("SELECT role FROM vie_app.user_roles WHERE user_id = $1 ORDER BY role", [userId])).rows.map(r => r.role);
    const grants = (await q.query<{ grant_id: string; kind: Grant["kind"]; tier: "pro"; starts_at: Date; ends_at: Date | null; revoked_at: Date | null; reason: string; granted_by: string }>(
      "SELECT grant_id, kind, tier, starts_at, ends_at, revoked_at, reason, granted_by FROM vie_app.entitlement_grants WHERE user_id = $1 ORDER BY starts_at, grant_id", [userId])).rows
      .map(g => ({ grantId: g.grant_id, kind: g.kind, tier: g.tier, startsAtMs: g.starts_at.getTime(), endsAtMs: ms(g.ends_at), revokedAtMs: ms(g.revoked_at), reason: g.reason, grantedBy: g.granted_by }));
    const subscriptions = (await q.query<{ state: SubscriptionFacts["state"]; period_start: Date | null; period_end: Date | null }>(
      "SELECT state, period_start, period_end FROM vie_app.subscriptions WHERE user_id = $1", [userId])).rows
      .map(s => ({ state: s.state, periodStartMs: ms(s.period_start), periodEndMs: ms(s.period_end) }));
    return { userId: u.user_id, status: u.status, displayName: u.display_name, languageCode: u.language_code, consentVersion: u.consent_version, createdAtMs: u.created_at.getTime(),
      roles: ["user", ...roles], grants, subscriptions,
      telegram: u.telegram_user_id === null ? null : { telegramUserId: u.telegram_user_id, chatId: u.chat_id, botBlocked: u.bot_blocked === true, username: u.username } };
  }

  public async createSession(userId: string, tokenHash: string, nowMs: number, authDateMs: number): Promise<void> {
    await this.db.query("INSERT INTO vie_app.sessions (token_hash, user_id, created_at, last_seen_at, auth_date) VALUES ($1, $2, $3, $3, $4)", [tokenHash, userId, d(nowMs), d(authDateMs)]);
  }

  public async session(tokenHash: string): Promise<SessionRecord | null> {
    const r = (await this.db.query<{ user_id: string; created_at: Date; last_seen_at: Date; auth_date: Date; revoked_at: Date | null }>(
      "SELECT user_id, created_at, last_seen_at, auth_date, revoked_at FROM vie_app.sessions WHERE token_hash = $1", [tokenHash])).rows[0];
    return r === undefined ? null : { tokenHash, userId: r.user_id, createdAtMs: r.created_at.getTime(), lastSeenAtMs: r.last_seen_at.getTime(), authDateMs: r.auth_date.getTime(), revokedAtMs: ms(r.revoked_at) };
  }

  /** Slide the idle window, at most once a minute per session. */
  public async touchSession(tokenHash: string, nowMs: number): Promise<void> {
    await this.db.query("UPDATE vie_app.sessions SET last_seen_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL AND last_seen_at < $2::timestamptz - interval '60 seconds'", [tokenHash, d(nowMs)]);
  }

  public async revokeSession(tokenHash: string, reason: string, nowMs: number): Promise<void> {
    await this.db.query("UPDATE vie_app.sessions SET revoked_at = $2, revoke_reason = $3 WHERE token_hash = $1 AND revoked_at IS NULL", [tokenHash, d(nowMs), reason]);
  }

  public async revokeUserSessions(userId: string, reason: string, nowMs: number, q: Queryable = this.db): Promise<number> {
    return (await q.query("UPDATE vie_app.sessions SET revoked_at = $2, revoke_reason = $3 WHERE user_id = $1 AND revoked_at IS NULL", [userId, d(nowMs), reason])).rowCount ?? 0;
  }

  // -------------------------------------------------------------------------
  // Flags, roles, status
  // -------------------------------------------------------------------------
  public async flagOverrides(): Promise<ReadonlyMap<string, boolean>> {
    const rows = (await this.db.query<{ flag_id: string; enabled: boolean }>("SELECT flag_id, enabled FROM vie_app.feature_flags")).rows;
    return new Map(rows.map(r => [r.flag_id, r.enabled]));
  }

  public async setFlag(flagId: string, enabled: boolean, reason: string, actor: string, nowMs: number): Promise<void> {
    await this.tx(async q => {
      await q.query(`INSERT INTO vie_app.feature_flags (flag_id, enabled, reason, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5)
                     ON CONFLICT (flag_id) DO UPDATE SET enabled = EXCLUDED.enabled, reason = EXCLUDED.reason, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`, [flagId, enabled, reason, actor, d(nowMs)]);
      await this.audit({ actorKind: "operator_cli", actorId: actor, action: "flag.set", entity: "feature_flag", entityId: flagId, requestId: null, detail: { enabled, reason } }, q, nowMs);
    });
  }

  /**
   * One-time owner bootstrap (operator CLI). Serialized by a transaction-scoped advisory lock, so
   * concurrent attempts cannot both succeed: the first assigns the owner role and writes the audit
   * record; every later attempt is refused with owner_exists. The user must already be registered
   * (/start) and active. Nothing in the bot or the API can reach this path.
   */
  public async bootstrapOwner(telegramUserId: string, operator: string, reason: string, nowMs: number):
    Promise<{ readonly ok: true; readonly userId: string } | { readonly ok: false; readonly reason: "unknown_telegram_id" | "user_not_active" | "owner_exists" }> {
    return this.tx(async q => {
      await q.query("SELECT pg_advisory_xact_lock(hashtext('vie_app.owner_bootstrap'))");
      const owners = (await q.query<{ n: string }>("SELECT count(*)::text AS n FROM vie_app.user_roles WHERE role = 'owner'")).rows[0]!.n;
      const userId = (await q.query<{ user_id: string }>("SELECT user_id FROM vie_app.telegram_identities WHERE telegram_user_id = $1", [telegramUserId])).rows[0]?.user_id ?? null;
      const refuse = async (why: "unknown_telegram_id" | "user_not_active" | "owner_exists"): Promise<{ readonly ok: false; readonly reason: typeof why }> => {
        await this.audit({ actorKind: "operator_cli", actorId: operator, action: "owner.bootstrap_refused", entity: "user", entityId: userId, requestId: null, detail: { reason: why } }, q, nowMs);
        return { ok: false, reason: why };
      };
      if (owners !== "0") return refuse("owner_exists");
      if (userId === null) return refuse("unknown_telegram_id");
      const status = (await q.query<{ status: string }>("SELECT status FROM vie_app.users WHERE user_id = $1 FOR UPDATE", [userId])).rows[0]?.status;
      if (status !== "active") return refuse("user_not_active");
      await q.query("INSERT INTO vie_app.user_roles (user_id, role, granted_at, granted_by) VALUES ($1, 'owner', $2, $3)", [userId, d(nowMs), "bootstrap:" + operator]);
      await this.audit({ actorKind: "operator_cli", actorId: operator, action: "owner.bootstrapped", entity: "user", entityId: userId, requestId: null, detail: { role: "owner", reason } }, q, nowMs);
      return { ok: true, userId };
    });
  }

  /**
   * Owner-controlled role administration (operator CLI, after bootstrap). The named authorizer must be an
   * active owner; the owner role itself is never granted or removed here. Granted and refused changes are audited.
   */
  public async administerRole(o: { readonly userId: string; readonly role: "support" | "admin"; readonly on: boolean; readonly ownerTelegramUserId: string; readonly operator: string; readonly reason: string; readonly nowMs: number }):
    Promise<{ readonly ok: true; readonly changed: boolean } | { readonly ok: false; readonly reason: "owner_not_authorized" | "unknown_user" }> {
    return this.tx(async q => {
      const owner = (await q.query<{ user_id: string }>(
        `SELECT u.user_id FROM vie_app.telegram_identities t JOIN vie_app.users u ON u.user_id = t.user_id
           JOIN vie_app.user_roles r ON r.user_id = u.user_id AND r.role = 'owner'
          WHERE t.telegram_user_id = $1 AND u.status = 'active'`, [o.ownerTelegramUserId])).rows[0]?.user_id ?? null;
      const target = (await q.query<{ user_id: string }>("SELECT user_id FROM vie_app.users WHERE user_id = $1 FOR UPDATE", [o.userId])).rows[0]?.user_id ?? null;
      const why = owner === null ? "owner_not_authorized" : target === null ? "unknown_user" : null;
      if (why !== null) {
        await this.audit({ actorKind: "operator_cli", actorId: o.operator, action: "role.change_refused", entity: "user", entityId: o.userId, requestId: null, detail: { role: o.role, on: o.on, reason: why } }, q, o.nowMs);
        return { ok: false, reason: why };
      }
      const r = o.on
        ? await q.query("INSERT INTO vie_app.user_roles (user_id, role, granted_at, granted_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [o.userId, o.role, d(o.nowMs), "owner:" + owner + " via " + o.operator])
        : await q.query("DELETE FROM vie_app.user_roles WHERE user_id = $1 AND role = $2", [o.userId, o.role]);
      await this.audit({ actorKind: "operator_cli", actorId: o.operator, action: o.on ? "role.granted" : "role.removed", entity: "user", entityId: o.userId, requestId: null,
        detail: { role: o.role, authorizedByOwner: owner, reason: o.reason, changed: (r.rowCount ?? 0) > 0 } }, q, o.nowMs);
      return { ok: true, changed: (r.rowCount ?? 0) > 0 };
    });
  }

  /** Operator lookup by Telegram user id (no message content, no session data). */
  public async lookupByTelegram(telegramUserId: string): Promise<Record<string, unknown> | null> {
    const r = (await this.db.query<{ user_id: string; status: string; display_name: string; username: string | null; consent_version: string | null; created_at: Date; bot_blocked: boolean; has_chat: boolean }>(
      `SELECT u.user_id, u.status, u.display_name, t.username, u.consent_version, u.created_at, t.bot_blocked, (t.chat_id IS NOT NULL) AS has_chat
         FROM vie_app.telegram_identities t JOIN vie_app.users u ON u.user_id = t.user_id WHERE t.telegram_user_id = $1`, [telegramUserId])).rows[0];
    if (r === undefined) return null;
    const roles = (await this.db.query<{ role: string }>("SELECT role FROM vie_app.user_roles WHERE user_id = $1 ORDER BY role", [r.user_id])).rows.map(x => x.role);
    // The ten most recent orders (no charge ids or invoice links), so an operator can refund a test charge.
    const orders = (await this.db.query<{ order_id: string; kind: string; plan_id: string; route: string | null; amount_stars: number; state: string; created_at: Date; paid_at: Date | null; refunded_at: Date | null }>(
      `SELECT order_id, kind, plan_id, route, amount_stars, state, created_at, paid_at, refunded_at FROM vie_app.payment_orders
        WHERE user_id = $1 ORDER BY created_at DESC, order_id LIMIT 10`, [r.user_id])).rows.map(o => ({
      orderId: o.order_id, kind: o.kind, planId: o.plan_id, route: o.route, amountStars: o.amount_stars, state: o.state, createdAt: o.created_at.toISOString(),
      paidAt: o.paid_at?.toISOString() ?? null, refundedAt: o.refunded_at?.toISOString() ?? null }));
    return { userId: r.user_id, telegramUserId, status: r.status, displayName: r.display_name, username: r.username, roles: ["user", ...roles], consented: r.consent_version !== null,
      createdAt: r.created_at.toISOString(), chatLinked: r.has_chat, botBlocked: r.bot_blocked, recentOrders: orders };
  }

  /** Low-level role write used by tests and fixtures only; the operator CLI uses bootstrapOwner / administerRole. */
  public async setRole(userId: string, role: "support" | "admin" | "owner", on: boolean, actor: string, nowMs: number): Promise<void> {
    await this.tx(async q => {
      if (on) await q.query("INSERT INTO vie_app.user_roles (user_id, role, granted_at, granted_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [userId, role, d(nowMs), actor]);
      else await q.query("DELETE FROM vie_app.user_roles WHERE user_id = $1 AND role = $2", [userId, role]);
      await this.audit({ actorKind: "operator_cli", actorId: actor, action: on ? "role.granted" : "role.removed", entity: "user", entityId: userId, requestId: null, detail: { role } }, q, nowMs);
    });
  }

  public async setUserStatus(userId: string, status: "active" | "suspended", q: Queryable, nowMs: number): Promise<boolean> {
    return ((await q.query("UPDATE vie_app.users SET status = $2, updated_at = $3 WHERE user_id = $1 AND status <> $2", [userId, status, d(nowMs)])).rowCount ?? 0) > 0;
  }

  // -------------------------------------------------------------------------
  // Commercial state, grants, orders
  // -------------------------------------------------------------------------
  public async commercial(userId: string, q: Queryable, forUpdate: boolean): Promise<CommercialHistory> {
    await q.query("INSERT INTO vie_app.commercial_state (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
    const r = (await q.query<{ trial_state: TrialState; trial_started_at: Date | null; trial_ends_at: Date | null; route: OfferRouteId | null; first_monthly_purchased: boolean; paid_purchases: number }>(
      "SELECT trial_state, trial_started_at, trial_ends_at, route, first_monthly_purchased, paid_purchases FROM vie_app.commercial_state WHERE user_id = $1" + (forUpdate ? " FOR UPDATE" : ""), [userId])).rows[0]!;
    return { trial: { state: r.trial_state, startedAtMs: ms(r.trial_started_at), endsAtMs: ms(r.trial_ends_at) }, route: r.route, firstMonthlyPurchased: r.first_monthly_purchased, paidSubscriptions: r.paid_purchases };
  }

  public async saveCommercial(userId: string, h: CommercialHistory, q: Queryable, nowMs: number): Promise<void> {
    await q.query(`UPDATE vie_app.commercial_state SET trial_state = $2, trial_started_at = $3, trial_ends_at = $4, route = $5, first_monthly_purchased = $6, paid_purchases = $7, updated_at = $8 WHERE user_id = $1`,
      [userId, h.trial.state, h.trial.startedAtMs === null ? null : d(h.trial.startedAtMs), h.trial.endsAtMs === null ? null : d(h.trial.endsAtMs), h.route, h.firstMonthlyPurchased, h.paidSubscriptions, d(nowMs)]);
  }

  public async insertGrant(userId: string, g: { readonly kind: Grant["kind"]; readonly startsAtMs: number; readonly endsAtMs: number | null; readonly reason: string; readonly grantedBy: string; readonly orderId: string | null }, q: Queryable, nowMs: number): Promise<string> {
    const grantId = newId("gr");
    await q.query(`INSERT INTO vie_app.entitlement_grants (grant_id, user_id, kind, tier, starts_at, ends_at, reason, granted_by, order_id, created_at) VALUES ($1, $2, $3, 'pro', $4, $5, $6, $7, $8, $9)`,
      [grantId, userId, g.kind, d(g.startsAtMs), g.endsAtMs === null ? null : d(g.endsAtMs), g.reason, g.grantedBy, g.orderId, d(nowMs)]);
    return grantId;
  }

  public async grant(grantId: string, q: Queryable = this.db): Promise<{ readonly userId: string; readonly kind: string; readonly revokedAtMs: number | null; readonly endsAtMs: number | null; readonly orderId: string | null } | null> {
    const r = (await q.query<{ user_id: string; kind: string; revoked_at: Date | null; ends_at: Date | null; order_id: string | null }>("SELECT user_id, kind, revoked_at, ends_at, order_id FROM vie_app.entitlement_grants WHERE grant_id = $1", [grantId])).rows[0];
    return r === undefined ? null : { userId: r.user_id, kind: r.kind, revokedAtMs: ms(r.revoked_at), endsAtMs: ms(r.ends_at), orderId: r.order_id };
  }

  public async revokeGrant(grantId: string, reason: string, q: Queryable, nowMs: number): Promise<boolean> {
    return ((await q.query("UPDATE vie_app.entitlement_grants SET revoked_at = $2, revoke_reason = $3 WHERE grant_id = $1 AND revoked_at IS NULL", [grantId, d(nowMs), reason])).rowCount ?? 0) > 0;
  }

  public async insertOrder(o: PaymentOrder, entitlement: Entitlement, q: Queryable): Promise<void> {
    await q.query(`INSERT INTO vie_app.payment_orders (order_id, user_id, telegram_user_id, kind, plan_id, route, amount_stars, currency, recurring, state, provider, entitlement_unit, entitlement_amount, created_at, expires_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, 'XTR', false, $8, $9, $10, $11, $12, $13)`,
      [o.orderId, o.userId, o.telegramUserId, o.kind, o.planId, o.route, o.amountStars, o.state, o.provider, entitlement.unit, entitlement.amount, d(o.createdAtMs), d(o.expiresAtMs)]);
  }

  public async setInvoiceUrl(orderId: string, url: string): Promise<void> {
    await this.db.query("UPDATE vie_app.payment_orders SET invoice_url = $2 WHERE order_id = $1", [orderId, url]);
  }

  public async order(orderId: string, q: Queryable = this.db, forUpdate = false): Promise<(PaymentOrder & { readonly entitlement: Entitlement; readonly chargeId: string | null }) | null> {
    const r = (await q.query<{ order_id: string; user_id: string; telegram_user_id: string; kind: PaymentOrder["kind"]; plan_id: string; route: string | null; amount_stars: number; state: OrderState; provider: PaymentOrder["provider"]; created_at: Date; expires_at: Date; entitlement_unit: Entitlement["unit"]; entitlement_amount: number; telegram_payment_charge_id: string | null }>(
      `SELECT order_id, user_id, telegram_user_id::text, kind, plan_id, route, amount_stars, state, provider, created_at, expires_at, entitlement_unit, entitlement_amount, telegram_payment_charge_id
         FROM vie_app.payment_orders WHERE order_id = $1` + (forUpdate ? " FOR UPDATE" : ""), [orderId])).rows[0];
    if (r === undefined) return null;
    return { orderId: r.order_id, userId: r.user_id, telegramUserId: r.telegram_user_id, kind: r.kind, planId: r.plan_id, route: r.route, amountStars: r.amount_stars, currency: "XTR", recurring: false,
      state: r.state, createdAtMs: r.created_at.getTime(), expiresAtMs: r.expires_at.getTime(), provider: r.provider, entitlement: { unit: r.entitlement_unit, amount: r.entitlement_amount }, chargeId: r.telegram_payment_charge_id };
  }

  public async orderIdByCharge(chargeId: string, q: Queryable = this.db): Promise<string | null> {
    return (await q.query<{ order_id: string }>("SELECT order_id FROM vie_app.payment_orders WHERE telegram_payment_charge_id = $1", [chargeId])).rows[0]?.order_id ?? null;
  }

  public async setOrderState(orderId: string, state: OrderState, q: Queryable, nowMs: number, chargeId?: string): Promise<void> {
    await q.query(`UPDATE vie_app.payment_orders SET state = $2,
                     paid_at = CASE WHEN $2 = 'paid' THEN $3 WHEN $4::text IS NOT NULL AND paid_at IS NULL THEN $3 ELSE paid_at END,
                     refunded_at = CASE WHEN $2 = 'refunded' THEN $3 ELSE refunded_at END,
                     telegram_payment_charge_id = COALESCE($4, telegram_payment_charge_id)
                   WHERE order_id = $1`, [orderId, state, d(nowMs), chargeId ?? null]);
  }

  public async paymentEvent(e: { readonly orderId: string | null; readonly kind: string; readonly chargeId: string | null; readonly amountStars: number | null; readonly detail?: Record<string, unknown> }, q: Queryable, nowMs: number): Promise<void> {
    await q.query("INSERT INTO vie_app.payment_events (order_id, kind, telegram_payment_charge_id, amount_stars, detail, at) VALUES ($1, $2, $3, $4, $5::jsonb, $6)",
      [e.orderId, e.kind, e.chargeId, e.amountStars, JSON.stringify(e.detail ?? {}), d(nowMs)]);
  }

  /** A new introductory invoice supersedes the user's earlier unpaid ones, so at most one can pass pre-checkout. */
  public async supersedePendingOffers(userId: string, q: Queryable, nowMs: number): Promise<number> {
    const rows = (await q.query<{ order_id: string }>("UPDATE vie_app.payment_orders SET state = 'expired' WHERE user_id = $1 AND kind = 'first_month_offer' AND state = 'pending_payment' RETURNING order_id", [userId])).rows;
    for (const r of rows) await this.paymentEvent({ orderId: r.order_id, kind: "expired", chargeId: null, amountStars: null, detail: { reason: "superseded" } }, q, nowMs);
    return rows.length;
  }

  public async expireStaleOrders(nowMs: number): Promise<number> {
    return this.tx(async q => {
      const rows = (await q.query<{ order_id: string }>("UPDATE vie_app.payment_orders SET state = 'expired' WHERE state = 'pending_payment' AND expires_at <= $1 RETURNING order_id", [d(nowMs)])).rows;
      for (const r of rows) await this.paymentEvent({ orderId: r.order_id, kind: "expired", chargeId: null, amountStars: null }, q, nowMs);
      return rows.length;
    });
  }

  /** Trials whose end has passed move to expired (the entitlement grant already ends at the same instant). */
  public async expireTrials(nowMs: number): Promise<readonly string[]> {
    return (await this.db.query<{ user_id: string }>("UPDATE vie_app.commercial_state SET trial_state = 'expired', updated_at = $1 WHERE trial_state = 'active' AND trial_ends_at <= $1 RETURNING user_id", [d(nowMs)])).rows.map(r => r.user_id);
  }

  public async ordersOf(userId: string, limit = 20): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query<{ order_id: string; kind: string; plan_id: string; amount_stars: number; state: string; created_at: Date; paid_at: Date | null }>(
      "SELECT order_id, kind, plan_id, amount_stars, state, created_at, paid_at FROM vie_app.payment_orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2", [userId, limit])).rows
      .map(r => ({ orderId: r.order_id, kind: r.kind, planId: r.plan_id, amountStars: r.amount_stars, state: r.state, createdAt: r.created_at.toISOString(), paidAt: r.paid_at?.toISOString() ?? null }));
  }

  // -------------------------------------------------------------------------
  // Preferences and watchlists (always scoped by user_id)
  // -------------------------------------------------------------------------
  public async preferences(userId: string): Promise<Preferences> {
    const r = (await this.db.query<{ alerts: Preferences["alerts"]; display: Preferences["display"] }>("SELECT alerts, display FROM vie_app.notification_preferences WHERE user_id = $1", [userId])).rows[0];
    return r === undefined ? DEFAULT_PREFERENCES : withPreferenceDefaults({ alerts: r.alerts, display: r.display });
  }

  public async savePreferences(userId: string, p: Preferences, nowMs: number, actor: AuditEntry["actorKind"] = "user"): Promise<void> {
    await this.tx(async q => {
      await q.query(`INSERT INTO vie_app.notification_preferences (user_id, alerts, display, updated_at) VALUES ($1, $2::jsonb, $3::jsonb, $4)
                     ON CONFLICT (user_id) DO UPDATE SET alerts = EXCLUDED.alerts, display = EXCLUDED.display, updated_at = EXCLUDED.updated_at`, [userId, JSON.stringify(p.alerts), JSON.stringify(p.display), d(nowMs)]);
      await this.audit({ actorKind: actor, actorId: userId, action: "preferences.updated", entity: "user", entityId: userId, requestId: null, detail: { alerts: p.alerts } }, q, nowMs);
    });
  }

  public async watchlists(userId: string): Promise<readonly { readonly watchlistId: string; readonly name: string; readonly instruments: WatchlistUpsert["instruments"]; readonly updatedAt: string }[]> {
    return (await this.db.query<{ watchlist_id: string; name: string; instruments: WatchlistUpsert["instruments"]; updated_at: Date }>(
      "SELECT watchlist_id, name, instruments, updated_at FROM vie_app.watchlists WHERE user_id = $1 ORDER BY created_at, watchlist_id", [userId])).rows
      .map(r => ({ watchlistId: r.watchlist_id, name: r.name, instruments: r.instruments, updatedAt: r.updated_at.toISOString() }));
  }

  public async createWatchlist(userId: string, w: WatchlistUpsert, max: number, nowMs: number): Promise<string | "limit_reached" | "duplicate_name"> {
    return this.tx(async q => {
      await q.query("SELECT 1 FROM vie_app.users WHERE user_id = $1 FOR UPDATE", [userId]);
      const n = Number((await q.query<{ n: string }>("SELECT count(*)::text AS n FROM vie_app.watchlists WHERE user_id = $1", [userId])).rows[0]!.n);
      if (n >= max) return "limit_reached" as const;
      const id = newId("wl");
      const r = await q.query("INSERT INTO vie_app.watchlists (watchlist_id, user_id, name, instruments, created_at, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5, $5) ON CONFLICT (user_id, name) DO NOTHING",
        [id, userId, w.name, JSON.stringify(w.instruments), d(nowMs)]);
      if ((r.rowCount ?? 0) === 0) return "duplicate_name" as const;
      await this.audit({ actorKind: "user", actorId: userId, action: "watchlist.created", entity: "watchlist", entityId: id, requestId: null }, q, nowMs);
      return id;
    });
  }

  public async updateWatchlist(userId: string, watchlistId: string, w: WatchlistUpsert, nowMs: number): Promise<"ok" | "not_found" | "duplicate_name"> {
    return this.tx(async q => {
      try {
        const r = await q.query("UPDATE vie_app.watchlists SET name = $3, instruments = $4::jsonb, updated_at = $5 WHERE watchlist_id = $1 AND user_id = $2", [watchlistId, userId, w.name, JSON.stringify(w.instruments), d(nowMs)]);
        if ((r.rowCount ?? 0) === 0) return "not_found" as const;
      } catch (e) {
        if ((e as { code?: string }).code === "23505") return "duplicate_name" as const;
        throw e;
      }
      await this.audit({ actorKind: "user", actorId: userId, action: "watchlist.updated", entity: "watchlist", entityId: watchlistId, requestId: null }, q, nowMs);
      return "ok" as const;
    });
  }

  public async deleteWatchlist(userId: string, watchlistId: string, nowMs: number): Promise<boolean> {
    return this.tx(async q => {
      const r = await q.query("DELETE FROM vie_app.watchlists WHERE watchlist_id = $1 AND user_id = $2", [watchlistId, userId]);
      if ((r.rowCount ?? 0) === 0) return false;
      await this.audit({ actorKind: "user", actorId: userId, action: "watchlist.deleted", entity: "watchlist", entityId: watchlistId, requestId: null }, q, nowMs);
      return true;
    });
  }

  // -------------------------------------------------------------------------
  // Inbound Telegram updates (store-then-ack; processed exactly once)
  // -------------------------------------------------------------------------
  public async storeUpdate(updateId: number, payload: unknown, nowMs: number): Promise<boolean> {
    return ((await this.db.query("INSERT INTO vie_app.telegram_updates (update_id, payload, received_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (update_id) DO NOTHING",
      [updateId, JSON.stringify(storableUpdate(payload)), d(nowMs)])).rowCount ?? 0) > 0;
  }

  public async claimUpdates(limit: number, nowMs: number, leaseMs = 60_000): Promise<readonly { readonly updateId: number; readonly payload: unknown; readonly attempts: number }[]> {
    return (await this.db.query<{ update_id: string; payload: unknown; attempts: number }>(
      `UPDATE vie_app.telegram_updates SET state = 'processing', attempts = attempts + 1, locked_until = $2
        WHERE update_id IN (SELECT update_id FROM vie_app.telegram_updates
                             WHERE state = 'pending' OR (state = 'processing' AND locked_until < $3)
                             ORDER BY update_id LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING update_id::text, payload, attempts`, [limit, d(nowMs + leaseMs), d(nowMs)])).rows
      .map(r => ({ updateId: Number(r.update_id), payload: r.payload, attempts: r.attempts })).sort((a, b) => a.updateId - b.updateId);
  }

  public async finishUpdate(updateId: number, state: "done" | "ignored" | "failed" | "pending", error: string | null, nowMs: number): Promise<void> {
    await this.db.query("UPDATE vie_app.telegram_updates SET state = $2, last_error = $3, processed_at = CASE WHEN $2 IN ('done', 'ignored', 'failed') THEN $4::timestamptz ELSE NULL END, locked_until = NULL WHERE update_id = $1",
      [updateId, state, error === null ? null : error.slice(0, 500), d(nowMs)]);
  }

  /** Retention: sessions are deleted 7 days after they were revoked or last used (they expire after 1 h idle / 12 h). */
  public async pruneSessions(olderThanMs: number): Promise<number> {
    return (await this.db.query("DELETE FROM vie_app.sessions WHERE COALESCE(revoked_at, last_seen_at) < $1", [d(olderThanMs)])).rowCount ?? 0;
  }

  /** Retention: delivered, skipped and dead outbox messages (which hold message text) are deleted after the retention period. */
  public async pruneMessages(olderThanMs: number): Promise<number> {
    return (await this.db.query("DELETE FROM vie_app.bot_messages WHERE state IN ('sent', 'skipped', 'dead') AND created_at < $1", [d(olderThanMs)])).rowCount ?? 0;
  }

  /**
   * Operator erasure of a user's personal data (display name, language, Telegram username, chat link, sessions,
   * watchlists and unsent messages). The account is suspended and keeps only the pseudonymous identifiers that
   * payment, entitlement and audit records refer to. Owners cannot be erased.
   */
  public async eraseUser(telegramUserId: string, operator: string, reason: string, nowMs: number):
    Promise<{ readonly ok: true; readonly userId: string } | { readonly ok: false; readonly reason: "unknown_telegram_id" | "owner_cannot_be_erased" | "already_erased" }> {
    return this.tx(async q => {
      const row = (await q.query<{ user_id: string; erased: boolean; owner: boolean }>(
        `SELECT u.user_id, u.erased_at IS NOT NULL AS erased, EXISTS (SELECT 1 FROM vie_app.user_roles r WHERE r.user_id = u.user_id AND r.role = 'owner') AS owner
           FROM vie_app.telegram_identities t JOIN vie_app.users u ON u.user_id = t.user_id WHERE t.telegram_user_id = $1 FOR UPDATE OF u`, [telegramUserId])).rows[0];
      const why = row === undefined ? "unknown_telegram_id" : row.owner ? "owner_cannot_be_erased" : row.erased ? "already_erased" : null;
      if (why !== null) {
        await this.audit({ actorKind: "operator_cli", actorId: operator, action: "user.erase_refused", entity: "user", entityId: row?.user_id ?? null, requestId: null, detail: { reason: why } }, q, nowMs);
        return { ok: false, reason: why };
      }
      const userId = row!.user_id;
      await q.query("UPDATE vie_app.users SET status = 'suspended', display_name = 'Erased user', language_code = NULL, erased_at = $2, updated_at = $2 WHERE user_id = $1", [userId, d(nowMs)]);
      await q.query("UPDATE vie_app.telegram_identities SET username = NULL, chat_id = NULL, updated_at = $2 WHERE user_id = $1", [userId, d(nowMs)]);
      await q.query("DELETE FROM vie_app.sessions WHERE user_id = $1", [userId]);
      await q.query("DELETE FROM vie_app.watchlists WHERE user_id = $1", [userId]);
      await q.query("DELETE FROM vie_app.bot_messages WHERE user_id = $1 AND state IN ('pending', 'failed')", [userId]);
      await q.query("DELETE FROM vie_app.user_roles WHERE user_id = $1", [userId]);
      await this.audit({ actorKind: "operator_cli", actorId: operator, action: "user.erased", entity: "user", entityId: userId, requestId: null, detail: { reason } }, q, nowMs);
      return { ok: true, userId };
    });
  }

  public async pruneUpdates(olderThanMs: number): Promise<number> {
    return (await this.db.query("DELETE FROM vie_app.telegram_updates WHERE state IN ('done', 'ignored', 'failed') AND processed_at < $1", [d(olderThanMs)])).rowCount ?? 0;
  }

  // -------------------------------------------------------------------------
  // Bot message outbox
  // -------------------------------------------------------------------------
  public async enqueue(m: { readonly dedupeKey: string; readonly userId: string | null; readonly chatId: string; readonly event: string; readonly feature: string | null; readonly priority: string; readonly body: Record<string, unknown>; readonly notBeforeMs: number }, q: Queryable = this.db): Promise<boolean> {
    return ((await q.query(`INSERT INTO vie_app.bot_messages (dedupe_key, user_id, chat_id, event, feature, priority, body, not_before, created_at)
                            VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, now()) ON CONFLICT (dedupe_key) DO NOTHING`,
      [m.dedupeKey, m.userId, m.chatId, m.event, m.feature, m.priority, JSON.stringify(m.body), d(m.notBeforeMs)])).rowCount ?? 0) > 0;
  }

  public async claimDue(limit: number, nowMs: number, leaseMs = 60_000): Promise<readonly OutboxRow[]> {
    return (await this.db.query<{ message_id: string; user_id: string | null; chat_id: string; event: string; feature: string | null; priority: string; body: Record<string, unknown>; attempts: number }>(
      `UPDATE vie_app.bot_messages SET state = 'sending', locked_until = $2, attempts = attempts + 1
        WHERE message_id IN (SELECT message_id FROM vie_app.bot_messages
                              WHERE ((state IN ('pending', 'failed') AND not_before <= $3) OR (state = 'sending' AND locked_until < $3))
                                AND (created_at > $4 OR NOT ${ALERT_MESSAGE_SQL})
                              ORDER BY CASE priority WHEN 'reply' THEN 0 WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END, not_before, message_id
                              LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING message_id::text, user_id, chat_id::text, event, feature, priority, body, attempts`, [limit, d(nowMs + leaseMs), d(nowMs), d(nowMs - ALERT_SEND_WITHIN_MS)])).rows
      .map(r => ({ messageId: r.message_id, userId: r.user_id, chatId: r.chat_id, event: r.event, feature: r.feature, priority: r.priority, body: r.body, attempts: r.attempts }));
  }

  /** Close, in one statement, alert messages that waited too long to be sent. A message being sent right now is left alone. */
  public async expireObsoleteMessages(nowMs: number): Promise<number> {
    return (await this.db.query(
      `UPDATE vie_app.bot_messages SET state = 'skipped', skip_reason = 'expired', locked_until = NULL
        WHERE message_id IN (SELECT message_id FROM vie_app.bot_messages
                              WHERE (state IN ('pending', 'failed') OR (state = 'sending' AND locked_until < $1)) AND created_at <= $2 AND ${ALERT_MESSAGE_SQL}
                              FOR UPDATE SKIP LOCKED)`, [d(nowMs), d(nowMs - ALERT_SEND_WITHIN_MS)])).rowCount ?? 0;
  }

  public async markSent(messageId: string, telegramMessageId: number | null, nowMs: number): Promise<void> {
    await this.db.query("UPDATE vie_app.bot_messages SET state = 'sent', sent_at = $2, telegram_message_id = $3, locked_until = NULL, last_error = NULL WHERE message_id = $1 AND state = 'sending'", [messageId, d(nowMs), telegramMessageId]);
  }

  public async markFailed(messageId: string, error: string, nextAtMs: number | null): Promise<void> {
    await this.db.query("UPDATE vie_app.bot_messages SET state = $2, not_before = COALESCE($3, not_before), locked_until = NULL, last_error = $4 WHERE message_id = $1 AND state = 'sending'",
      [messageId, nextAtMs === null ? "dead" : "failed", nextAtMs === null ? null : d(nextAtMs), error.slice(0, 500)]);
  }

  /** Release a claim without counting an attempt (pacing or quiet hours). */
  public async defer(messageId: string, untilMs: number): Promise<void> {
    await this.db.query("UPDATE vie_app.bot_messages SET state = 'pending', not_before = $2, locked_until = NULL, attempts = greatest(attempts - 1, 0) WHERE message_id = $1 AND state = 'sending'", [messageId, d(untilMs)]);
  }

  public async markSkipped(messageId: string, reason: string): Promise<void> {
    await this.db.query("UPDATE vie_app.bot_messages SET state = 'skipped', skip_reason = $2, locked_until = NULL WHERE message_id = $1 AND state = 'sending'", [messageId, reason]);
  }

  // -------------------------------------------------------------------------
  // Free-hosting runtime settings (migration 014): webhook secret hash and wake URL
  // -------------------------------------------------------------------------
  public async runtimeSettings(): Promise<ReadonlyMap<string, string | null>> {
    return new Map((await this.db.query<{ key: string; value: string | null }>("SELECT key, value FROM vie_app.runtime_settings")).rows.map(r => [r.key, r.value]));
  }

  /**
   * Make newHash the accepted webhook secret hash. The previous hash stays accepted for graceMs so updates
   * Telegram is already retrying with the old secret are not rejected. Returns the hash that was current.
   */
  public async rotateWebhookSecretHash(newHash: string, actor: string, nowMs: number, graceMs = 15 * 60_000): Promise<string | null> {
    return this.tx(async q => {
      const prev = (await q.query<{ value: string | null }>("SELECT value FROM vie_app.runtime_settings WHERE key = 'telegram_webhook_secret_sha256' FOR UPDATE")).rows[0]?.value ?? null;
      const set = (key: string, value: string | null): Promise<unknown> =>
        q.query("UPDATE vie_app.runtime_settings SET value = $2, updated_at = $3, updated_by = $4 WHERE key = $1", [key, value, d(nowMs), actor]);
      await set("telegram_webhook_secret_previous_sha256", prev);
      await set("telegram_webhook_secret_previous_until", prev === null ? null : new Date(nowMs + graceMs).toISOString());
      await set("telegram_webhook_secret_sha256", newHash);
      return prev;
    });
  }

  /** Undo a rotation whose webhook registration failed: Telegram still uses the old secret. */
  public async restoreWebhookSecretHash(previousHash: string | null, actor: string, nowMs: number): Promise<void> {
    await this.tx(async q => {
      const set = (key: string, value: string | null): Promise<unknown> =>
        q.query("UPDATE vie_app.runtime_settings SET value = $2, updated_at = $3, updated_by = $4 WHERE key = $1", [key, value, d(nowMs), actor]);
      await set("telegram_webhook_secret_sha256", previousHash);
      await set("telegram_webhook_secret_previous_sha256", null);
      await set("telegram_webhook_secret_previous_until", null);
    });
  }

  public async setWakeUrl(url: string | null, actor: string, nowMs: number): Promise<void> {
    await this.db.query("UPDATE vie_app.runtime_settings SET value = $1, updated_at = $2, updated_by = $3 WHERE key = 'wake_url'", [url, d(nowMs), actor]);
  }

  /** Queued work not yet finished (pending updates, due outbox messages, expired leases). */
  public async dueWork(): Promise<{ readonly updates: number; readonly messages: number }> {
    const r = (await this.db.query<{ updates: string; messages: string }>("SELECT updates::text, messages::text FROM vie_app.due_work()")).rows[0]!;
    return { updates: Number(r.updates), messages: Number(r.messages) };
  }

  public async deliveryStatus(nowMs: number): Promise<{ readonly backlog: number; readonly oldestPendingAgeSeconds: number | null; readonly deadLetters24h: number }> {
    const r = (await this.db.query<{ backlog: string; oldest: Date | null; dead: string }>(
      `SELECT (SELECT count(*) FROM vie_app.bot_messages WHERE state IN ('pending', 'failed', 'sending'))::text AS backlog,
              (SELECT min(created_at) FROM vie_app.bot_messages WHERE state IN ('pending', 'failed', 'sending')) AS oldest,
              (SELECT count(*) FROM vie_app.bot_messages WHERE state = 'dead' AND created_at > $1::timestamptz - interval '24 hours')::text AS dead`, [d(nowMs)])).rows[0]!;
    return { backlog: Number(r.backlog), oldestPendingAgeSeconds: r.oldest === null ? null : Math.max(0, Math.round((nowMs - r.oldest.getTime()) / 1000)), deadLetters24h: Number(r.dead) };
  }

  /** Retention of individual alert records (migration 052). Null while that migration is not applied. */
  public async alertRetention(q: Queryable = this.db): Promise<AlertRetention | null> {
    if ((await q.query<{ present: boolean }>("SELECT to_regclass('vie_app.alert_lifecycle') IS NOT NULL AS present")).rows[0]?.present !== true) return null;
    const r = (await q.query<{ retention_hours: number; purge_enabled: boolean; updated_at: Date; updated_by: string; last_purge_at: Date | null; last_purge: Record<string, unknown> | null }>(
      "SELECT retention_hours, purge_enabled, updated_at, updated_by, last_purge_at, last_purge FROM vie_app.alert_lifecycle")).rows[0];
    return r === undefined ? null : { hours: r.retention_hours, purgeEnabled: r.purge_enabled, updatedAt: r.updated_at.toISOString(), updatedBy: r.updated_by,
      lastPurgeAt: r.last_purge_at?.toISOString() ?? null, lastPurge: r.last_purge };
  }

  /** Change the retention for stored and future alerts; audited. */
  public async setAlertRetention(hours: number, operator: string, reason: string, nowMs: number): Promise<{ readonly previousHours: number; readonly hours: number }> {
    return this.tx(async q => {
      const before = (await q.query<{ retention_hours: number }>("SELECT retention_hours FROM vie_app.alert_lifecycle FOR UPDATE")).rows[0]!.retention_hours;
      await q.query("SELECT vie_app.alert_set_retention($1, $2)", [hours, operator]);
      await this.audit({ actorKind: "operator_cli", actorId: operator, action: "alert_retention.changed", entity: "alert_lifecycle", entityId: null, requestId: null, detail: { from: before, to: hours, reason } }, q, nowMs);
      return { previousHours: before, hours };
    });
  }

  // -------------------------------------------------------------------------
  // Fan-out bookkeeping and recipients
  // -------------------------------------------------------------------------
  public async signalStates(): Promise<ReadonlyMap<string, string>> {
    return new Map((await this.db.query<{ public_id: string; last_state: string }>("SELECT public_id, last_state FROM vie_app.signal_alert_state")).rows.map(r => [r.public_id, r.last_state]));
  }

  public async setSignalState(publicId: string, state: string, q: Queryable = this.db): Promise<void> {
    await q.query(`INSERT INTO vie_app.signal_alert_state (public_id, last_state, updated_at) VALUES ($1, $2, now())
                   ON CONFLICT (public_id) DO UPDATE SET last_state = EXCLUDED.last_state, updated_at = now()`, [publicId, state]);
  }

  public async markReportAlerted(snapshotPublicId: string, q: Queryable = this.db): Promise<boolean> {
    return ((await q.query("INSERT INTO vie_app.report_alert_state (snapshot_public_id) VALUES ($1) ON CONFLICT DO NOTHING", [snapshotPublicId])).rowCount ?? 0) > 0;
  }

  public async alertedReports(): Promise<ReadonlySet<string>> {
    return new Set((await this.db.query<{ snapshot_public_id: string }>("SELECT snapshot_public_id FROM vie_app.report_alert_state")).rows.map(r => r.snapshot_public_id));
  }

  /** Atomically claim a per-user cooldown slot for one instrument and scanner window. */
  public async claimUserVolumeCooldown(input: { readonly userId: string; readonly venue: string; readonly productType: string; readonly symbol: string;
    readonly windowMinutes: number; readonly cooldownMinutes: number; readonly nowMs: number }, q: Queryable = this.db): Promise<boolean> {
    const r = await q.query(
      `INSERT INTO vie_app.user_volume_alert_cooldowns
         (user_id,venue,product_type,symbol,window_minutes,last_sent_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$6)
       ON CONFLICT (user_id,venue,product_type,symbol,window_minutes) DO UPDATE
         SET last_sent_at=EXCLUDED.last_sent_at, updated_at=EXCLUDED.updated_at
       WHERE vie_app.user_volume_alert_cooldowns.last_sent_at <= EXCLUDED.last_sent_at - ($7::integer * interval '1 minute')`,
      [input.userId,input.venue,input.productType,input.symbol,input.windowMinutes,d(input.nowMs),input.cooldownMinutes]);
    return (r.rowCount ?? 0) > 0;
  }

  /**
   * Read recent same-pair volume alerts already queued for this user. The payload is kept user-scoped
   * and filtered again by event time in ProductService so delayed fan-out cannot resurrect stale context.
   */
  public async recentVolumeSurgeMessages(input: {
    readonly userId: string;
    readonly symbol: string;
    readonly productType: string;
    readonly sinceMs: number;
    readonly excludeDedupeKey: string;
    readonly limit: number;
  }, q: Queryable = this.db): Promise<readonly {
    readonly body: Record<string, unknown>;
    readonly createdAtMs: number;
    readonly occurredAtMs: number;
  }[]> {
    const rows = (await q.query<{ body: Record<string, unknown>; created_at: Date; sent_at: Date | null }>(
      `SELECT body,created_at,sent_at
         FROM vie_app.bot_messages
        WHERE user_id=$1
          AND event='market.volume_surge'
          AND state IN ('pending','sending','sent')
          AND created_at >= $2
          AND body #>> '{instrument,symbol}' = $3
          AND body #>> '{instrument,productType}' = $4
          AND dedupe_key <> $5
        ORDER BY created_at DESC,message_id DESC
        LIMIT $6`,
      [input.userId,d(input.sinceMs),input.symbol,input.productType,input.excludeDedupeKey,input.limit]
    )).rows;
    return rows.map(row => ({
      body: row.body,
      createdAtMs: row.created_at.getTime(),
      occurredAtMs: (row.sent_at ?? row.created_at).getTime()
    }));
  }

  /** Claim one slot in the user's UTC-hour volume-alert budget. Caller holds the surrounding transaction. */
  public async claimUserVolumeBudget(userId: string, limit: number, nowMs: number, q: Queryable): Promise<{ readonly allowed: boolean; readonly noticeNeeded: boolean; readonly hourBucketMs: number }> {
    const hourBucketMs = Math.floor(nowMs / 3_600_000) * 3_600_000;
    await q.query(
      `INSERT INTO vie_app.user_volume_alert_budget (user_id,hour_bucket,sent_count,suppressed_count,created_at,updated_at)
       VALUES ($1,$2,0,0,$3,$3) ON CONFLICT (user_id,hour_bucket) DO NOTHING`,
      [userId,d(hourBucketMs),d(nowMs)]);
    const row = (await q.query<{ sent_count: number; notice_sent_at: Date | null }>(
      `SELECT sent_count,notice_sent_at FROM vie_app.user_volume_alert_budget
        WHERE user_id=$1 AND hour_bucket=$2 FOR UPDATE`,[userId,d(hourBucketMs)])).rows[0]!;
    if (row.sent_count < limit) {
      await q.query(`UPDATE vie_app.user_volume_alert_budget SET sent_count=sent_count+1,updated_at=$3 WHERE user_id=$1 AND hour_bucket=$2`,
        [userId,d(hourBucketMs),d(nowMs)]);
      return { allowed: true, noticeNeeded: false, hourBucketMs };
    }
    await q.query(
      `UPDATE vie_app.user_volume_alert_budget
          SET suppressed_count=suppressed_count+1,
              notice_sent_at=COALESCE(notice_sent_at,$3),updated_at=$3
        WHERE user_id=$1 AND hour_bucket=$2`,[userId,d(hourBucketMs),d(nowMs)]);
    return { allowed: false, noticeNeeded: row.notice_sent_at === null, hourBucketMs };
  }

  /** Undo a budget reservation when the per-instrument cooldown rejects the event. */
  public async releaseUserVolumeBudget(userId: string, hourBucketMs: number, nowMs: number, q: Queryable): Promise<void> {
    await q.query(`UPDATE vie_app.user_volume_alert_budget SET sent_count=greatest(0,sent_count-1),updated_at=$3 WHERE user_id=$1 AND hour_bucket=$2`,
      [userId,d(hourBucketMs),d(nowMs)]);
  }

  /** Claim expired-hour digest rows once; only reachable, consented users are returned. */
  public async claimExpiredVolumeDigests(nowMs: number, q: Queryable): Promise<readonly { readonly userId: string; readonly chatId: string; readonly hourBucketMs: number; readonly suppressedCount: number }[]> {
    const currentHour = d(Math.floor(nowMs / 3_600_000) * 3_600_000);
    const rows = (await q.query<{ user_id: string; chat_id: string; hour_bucket: Date; suppressed_count: number }>(
      `SELECT b.user_id,t.chat_id::text,b.hour_bucket,b.suppressed_count
         FROM vie_app.user_volume_alert_budget b
         JOIN vie_app.users u ON u.user_id=b.user_id
         JOIN vie_app.telegram_identities t ON t.user_id=b.user_id
         LEFT JOIN vie_app.notification_preferences p ON p.user_id=b.user_id
        WHERE b.hour_bucket < $1 AND b.suppressed_count > 0 AND b.digest_sent_at IS NULL
          AND u.status='active' AND u.consent_version IS NOT NULL AND t.chat_id IS NOT NULL AND NOT t.bot_blocked
          AND COALESCE((p.alerts->>'volumeSurges')::boolean,true)
        ORDER BY b.hour_bucket,b.user_id
        LIMIT 200 FOR UPDATE OF b SKIP LOCKED`,[currentHour])).rows;
    for (const r of rows) await q.query(
      `UPDATE vie_app.user_volume_alert_budget SET digest_sent_at=$3,updated_at=$3 WHERE user_id=$1 AND hour_bucket=$2 AND digest_sent_at IS NULL`,
      [r.user_id,r.hour_bucket,d(nowMs)]);
    return rows.map(r => ({ userId:r.user_id,chatId:r.chat_id,hourBucketMs:r.hour_bucket.getTime(),suppressedCount:r.suppressed_count }));
  }

  public async pruneUserVolumeBudgets(olderThanMs: number): Promise<number> {
    return (await this.db.query("DELETE FROM vie_app.user_volume_alert_budget WHERE hour_bucket < $1",[d(olderThanMs)])).rowCount ?? 0;
  }

  /** Retain cooldown keys for 90 days; inactive keys no longer affect any user's alerts. */
  public async pruneUserVolumeCooldowns(olderThanMs: number): Promise<number> {
    return (await this.db.query("DELETE FROM vie_app.user_volume_alert_cooldowns WHERE last_sent_at < $1",[d(olderThanMs)])).rowCount ?? 0;
  }

  // -------------------------------------------------------------------------
  // Market alerts queued by the database scanner (migration 016)
  // -------------------------------------------------------------------------
  /**
   * Claim a seed batch, acquire transaction-level locks for its logical surge groups, then read all
   * un-fanned venue rows for those groups in a fresh statement snapshot. This prevents concurrent
   * workers from splitting one cross-exchange alert into multiple partial notifications.
   */
  public async claimMarketAlerts(limit: number, q: Queryable, readyBeforeMs: number): Promise<readonly { readonly alertId: string; readonly kind: string; readonly createdAtMs: number; readonly alert: MarketAlert }[]> {
    const seeds = (await q.query<{ alert_id: string; kind: string; venue: string; product_type: string; symbol: string;
      audience: "owner" | "public"; severity: string; payload: Record<string, unknown>; created_at: Date }>(
      `SELECT seed_alert.alert_id::text,seed_alert.kind,seed_alert.venue,seed_alert.product_type,seed_alert.symbol,
              seed_alert.audience,seed_alert.severity,seed_alert.payload,seed_alert.created_at
         FROM vie_app.market_alerts seed_alert
        WHERE seed_alert.fanned_out_at IS NULL
          AND (seed_alert.kind <> 'volume_surge' OR (
            seed_alert.created_at <= $2
            AND NOT EXISTS (
              SELECT 1 FROM vie_app.market_alerts pending
               WHERE pending.fanned_out_at IS NULL
                 AND pending.kind='volume_surge'
                 AND pending.created_at > $2
                 AND regexp_replace(upper(pending.symbol),'[-_/:. ]','','g') = regexp_replace(upper(seed_alert.symbol),'[-_/:. ]','','g')
                 AND pending.product_type=seed_alert.product_type
                 AND pending.payload->>'windowMinutes'=seed_alert.payload->>'windowMinutes'
                 AND pending.payload->>'windowStart'=seed_alert.payload->>'windowStart'
                 AND pending.payload->>'windowEnd'=seed_alert.payload->>'windowEnd'
            )
          ))
        ORDER BY seed_alert.alert_id
        LIMIT $1`, [limit, d(readyBeforeMs)])).rows;
    if (seeds.length === 0) return [];

    const seedIds = seeds.map(row => row.alert_id);
    const groupKeys = [...new Set(seeds.filter(row => row.kind === "volume_surge")
      .map(row => volumeSurgeGroupKey({ venue: row.venue, productType: row.product_type, symbol: row.symbol,
        audience: row.audience, severity: row.severity, payload: row.payload })))].sort();

    // Lock group identities before locking source rows. A second worker waits, then sees the first worker's
    // fanned_out_at updates and cannot claim a partial copy of the same group.
    if (groupKeys.length > 0) {
      await q.query(
        `SELECT pg_advisory_xact_lock(hashtextextended(k,0))
           FROM unnest($1::text[]) AS keys(k)
          ORDER BY k`, [groupKeys]);
    }

    return (await q.query<{ alert_id: string; kind: string; venue: string; product_type: string; symbol: string;
      audience: "owner" | "public"; severity: string; payload: Record<string, unknown>; created_at: Date }>(
      `SELECT a.alert_id::text,a.kind,a.venue,a.product_type,a.symbol,a.audience,a.severity,a.payload,a.created_at
         FROM vie_app.market_alerts a
        WHERE a.fanned_out_at IS NULL
          AND (a.kind <> 'volume_surge' OR a.created_at <= $2)
          AND (
            a.alert_id = ANY($1::bigint[])
            OR (a.kind='volume_surge' AND concat_ws('|',
                 regexp_replace(upper(a.symbol),'[-_/:. ]','','g'),a.product_type,
                 a.payload->>'windowMinutes',a.payload->>'windowStart',a.payload->>'windowEnd'
               ) = ANY($3::text[]))
          )
        ORDER BY a.alert_id
        FOR UPDATE OF a SKIP LOCKED`, [seedIds,d(readyBeforeMs),groupKeys])).rows
      .map(row => ({ alertId: row.alert_id, kind: row.kind, createdAtMs: new Date(row.created_at).getTime(),
        alert: { venue: row.venue, productType: row.product_type, symbol: row.symbol, audience: row.audience,
          severity: row.severity, payload: row.payload } }));
  }

  /**
   * Close every queued alert that is too old to send, in one statement, and report whether anything is left to do.
   * Too old: queued longer ago than maxAgeMs, or about an event older than EVENT_ANNOUNCE_WITHIN_MS. It runs before
   * each fan-out: a backlog left by a sleeping service is gone before the first fresh alert is
   * claimed, however large it is. Rows another worker holds are skipped, and it cannot touch a fresh alert. While
   * nothing waits, this one query is all an idle poll costs.
   */
  public async expireObsoleteMarketAlerts(nowMs: number, maxAgeMs: { readonly volume_surge: number; readonly shadow_signal: number }): Promise<{ readonly expired: number; readonly pending: number; readonly digestDue: boolean }> {
    const obsolete = `(created_at < CASE kind WHEN 'volume_surge' THEN $2::timestamptz ELSE $3::timestamptz END
      OR (kind = 'volume_surge' AND CASE WHEN payload->>'detectedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN (payload->>'detectedAt')::timestamptz < $5 ELSE false END))`;
    const r = (await this.db.query<{ expired: number; pending: number; digest: boolean }>(
      `WITH old AS (UPDATE vie_app.market_alerts SET fanned_out_at = $1, recipients = 0
         WHERE alert_id IN (SELECT alert_id FROM vie_app.market_alerts WHERE fanned_out_at IS NULL AND ${obsolete} FOR UPDATE SKIP LOCKED) RETURNING 1)
       SELECT (SELECT count(*) FROM old)::int AS expired,
         (SELECT count(*) FROM vie_app.market_alerts WHERE fanned_out_at IS NULL AND NOT ${obsolete})::int AS pending,
         EXISTS (SELECT 1 FROM vie_app.user_volume_alert_budget WHERE hour_bucket < $4 AND suppressed_count > 0 AND digest_sent_at IS NULL) AS digest`,
      [d(nowMs), d(nowMs - maxAgeMs.volume_surge), d(nowMs - maxAgeMs.shadow_signal), d(Math.floor(nowMs / 3_600_000) * 3_600_000), d(nowMs - EVENT_ANNOUNCE_WITHIN_MS)])).rows[0]!;
    return { expired: r.expired, pending: r.pending, digestDue: r.digest };
  }

  /** Current source row used to reject stale queued volume-alert snapshots at send time. */
  public async currentMarketAlert(alertId: string): Promise<MarketAlert | null> {
    if (!/^\d+$/u.test(alertId)) return null;
    const row = (await this.db.query<{ venue: string; product_type: string; symbol: string; audience: "owner" | "public";
      severity: string; payload: Record<string, unknown> }>(
      `SELECT venue,product_type,symbol,audience,severity,payload
         FROM vie_app.market_alerts
        WHERE alert_id=$1::bigint AND kind='volume_surge'`, [alertId])).rows[0];
    return row === undefined ? null : { venue: row.venue, productType: row.product_type, symbol: row.symbol,
      audience: row.audience, severity: row.severity, payload: row.payload };
  }

  /** Whether this user has already received this source alert. */
  public async hasSentVolumeAlert(userId: string, alertId: string, q: Queryable = this.db): Promise<boolean> {
    const row = (await q.query<{ delivered: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM vie_app.bot_messages m
           CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(m.body->'marketAlerts')='array' THEN m.body->'marketAlerts' ELSE '[]'::jsonb END
           ) AS item(value)
          WHERE m.user_id=$1
            AND m.event='market.volume_surge'
            AND m.state='sent'
            AND item.value->>'alertId'=$2
       ) AS delivered`, [userId, alertId])).rows[0];
    return row?.delivered === true;
  }

  public async markMarketAlertFannedOut(alertId: string, recipients: number, nowMs: number, q: Queryable): Promise<void> {
    await q.query("UPDATE vie_app.market_alerts SET fanned_out_at = $2, recipients = $3 WHERE alert_id = $1::bigint AND fanned_out_at IS NULL", [alertId, d(nowMs), recipients]);
  }

  /** Users holding the owner role. */
  public async ownerUserIds(q: Queryable = this.db): Promise<readonly string[]> {
    return (await q.query<{ user_id: string }>("SELECT user_id FROM vie_app.user_roles WHERE role = 'owner' ORDER BY user_id")).rows.map(r => r.user_id);
  }

  /** Users who could receive alerts at all: a chat, consent, not blocked, active. Entitlement and preferences are evaluated by the caller. */
  public async alertCandidates(): Promise<readonly string[]> {
    return (await this.db.query<{ user_id: string }>(
      `SELECT u.user_id FROM vie_app.users u JOIN vie_app.telegram_identities t ON t.user_id = u.user_id
        WHERE u.status = 'active' AND u.consent_version IS NOT NULL AND t.chat_id IS NOT NULL AND NOT t.bot_blocked ORDER BY u.user_id`)).rows.map(r => r.user_id);
  }

  /** Users whose purchase or trial grant ends within the window and who have not been told yet. */
  public async grantsEndingBetween(fromMs: number, toMs: number): Promise<readonly { readonly grantId: string; readonly userId: string; readonly endsAtMs: number; readonly kind: string }[]> {
    return (await this.db.query<{ grant_id: string; user_id: string; ends_at: Date; kind: string }>(
      "SELECT grant_id, user_id, ends_at, kind FROM vie_app.entitlement_grants WHERE revoked_at IS NULL AND ends_at > $1 AND ends_at <= $2 ORDER BY ends_at", [d(fromMs), d(toMs)])).rows
      .map(r => ({ grantId: r.grant_id, userId: r.user_id, endsAtMs: r.ends_at.getTime(), kind: r.kind }));
  }

  // -------------------------------------------------------------------------
  // Audit and admin reads
  // -------------------------------------------------------------------------
  public async audit(e: AuditEntry, q: Queryable = this.db, nowMs: number = Date.now()): Promise<void> {
    await q.query("INSERT INTO vie_app.audit_log (at, actor_kind, actor_id, action, entity, entity_id, request_id, detail) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)",
      [d(nowMs), e.actorKind, e.actorId, e.action, e.entity, e.entityId, e.requestId, JSON.stringify(e.detail ?? {})]);
  }

  public async auditPage(limit: number, beforeId: string | null): Promise<{ readonly items: readonly Record<string, unknown>[]; readonly nextCursor: string | null }> {
    const rows = (await this.db.query<{ audit_id: string; at: Date; actor_kind: string; actor_id: string | null; action: string; entity: string; entity_id: string | null; request_id: string | null }>(
      "SELECT audit_id::text, at, actor_kind, actor_id, action, entity, entity_id, request_id FROM vie_app.audit_log WHERE ($1::bigint IS NULL OR audit_id < $1::bigint) ORDER BY audit_id DESC LIMIT $2",
      [beforeId, limit + 1])).rows;
    const items = rows.slice(0, limit).map(r => ({ at: r.at.toISOString(), actor: r.actor_kind + (r.actor_id === null ? "" : ":" + r.actor_id), action: r.action, entity: r.entity, entityId: r.entity_id, requestId: r.request_id ?? "" }));
    return { items, nextCursor: rows.length > limit ? rows[limit - 1]!.audit_id : null };
  }

  public async searchUsers(qText: string | null, limit: number, afterUserId: string | null): Promise<readonly { readonly userId: string; readonly telegramUserId: string | null; readonly status: string; readonly createdAtMs: number }[]> {
    return (await this.db.query<{ user_id: string; telegram_user_id: string | null; status: string; created_at: Date }>(
      `SELECT u.user_id, t.telegram_user_id::text, u.status, u.created_at FROM vie_app.users u LEFT JOIN vie_app.telegram_identities t ON t.user_id = u.user_id
        WHERE ($1::text IS NULL OR u.user_id = $1 OR t.username ILIKE $1 OR t.telegram_user_id::text = $1) AND ($2::text IS NULL OR u.user_id > $2)
        ORDER BY u.user_id LIMIT $3`, [qText, afterUserId, limit])).rows
      .map(r => ({ userId: r.user_id, telegramUserId: r.telegram_user_id, status: r.status, createdAtMs: r.created_at.getTime() }));
  }
}
