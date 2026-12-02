/**
 * Provider-specific activity policy, applied BEFORE any network contact or
 * any processing of a source's data for qualification purposes. It is
 * deliberately stricter than "the endpoint answers": an HTTP 200, a public
 * endpoint or a successful WebSocket handshake never authorises anything.
 *
 * Bybit: the API Terms (as supplied by the owner: cl. 6.6) restrict using the
 * API or Service Data to monitor availability, performance or functionality
 * or for similar benchmarking. Connectivity probes, latency/uptime
 * measurement and forward feed-quality observation are therefore treated as
 * restricted until written permission is recorded (service-monitoring
 * permission "permitted" plus a clarification evidence reference).
 */
export type QualificationActivity =
  | "historical_collection"
  | "forward_collection"
  | "trade_stream_validation"
  | "connectivity_probe"
  | "feed_quality_observation"
  | "service_benchmark";

export interface SourceRightsSnapshot {
  readonly provider: string;
  readonly venue: string;
  readonly productType: string;
  readonly dataset: string;
  readonly accessChannel: string;
  readonly purpose: string;
  readonly rightsStatus: string;
  readonly serviceMonitoringPermission: string;
  /** Evidence reference for provider written clarification (e.g. stored correspondence); null when none. */
  readonly writtenClarificationEvidence: string | null;
  readonly reviewDueAtMs: number | null;
  readonly expiresAtMs: number | null;
}

export interface ActivityRequest {
  readonly activity: QualificationActivity;
  readonly provider: string;
  readonly venue: string;
  readonly productType: string;
  readonly atMs: number;
}

const DATASET_FOR: Partial<Record<QualificationActivity, { dataset: string; purpose: string }>> = {
  historical_collection: { dataset: "klines", purpose: "private_historical_research" },
  forward_collection: { dataset: "klines", purpose: "private_forward_research" },
  trade_stream_validation: { dataset: "trades", purpose: "private_forward_research" },
  feed_quality_observation: { dataset: "trades", purpose: "private_forward_research" }
};

function current(s: SourceRightsSnapshot, atMs: number): boolean {
  return s.rightsStatus === "approved" && (s.expiresAtMs === null || s.expiresAtMs > atMs) && s.reviewDueAtMs !== null && s.reviewDueAtMs > atMs;
}

/** NULL = permitted; otherwise the refusal reason. */
export function activityRefusal(request: ActivityRequest, snapshots: readonly SourceRightsSnapshot[]): string | null {
  const scoped = snapshots.filter(s => s.provider === request.provider && s.venue === request.venue && s.productType === request.productType);
  const monitoringCleared = scoped.some(s => s.serviceMonitoringPermission === "permitted" && (request.provider !== "bybit" || s.writtenClarificationEvidence !== null));

  if (request.activity === "service_benchmark" || request.activity === "connectivity_probe") {
    if (!monitoringCleared) {
      return request.provider === "bybit"
        ? "bybit_api_terms_6_6_written_permission_required"
        : "service_monitoring_not_permitted_in_register";
    }
    return null;
  }

  const need = DATASET_FOR[request.activity];
  if (need === undefined) return "unknown_activity";
  const approved = scoped.some(s => s.dataset === need.dataset && s.purpose === need.purpose && current(s, request.atMs));
  if (!approved) return "no_current_approved_" + need.dataset + "_" + need.purpose + "_entitlement";
  if (request.activity === "feed_quality_observation" && request.provider === "bybit" && !monitoringCleared) {
    // Whether internal data-integrity observation differs from prohibited API monitoring is not settled.
    return "bybit_api_terms_6_6_written_permission_required";
  }
  return null;
}
