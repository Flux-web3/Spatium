import type { NotificationType } from "./templates.js";

/**
 * Versioned notification eligibility and alert-deduplication policy. The
 * notification layer makes no trading decision: it only decides whether a
 * canonical domain event may be delivered, and records why when it may not.
 * A suppressed notification is still stored with its reason.
 *
 * Defaults are deliberately conservative: no strategy is approved (S05 is
 * research-only), no quiet hours are invented, risk events are never
 * suppressed for pacing reasons.
 */
export const NOTIFICATION_POLICY_VERSION = "spatium-notification-policy-v1";

export type Priority = "critical" | "high" | "medium" | "summary";

export interface NotificationPolicy {
  readonly version: string;
  /** Strategy versions the owner approved for live notifications (none by default). */
  readonly approvedStrategies: readonly { readonly id: string; readonly version: string }[];
  /** Identical alert content within this window is suppressed as a duplicate. */
  readonly dedupeWindowMs: number;
  /** Degraded states must persist this long before an alert is emitted (transient reconnects are not alerted). */
  readonly degradedDebounceMs: number;
  /** Failing states must persist this long before an alert is emitted. */
  readonly failingDebounceMs: number;
  /** Re-alert for an unchanged non-ok state after this long; null = never repeat. */
  readonly repeatAfterMs: number | null;
  /** Quiet hours only when explicitly configured; never applied to critical items. */
  readonly quietHoursUtc: { readonly startHour: number; readonly endHour: number } | null;
}

export const DEFAULT_NOTIFICATION_POLICY: NotificationPolicy = {
  version: NOTIFICATION_POLICY_VERSION,
  approvedStrategies: [],
  dedupeWindowMs: 15 * 60_000,
  degradedDebounceMs: 10 * 60_000,
  failingDebounceMs: 2 * 60_000,
  repeatAfterMs: null,
  quietHoursUtc: null
};

const PRIORITY: Readonly<Record<NotificationType, Priority>> = {
  system_status: "high", feed_health: "high", developing_setup: "summary", qualified_signal: "high", triggered_signal: "high",
  signal_invalidated: "high", signal_expired: "medium", stop_adjusted: "medium", partial_exit: "high", rule_exit: "high", stop_exit: "critical",
  final_outcome: "medium", suppression_notice: "summary", test_message: "summary"
};

const SIGNAL_TYPES: readonly NotificationType[] = ["developing_setup", "qualified_signal", "triggered_signal", "signal_invalidated", "signal_expired",
  "stop_adjusted", "partial_exit", "rule_exit", "stop_exit", "final_outcome"];

export interface EligibilityInput {
  readonly type: NotificationType;
  readonly recordClass: "production" | "test_only";
  readonly environment: string;
  /** exchange | synthetic | local_import; null for system alerts. */
  readonly dataClass: string | null;
  /** valid | degraded | stale | invalid | incomplete | unknown; system alerts: "not_applicable". */
  readonly dataQualityState: string;
  readonly strategy: { readonly id: string; readonly version: string } | null;
  readonly critical?: boolean;
}

export interface EligibilityDecision {
  readonly status: "pending" | "suppressed";
  readonly reason: string | null;
  readonly priority: Priority;
  readonly policyVersion: string;
}

export function evaluateEligibility(input: EligibilityInput, policy: NotificationPolicy = DEFAULT_NOTIFICATION_POLICY): EligibilityDecision {
  const priority: Priority = input.critical === true ? "critical" : PRIORITY[input.type];
  const suppress = (reason: string): EligibilityDecision => ({ status: "suppressed", reason, priority, policyVersion: policy.version });
  if (input.recordClass === "test_only" && input.environment === "production") return suppress("test_record_in_production");
  if (SIGNAL_TYPES.includes(input.type)) {
    if (input.strategy === null) return suppress("no_strategy_reference");
    if (!policy.approvedStrategies.some(s => s.id === input.strategy!.id && s.version === input.strategy!.version)) {
      return suppress("strategy_not_approved:" + input.strategy.id + "@" + input.strategy.version);
    }
    if (input.recordClass === "production" && input.dataClass !== "exchange") return suppress("non_exchange_data:" + String(input.dataClass));
    if (input.dataQualityState !== "valid") return suppress("data_quality_" + input.dataQualityState);
  }
  return { status: "pending", reason: null, priority, policyVersion: policy.version };
}

/** True when quiet hours apply to this item at this time (never for critical items). */
export function inQuietHours(priority: Priority, atMs: number, policy: NotificationPolicy): boolean {
  if (policy.quietHoursUtc === null || priority === "critical") return false;
  const h = new Date(atMs).getUTCHours();
  const { startHour: s, endHour: e } = policy.quietHoursUtc;
  return s <= e ? h >= s && h < e : h >= s || h < e;
}

export type HealthState = "ok" | "degraded" | "failing";

export interface AlertStateRecord {
  readonly currentState: HealthState;
  readonly stateSinceMs: number;
  readonly lastEmittedState: HealthState | null;
  readonly lastEmittedAtMs: number | null;
}

export interface AlertDecision {
  readonly transition: boolean;
  /** "alert" for a non-ok state, "recovery" for a confirmed return to ok. */
  readonly emit: "alert" | "recovery" | null;
  readonly suppressedReason: string | null;
  readonly next: AlertStateRecord;
}

/**
 * Durable alert deduplication. Emits once per sustained non-ok state (after
 * the debounce), once on confirmed recovery after an emitted alert, and
 * otherwise records why nothing was emitted.
 */
export function evaluateAlert(previous: AlertStateRecord | null, observed: HealthState, nowMs: number, policy: NotificationPolicy = DEFAULT_NOTIFICATION_POLICY): AlertDecision {
  const transition = previous === null || previous.currentState !== observed;
  const since = transition ? nowMs : previous.stateSinceMs;
  const base = { currentState: observed, stateSinceMs: since, lastEmittedState: previous?.lastEmittedState ?? null, lastEmittedAtMs: previous?.lastEmittedAtMs ?? null };
  if (observed === "ok") {
    if (base.lastEmittedState !== null && base.lastEmittedState !== "ok") {
      return { transition, emit: "recovery", suppressedReason: null, next: { ...base, lastEmittedState: "ok", lastEmittedAtMs: nowMs } };
    }
    return { transition, emit: null, suppressedReason: transition ? "recovered_without_prior_alert" : null, next: base };
  }
  const debounce = observed === "failing" ? policy.failingDebounceMs : policy.degradedDebounceMs;
  if (nowMs - since < debounce) return { transition, emit: null, suppressedReason: "debounce_" + observed, next: base };
  if (base.lastEmittedState === observed) {
    const due = policy.repeatAfterMs !== null && base.lastEmittedAtMs !== null && nowMs - base.lastEmittedAtMs >= policy.repeatAfterMs;
    if (!due) return { transition, emit: null, suppressedReason: "already_alerted", next: base };
  }
  return { transition, emit: "alert", suppressedReason: null, next: { ...base, lastEmittedState: observed, lastEmittedAtMs: nowMs } };
}
