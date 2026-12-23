import { createHash } from "node:crypto";
import type pg from "pg";
import type { Database, Queryable } from "./database.js";

/**
 * Transactional notification outbox (VIE-002, migration 007). PostgreSQL is
 * the source of truth for notification intent and delivery state.
 *
 * - Enqueue is idempotent by idempotency key; the same key with different
 *   content is a conflict (never silently replaced).
 * - Claiming uses FOR UPDATE SKIP LOCKED with a lease token, owner and expiry.
 * - Every attempt is an append-only row; state history is recorded by the
 *   database trigger on every transition (valid transitions only).
 * - An expired lease on a CLAIMED row returns it to pending (nothing was
 *   sent); an expired lease on a SENDING row becomes delivery_unknown (the
 *   message may have reached Telegram) and is never retried automatically.
 */
export type OutboxState = "pending" | "claimed" | "sending" | "sent" | "retryable_failure" | "permanent_failure" | "delivery_unknown" | "dead_letter" | "suppressed" | "cancelled";

export interface NotificationIntent {
  readonly idempotencyKey: string;
  readonly sourceKind: "signal_event" | "signal_issuance" | "system_alert" | "test";
  readonly signalUuid: string | null;
  readonly signalEventUuid: string | null;
  readonly alertKey: string | null;
  readonly strategyId: string | null;
  readonly strategyVersion: string | null;
  readonly notificationType: string;
  readonly channel: "telegram";
  /** Approved recipient reference (e.g. "owner"); never a raw chat ID. */
  readonly recipientKey: string;
  readonly templateVersion: string;
  readonly priority: "critical" | "high" | "medium" | "summary";
  /** Immutable rendering input. */
  readonly payload: Record<string, unknown>;
  readonly renderedText: string;
  readonly recordClass: "production" | "test_only";
  readonly dataQualityState: string;
  readonly dataClass: string | null;
  readonly sourceProvenance: Record<string, unknown>;
  readonly deliveryPolicyVersion: string;
  readonly maxAttempts: number;
  /** pending, or suppressed with a reason (suppressed intents are still recorded). */
  readonly initialStatus: "pending" | "suppressed";
  readonly suppressionReason: string | null;
}

export interface ClaimedNotification {
  readonly notificationId: string;
  readonly leaseToken: string;
  readonly leaseExpiresAtMs: number;
  readonly notificationType: string;
  readonly recipientKey: string;
  readonly renderedText: string;
  readonly recordClass: "production" | "test_only";
  readonly dataClass: string | null;
  readonly priority: string;
  readonly attemptsUsed: number;
  readonly maxAttempts: number;
}

export interface AttemptRecord {
  readonly workerId: string;
  readonly adapter: string;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly outcome: "sent" | "retryable_failure" | "permanent_failure" | "delivery_unknown" | "refused_before_send";
  readonly providerMessageId: string | null;
  readonly httpStatus: number | null;
  readonly safeErrorClass: string | null;
  readonly retryAfterMs: number | null;
}

export class OutboxConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "OutboxConflictError";
  }
}

export class LeaseLostError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "LeaseLostError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v !== null && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : v));
}

const PRIORITY_RANK = "CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END";

async function setActor(c: Queryable, actor: string, reason: string | null = null): Promise<void> {
  await c.query("SELECT set_config('vie.actor', $1, true), set_config('vie.transition_reason', $2, true)", [actor, reason ?? ""]);
}

export class OutboxRepository {
  public constructor(private readonly db: Database) {}

  /**
   * Record a notification intent. Inside the caller's transaction when a
   * client is given (atomic with the signal event); idempotent per key.
   */
  public async enqueue(intent: NotificationIntent, client?: pg.PoolClient): Promise<{ notificationId: string; status: "created" | "duplicate" }> {
    const run = async (c: pg.PoolClient): Promise<{ notificationId: string; status: "created" | "duplicate" }> => {
      if (intent.initialStatus === "suppressed" && (intent.suppressionReason === null || intent.suppressionReason === "")) {
        throw new OutboxConflictError("A suppressed intent must carry its reason.");
      }
      const payloadHash = sha256(canonical(intent.payload));
      const renderedHash = sha256(intent.renderedText);
      await setActor(c, "enqueue");
      const inserted = await c.query<{ notification_id: string }>(
        `INSERT INTO vie.notification_outbox (signal_id, signal_event_id, notification_type, channel, recipient_key, template_version, idempotency_key,
           priority, notification_payload, delivery_status, source_kind, alert_key, strategy_id, strategy_version, record_class, data_quality_state,
           data_class, source_provenance, delivery_policy_version, rendered_text, rendered_sha256, payload_sha256, max_attempts, suppression_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19, $20, $21, $22, $23, $24)
         ON CONFLICT (idempotency_key) DO NOTHING RETURNING notification_id`,
        [intent.signalUuid, intent.signalEventUuid, intent.notificationType, intent.channel, intent.recipientKey, intent.templateVersion,
          intent.idempotencyKey, intent.priority, JSON.stringify(intent.payload), intent.initialStatus, intent.sourceKind, intent.alertKey,
          intent.strategyId, intent.strategyVersion, intent.recordClass, intent.dataQualityState, intent.dataClass,
          JSON.stringify(intent.sourceProvenance), intent.deliveryPolicyVersion, intent.renderedText, renderedHash, payloadHash, intent.maxAttempts,
          intent.suppressionReason]
      );
      if (inserted.rows[0] !== undefined) return { notificationId: inserted.rows[0].notification_id, status: "created" };
      const existing = (await c.query<{ notification_id: string; payload_sha256: string | null; rendered_sha256: string | null; recipient_key: string; notification_type: string }>(
        "SELECT notification_id, payload_sha256, rendered_sha256, recipient_key, notification_type FROM vie.notification_outbox WHERE idempotency_key = $1",
        [intent.idempotencyKey]
      )).rows[0]!;
      if (existing.payload_sha256 !== payloadHash || existing.rendered_sha256 !== renderedHash || existing.recipient_key !== intent.recipientKey
        || existing.notification_type !== intent.notificationType) {
        throw new OutboxConflictError("Idempotency key " + intent.idempotencyKey + " already exists with different content.");
      }
      return { notificationId: existing.notification_id, status: "duplicate" };
    };
    return client === undefined ? this.db.withTransaction(run) : run(client);
  }

  /** Atomically claim up to `limit` runnable items (pending, or retryable and due). */
  public async claim(workerId: string, leaseMs: number, limit: number): Promise<readonly ClaimedNotification[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError("limit must be 1..100");
    return this.db.withTransaction(async c => {
      await setActor(c, workerId, "claimed");
      const rows = (await c.query<{ notification_id: string; lease_token: string; lease_expires_at: Date; notification_type: string; recipient_key: string;
        rendered_text: string | null; record_class: "production" | "test_only"; data_class: string | null; priority: string; retry_count: number; max_attempts: number;
        rank: number; next_us: string; created_us: string }>(
        `UPDATE vie.notification_outbox o SET delivery_status = 'claimed', lease_token = gen_random_uuid(), lease_owner = $1,
                lease_expires_at = now() + ($2 || ' milliseconds')::interval, claimed_at = now()
          WHERE o.notification_id IN (
            SELECT notification_id FROM vie.notification_outbox
             WHERE delivery_status IN ('pending', 'retryable_failure') AND next_attempt_at <= now()
             ORDER BY ${PRIORITY_RANK}, next_attempt_at, created_at
             FOR UPDATE SKIP LOCKED LIMIT $3)
          RETURNING o.notification_id, o.lease_token, o.lease_expires_at, o.notification_type, o.recipient_key, o.rendered_text, o.record_class,
                    o.data_class, o.priority, o.retry_count, o.max_attempts, (${PRIORITY_RANK.replace(/priority/gu, "o.priority")}) AS rank,
                    (extract(epoch FROM o.next_attempt_at) * 1000000)::bigint::text AS next_us, (extract(epoch FROM o.created_at) * 1000000)::bigint::text AS created_us`,
        [workerId, String(leaseMs), limit]
      )).rows;
      // UPDATE ... RETURNING does not preserve the subquery order: deliver in priority, due-time, creation order.
      // Compare PostgreSQL's microsecond timestamps exactly; JS Dates keep only milliseconds, so items created in the
      // same millisecond would otherwise fall through to the random notification_id and be delivered out of order.
      const us = (a: string, b: string): number => { const d = BigInt(a) - BigInt(b); return d < 0n ? -1 : d > 0n ? 1 : 0; };
      rows.sort((x, y) => x.rank - y.rank || us(x.next_us, y.next_us) || us(x.created_us, y.created_us)
        || x.notification_id.localeCompare(y.notification_id));
      return rows.map(r => ({
        notificationId: r.notification_id, leaseToken: r.lease_token, leaseExpiresAtMs: r.lease_expires_at.getTime(), notificationType: r.notification_type,
        recipientKey: r.recipient_key, renderedText: r.rendered_text ?? "", recordClass: r.record_class, dataClass: r.data_class, priority: r.priority,
        attemptsUsed: r.retry_count, maxAttempts: r.max_attempts
      }));
    });
  }

  /** Extend a valid, unexpired lease. */
  public async renewLease(notificationId: string, leaseToken: string, leaseMs: number): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE vie.notification_outbox SET lease_expires_at = now() + ($3 || ' milliseconds')::interval
        WHERE notification_id = $1 AND lease_token = $2 AND delivery_status IN ('claimed', 'sending') AND lease_expires_at > now()`,
      [notificationId, leaseToken, String(leaseMs)]
    );
    return (r.rowCount ?? 0) === 1;
  }

  /** claimed → sending, immediately before the external request. Requires a valid lease. */
  public async markSending(notificationId: string, leaseToken: string, workerId: string): Promise<void> {
    await this.db.withTransaction(async c => {
      await setActor(c, workerId, "sending");
      const r = await c.query(
        `UPDATE vie.notification_outbox SET delivery_status = 'sending'
          WHERE notification_id = $1 AND lease_token = $2 AND delivery_status = 'claimed' AND lease_expires_at > now()`,
        [notificationId, leaseToken]
      );
      if ((r.rowCount ?? 0) !== 1) throw new LeaseLostError("Lease not held for " + notificationId);
    });
  }

  /** Release a claim without sending (graceful shutdown): claimed → pending. */
  public async release(notificationId: string, leaseToken: string, workerId: string): Promise<boolean> {
    return this.db.withTransaction(async c => {
      await setActor(c, workerId, "released_unsent");
      const r = await c.query(
        `UPDATE vie.notification_outbox SET delivery_status = 'pending', lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL
          WHERE notification_id = $1 AND lease_token = $2 AND delivery_status = 'claimed'`,
        [notificationId, leaseToken]
      );
      return (r.rowCount ?? 0) === 1;
    });
  }

  /**
   * Record the attempt and move to the outcome's state in one transaction.
   * Idempotent: a repeated acknowledgement for the same lease returns
   * "duplicate_ack" without writing anything.
   */
  public async complete(notificationId: string, leaseToken: string, attempt: AttemptRecord, next: OutboxState, nextAttemptAtMs: number | null): Promise<"recorded" | "duplicate_ack"> {
    return this.db.withTransaction(async c => {
      await setActor(c, attempt.workerId, attempt.safeErrorClass ?? attempt.outcome);
      const row = (await c.query<{ delivery_status: OutboxState; lease_token: string | null; retry_count: number }>(
        "SELECT delivery_status, lease_token, retry_count FROM vie.notification_outbox WHERE notification_id = $1 FOR UPDATE", [notificationId]
      )).rows[0];
      if (row === undefined) throw new LeaseLostError("Unknown notification " + notificationId);
      if (row.lease_token !== leaseToken) {
        const prior = await c.query("SELECT 1 FROM vie.notification_attempts WHERE notification_id = $1 AND lease_token = $2", [notificationId, leaseToken]);
        if ((prior.rowCount ?? 0) > 0) return "duplicate_ack";
        throw new LeaseLostError("Lease " + leaseToken + " no longer held for " + notificationId);
      }
      const expected = attempt.outcome === "refused_before_send" ? "claimed" : "sending";
      if (row.delivery_status !== expected) throw new LeaseLostError("Notification " + notificationId + " is " + row.delivery_status + ", expected " + expected);
      const sequence = row.retry_count + 1;
      const recorded: OutboxState = next === "dead_letter" ? (attempt.outcome === "retryable_failure" ? "retryable_failure" : "permanent_failure") : next;
      await c.query(
        `INSERT INTO vie.notification_attempts (notification_id, attempted_at, outcome, provider_message_id, provider_error_code, provider_response_metadata,
           attempt_sequence, worker_id, lease_token, lease_expires_at, started_at, completed_at, http_status, safe_error_class, retry_after_ms,
           delivery_uncertain, adapter)
         SELECT $1, $2, $3, $4, $5, '{}'::jsonb, $6, $7, $8, lease_expires_at, $9, $2, $10, $5, $11, $12, $13
           FROM vie.notification_outbox WHERE notification_id = $1`,
        [notificationId, new Date(attempt.completedAtMs), attempt.outcome, attempt.providerMessageId, attempt.safeErrorClass, sequence, attempt.workerId,
          leaseToken, new Date(attempt.startedAtMs), attempt.httpStatus, attempt.retryAfterMs, attempt.outcome === "delivery_unknown", attempt.adapter]
      );
      await c.query(
        `UPDATE vie.notification_outbox SET delivery_status = $2, lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, retry_count = $3,
                provider_message_id = coalesce($4::text, provider_message_id), sent_at = CASE WHEN $2::text = 'sent' THEN now() ELSE sent_at END,
                failure_class = $5::text, last_error_code = $5::text, last_error_at = CASE WHEN $5::text IS NULL THEN last_error_at ELSE now() END,
                next_attempt_at = coalesce($6::timestamptz, next_attempt_at),
                delivery_uncertain_since = CASE WHEN $2::text = 'delivery_unknown' THEN now() ELSE delivery_uncertain_since END
          WHERE notification_id = $1`,
        [notificationId, recorded, sequence, attempt.providerMessageId, attempt.safeErrorClass, nextAttemptAtMs === null ? null : new Date(nextAttemptAtMs)]
      );
      // Dead-lettering is always a second, recorded step after the failure itself.
      if (recorded === "permanent_failure" || next === "dead_letter") {
        await setActor(c, attempt.workerId, recorded === "permanent_failure" ? "permanent_failure_dead_lettered" : "retries_exhausted_dead_lettered");
        await c.query("UPDATE vie.notification_outbox SET delivery_status = 'dead_letter' WHERE notification_id = $1", [notificationId]);
      }
      return "recorded";
    });
  }

  /**
   * Recover crashed workers' leases. claimed+expired → pending (never sent);
   * sending+expired → delivery_unknown (may have been sent; never resent automatically).
   */
  public async recoverExpiredLeases(actor: string): Promise<{ releasedUnsent: number; markedUnknown: number }> {
    return this.db.withTransaction(async c => {
      await setActor(c, actor, "lease_expired_unsent");
      const released = await c.query(
        `UPDATE vie.notification_outbox SET delivery_status = 'pending', lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL
          WHERE delivery_status = 'claimed' AND lease_expires_at <= now()`
      );
      await setActor(c, actor, "lease_expired_while_sending");
      const unknown = await c.query(
        `UPDATE vie.notification_outbox SET delivery_status = 'delivery_unknown', lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
                delivery_uncertain_since = now(), failure_class = 'lease_expired_while_sending'
          WHERE delivery_status = 'sending' AND lease_expires_at <= now()`
      );
      return { releasedUnsent: released.rowCount ?? 0, markedUnknown: unknown.rowCount ?? 0 };
    });
  }

  /**
   * Operator resolution of an uncertain delivery, after checking the
   * recipient's Telegram chat. Audited (state event + audit event).
   */
  public async resolveUnknown(notificationId: string, resolution: "confirmed_delivered" | "confirmed_not_delivered_resend" | "abandon_without_resend",
    actor: string, note: string): Promise<OutboxState> {
    if (note.trim().length < 5) throw new OutboxConflictError("A resolution note is required.");
    const next: OutboxState = resolution === "confirmed_delivered" ? "sent" : resolution === "confirmed_not_delivered_resend" ? "pending" : "cancelled";
    return this.db.withTransaction(async c => {
      await setActor(c, actor, "operator:" + resolution);
      const r = await c.query(
        `UPDATE vie.notification_outbox SET delivery_status = $2, resolution = $3, resolved_by = $4, resolved_at = now(),
                next_attempt_at = CASE WHEN $2 = 'pending' THEN now() ELSE next_attempt_at END
          WHERE notification_id = $1 AND delivery_status = 'delivery_unknown'`,
        [notificationId, next, resolution + ": " + note, actor]
      );
      if ((r.rowCount ?? 0) !== 1) throw new OutboxConflictError("Notification " + notificationId + " is not in delivery_unknown.");
      await c.query(
        "INSERT INTO vie.audit_events (actor_key, event_type, entity_type, entity_id, event_payload) VALUES ($1, 'notification_unknown_resolved', 'notification', $2, $3::jsonb)",
        [actor, notificationId, JSON.stringify({ resolution, note })]
      );
      return next;
    });
  }

  /** Operator retry: dead_letter → pending, or make a retryable item due now. Audited. */
  public async retry(notificationId: string, actor: string, note: string): Promise<OutboxState> {
    return this.db.withTransaction(async c => {
      await setActor(c, actor, "operator_retry");
      const row = (await c.query<{ delivery_status: OutboxState; failure_class: string | null }>(
        "SELECT delivery_status, failure_class FROM vie.notification_outbox WHERE notification_id = $1 FOR UPDATE", [notificationId]
      )).rows[0];
      if (row === undefined) throw new OutboxConflictError("Unknown notification " + notificationId);
      if (row.delivery_status === "dead_letter") {
        if (row.failure_class === "authentication_failed") throw new OutboxConflictError("Fix the bot authentication before retrying; refusing.");
        await c.query("UPDATE vie.notification_outbox SET delivery_status = 'pending', next_attempt_at = now(), retry_count = 0 WHERE notification_id = $1", [notificationId]);
      } else if (row.delivery_status === "retryable_failure") {
        await c.query("UPDATE vie.notification_outbox SET next_attempt_at = now() WHERE notification_id = $1", [notificationId]);
      } else {
        throw new OutboxConflictError("Only dead_letter or retryable_failure items can be retried (state " + row.delivery_status + "). delivery_unknown needs resolve-unknown.");
      }
      await c.query(
        "INSERT INTO vie.audit_events (actor_key, event_type, entity_type, entity_id, event_payload) VALUES ($1, 'notification_retry', 'notification', $2, $3::jsonb)",
        [actor, notificationId, JSON.stringify({ from: row.delivery_status, note })]
      );
      return row.delivery_status === "dead_letter" ? "pending" : "retryable_failure";
    });
  }

  public async status(): Promise<Record<string, unknown>> {
    const counts = (await this.db.query<{ delivery_status: string; n: string }>(
      "SELECT delivery_status, count(*)::text AS n FROM vie.notification_outbox GROUP BY delivery_status ORDER BY 1"
    )).rows;
    const extra = (await this.db.query<{ oldest_pending: Date | null; expired_leases: string; last_sent: Date | null; unknown_oldest: Date | null }>(
      `SELECT (SELECT min(created_at) FROM vie.notification_outbox WHERE delivery_status IN ('pending', 'retryable_failure')) AS oldest_pending,
              (SELECT count(*) FROM vie.notification_outbox WHERE delivery_status IN ('claimed', 'sending') AND lease_expires_at <= now())::text AS expired_leases,
              (SELECT max(sent_at) FROM vie.notification_outbox WHERE delivery_status = 'sent') AS last_sent,
              (SELECT min(delivery_uncertain_since) FROM vie.notification_outbox WHERE delivery_status = 'delivery_unknown') AS unknown_oldest`
    )).rows[0]!;
    const byState: Record<string, number> = {};
    for (const r of counts) byState[r.delivery_status] = Number(r.n);
    return {
      byState,
      oldestPendingAt: extra.oldest_pending?.toISOString() ?? null,
      oldestPendingAgeMs: extra.oldest_pending === null ? null : Date.now() - extra.oldest_pending.getTime(),
      expiredLeases: Number(extra.expired_leases),
      lastSuccessfulDeliveryAt: extra.last_sent?.toISOString() ?? null,
      oldestDeliveryUnknownAt: extra.unknown_oldest?.toISOString() ?? null
    };
  }

  /** Full evidence for one item: intent (no chat ID exists in the database), attempts and state history. */
  public async inspect(notificationId: string): Promise<Record<string, unknown> | null> {
    const row = (await this.db.query(
      `SELECT notification_id, idempotency_key, source_kind, alert_key, strategy_id, strategy_version, notification_type, channel, recipient_key, template_version,
              priority, record_class, data_quality_state, data_class, source_provenance, delivery_policy_version, delivery_status, suppression_reason,
              failure_class, retry_count, max_attempts, next_attempt_at, provider_message_id, sent_at, delivery_uncertain_since, resolution, resolved_by,
              resolved_at, rendered_sha256, payload_sha256, created_at, updated_at
         FROM vie.notification_outbox WHERE notification_id = $1`, [notificationId]
    )).rows[0];
    if (row === undefined) return null;
    const attempts = (await this.db.query(
      `SELECT attempt_sequence, worker_id, adapter, outcome, http_status, safe_error_class, retry_after_ms, delivery_uncertain, provider_message_id,
              started_at, completed_at FROM vie.notification_attempts WHERE notification_id = $1 ORDER BY attempt_sequence`, [notificationId]
    )).rows;
    const history = (await this.db.query(
      "SELECT from_state, to_state, actor, reason, occurred_at FROM vie.notification_state_events WHERE notification_id = $1 ORDER BY state_event_id", [notificationId]
    )).rows;
    return { ...row, attempts, history };
  }

  public async list(state: OutboxState, limit = 50): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query(
      `SELECT notification_id, notification_type, priority, record_class, delivery_status, failure_class, suppression_reason, retry_count, created_at, updated_at
         FROM vie.notification_outbox WHERE delivery_status = $1 ORDER BY created_at LIMIT $2`, [state, limit]
    )).rows;
  }

  /** Consistency checks between outbox rows, attempts and state history. Empty `problems` = consistent. */
  public async reconcile(): Promise<{ checked: number; problems: readonly { notificationId: string; problem: string }[] }> {
    const rows = (await this.db.query<{ notification_id: string; problem: string }>(
      `WITH a AS (SELECT notification_id, count(*) AS n, count(*) FILTER (WHERE outcome = 'sent') AS sent_n, max(attempt_sequence) AS max_seq
                    FROM vie.notification_attempts GROUP BY notification_id),
            h AS (SELECT DISTINCT ON (notification_id) notification_id, to_state FROM vie.notification_state_events ORDER BY notification_id, state_event_id DESC)
       SELECT o.notification_id, p.problem FROM vie.notification_outbox o
         LEFT JOIN a ON a.notification_id = o.notification_id
         LEFT JOIN h ON h.notification_id = o.notification_id
         CROSS JOIN LATERAL (VALUES
           (CASE WHEN o.delivery_status = 'sent' AND coalesce(a.sent_n, 0) = 0 AND o.resolution IS NULL THEN 'sent_without_success_attempt' END),
           (CASE WHEN coalesce(a.n, 0) > 0 AND a.max_seq <> a.n THEN 'attempt_sequence_gap' END),
           (CASE WHEN o.delivery_status NOT IN ('pending', 'dead_letter') AND coalesce(a.n, 0) <> o.retry_count AND o.resolution IS NULL THEN 'attempt_count_mismatch' END),
           (CASE WHEN h.to_state IS DISTINCT FROM o.delivery_status THEN 'state_history_mismatch' END),
           (CASE WHEN o.delivery_status IN ('claimed', 'sending') AND o.lease_expires_at <= now() THEN 'expired_lease' END),
           (CASE WHEN coalesce(a.sent_n, 0) > 1 THEN 'multiple_successful_sends' END)
         ) AS p(problem)
        WHERE p.problem IS NOT NULL ORDER BY 1, 2`
    )).rows;
    const checked = Number((await this.db.query<{ n: string }>("SELECT count(*)::text AS n FROM vie.notification_outbox")).rows[0]!.n);
    return { checked, problems: rows.map(r => ({ notificationId: r.notification_id, problem: r.problem })) };
  }
}

// ---------------------------------------------------------------------------
// Operational alert state (durable deduplication)
// ---------------------------------------------------------------------------
export interface StoredAlertState {
  readonly alertKey: string;
  readonly component: string;
  readonly currentState: "ok" | "degraded" | "failing";
  readonly stateSinceMs: number;
  readonly lastEmittedState: "ok" | "degraded" | "failing" | null;
  readonly lastEmittedAtMs: number | null;
}

export class AlertRepository {
  public constructor(private readonly db: Database) {}

  public async get(alertKey: string, c: Queryable = this.db): Promise<StoredAlertState | null> {
    const r = (await c.query<{ alert_key: string; component: string; current_state: "ok"; state_since: Date; last_emitted_state: "ok" | null; last_emitted_at: Date | null }>(
      "SELECT alert_key, component, current_state, state_since, last_emitted_state, last_emitted_at FROM vie.operational_alert_state WHERE alert_key = $1 FOR UPDATE",
      [alertKey]
    )).rows[0];
    return r === undefined ? null : { alertKey: r.alert_key, component: r.component, currentState: r.current_state, stateSinceMs: r.state_since.getTime(),
      lastEmittedState: r.last_emitted_state, lastEmittedAtMs: r.last_emitted_at?.getTime() ?? null };
  }

  public async save(s: StoredAlertState, c: Queryable): Promise<void> {
    await c.query(
      `INSERT INTO vie.operational_alert_state (alert_key, component, current_state, state_since, last_emitted_state, last_emitted_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (alert_key) DO UPDATE SET current_state = EXCLUDED.current_state, state_since = EXCLUDED.state_since,
         last_emitted_state = EXCLUDED.last_emitted_state, last_emitted_at = EXCLUDED.last_emitted_at, updated_at = now()`,
      [s.alertKey, s.component, s.currentState, new Date(s.stateSinceMs), s.lastEmittedState, s.lastEmittedAtMs === null ? null : new Date(s.lastEmittedAtMs)]
    );
  }

  public async recordEvent(e: { alertKey: string; event: "state_transition" | "alert_emitted" | "alert_suppressed" | "recovery_confirmed"; fromState: string | null;
    toState: string; reason: string; notificationId: string | null; detail: Record<string, unknown> }, c: Queryable): Promise<void> {
    await c.query(
      `INSERT INTO vie.operational_alert_events (alert_key, event, from_state, to_state, reason, notification_id, detail) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [e.alertKey, e.event, e.fromState, e.toState, e.reason, e.notificationId, JSON.stringify(e.detail)]
    );
  }

  public async events(alertKey: string): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query("SELECT event, from_state, to_state, reason, notification_id, occurred_at FROM vie.operational_alert_events WHERE alert_key = $1 ORDER BY alert_event_id", [alertKey])).rows;
  }
}
