import { readFileSync, writeFileSync } from "node:fs";
import { TIMEFRAME_MS } from "@vie-mavi/domain";
import { BaselinePolicyRepository, CandleRepository, type CandleSeriesRecord, type Database, candleReadRelation } from "@vie-mavi/persistence";
import {
  baselinePolicyHash,
  buildBaselinePolicyComparison,
  computeBaselineV2,
  hashObject,
  indexObservations,
  observationsFromCandles,
  proposedBaselinePolicy,
  validateBaselinePolicy,
  type BaselinePolicyDocument
} from "@vie-mavi/research";
import { OFFICIAL_KLINE_ENDPOINT_PREFIXES, dataClassOf } from "./performance-service.js";

/**
 * VIE-001 baseline policy commands. Nothing here contacts an exchange,
 * approves a policy or changes the seven-day arithmetic-mean statistic.
 * Outputs name the policy version and hash and say whether it is provisional.
 */
export const BASELINE_USAGE = `VIE-001 baseline policy (RESEARCH; no exchange access; nothing is approved)
  baseline:policy [--file <policy.json>] [--register true]   Validate and hash a policy (default: the PROPOSED policy); --register stores it (needs DB)
  baseline:compare [--out <file.json>]                        Offline policy comparison on deterministic synthetic fixtures (writes only --out)
  baseline:coverage --series-id <id> --from <iso> --to <iso> [--policy-version <v>]   Status/availability over a range (computed, not stored)
  baseline:replay --series-id <id> --from <iso> --to <iso> --policy-version <v> [--persist true]   Deterministic replay; --persist stores hashed observations`;

export interface CliHelpers {
  readonly required: (flags: Map<string, string>, name: string) => string;
  readonly isoMs: (value: string, name: string) => number;
  readonly print: (value: unknown) => void;
  readonly actor: string;
}

export function isOfflineBaselineCommand(command: string, flags: Map<string, string>): boolean {
  return command === "baseline:compare" || (command === "baseline:policy" && flags.get("register") !== "true");
}

function readPolicy(flags: Map<string, string>): BaselinePolicyDocument {
  const file = flags.get("file");
  return validateBaselinePolicy(file === undefined ? proposedBaselinePolicy() : JSON.parse(readFileSync(file, "utf8")) as BaselinePolicyDocument);
}

/** Data class of a stored series: fixture, synthetic, local_import or exchange (official endpoints only). */
export async function seriesDataClass(db: Database, series: CandleSeriesRecord): Promise<"fixture" | "synthetic" | "local_import" | "exchange"> {
  if (series.sourceKind === "fixture") return "fixture";
  const rel = await candleReadRelation(db);
  const official = (await db.query<{ ok: boolean }>(
    `SELECT bool_and(source_endpoint = ANY($2::text[])) AS ok FROM ${rel} WHERE series_id = $1`, [series.seriesId, OFFICIAL_KLINE_ENDPOINT_PREFIXES])).rows[0]?.ok === true;
  return dataClassOf(series.sourceKind, official) as "synthetic" | "local_import" | "exchange";
}


export function runOfflineBaselineCommand(command: string, flags: Map<string, string>, h: Pick<CliHelpers, "print">): boolean {
  switch (command) {
    case "baseline:compare": {
      const report = buildBaselinePolicyComparison();
      const out = flags.get("out");
      if (out !== undefined) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
      const proposed = (report["policies"] as { id: string; hash: string }[]).find(p => p.id === "proposed");
      h.print({ label: "VIE-001 policy comparison — DETERMINISTIC SYNTHETIC FIXTURES (software behaviour, not real-market evidence)",
        proposedPolicyHash: proposed?.hash, policies: report["policies"], written: out ?? null, results: out === undefined ? report["results"] : (report["results"] as unknown[]).length });
      return true;
    }
    case "baseline:policy": {
      if (flags.get("register") === "true") return false;
      const policy = readPolicy(flags);
      h.print({ label: "VIE-001 baseline policy — " + (policy.status === "approved" ? "APPROVED" : "PROVISIONAL (owner decision required)"),
        policyId: policy.policyId, version: policy.version, status: policy.status, purpose: policy.purpose, policyHash: baselinePolicyHash(policy), registered: null, policy });
      return true;
    }
    default:
      return false;
  }
}

export async function runBaselineCommand(db: Database, command: string, flags: Map<string, string>, h: CliHelpers): Promise<boolean> {
  const { required, isoMs, print, actor } = h;
  switch (command) {
    case "baseline:policy": {
      const policy = readPolicy(flags);
      const hash = baselinePolicyHash(policy);
      const registered = flags.get("register") === "true" ? await new BaselinePolicyRepository(db).registerPolicy(policy, actor) : null;
      print({ label: "VIE-001 baseline policy — " + (policy.status === "approved" ? "APPROVED" : "PROVISIONAL (owner decision required)"),
        policyId: policy.policyId, version: policy.version, status: policy.status, purpose: policy.purpose, policyHash: hash, registered, policy });
      return true;
    }
    case "baseline:coverage":
    case "baseline:replay": {
      const series = await new CandleRepository(db).getSeries(required(flags, "series-id"));
      const fromMs = isoMs(required(flags, "from"), "--from");
      const toMs = isoMs(required(flags, "to"), "--to");
      if (!(toMs > fromMs) || toMs - fromMs > 31 * 86_400_000) throw new Error("--from/--to must span (0, 31] days.");
      const repo = new BaselinePolicyRepository(db);
      const version = flags.get("policy-version");
      const stored = version === undefined ? null : await repo.getPolicy(version);
      if (version !== undefined && stored === null) throw new Error("Policy " + version + " is not registered (baseline:policy --register true).");
      const policy = stored?.document ?? proposedBaselinePolicy();
      const persist = command === "baseline:replay" && flags.get("persist") === "true";
      if (persist && stored === null) throw new Error("--persist needs a registered --policy-version.");
      const measure = policy.volume.measure;
      if (policy.volume.provenance !== "candle") throw new Error("Candle series supply candle-derived turnover only; a trade-derived policy needs aggregate input.");
      const tf = TIMEFRAME_MS[series.key.timeframe];
      const candles = await new CandleRepository(db).loadCandles(series, fromMs - 8 * 86_400_000, toMs);
      const status = await new CandleRepository(db).seriesStatus(series);
      const index = indexObservations(observationsFromCandles(candles, measure));
      const counts: Record<string, number> = {};
      let created = 0;
      let identical = 0;
      const hashes: string[] = [];
      for (let t = Math.ceil(fromMs / tf) * tf; t < toMs; t += tf) {
        const o = computeBaselineV2({ series: series.key, observations: index, historyStartMs: status.firstOpenTimeMs ?? fromMs, observationOpenTimeMs: t, evaluatedAtMs: t + tf, policy });
        counts[o.status] = (counts[o.status] ?? 0) + 1;
        hashes.push(o.observationHash);
        if (persist) {
          if ((await repo.saveObservation(series.seriesId, o)) === "created") created += 1;
          else identical += 1;
        }
      }
      const evaluated = hashes.length;
      print({ label: "VIE-001 baseline " + (command === "baseline:coverage" ? "coverage" : "replay") + " — " + (policy.status === "approved" ? "approved policy" : "PROVISIONAL policy"),
        series: series.key, seriesId: series.seriesId, sourceKind: series.sourceKind, dataClass: await seriesDataClass(db, series),
        policyVersion: policy.version, policyHash: baselinePolicyHash(policy), window: { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() },
        evaluated, statusCounts: counts, availability: evaluated === 0 ? null : ((counts["ready"] ?? 0) / evaluated).toFixed(6),
        replayHash: hashes.length === 0 ? null : hashObject(hashes), persisted: persist ? { created, identical } : "not_persisted" });
      return true;
    }
    default:
      return false;
  }
}
