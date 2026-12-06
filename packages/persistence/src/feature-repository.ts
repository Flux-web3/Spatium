import {
  anomalyPolicyHash,
  featureDefinitionHash,
  type AnomalyEvent,
  type AnomalyPolicy,
  type FeatureDefinition,
  type FeatureObservation
} from "@vie-mavi/features";
import { canonicalJson, hashObject } from "@vie-mavi/research";
import type pg from "pg";
import type { Database, Queryable } from "./database.js";

export class FeatureConflictError extends Error {
  public readonly code: "definition_conflict" | "observation_conflict" | "policy_conflict" | "anomaly_conflict";
  public constructor(code: FeatureConflictError["code"], message: string) {
    super(code + ": " + message);
    this.name = "FeatureConflictError";
    this.code = code;
  }
}

/**
 * VIE-006 feature store (migration 012). Definitions and observations are
 * append-only and content-addressed. An identical replay is a no-op; a
 * different observation under the same calculation identity (definition ×
 * scope × timeframe × window) is a conflict: a changed input must never
 * silently overwrite stored evidence. A new feature version has a new
 * definition hash and therefore coexists with the old one.
 */
export class FeatureRepository {
  public constructor(private readonly db: Database) {}

  public async registerDefinitions(defs: readonly FeatureDefinition[], registeredBy: string, client: Queryable = this.db): Promise<{ registered: number; existing: number }> {
    let registered = 0;
    let existing = 0;
    for (const d of defs) {
      const hash = featureDefinitionHash(d);
      const r = await client.query(
        `INSERT INTO vie.feature_definitions (definition_hash, feature_id, feature_version, feature_group, parameter_status, document, registered_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) ON CONFLICT DO NOTHING`,
        [hash, d.featureId, d.version, d.group, d.parameterStatus, canonicalJson(d), registeredBy]
      );
      if ((r.rowCount ?? 0) === 1) { registered += 1; continue; }
      const row = (await client.query<{ definition_hash: string }>("SELECT definition_hash FROM vie.feature_definitions WHERE feature_id = $1 AND feature_version = $2", [d.featureId, d.version])).rows[0];
      if (row?.definition_hash !== hash) throw new FeatureConflictError("definition_conflict", d.featureId + "@" + d.version + " is registered with different content; a changed definition needs a new version.");
      existing += 1;
    }
    return { registered, existing };
  }

  /** Store observations in one transaction. Returns counts; any conflict rolls back the whole batch. */
  public async saveObservations(observations: readonly FeatureObservation[], client?: pg.PoolClient): Promise<{ created: number; identical: number }> {
    const run = async (c: Queryable): Promise<{ created: number; identical: number }> => {
      let created = 0;
      let identical = 0;
      for (const o of observations) {
        const r = await c.query(
          `INSERT INTO vie.feature_observations (observation_hash, identity_hash, definition_hash, feature_id, feature_version, engine_version, scope_key, scope, timeframe,
             observation_open_time, window_start, window_end, availability, reasons, feature_values, inputs, baseline_policy_hash, baseline_observation_hash, data_class, evidence_class)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $10, $11, $12, $13::jsonb, $14::jsonb, $15::jsonb, $16, $17, $18, $19)
           ON CONFLICT DO NOTHING`,
          [o.observationHash, o.identityHash, o.definitionHash, o.featureId, o.featureVersion, o.engineVersion, o.scopeKey, canonicalJson(o.series), o.timeframe,
            new Date(o.observationOpenTimeMs), new Date(o.windowEndMs), o.availability, JSON.stringify(o.reasons), canonicalJson(o.values), canonicalJson(o.inputs),
            o.baseline?.policyHash ?? null, o.baseline?.observationHash ?? null, o.dataClass, o.evidenceClass]
        );
        if ((r.rowCount ?? 0) === 1) { created += 1; continue; }
        const row = (await c.query<{ observation_hash: string }>("SELECT observation_hash FROM vie.feature_observations WHERE identity_hash = $1", [o.identityHash])).rows[0];
        if (row?.observation_hash === o.observationHash) { identical += 1; continue; }
        throw new FeatureConflictError("observation_conflict", o.featureId + "@" + o.featureVersion + " " + o.scopeKey + " " + new Date(o.observationOpenTimeMs).toISOString() +
          " already stored with different content (inputs changed?); stored evidence is never overwritten.");
      }
      return { created, identical };
    };
    return client === undefined ? this.db.withTransaction(run) : run(client);
  }

  public async loadObservations(scopeKey: string, timeframe: string, fromMs: number, toMs: number): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query(
      `SELECT feature_id, feature_version, observation_open_time, availability, reasons, feature_values, observation_hash, identity_hash, evidence_class
         FROM vie.feature_observations WHERE scope_key = $1 AND timeframe = $2 AND observation_open_time >= $3 AND observation_open_time < $4
        ORDER BY observation_open_time, feature_id`, [scopeKey, timeframe, new Date(fromMs), new Date(toMs)])).rows;
  }
}

/**
 * Anomaly event store. Events are content-addressed by idempotency key ×
 * revision; history is append-only and validated by the database, which also
 * maintains the projection. Replays append only new history entries; a
 * divergent replay is a conflict unless explicitly stored as a correction,
 * which retracts the active revision and stores a new revision linked to it.
 */
export class AnomalyRepository {
  public constructor(private readonly db: Database) {}

  public async registerPolicy(p: AnomalyPolicy, registeredBy: string, client: Queryable = this.db): Promise<"registered" | "existing"> {
    const hash = anomalyPolicyHash(p);
    const r = await client.query(
      `INSERT INTO vie.anomaly_policies (policy_hash, policy_id, policy_version, status, document, registered_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6) ON CONFLICT DO NOTHING`,
      [hash, p.policyId, p.version, p.status, canonicalJson(p), registeredBy]
    );
    if ((r.rowCount ?? 0) === 1) return "registered";
    const row = (await client.query<{ policy_hash: string }>("SELECT policy_hash FROM vie.anomaly_policies WHERE policy_version = $1", [p.version])).rows[0];
    if (row?.policy_hash !== hash) throw new FeatureConflictError("policy_conflict", "Anomaly policy " + p.version + " is registered with different content.");
    return "existing";
  }

  public async persistEvents(events: readonly AnomalyEvent[], options: { readonly correction?: boolean } = {}): Promise<{ created: number; appended: number; unchanged: number; corrected: number }> {
    return this.db.withTransaction(async c => {
      let created = 0;
      let appended = 0;
      let unchanged = 0;
      let corrected = 0;
      for (const e of events) {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["vie.anomaly:" + e.idempotencyKey]);
        const active = (await c.query<{ event_id: string; revision: number; detection_evidence_hash: string; last_seq: number }>(
          "SELECT event_id, revision, detection_evidence_hash, last_seq FROM vie.anomaly_events WHERE idempotency_key = $1 AND current_state <> 'retracted'", [e.idempotencyKey])).rows[0];
        if (active === undefined) {
          const latest = Number((await c.query<{ r: string }>("SELECT coalesce(max(revision), 0)::text AS r FROM vie.anomaly_events WHERE idempotency_key = $1", [e.idempotencyKey])).rows[0]!.r);
          await this.insertEvent(c, e, latest + 1, null);
          created += 1;
          continue;
        }
        const stored = (await c.query<{ seq: number; entry_hash: string }>("SELECT seq, entry_hash FROM vie.anomaly_event_history WHERE event_id = $1 ORDER BY seq", [active.event_id])).rows;
        const divergent = active.detection_evidence_hash !== e.detectionEvidenceHash || stored.some(s => e.history[s.seq - 1]?.entryHash !== s.entry_hash);
        if (divergent) {
          if (options.correction !== true) {
            throw new FeatureConflictError("anomaly_conflict", "Event " + active.event_id + " (" + e.anomalyClass + ", " + e.scopeKey + ") was recorded with different evidence; store as a correction to retract and supersede it.");
          }
          await c.query(
            `INSERT INTO vie.anomaly_event_history (event_id, seq, from_state, to_state, observation_open_time, reason, severity, confidence, evidence, entry_hash)
             SELECT event_id, last_seq + 1, current_state, 'retracted', (SELECT max(observation_open_time) FROM vie.anomaly_event_history WHERE event_id = $1), 'corrected_by_replay_with_different_evidence', NULL, NULL, '[]'::jsonb, $2
               FROM vie.anomaly_events WHERE event_id = $1`,
            [active.event_id, hashObject({ retracted: active.event_id, supersededBy: e.detectionEvidenceHash })]
          );
          await this.insertEvent(c, e, active.revision + 1, active.event_id);
          corrected += 1;
          continue;
        }
        const fresh = e.history.slice(stored.length);
        for (const h of fresh) await this.insertHistory(c, active.event_id, h);
        if (fresh.length === 0) unchanged += 1; else appended += 1;
      }
      return { created, appended, unchanged, corrected };
    });
  }

  private async insertEvent(c: Queryable, e: AnomalyEvent, revision: number, corrects: string | null): Promise<void> {
    const eventId = revision === 1 ? e.eventId : hashObject({ idempotencyKey: e.idempotencyKey, revision });
    await c.query(
      `INSERT INTO vie.anomaly_events (event_id, idempotency_key, revision, anomaly_class, anomaly_kind, scope_key, scope, timeframe, start_open_time, policy_hash, registry_hash,
         direction, severity, confidence, magnitude, detection_evidence, detection_evidence_hash, evidence_class, notification_state, limitations, corrects_event_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18, $19, $20::jsonb, $21)`,
      [eventId, e.idempotencyKey, revision, e.anomalyClass, e.anomalyKind, e.scopeKey, canonicalJson(e.scope), e.timeframe, new Date(e.startOpenTimeMs), e.policyHash, e.registryHash,
        e.direction, e.severity, e.confidence, e.magnitude, canonicalJson(e.detectionEvidence), e.detectionEvidenceHash, e.evidenceClass, e.notificationState, JSON.stringify(e.limitations), corrects]
    );
    for (const h of e.history) await this.insertHistory(c, eventId, h);
    for (const d of e.detectionEvidence) {
      await c.query("INSERT INTO vie.anomaly_event_evidence (event_id, observation_hash, role) VALUES ($1, $2, 'detection') ON CONFLICT DO NOTHING", [eventId, d.observationHash]);
    }
  }

  private async insertHistory(c: Queryable, eventId: string, h: AnomalyEvent["history"][number]): Promise<void> {
    await c.query(
      `INSERT INTO vie.anomaly_event_history (event_id, seq, from_state, to_state, observation_open_time, reason, severity, confidence, evidence, entry_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
      [eventId, h.seq, h.fromState, h.toState, new Date(h.observationOpenTimeMs), h.reason, h.severity, h.confidence, canonicalJson(h.evidence), h.entryHash]
    );
    for (const ev of h.evidence) {
      await c.query("INSERT INTO vie.anomaly_event_evidence (event_id, observation_hash, role) VALUES ($1, $2, 'history') ON CONFLICT DO NOTHING", [eventId, ev.observationHash]);
    }
  }

  public async history(eventId: string): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query("SELECT seq, from_state, to_state, observation_open_time, reason, severity, confidence, entry_hash FROM vie.anomaly_event_history WHERE event_id = $1 ORDER BY seq", [eventId])).rows;
  }

  public async list(filter: { readonly scopeKey?: string; readonly anomalyClass?: string } = {}): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query(
      `SELECT event_id, revision, anomaly_class, anomaly_kind, scope_key, timeframe, start_open_time, direction, severity, confidence, magnitude, current_state, last_seq,
              evidence_class, notification_state, corrects_event_id, vie.anomaly_projection_mismatch(event_id) AS projection_mismatch
         FROM vie.anomaly_events WHERE ($1::text IS NULL OR scope_key = $1) AND ($2::text IS NULL OR anomaly_class = $2) ORDER BY start_open_time, anomaly_class, scope_key, revision`,
      [filter.scopeKey ?? null, filter.anomalyClass ?? null])).rows;
  }
}
