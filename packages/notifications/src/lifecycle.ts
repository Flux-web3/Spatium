/**
 * Notification outbox lifecycle (mirrors vie.notification_transitions in
 * migration 007; a unit test asserts both stay identical).
 *
 * Delivery semantics: enqueueing is idempotent (one intent per idempotency
 * key), delivery is AT-LEAST-ONCE-CAPABLE with explicit duplicate-risk
 * handling — never exactly-once. The Telegram Bot API offers no idempotency
 * key for sendMessage, so a request that may have reached Telegram (timeout,
 * connection reset after send) becomes `delivery_unknown` and is never
 * retried automatically; an operator resolves it.
 */
export const NOTIFICATION_STATES = [
  "pending", "claimed", "sending", "sent", "retryable_failure", "permanent_failure", "delivery_unknown", "dead_letter", "suppressed", "cancelled"
] as const;
export type NotificationState = typeof NOTIFICATION_STATES[number];

export const NOTIFICATION_TRANSITIONS: readonly (readonly [NotificationState, NotificationState])[] = [
  ["pending", "claimed"], ["pending", "suppressed"], ["pending", "cancelled"],
  ["claimed", "claimed"], ["claimed", "sending"], ["claimed", "pending"], ["claimed", "suppressed"], ["claimed", "permanent_failure"],
  ["sending", "sent"], ["sending", "retryable_failure"], ["sending", "permanent_failure"], ["sending", "delivery_unknown"],
  ["retryable_failure", "claimed"], ["retryable_failure", "dead_letter"], ["retryable_failure", "cancelled"],
  ["permanent_failure", "dead_letter"],
  ["delivery_unknown", "sent"], ["delivery_unknown", "cancelled"], ["delivery_unknown", "pending"], ["delivery_unknown", "dead_letter"],
  ["dead_letter", "pending"], ["dead_letter", "cancelled"]
];

export const TERMINAL_STATES: readonly NotificationState[] = ["sent", "suppressed", "cancelled"];

export class NotificationTransitionError extends Error {
  public constructor(from: NotificationState, to: NotificationState) {
    super("Invalid notification transition " + from + " -> " + to);
    this.name = "NotificationTransitionError";
  }
}

export function canTransition(from: NotificationState, to: NotificationState): boolean {
  return NOTIFICATION_TRANSITIONS.some(([a, b]) => a === from && b === to);
}

export function assertTransition(from: NotificationState, to: NotificationState): void {
  if (!canTransition(from, to)) throw new NotificationTransitionError(from, to);
}

/** Outcome of one delivery attempt, as classified by a channel adapter. */
export type DeliveryOutcome =
  | { readonly kind: "sent"; readonly providerMessageId: string; readonly httpStatus: number }
  | { readonly kind: "retryable_failure"; readonly errorClass: string; readonly httpStatus: number | null; readonly retryAfterMs: number | null }
  | { readonly kind: "permanent_failure"; readonly errorClass: string; readonly httpStatus: number | null }
  | { readonly kind: "delivery_unknown"; readonly errorClass: string; readonly httpStatus: number | null }
  | { readonly kind: "refused_before_send"; readonly errorClass: string };

/** Next state after an attempt; retryable failures dead-letter once attempts are exhausted. */
export function stateAfter(outcome: DeliveryOutcome, attemptsUsed: number, maxAttempts: number): NotificationState {
  switch (outcome.kind) {
    case "sent": return "sent";
    case "delivery_unknown": return "delivery_unknown";
    case "permanent_failure": return "permanent_failure";
    case "refused_before_send": return "permanent_failure";
    case "retryable_failure": return attemptsUsed >= maxAttempts ? "dead_letter" : "retryable_failure";
  }
}

/** Bounded exponential backoff (honours a provider retry_after when larger). */
export function nextRetryDelayMs(attemptsUsed: number, retryAfterMs: number | null, policy: { baseMs: number; maxMs: number }): number {
  const backoff = Math.min(policy.maxMs, policy.baseMs * 2 ** Math.max(0, attemptsUsed - 1));
  return Math.min(policy.maxMs * 4, Math.max(backoff, retryAfterMs ?? 0));
}
