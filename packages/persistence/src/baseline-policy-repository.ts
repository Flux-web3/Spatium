import {
  baselinePolicyHash,
  canonicalJson,
  validateBaselinePolicy,
  type BaselinePolicyDocument,
  type BaselineV2Observation
} from "@vie-mavi/research";
import { dec, type CandleSeriesKey } from "@vie-mavi/domain";
import type { VolumeCandle } from "@vie-mavi/research";
import { candleReadRelation } from "./candle-source.js";
import type { Database, Queryable } from "./database.js";

/** A 5m series with a closed candle that has no observation yet under a policy version. */
export interface DueBaseline {
  readonly seriesId: string;
  readonly key: CandleSeriesKey;
  /** Open time of its newest closed candle: the one to evaluate. */
  readonly latestOpenTimeMs: number;
  /** Open time of its oldest stored candle. */
  readonly historyStartMs: number;
}

export interface BaselineDueWork {
  readonly series: number;
  /** No current rights, or no closed candle. */
  readonly skipped: number;
  readonly alreadyEvaluated: number;
  readonly due: readonly DueBaseline[];
}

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

  /**
   * Which collected 5m series need an observation now: one query, whatever the number of series. The rights check runs
   * once per venue and product. A series without a new closed candle is not returned at all.
   */
  public async dueWork(policyVersion: string, nowMs: number): Promise<BaselineDueWork> {
    const rel = await candleReadRelation(this.db);
    const r = (await this.db.query<{ series: number; skipped: number; already: number; due: { id: string; v: string; p: string; s: string; latest: number; first: number }[] | null }>(
      `WITH eligible AS MATERIALIZED (
         SELECT series_id, venue, product_type, symbol FROM vie.candle_series
          WHERE timeframe = '5m' AND source_kind = 'exchange_rest' AND purpose = 'private_forward_research' AND collection_enabled AND entitlement_id IS NOT NULL
       ), rights AS MATERIALIZED (
         SELECT venue, product_type, vie.scan_entitlement(venue, product_type, 'private_forward_research') IS NOT NULL AS ok
           FROM (SELECT DISTINCT venue, product_type FROM eligible) v
       ), latest AS MATERIALIZED (
         SELECT e.*, CASE WHEN r.ok THEN (SELECT max(c.open_time) FROM ${rel} c WHERE c.series_id = e.series_id) END AS open_time
           FROM eligible e JOIN rights r USING (venue, product_type)
       ), state AS MATERIALIZED (
         SELECT l.*, l.open_time IS NULL OR l.open_time + interval '5 minutes' > $2 AS skip,
                EXISTS (SELECT 1 FROM vie.volume_baseline_observations o
                         WHERE o.series_id = l.series_id AND o.observation_open_time = l.open_time AND o.policy_version = $1) AS seen
           FROM latest l
       )
       SELECT count(*)::int AS series, count(*) FILTER (WHERE skip)::int AS skipped, count(*) FILTER (WHERE NOT skip AND seen)::int AS already,
              jsonb_agg(jsonb_build_object('id', series_id, 'v', venue, 'p', product_type, 's', symbol, 'latest', extract(epoch FROM open_time) * 1000,
                'first', extract(epoch FROM (SELECT min(c.open_time) FROM ${rel} c WHERE c.series_id = state.series_id)) * 1000)
                ORDER BY venue, product_type, symbol) FILTER (WHERE NOT skip AND NOT seen) AS due
         FROM state`, [policyVersion, new Date(nowMs)])).rows[0]!;
    return { series: r.series, skipped: r.skipped, alreadyEvaluated: r.already,
      due: (r.due ?? []).map(d => ({ seriesId: d.id, latestOpenTimeMs: Number(d.latest), historyStartMs: Number(d.first),
        key: { venue: d.v, productType: d.p, symbol: d.s, timeframe: "5m" } as CandleSeriesKey })) };
  }

  /**
   * The candles a same_utc_slot baseline reads: the evaluated one and the same slot on the seven days before it, at
   * most 8 rows a series (volumes only) instead of eight days of history.
   */
  public async loadSlotCandles(due: readonly DueBaseline[]): Promise<ReadonlyMap<string, readonly VolumeCandle[]>> {
    const rel = await candleReadRelation(this.db);
    const keys = new Map(due.map(d => [d.seriesId, d.key]));
    const rows = (await this.db.query<{ series_id: string; open_time: Date; close_time: Date; base_volume: string; quote_volume: string | null }>(
      `SELECT c.series_id, c.open_time, c.close_time, c.base_volume::text, c.quote_volume::text
         FROM unnest($1::uuid[], $2::timestamptz[]) AS d(series_id, latest)
         CROSS JOIN generate_series(0, 7) AS k
         JOIN ${rel} c ON c.series_id = d.series_id AND c.open_time = d.latest - k * interval '24 hours'
        ORDER BY c.series_id, c.open_time`, [due.map(d => d.seriesId), due.map(d => new Date(d.latestOpenTimeMs))])).rows;
    const out = new Map<string, VolumeCandle[]>();
    for (const r of rows) {
      const list = out.get(r.series_id) ?? [];
      list.push({ series: keys.get(r.series_id)!, openTimeMs: r.open_time.getTime(), closeTimeMs: r.close_time.getTime(), isFinal: true,
        baseVolume: dec(r.base_volume), quoteVolume: r.quote_volume === null ? null : dec(r.quote_volume) });
      out.set(r.series_id, list);
    }
    return out;
  }

  /**
   * Store many observations with one statement. Returns the series that were not inserted because an observation with
   * that identity exists already; the caller settles those one by one (saveObservation: identical or a conflict).
   */
  public async saveNewObservations(rows: readonly { readonly seriesId: string; readonly observation: BaselineV2Observation }[]): Promise<ReadonlySet<string>> {
    const inserted = (await this.db.query<{ series_id: string }>(
      `INSERT INTO vie.volume_baseline_observations (series_id, observation_open_time, policy_version, provisional, volume_field, status,
         raw_volume, baseline_mean, sample_count, required_samples, relative_volume, robust_median, robust_mad, outlier_open_times, excluded_slots,
         policy_hash, volume_provenance, status_reason, candidate_count, input_hash, observation_hash, engine_version)
       SELECT (r->>0)::uuid, (r->>1)::timestamptz, r->>2, (r->>3)::boolean, r->>4, r->>5, (r->>6)::numeric, (r->>7)::numeric, (r->>8)::int, (r->>9)::int, (r->>10)::numeric,
              (r->>11)::numeric, (r->>12)::numeric, r->13, r->14, r->>15, r->>16, r->>17, (r->>18)::int, r->>19, r->>20, r->>21
         FROM jsonb_array_elements($1::jsonb) AS r
       ON CONFLICT (series_id, observation_open_time, policy_version) DO NOTHING RETURNING series_id`,
      [JSON.stringify(rows.map(r => observationRow(r.seriesId, r.observation)))])).rows;
    const done = new Set(inserted.map(r => r.series_id));
    return new Set(rows.map(r => r.seriesId).filter(id => !done.has(id)));
  }

  /** Store one hashed observation. Identical replay → "identical"; a different result under the same identity → conflict. */
  public async saveObservation(seriesId: string, o: BaselineV2Observation, client: Queryable = this.db): Promise<"created" | "identical"> {
    const inserted = await client.query(
      `INSERT INTO vie.volume_baseline_observations (series_id, observation_open_time, policy_version, provisional, volume_field, status,
         raw_volume, baseline_mean, sample_count, required_samples, relative_volume, robust_median, robust_mad, outlier_open_times, excluded_slots,
         policy_hash, volume_provenance, status_reason, candidate_count, input_hash, observation_hash, engine_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16, $17, $18, $19, $20, $21, $22)
       ON CONFLICT (series_id, observation_open_time, policy_version) DO NOTHING`,
      observationRow(seriesId, o).map((v, i) => (i === 13 || i === 14 ? JSON.stringify(v) : v))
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

/** Column values of one observation, in the insert's column order; 13 and 14 are JSON arrays. */
function observationRow(seriesId: string, o: BaselineV2Observation): unknown[] {
  return [seriesId, new Date(o.observationOpenTimeMs).toISOString(), o.policyVersion, o.provisional, o.measure === "quote_turnover" ? "quoteVolume" : "baseVolume", o.status,
    o.rawVolume, o.baselineMean, o.sampleCount, o.requiredSamples, o.relativeVolume, o.robust?.median ?? null, o.robust?.mad ?? null,
    o.robust?.outlierOpenTimes.map(t => new Date(t).toISOString()) ?? [],
    o.excluded.map(e => ({ openTime: new Date(e.openTimeMs).toISOString(), reason: e.reason })),
    o.policyHash, o.provenance, o.statusReason, o.candidateCount, o.inputHash, o.observationHash, o.engineVersion];
}
