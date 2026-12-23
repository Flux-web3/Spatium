/**
 * Strategy-neutral, point-in-time evaluation evidence.
 * Native strategy features remain in a versioned JSON payload; they are never
 * assigned S05-specific meaning.
 */
export const RESEARCH_EVALUATION_STATUSES = [
  "evaluated", "not_ready", "data_gap", "data_unavailable", "data_stale", "data_invalid"
] as const;

export const RESEARCH_DECISION_CODES = [
  "enter", "exit", "hold", "partial_exit", "no_signal", "not_ready", "blocked",
  "outside_window", "data_unavailable", "data_stale", "data_invalid", "in_position"
] as const;

export const RESEARCH_EVALUATION_PAYLOAD_VERSION = "research-evaluation-v1";

export type ResearchEvaluationStatus = typeof RESEARCH_EVALUATION_STATUSES[number];
export type ResearchDecisionCode = typeof RESEARCH_DECISION_CODES[number];
export type ResearchJsonValue =
  | null | boolean | number | string
  | readonly ResearchJsonValue[]
  | { readonly [key: string]: ResearchJsonValue };
export type ResearchJsonObject = Readonly<Record<string, ResearchJsonValue>>;

export interface ResearchEvaluationRecord {
  /** Open time of the final source candle used to make this evaluation. */
  readonly sourceCandleOpenTimeMs: number;
  readonly status: ResearchEvaluationStatus;
  readonly decision: ResearchDecisionCode;
  /** Native decision explanation; not inferred from S05-specific columns. */
  readonly decisionDetail: ResearchJsonObject;
  /** Independently versioned schema for the strategy-native feature payload. */
  readonly payloadSchemaVersion: string;
  /** Strategy-native feature/evaluation output for this candle. */
  readonly payload: ResearchJsonObject;
}

const STATUS_SET: ReadonlySet<string> = new Set(RESEARCH_EVALUATION_STATUSES);
const DECISION_SET: ReadonlySet<string> = new Set(RESEARCH_DECISION_CODES);
const VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u;
const ENVELOPE_KEYS = new Set([
  "sourceCandleOpenTimeMs", "status", "decision", "decisionDetail", "payloadSchemaVersion", "payload"
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Reject values JSON.stringify would silently alter or omit. */
function assertJsonValue(value: unknown, path: string, active: WeakSet<object>): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new TypeError(path + " must contain finite JSON numbers other than negative zero.");
    }
    return;
  }
  if (typeof value !== "object") throw new TypeError(path + " contains a non-JSON value.");
  if (active.has(value)) throw new TypeError(path + " contains a circular reference.");
  active.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw new TypeError(path + " arrays must use the standard array prototype.");
      }
      const ownKeys = Reflect.ownKeys(value);
      for (const key of ownKeys) {
        if (typeof key === "symbol") throw new TypeError(path + " arrays cannot contain symbol keys.");
        if (key === "length") continue;
        const index = Number(key);
        if (!Number.isSafeInteger(index) || index < 0 || index >= value.length || String(index) !== key) {
          throw new TypeError(path + " arrays cannot contain custom properties.");
        }
      }
      for (let index = 0; index < value.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(value, index)) {
          throw new TypeError(path + " cannot contain sparse array slots.");
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) {
          throw new TypeError(path + " array elements must be enumerable data properties.");
        }
        assertJsonValue(descriptor.value, path + "[" + index + "]", active);
      }
      return;
    }
    if (!isPlainRecord(value)) throw new TypeError(path + " objects must be plain JSON objects.");
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") throw new TypeError(path + " cannot contain symbol keys.");
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) {
        throw new TypeError(path + "." + key + " must be an enumerable data property.");
      }
      assertJsonValue(descriptor.value, path + "." + key, active);
    }
  } finally {
    active.delete(value);
  }
}

function validateJsonObject(value: unknown, field: string): ResearchJsonObject {
  if (!isPlainRecord(value)) throw new TypeError(field + " must be a plain JSON object.");
  assertJsonValue(value, field, new WeakSet<object>());
  return value as ResearchJsonObject;
}

/**
 * Validate an evaluation before any persistence is attempted. The
 * status/decision rules mirror the database CHECK constraints; persistence
 * separately resolves each enter decision to a stored signal UUID.
 */
export function validateResearchEvaluationRecord(candidate: unknown): ResearchEvaluationRecord {
  if (!isPlainRecord(candidate)) throw new TypeError("Research evaluation record must be an object.");
  for (const key of Reflect.ownKeys(candidate)) {
    if (typeof key !== "string") throw new TypeError("Research evaluation record cannot contain symbol fields.");
    if (!ENVELOPE_KEYS.has(key)) throw new TypeError("Unknown research evaluation field: " + key + ".");
    const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
    if (descriptor === undefined || !("value" in descriptor) || descriptor.enumerable !== true) {
      throw new TypeError("Research evaluation fields must be enumerable data properties.");
    }
  }
  const sourceCandleOpenTimeMs = candidate.sourceCandleOpenTimeMs;
  if (!Number.isSafeInteger(sourceCandleOpenTimeMs) || (sourceCandleOpenTimeMs as number) < 0 ||
      !Number.isFinite(new Date(sourceCandleOpenTimeMs as number).getTime())) {
    throw new RangeError("sourceCandleOpenTimeMs must be a valid non-negative safe timestamp.");
  }
  const status = candidate.status;
  if (typeof status !== "string" || !STATUS_SET.has(status)) {
    throw new TypeError("Research evaluation status is unsupported.");
  }
  const decision = candidate.decision;
  if (typeof decision !== "string" || !DECISION_SET.has(decision)) {
    throw new TypeError("Research decision code is unsupported.");
  }
  if (status !== "evaluated" && status !== "data_gap" &&
      (decision === "enter" || decision === "no_signal" || decision === "blocked")) {
    throw new TypeError("A skipped evaluation cannot carry an enter, no_signal or blocked decision.");
  }
  if (decision === "enter" && status !== "evaluated") {
    throw new TypeError("An enter decision requires an evaluated status.");
  }
  const payloadSchemaVersion = candidate.payloadSchemaVersion;
  if (typeof payloadSchemaVersion !== "string" || !VERSION_PATTERN.test(payloadSchemaVersion)) {
    throw new TypeError("payloadSchemaVersion must be a non-empty version-safe identifier (maximum 64 characters).");
  }
  const decisionDetail = validateJsonObject(candidate.decisionDetail, "decisionDetail");
  const payload = validateJsonObject(candidate.payload, "payload");
  return {
    sourceCandleOpenTimeMs: sourceCandleOpenTimeMs as number,
    status: status as ResearchEvaluationStatus,
    decision: decision as ResearchDecisionCode,
    decisionDetail,
    payloadSchemaVersion,
    payload
  };
}
