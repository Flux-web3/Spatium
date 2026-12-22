import {
  baselinePolicyHash,
  canonicalJson,
  validateBaselinePolicy,
  type BaselinePolicyDocument,
  type BaselineV2Observation
} from "@vie-mavi/research";
import type { Database, Queryable } from "./database.js";

export class BaselineConflictError extends Error {
  public readonly code: "policy_version_conflict" | "observation_conflict" | "unknown_policy";
  public constructor(code: BaselineConflictError["code"], message: string) {
    super(code + ": " + message);
    this.name = "BaselineConflictError";
    this.code = code;
  }
}

/**
 * VIE-001 baseline policy registry and hashed observations (migration 009).
 * A policy version maps to exactly one hash; an observation key (series,
 * open time, policy version) maps to exactly one observation hash. Nothing
 * is ever rewritten: a different result under the same identity is a
 * conflict, and a policy change is a new version.
 */
export class BaselinePolicyRepository {
  public constructor(private readonly db: Database) {}

  public async registerPolicy(policy: BaselinePolicyDocument, registeredBy: string, client: Queryable = this.db): Promise<{ policyHash: string; status: "registered" | "already_registered" }> {
    validateBaselinePolicy(policy);
    const policyHash = baselinePolicyHash(policy);
    const existing = await client.query<{ policy_hash: string }>("SELECT policy_hash FROM vie.baseline_policies WHERE policy_version = $1", [policy.version]);
    if (existing.rows[0] !== undefined) {
      if (existing.rows[0].policy_hash !== policyHash) {
        throw new BaselineConflictError("policy_version_conflict", "Policy version " + policy.version + " is already registered with different content; a changed policy needs a new version.");
      }
      return { policyHash, status: "already_registered" };
    }
    await client.query(
      `INSERT INTO vie.baseline_policies (policy_hash, policy_id, policy_version, policy_schema, status, purpose, document, approval, registered_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9) ON CONFLICT DO NOTHING`,
      [policyHash, policy.policyId, policy.version, policy.schema, policy.status, policy.purpose, canonicalJson(policy),
        policy.approval === null ? null : JSON.stringify(policy.approval), registeredBy]
    );
    const after = await client.query<{ policy_hash: string }>("SELECT policy_hash FROM vie.baseline_policies WHERE policy_version = $1", [policy.version]);
    if (after.rows[0]?.policy_hash !== policyHash) throw new BaselineConflictError("policy_version_conflict", "Concurrent registration of " + policy.version + " with different content.");
    return { policyHash, status: "registered" };
  }

  public async getPolicy(policyVersion: string): Promise<{ policyHash: string; document: BaselinePolicyDocument } | null> {
    const row = (await this.db.query<{ policy_hash: string; document: BaselinePolicyDocument }>(
      "SELECT policy_hash, document FROM vie.baseline_policies WHERE policy_version = $1", [policyVersion])).rows[0];
    if (row === undefined) return null;
    if (baselinePolicyHash(row.document) !== row.policy_hash) throw new Error("Stored baseline policy " + policyVersion + " does not match its hash.");
    return { policyHash: row.policy_hash, document: row.document };
  }

  public async listPolicies(): Promise<readonly { policyVersion: string; policyHash: string; status: string; purpose: string; registeredAt: Date }[]> {
    return (await this.db.query<{ policy_version: string; policy_hash: string; status: string; purpose: string; registered_at: Date }>(
      "SELECT policy_version, policy_hash, status, purpose, registered_at FROM vie.baseline_policies ORDER BY registered_at, policy_version"
    )).rows.map(r => ({ policyVersion: r.policy_version, policyHash: r.policy_hash, status: r.status, purpose: r.purpose, registeredAt: r.registered_at }));
  }

  /** Whether an observation is already stored for this series, open time and policy version (the point-in-time record). */
  public async hasObservation(seriesId: string, observationOpenTimeMs: number, policyVersion: string): Promise<boolean> {
    return (await this.db.query(
      "SELECT 1 FROM vie.volume_baseline_observations WHERE series_id = $1 AND observation_open_time = $2 AND policy_version = $3",
      [seriesId, new Date(observationOpenTimeMs), policyVersion])).rows.length === 1;
  }

  /** Store one hashed observation. Identical replay → "identical"; a different result under the same identity → conflict. */
  public async saveObservation(seriesId: string, o: BaselineV2Observation, client: Queryable = this.db): Promise<"created" | "identical"> {
    const inserted = await client.query(
      `INSERT INTO vie.volume_baseline_observations (series_id, observation_open_time, policy_version, provisional, volume_field, status,
         raw_volume, baseline_mean, sample_count, required_samples, relative_volume, robust_median, robust_mad, outlier_open_times, excluded_slots,
         policy_hash, volume_provenance, status_reason, candidate_count, input_hash, observation_hash, engine_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16, $17, $18, $19, $20, $21, $22)
       ON CONFLICT (series_id, observation_open_time, policy_version) DO NOTHING`,
      [seriesId, new Date(o.observationOpenTimeMs), o.policyVersion, o.provisional, o.measure === "quote_turnover" ? "quoteVolume" : "baseVolume", o.status,
        o.rawVolume, o.baselineMean, o.sampleCount, o.requiredSamples, o.relativeVolume, o.robust?.median ?? null, o.robust?.mad ?? null,
        JSON.stringify(o.robust?.outlierOpenTimes.map(t => new Date(t).toISOString()) ?? []),
        JSON.stringify(o.excluded.map(e => ({ openTime: new Date(e.openTimeMs).toISOString(), reason: e.reason }))),
        o.policyHash, o.provenance, o.statusReason, o.candidateCount, o.inputHash, o.observationHash, o.engineVersion]
    );
    if ((inserted.rowCount ?? 0) === 1) return "created";
    const stored = (await client.query<{ observation_hash: string | null }>(
      "SELECT observation_hash FROM vie.volume_baseline_observations WHERE series_id = $1 AND observation_open_time = $2 AND policy_version = $3",
      [seriesId, new Date(o.observationOpenTimeMs), o.policyVersion])).rows[0];
    if (stored?.observation_hash === o.observationHash) return "identical";
    throw new BaselineConflictError("observation_conflict", "A different observation is already stored for " + o.policyVersion + " at " + new Date(o.observationOpenTimeMs).toISOString() +
      " (inputs changed since it was computed?); history is never rewritten.");
  }

  public async loadObservations(seriesId: string, policyVersion: string, fromMs: number, toMs: number): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query(
      `SELECT observation_open_time, status, status_reason, raw_volume::text, baseline_mean::text, relative_volume::text, sample_count, required_samples,
              candidate_count, policy_hash, input_hash, observation_hash
         FROM vie.volume_baseline_observations
        WHERE series_id = $1 AND policy_version = $2 AND observation_open_time >= $3 AND observation_open_time < $4
        ORDER BY observation_open_time`, [seriesId, policyVersion, new Date(fromMs), new Date(toMs)])).rows;
  }
}
