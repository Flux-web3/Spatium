import { canonicalJson, hashObject } from "@vie-mavi/research";
import type { Database } from "./database.js";

export interface ExperimentManifestLike {
  readonly experimentId: string;
  readonly family: string;
  readonly kind: "core" | "robustness" | "negative_control" | "volume_enhanced_variant";
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly configHash: string;
  readonly protocolHash: string;
  readonly phase: "selection" | "validation" | "final_oos" | "diagnostic";
  readonly manifestHash: string;
}

export class ExperimentConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ExperimentConflictError";
  }
}

/** Pre-registered S05 experiments and their append-only results (migration 009). */
export class ExperimentRepository {
  public constructor(private readonly db: Database) {}

  public async register(manifest: ExperimentManifestLike & Record<string, unknown>, registeredBy: string): Promise<"registered" | "already_registered"> {
    const { manifestHash, ...core } = manifest;
    if (hashObject(core) !== manifestHash) throw new ExperimentConflictError("Manifest hash does not match its content.");
    const existing = (await this.db.query<{ manifest_hash: string }>("SELECT manifest_hash FROM vie.research_experiments WHERE experiment_id = $1", [manifest.experimentId])).rows[0];
    if (existing !== undefined) {
      if (existing.manifest_hash !== manifestHash) throw new ExperimentConflictError("Experiment " + manifest.experimentId + " is already registered with a different manifest.");
      return "already_registered";
    }
    await this.db.query(
      `INSERT INTO vie.research_experiments (experiment_id, manifest_hash, family, kind, strategy_id, strategy_version, config_hash, protocol_hash, phase, manifest, registered_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
      [manifest.experimentId, manifestHash, manifest.family, manifest.kind, manifest.strategyId, manifest.strategyVersion, manifest.configHash,
        manifest.protocolHash, manifest.phase, canonicalJson(manifest), registeredBy]
    );
    return "registered";
  }

  public async recordResult(input: {
    readonly experimentId: string;
    readonly status: "completed" | "blocked" | "suppressed" | "failed";
    readonly dataClass: "fixture" | "synthetic" | "local_import" | "exchange";
    readonly dataSnapshotHash: string | null;
    readonly result: Record<string, unknown>;
    readonly decisionLog: readonly string[];
    readonly recordedBy: string;
  }): Promise<{ runSeq: number; resultHash: string }> {
    return this.db.withTransaction(async c => {
      await c.query("SELECT 1 FROM vie.research_experiments WHERE experiment_id = $1 FOR UPDATE", [input.experimentId]);
      const next = Number((await c.query<{ n: string }>("SELECT coalesce(max(run_seq), 0)::text AS n FROM vie.research_experiment_results WHERE experiment_id = $1", [input.experimentId])).rows[0]!.n) + 1;
      const resultHash = hashObject(input.result);
      const evidence = input.dataClass === "fixture" || input.dataClass === "synthetic" ? "fixture_not_evidence" : "real_data_research_not_validated";
      await c.query(
        `INSERT INTO vie.research_experiment_results (experiment_id, run_seq, status, data_class, data_snapshot_hash, evidence_label, result, result_hash, decision_log, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10)`,
        [input.experimentId, next, input.status, input.dataClass, input.dataSnapshotHash, evidence, canonicalJson(input.result), resultHash, JSON.stringify(input.decisionLog), input.recordedBy]
      );
      return { runSeq: next, resultHash };
    });
  }

  /** Number of registered experiments (trials) per family: the multiple-testing count. */
  public async trialCounts(): Promise<Record<string, number>> {
    const rows = (await this.db.query<{ family: string; n: string }>("SELECT family, count(*)::text AS n FROM vie.research_experiments GROUP BY family ORDER BY family")).rows;
    return Object.fromEntries(rows.map(r => [r.family, Number(r.n)]));
  }

  public async list(): Promise<readonly Record<string, unknown>[]> {
    return (await this.db.query(
      `SELECT e.experiment_id, e.family, e.kind, e.phase, e.strategy_version, e.config_hash, e.manifest_hash,
              (SELECT count(*)::int FROM vie.research_experiment_results r WHERE r.experiment_id = e.experiment_id) AS results,
              (SELECT r.status FROM vie.research_experiment_results r WHERE r.experiment_id = e.experiment_id ORDER BY run_seq DESC LIMIT 1) AS latest_status
         FROM vie.research_experiments e ORDER BY e.experiment_id`)).rows;
  }
}
