import {
  DEFAULT_NOTIFICATION_POLICY,
  TEMPLATE_VERSION,
  evaluateAlert,
  evaluateEligibility,
  inQuietHours,
  nextRetryDelayMs,
  renderMessage,
  stateAfter,
  type ChannelSender,
  type HealthState,
  type NotificationPolicy,
  type NotificationType,
  type RenderInput
} from "@vie-mavi/notifications";
import {
  AlertRepository,
  LeaseLostError,
  OutboxRepository,
  type Database,
  type IntentWithoutSource
} from "@vie-mavi/persistence";

/**
 * Notification orchestration for the worker. It renders and delivers events
 * produced by the canonical domain; it never decides anything about signals,
 * and a delivery failure can never change signal, simulation or portfolio
 * state (delivery touches only outbox rows).
 */
export interface IntentRequest {
  readonly idempotencyKey: string;
  readonly render: RenderInput;
  readonly recipientKey: string;
  readonly recordClass: "production" | "test_only";
  readonly environment: string;
  readonly dataClass: string | null;
  readonly dataQualityState: string;
  readonly provenance: Record<string, unknown>;
  readonly alertKey?: string;
  readonly sourceKind: "signal_event" | "signal_issuance" | "system_alert" | "test";
  readonly critical?: boolean;
  readonly maxAttempts?: number;
}

/** Render + eligibility → an immutable intent (pending or suppressed-with-reason). */
export function buildIntent(req: IntentRequest, policy: NotificationPolicy = DEFAULT_NOTIFICATION_POLICY): IntentWithoutSource {
  const decision = evaluateEligibility({
    type: req.render.type, recordClass: req.recordClass, environment: req.environment, dataClass: req.dataClass,
    dataQualityState: req.dataQualityState, strategy: req.render.strategy ?? null, ...(req.critical === undefined ? {} : { critical: req.critical })
  }, policy);
  const rendered = renderMessage(req.render);
  return {
    idempotencyKey: req.idempotencyKey,
    sourceKind: req.sourceKind,
    alertKey: req.alertKey ?? null,
    strategyId: req.render.strategy?.id ?? null,
    strategyVersion: req.render.strategy?.version ?? null,
    notificationType: req.render.type,
    channel: "telegram",
    recipientKey: req.recipientKey,
    templateVersion: TEMPLATE_VERSION,
    priority: decision.priority,
    payload: { render: req.render, truncated: rendered.truncated },
    renderedText: rendered.text,
    recordClass: req.recordClass,
    dataQualityState: req.dataQualityState,
    dataClass: req.dataClass,
    sourceProvenance: req.provenance,
    deliveryPolicyVersion: decision.policyVersion,
    maxAttempts: req.maxAttempts ?? 5,
    initialStatus: decision.status,
    suppressionReason: decision.reason
  };
}

export interface DeliveryOptions {
  readonly workerId: string;
  readonly leaseMs: number;
  readonly batchSize: number;
  readonly minIntervalMs: number;
  readonly retry: { readonly baseMs: number; readonly maxMs: number };
  readonly policy?: NotificationPolicy;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Checked between items; when true, unsent claims are released (graceful shutdown). */
  readonly shouldStop?: () => boolean;
}

export interface DeliveryPassReport {
  readonly recovered: { readonly releasedUnsent: number; readonly markedUnknown: number };
  readonly claimed: number;
  readonly sent: number;
  readonly retryable: number;
  readonly permanent: number;
  readonly unknown: number;
  readonly deadLettered: number;
  readonly refused: number;
  readonly deferredQuietHours: number;
  readonly released: number;
  readonly leaseLost: number;
}

/** One bounded delivery pass. Uses the given sender (Telegram in production, the mock in tests). */
export async function runDeliveryPass(db: Database, sender: ChannelSender, o: DeliveryOptions): Promise<DeliveryPassReport> {
  const outbox = new OutboxRepository(db);
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const policy = o.policy ?? DEFAULT_NOTIFICATION_POLICY;
  const report = { claimed: 0, sent: 0, retryable: 0, permanent: 0, unknown: 0, deadLettered: 0, refused: 0, deferredQuietHours: 0, released: 0, leaseLost: 0 };
  const recovered = await outbox.recoverExpiredLeases(o.workerId);
  const claimed = await outbox.claim(o.workerId, o.leaseMs, o.batchSize);
  report.claimed = claimed.length;
  let lastSendAt = 0;
  for (const item of claimed) {
    if (o.shouldStop?.() === true) {
      if (await outbox.release(item.notificationId, item.leaseToken, o.workerId)) report.released += 1;
      continue;
    }
    if (inQuietHours(item.priority as "critical", now(), policy)) {
      if (await outbox.release(item.notificationId, item.leaseToken, o.workerId)) report.deferredQuietHours += 1;
      continue;
    }
    const message = { recipientKey: item.recipientKey, text: item.renderedText, recordClass: item.recordClass, dataClass: item.dataClass, eligible: true };
    const refusal = sender.refusal(message);
    const startedAt = now();
    try {
      if (refusal !== null) {
        await outbox.complete(item.notificationId, item.leaseToken, {
          workerId: o.workerId, adapter: sender.adapter, startedAtMs: startedAt, completedAtMs: now(), outcome: "refused_before_send",
          providerMessageId: null, httpStatus: null, safeErrorClass: refusal, retryAfterMs: null
        }, "permanent_failure", null);
        report.refused += 1;
        continue;
      }
      const wait = lastSendAt === 0 ? 0 : Math.max(0, lastSendAt + o.minIntervalMs - now());
      if (wait > 0) await sleep(wait);
      if (!(await outbox.renewLease(item.notificationId, item.leaseToken, o.leaseMs))) throw new LeaseLostError("lease expired before send");
      await outbox.markSending(item.notificationId, item.leaseToken, o.workerId);
      const outcome = await sender.send(message);
      lastSendAt = now();
      const attemptsUsed = item.attemptsUsed + 1;
      const next = stateAfter(outcome, attemptsUsed, item.maxAttempts);
      const retryAt = outcome.kind === "retryable_failure" && next === "retryable_failure"
        ? now() + nextRetryDelayMs(attemptsUsed, outcome.retryAfterMs, o.retry) : null;
      await outbox.complete(item.notificationId, item.leaseToken, {
        workerId: o.workerId, adapter: sender.adapter, startedAtMs: startedAt, completedAtMs: now(),
        outcome: outcome.kind, providerMessageId: outcome.kind === "sent" ? outcome.providerMessageId : null,
        httpStatus: "httpStatus" in outcome ? outcome.httpStatus : null, safeErrorClass: outcome.kind === "sent" ? null : outcome.errorClass,
        retryAfterMs: outcome.kind === "retryable_failure" ? outcome.retryAfterMs : null
      }, next, retryAt);
      if (next === "sent") report.sent += 1;
      else if (next === "retryable_failure") report.retryable += 1;
      else if (next === "permanent_failure") report.permanent += 1;
      else if (next === "delivery_unknown") report.unknown += 1;
      else if (next === "dead_letter") report.deadLettered += 1;
    } catch (error) {
      if (error instanceof LeaseLostError) { report.leaseLost += 1; continue; }
      throw error;
    }
  }
  return { recovered, ...report };
}

/** Dry run: what a pass would do, without claiming or sending anything. */
export async function previewDelivery(db: Database, sender: ChannelSender, limit: number): Promise<readonly Record<string, unknown>[]> {
  const rows = (await db.query<{ notification_id: string; notification_type: string; priority: string; recipient_key: string; rendered_text: string | null;
    record_class: "production" | "test_only"; data_class: string | null; delivery_status: string }>(
    `SELECT notification_id, notification_type, priority, recipient_key, rendered_text, record_class, data_class, delivery_status
       FROM vie.notification_outbox WHERE delivery_status IN ('pending', 'retryable_failure') AND next_attempt_at <= now()
      ORDER BY CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, next_attempt_at, created_at LIMIT $1`, [limit]
  )).rows;
  return rows.map(r => ({
    notificationId: r.notification_id, type: r.notification_type, priority: r.priority, recipient: r.recipient_key, status: r.delivery_status,
    wouldSend: sender.refusal({ recipientKey: r.recipient_key, text: r.rendered_text ?? "", recordClass: r.record_class, dataClass: r.data_class, eligible: true }) === null,
    refusal: sender.refusal({ recipientKey: r.recipient_key, text: r.rendered_text ?? "", recordClass: r.record_class, dataClass: r.data_class, eligible: true })
  }));
}

/**
 * Observe one component's health and, through the durable alert state,
 * record the transition / emitted / suppressed / recovery events and enqueue
 * a system-alert notification atomically when an alert is emitted.
 */
export async function observeHealth(db: Database, input: { alertKey: string; component: string; state: HealthState; detail: Record<string, unknown>;
  recipientKey: string; environment: string; nowMs: number; policy?: NotificationPolicy; recordClass?: "production" | "test_only" }): Promise<{ emitted: "alert" | "recovery" | null; suppressedReason: string | null; notificationId: string | null }> {
  const alerts = new AlertRepository(db);
  const outbox = new OutboxRepository(db);
  const policy = input.policy ?? DEFAULT_NOTIFICATION_POLICY;
  return db.withTransaction(async c => {
    const prev = await alerts.get(input.alertKey, c);
    const decision = evaluateAlert(prev === null ? null : prev, input.state, input.nowMs, policy);
    await alerts.save({ alertKey: input.alertKey, component: input.component, ...decision.next }, c);
    if (decision.transition) {
      await alerts.recordEvent({ alertKey: input.alertKey, event: "state_transition", fromState: prev?.currentState ?? null, toState: input.state, reason: "observed",
        notificationId: null, detail: input.detail }, c);
    }
    let notificationId: string | null = null;
    if (decision.emit !== null) {
      const type: NotificationType = "system_status";
      const intent = buildIntent({
        idempotencyKey: "alert:" + input.alertKey + ":" + decision.emit + ":" + input.state + ":" + input.nowMs,
        render: { type, occurredAtMs: input.nowMs, fields: { component: input.component, state: decision.emit === "recovery" ? "recovered (ok)" : input.state,
          detail: typeof input.detail["summary"] === "string" ? input.detail["summary"] : null }, testOnly: (input.recordClass ?? "production") === "test_only" },
        recipientKey: input.recipientKey, recordClass: input.recordClass ?? "production", environment: input.environment, dataClass: null,
        dataQualityState: "not_applicable", provenance: { alertKey: input.alertKey, component: input.component }, alertKey: input.alertKey,
        sourceKind: "system_alert", critical: input.state === "failing"
      }, policy);
      notificationId = (await outbox.enqueue({ ...intent, signalUuid: null, signalEventUuid: null }, c)).notificationId;
      await alerts.recordEvent({ alertKey: input.alertKey, event: decision.emit === "recovery" ? "recovery_confirmed" : "alert_emitted",
        fromState: prev?.currentState ?? null, toState: input.state, reason: decision.emit, notificationId, detail: input.detail }, c);
    } else if (decision.suppressedReason !== null && decision.transition) {
      // Recorded once per state change (not on every poll), so the history stays bounded.
      await alerts.recordEvent({ alertKey: input.alertKey, event: "alert_suppressed", fromState: prev?.currentState ?? null, toState: input.state,
        reason: decision.suppressedReason, notificationId: null, detail: input.detail }, c);
    }
    return { emitted: decision.emit, suppressedReason: decision.suppressedReason, notificationId };
  });
}
