import { TIMEFRAME_MS, type CandleTimeframe } from "./candle.js";
import { assertTradeTimeframe } from "./trading-timeframe.js";
import type { ProductType, Venue } from "./market-data.js";
import { dec, decAdd, decCmp, decSub } from "./signed-decimal.js";

/**
 * Typed, append-only lifecycle of an informational (simulated) signal.
 *
 * - The issuance record is immutable; the initial stop never changes.
 * - Every later change is an event with a strictly increasing sequence
 *   number and a unique event ID (idempotency key).
 * - The current effective stop is derived: initial stop, then each valid
 *   stop_adjusted event in order.
 * - Rule-based exits, stop hits, expiry, invalidation and cancellation are
 *   distinct terminal outcomes with explicit reasons.
 * - Partial exits reduce the remaining simulated quantity; the total closed
 *   quantity can never exceed the issued quantity.
 *
 * These events describe a hypothetical signal. They never represent or
 * trigger real orders.
 */

export const SIGNAL_LIFECYCLE_VERSION = "vie-signal-lifecycle-v1";

export type SignalLifecycleState =
  | "qualified" // issued, awaiting the simulated entry
  | "active" // simulated entry filled
  | "stopped" // terminal: stop hit
  | "exited" // terminal: rule-based exit (never a stop)
  | "expired" // terminal: entry window elapsed without entry
  | "invalidated" // terminal: setup invalidated before entry
  | "cancelled"; // terminal: withdrawn before entry (e.g. data invalid)

export const TERMINAL_SIGNAL_STATES: readonly SignalLifecycleState[] = ["stopped", "exited", "expired", "invalidated", "cancelled"];

export function isTerminalSignalState(state: SignalLifecycleState): boolean {
  return TERMINAL_SIGNAL_STATES.includes(state);
}

export interface SignalIssuance {
  readonly signalId: string;
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly configHash: string;
  readonly venue: Venue;
  readonly productType: ProductType;
  readonly symbol: string;
  readonly timeframe: CandleTimeframe;
  readonly direction: "long";
  /** Time the signal became observable (source candle close + latency). */
  readonly issuedAtMs: number;
  readonly sourceCandleOpenTimeMs: number;
  /** Reference price at issuance (source candle close); not a fill. */
  readonly entryReferencePrice: string;
  readonly initialStopPrice: string;
  /** Normalised simulated quantity (default "1"). */
  readonly quantity: string;
  /** Latest time the simulated entry may occur. */
  readonly entryDeadlineMs: number;
  readonly dataSnapshotRef: string;
}

interface EventBase {
  readonly eventId: string;
  readonly sequence: number;
  readonly occurredAtMs: number;
  readonly sourceCandleOpenTimeMs: number | null;
}

export type StopKind = "initial" | "trailing";

export type SignalEvent =
  | (EventBase & {
      readonly type: "entry_filled";
      readonly referencePrice: string;
      readonly fillPrice: string;
    })
  | (EventBase & {
      readonly type: "stop_adjusted";
      readonly previousStop: string;
      readonly newStop: string;
      readonly reason: string;
      readonly rule: string;
      /** Price at the time of the decision (source candle close). */
      readonly referencePrice: string;
    })
  | (EventBase & {
      readonly type: "partial_exit";
      readonly quantity: string;
      readonly remainingQuantity: string;
      readonly referencePrice: string;
      readonly fillPrice: string;
      readonly reason: string;
    })
  | (EventBase & {
      readonly type: "stop_hit";
      readonly stopKind: StopKind;
      readonly stopPrice: string;
      readonly fillPrice: string;
      readonly quantity: string;
      /**
       * Execution reference when it differs from the stop: a candle that
       * gaps through the stop executes from its (lower) open. Present only
       * in that case (then strictly below the stop); absent means the
       * reference is the stop price itself.
       */
      readonly referencePrice?: string;
    })
  | (EventBase & {
      readonly type: "rule_exit";
      readonly reason: string;
      readonly referencePrice: string;
      readonly fillPrice: string;
      readonly quantity: string;
    })
  | (EventBase & { readonly type: "expired"; readonly reason: string })
  | (EventBase & { readonly type: "invalidated"; readonly reason: string })
  | (EventBase & { readonly type: "cancelled"; readonly reason: string });

export type SignalEventType = SignalEvent["type"];

export const SIGNAL_EVENT_TYPES: readonly SignalEventType[] = [
  "entry_filled", "stop_adjusted", "partial_exit", "stop_hit", "rule_exit", "expired", "invalidated", "cancelled"
];

export interface ExitRecord {
  readonly eventId: string;
  readonly kind: "partial_exit" | "stop_hit" | "rule_exit";
  readonly occurredAtMs: number;
  readonly quantity: string;
  readonly fillPrice: string;
  readonly referencePrice: string;
  readonly reason: string;
}

export interface SignalLifecycleView {
  readonly issuance: SignalIssuance;
  readonly state: SignalLifecycleState;
  readonly currentStop: string;
  readonly stopAdjustments: readonly Extract<SignalEvent, { type: "stop_adjusted" }>[];
  readonly entry: { readonly occurredAtMs: number; readonly fillPrice: string; readonly referencePrice: string } | null;
  readonly exits: readonly ExitRecord[];
  readonly closedQuantity: string;
  readonly remainingQuantity: string;
  readonly terminalReason: string | null;
  readonly terminalAtMs: number | null;
  readonly lastSequence: number;
  readonly lastEventAtMs: number;
  readonly lastStopSourceCandleOpenTimeMs: number | null;
  readonly eventFingerprints: ReadonlyMap<string, string>;
}

export class SignalLifecycleError extends Error {
  public readonly code: string;
  public constructor(code: string, message: string) {
    super(code + ": " + message);
    this.name = "SignalLifecycleError";
    this.code = code;
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().filter(key => record[key] !== undefined)
    .map(key => JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}";
}

export function signalEventFingerprint(event: SignalEvent): string {
  return canonical(event);
}

function positive(value: string, field: string): void {
  let ok = false;
  try {
    ok = decCmp(value, "0") > 0;
  } catch {
    ok = false;
  }
  if (!ok) throw new SignalLifecycleError("invalid_value", field + " must be a positive decimal.");
}

function nonEmpty(value: string, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SignalLifecycleError("missing_evidence", field + " is required.");
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/**
 * Strict issuance boundary for new SPATIUM trade signals.
 * Legacy issueSignal remains available for archived historical records only.
 */
export function issueTradeSignal(issuance: SignalIssuance): SignalLifecycleView {
  const timeframe = assertTradeTimeframe(issuance.timeframe);
  const durationMs = TIMEFRAME_MS[timeframe];
  if (!Number.isSafeInteger(issuance.sourceCandleOpenTimeMs) || issuance.sourceCandleOpenTimeMs < 0 ||
      issuance.sourceCandleOpenTimeMs % durationMs !== 0) {
    throw new SignalLifecycleError("invalid_time", "Trade signal source candle must be aligned to the selected permitted timeframe.");
  }
  if (!Number.isSafeInteger(issuance.issuedAtMs) ||
      issuance.issuedAtMs < issuance.sourceCandleOpenTimeMs + durationMs) {
    throw new SignalLifecycleError("premature_issuance", "Trade signals can only be issued after the selected source candle has fully closed.");
  }
  return issueSignal(issuance);
}

/** Validate an issuance record and start a lifecycle. */
export function issueSignal(issuance: SignalIssuance): SignalLifecycleView {
  nonEmpty(issuance.signalId, "signalId");
  nonEmpty(issuance.strategyId, "strategyId");
  nonEmpty(issuance.strategyVersion, "strategyVersion");
  nonEmpty(issuance.configHash, "configHash");
  nonEmpty(issuance.dataSnapshotRef, "dataSnapshotRef");
  if (issuance.direction !== "long") throw new SignalLifecycleError("unsupported_direction", "Only long signals are supported in this build.");
  positive(issuance.entryReferencePrice, "entryReferencePrice");
  positive(issuance.initialStopPrice, "initialStopPrice");
  positive(issuance.quantity, "quantity");
  if (decCmp(issuance.initialStopPrice, issuance.entryReferencePrice) >= 0) {
    throw new SignalLifecycleError("invalid_stop", "A long signal's initial stop must be below its entry reference.");
  }
  if (!Number.isSafeInteger(issuance.issuedAtMs) || !Number.isSafeInteger(issuance.sourceCandleOpenTimeMs) ||
    issuance.sourceCandleOpenTimeMs >= issuance.issuedAtMs) {
    throw new SignalLifecycleError("invalid_time", "Issuance must follow the source candle open time.");
  }
  if (!Number.isSafeInteger(issuance.entryDeadlineMs) || issuance.entryDeadlineMs < issuance.issuedAtMs) {
    throw new SignalLifecycleError("invalid_time", "Entry deadline cannot precede issuance.");
  }
  const frozen = deepFreeze({ ...issuance, quantity: dec(issuance.quantity) });
  return {
    issuance: frozen,
    state: "qualified",
    currentStop: dec(issuance.initialStopPrice),
    stopAdjustments: [],
    entry: null,
    exits: [],
    closedQuantity: "0",
    remainingQuantity: frozen.quantity,
    terminalReason: null,
    terminalAtMs: null,
    lastSequence: 0,
    lastEventAtMs: issuance.issuedAtMs,
    lastStopSourceCandleOpenTimeMs: issuance.sourceCandleOpenTimeMs,
    eventFingerprints: new Map()
  };
}

export type ApplyResult =
  | { readonly status: "applied"; readonly view: SignalLifecycleView }
  | { readonly status: "duplicate"; readonly view: SignalLifecycleView };

function requireState(view: SignalLifecycleView, allowed: readonly SignalLifecycleState[], type: string): void {
  if (!allowed.includes(view.state)) {
    throw new SignalLifecycleError("invalid_transition", type + " is not allowed in state " + view.state + ".");
  }
}

/**
 * Apply one event. Duplicate delivery of an already-applied event (same ID,
 * identical content) is a no-op; a reused ID with different content, a
 * stale/out-of-order sequence, an event after a terminal state or an invalid
 * value fails closed.
 */
export function applySignalEvent(view: SignalLifecycleView, event: SignalEvent): ApplyResult {
  nonEmpty(event.eventId, "eventId");
  const fingerprint = signalEventFingerprint(event);
  const previous = view.eventFingerprints.get(event.eventId);
  if (previous !== undefined) {
    if (previous === fingerprint) return { status: "duplicate", view };
    throw new SignalLifecycleError("conflicting_duplicate", "Event ID " + event.eventId + " was already used with different content.");
  }
  if (!Number.isSafeInteger(event.sequence) || event.sequence !== view.lastSequence + 1) {
    throw new SignalLifecycleError("out_of_order", "Expected sequence " + (view.lastSequence + 1) + ", received " + event.sequence + ".");
  }
  if (!Number.isSafeInteger(event.occurredAtMs) || event.occurredAtMs < view.lastEventAtMs) {
    throw new SignalLifecycleError("stale_event", "Event time precedes the previous lifecycle event.");
  }
  if (isTerminalSignalState(view.state)) {
    throw new SignalLifecycleError("terminal", "Signal is already " + view.state + ".");
  }

  const base = {
    ...view,
    lastSequence: event.sequence,
    lastEventAtMs: event.occurredAtMs,
    eventFingerprints: new Map(view.eventFingerprints).set(event.eventId, fingerprint)
  };

  switch (event.type) {
    case "entry_filled": {
      requireState(view, ["qualified"], event.type);
      positive(event.fillPrice, "fillPrice");
      positive(event.referencePrice, "referencePrice");
      if (event.occurredAtMs > view.issuance.entryDeadlineMs) {
        throw new SignalLifecycleError("entry_window_elapsed", "Entry after the entry deadline must be recorded as expired.");
      }
      return { status: "applied", view: { ...base, state: "active", entry: { occurredAtMs: event.occurredAtMs, fillPrice: dec(event.fillPrice), referencePrice: dec(event.referencePrice) } } };
    }
    case "stop_adjusted": {
      requireState(view, ["active"], event.type);
      nonEmpty(event.reason, "reason");
      nonEmpty(event.rule, "rule");
      positive(event.newStop, "newStop");
      positive(event.referencePrice, "referencePrice");
      if (event.sourceCandleOpenTimeMs === null) throw new SignalLifecycleError("missing_evidence", "stop_adjusted requires a source candle.");
      if (view.lastStopSourceCandleOpenTimeMs !== null && event.sourceCandleOpenTimeMs <= view.lastStopSourceCandleOpenTimeMs) {
        throw new SignalLifecycleError("stale_event", "Stop adjustment source candle is not newer than the previous stop decision.");
      }
      if (decCmp(event.previousStop, view.currentStop) !== 0) {
        throw new SignalLifecycleError("stale_event", "previousStop does not match the current stop " + view.currentStop + ".");
      }
      // Long-only: a stop may only be tightened (moved up), never loosened.
      if (decCmp(event.newStop, view.currentStop) <= 0) {
        throw new SignalLifecycleError("loosening_stop", "A long stop can only move up; " + event.newStop + " <= " + view.currentStop + ".");
      }
      if (decCmp(event.newStop, event.referencePrice) >= 0) {
        throw new SignalLifecycleError("invalid_stop", "A long stop must remain below the reference price.");
      }
      return {
        status: "applied",
        view: {
          ...base,
          currentStop: dec(event.newStop),
          stopAdjustments: [...view.stopAdjustments, event],
          lastStopSourceCandleOpenTimeMs: event.sourceCandleOpenTimeMs
        }
      };
    }
    case "partial_exit": {
      requireState(view, ["active"], event.type);
      nonEmpty(event.reason, "reason");
      positive(event.quantity, "quantity");
      positive(event.fillPrice, "fillPrice");
      positive(event.referencePrice, "referencePrice");
      if (decCmp(event.quantity, view.remainingQuantity) >= 0) {
        throw new SignalLifecycleError("quantity_exceeded", "A partial exit must leave a positive remaining quantity; use a final exit event.");
      }
      const remaining = decSub(view.remainingQuantity, event.quantity);
      if (decCmp(event.remainingQuantity, remaining) !== 0) {
        throw new SignalLifecycleError("quantity_mismatch", "Declared remaining quantity " + event.remainingQuantity + " != " + remaining + ".");
      }
      return {
        status: "applied",
        view: {
          ...base,
          remainingQuantity: remaining,
          closedQuantity: decAdd(view.closedQuantity, event.quantity),
          exits: [...view.exits, exitRecord(event, event.reason)]
        }
      };
    }
    case "stop_hit": {
      requireState(view, ["active"], event.type);
      positive(event.fillPrice, "fillPrice");
      if (decCmp(event.stopPrice, view.currentStop) !== 0) {
        throw new SignalLifecycleError("stale_event", "Stop price " + event.stopPrice + " is not the current stop " + view.currentStop + ".");
      }
      const expectedKind: StopKind = view.stopAdjustments.length === 0 ? "initial" : "trailing";
      if (event.stopKind !== expectedKind) {
        throw new SignalLifecycleError("invalid_stop_kind", "Expected a " + expectedKind + " stop hit.");
      }
      if (decCmp(event.fillPrice, event.stopPrice) > 0) {
        throw new SignalLifecycleError("invalid_fill", "A long stop fill cannot be better than the stop price.");
      }
      if (event.referencePrice !== undefined) {
        positive(event.referencePrice, "referencePrice");
        if (decCmp(event.referencePrice, event.stopPrice) >= 0) {
          throw new SignalLifecycleError("invalid_fill", "A gap reference must be strictly below the stop; omit it otherwise.");
        }
        if (decCmp(event.fillPrice, event.referencePrice) > 0) {
          throw new SignalLifecycleError("invalid_fill", "A long stop fill cannot be better than its execution reference.");
        }
      }
      assertFinalQuantity(view, event.quantity);
      return terminalExit(base, view, event, "stopped", event.stopKind + "_stop_hit", event.referencePrice ?? event.stopPrice);
    }
    case "rule_exit": {
      requireState(view, ["active"], event.type);
      nonEmpty(event.reason, "reason");
      positive(event.fillPrice, "fillPrice");
      positive(event.referencePrice, "referencePrice");
      assertFinalQuantity(view, event.quantity);
      return terminalExit(base, view, event, "exited", event.reason, event.referencePrice);
    }
    case "expired":
    case "invalidated":
    case "cancelled": {
      requireState(view, ["qualified"], event.type);
      nonEmpty(event.reason, "reason");
      if (event.type === "expired" && event.occurredAtMs < view.issuance.entryDeadlineMs) {
        throw new SignalLifecycleError("premature_expiry", "A signal cannot expire before its entry deadline.");
      }
      return { status: "applied", view: { ...base, state: event.type, terminalReason: event.reason, terminalAtMs: event.occurredAtMs } };
    }
  }
}

function assertFinalQuantity(view: SignalLifecycleView, quantity: string): void {
  if (decCmp(quantity, view.remainingQuantity) !== 0) {
    throw new SignalLifecycleError("quantity_mismatch", "A final exit must close exactly the remaining quantity " + view.remainingQuantity + ".");
  }
}

function exitRecord(
  event: Extract<SignalEvent, { type: "partial_exit" | "stop_hit" | "rule_exit" }>,
  reason: string,
  referencePrice?: string
): ExitRecord {
  return {
    eventId: event.eventId,
    kind: event.type,
    occurredAtMs: event.occurredAtMs,
    quantity: dec(event.quantity),
    fillPrice: dec(event.fillPrice),
    referencePrice: dec(referencePrice ?? ("referencePrice" in event ? event.referencePrice : event.fillPrice)),
    reason
  };
}

function terminalExit(
  base: SignalLifecycleView,
  view: SignalLifecycleView,
  event: Extract<SignalEvent, { type: "stop_hit" | "rule_exit" }>,
  state: "stopped" | "exited",
  reason: string,
  referencePrice: string
): ApplyResult {
  return {
    status: "applied",
    view: {
      ...base,
      state,
      remainingQuantity: "0",
      closedQuantity: decAdd(view.closedQuantity, event.quantity),
      exits: [...view.exits, exitRecord(event, reason, referencePrice)],
      terminalReason: reason,
      terminalAtMs: event.occurredAtMs
    }
  };
}

/**
 * Deterministically rebuild a lifecycle from its issuance and ordered
 * events. Duplicates are ignored; any invalid event throws.
 */
export function replaySignalLifecycle(issuance: SignalIssuance, events: readonly SignalEvent[]): SignalLifecycleView {
  let view = issueSignal(issuance);
  for (const event of events) view = applySignalEvent(view, event).view;
  return view;
}
