import { readFileSync } from "node:fs";
import { CandleRepository, ExperimentRepository, type Database } from "@vie-mavi/persistence";
import {
  DEFAULT_FILL_MODEL,
  buildS05ExperimentMatrix,
  buildS05Readiness,
  matrixHash,
  protocolHash,
  runS05Experiment,
  s05ConfigHash,
  s05ProtocolV1,
  syntheticS05Fixture,
  validateProtocol,
  S05_FINAL_OOS_REFUSAL,
  S05PolicyError,
  assertS05ResearchEnvironment,
  classifyS05Protocol,
  s05RoleLabel,
  type CostRegisterLike,
  type DataClass,
  type S05Protocol
} from "@vie-mavi/research";
import { seriesDataClass, type CliHelpers } from "./baseline-cli.js";
import { loadProtocol, s05Readiness } from "./qualification-cli.js";

/**
 * S05 research commands (docs/DECISIONS/0017-s05-research-baseline-policy.md). Nothing here contacts an
 * exchange, enables collection, issues a signal or promotes a strategy. S05-v1 is the immutable research
 * baseline (the pinned v1 protocol and its pre-registered matrix); a successor candidate runs under its own
 * frozen protocol with a successor version. Plans write nothing; fixture results are labelled FIXTURE — NOT
 * EVIDENCE; persisted runs refuse a production database; the one-shot final out-of-sample experiments are
 * refused until the owner records that decision.
 */
export const S05_RESEARCH_USAGE = `S05 research (RESEARCH ONLY; SHADOW / SIMULATED; disabled in production; no exchange access)
  research:s05:plan [--protocol <frozen.json>]               Pre-registered experiment matrix (writes nothing). Default: the S05-v1 baseline;
                                                             a successor protocol must declare a successor version and its own protocolId
  research:s05:run --experiment <id> (--fixture cycles|whipsaw | --series-id <id>) [--protocol <frozen.json>] [--persist true]
                                                             (final_oos experiments are refused: they need a recorded owner decision)
  research:s05:compare --experiments <id,id,...>             Latest stored results side by side (needs DB)
  research:s05:report                                        Registered experiments, trial counts, latest statuses (needs DB)
  research:s05:readiness [--offline true] [--protocol <frozen.json>]   Machine-readable readiness (no performance)`;

const LABEL = "RESEARCH ONLY — SHADOW / SIMULATED; not validated, not approved; S05 is disabled in production";

export function isOfflineS05Command(command: string, flags: Map<string, string>): boolean {
  return command === "research:s05:plan" ||
    (command === "research:s05:readiness" && flags.get("offline") === "true") ||
    (command === "research:s05:run" && flags.has("fixture") && flags.get("persist") !== "true");
}

function protocolFrom(flags: Map<string, string>): S05Protocol {
  const path = flags.get("protocol");
  const protocol = path === undefined ? validateProtocol(s05ProtocolV1()) : loadProtocol(path);
  classifyS05Protocol(protocol); // S05-v1 unchanged, or a declared successor with its own protocol id
  return protocol;
}

function roleOf(protocol: S05Protocol): { readonly s05Role: string; readonly s05Label: string } {
  const role = classifyS05Protocol(protocol);
  return { s05Role: role.kind, s05Label: s05RoleLabel(role) };
}

function refuseFinalOos(manifest: { readonly phase: string }): void {
  if (manifest.phase === "final_oos") throw new S05PolicyError(S05_FINAL_OOS_REFUSAL);
}

function costRegister(): CostRegisterLike {
  for (const path of ["config/cost-and-margin-source-register.v1.json", "/app/config/cost-and-margin-source-register.v1.json"]) {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as CostRegisterLike;
    } catch {
      // try the next location
    }
  }
  throw new Error("config/cost-and-margin-source-register.v1.json not found (run from the repository or image root).");
}

export function runOfflineS05Command(command: string, flags: Map<string, string>, h: Pick<CliHelpers, "print">): boolean {
  switch (command) {
    case "research:s05:plan": {
      const protocol = protocolFrom(flags);
      const matrix = buildS05ExperimentMatrix(protocol);
      h.print({ label: LABEL + " — PLAN ONLY (nothing written)", ...roleOf(protocol), protocolId: protocol.protocolId, protocolHash: protocolHash(protocol),
        canonicalConfigHash: s05ConfigHash(protocol.baseConfig), matrixHash: matrixHash(matrix),
        experiments: matrix.map(m => ({ id: m.experimentId, kind: m.kind, phase: m.phase, window: m.window, strategyVersion: m.strategyVersion, configHash: m.configHash,
          dataRequirement: m.dataRequirement, costScenarios: m.costScenarios, stress: m.stress, manifestHash: m.manifestHash })) });
      return true;
    }
    case "research:s05:readiness": {
      if (flags.get("offline") !== "true") return false;
      h.print(buildS05Readiness({ protocol: protocolFrom(flags), series: [], costRegister: costRegister() }));
      return true;
    }
    case "research:s05:run": {
      if (!flags.has("fixture") || flags.get("persist") === "true") return false;
      h.print(runFixtureExperiment(flags));
      return true;
    }
    default:
      return false;
  }
}

function runFixtureExperiment(flags: Map<string, string>): Record<string, unknown> {
  const protocol = protocolFrom(flags);
  const id = flags.get("experiment");
  const manifest = buildS05ExperimentMatrix(protocol).find(m => m.experimentId === id);
  if (manifest === undefined) throw new Error("Unknown experiment " + String(id) + " (see research:s05:plan).");
  refuseFinalOos(manifest);
  const fixture = flags.get("fixture");
  if (fixture !== "cycles" && fixture !== "whipsaw") throw new Error("--fixture must be cycles or whipsaw.");
  const candles = syntheticS05Fixture(fixture, "BTCUSDT", manifest.timeframe, manifest.timeframe === "4h" ? Date.UTC(2022, 0, 1) : undefined);
  const result = runS05Experiment({ manifest, protocol, candles, dataClass: "fixture", funding: { status: "not_applicable" }, fill: DEFAULT_FILL_MODEL });
  return { label: LABEL + " — FIXTURE RESULT, NOT EVIDENCE (not persisted)", ...roleOf(protocol), manifestHash: manifest.manifestHash, configHash: manifest.configHash, protocolHash: manifest.protocolHash, result };
}

export async function runS05ResearchCommand(db: Database, command: string, flags: Map<string, string>, h: CliHelpers): Promise<boolean> {
  const { required, print, actor } = h;
  switch (command) {
    case "research:s05:run": {
      const protocol = protocolFrom(flags);
      const matrix = buildS05ExperimentMatrix(protocol);
      const id = required(flags, "experiment");
      const manifest = matrix.find(m => m.experimentId === id);
      if (manifest === undefined) throw new Error("Unknown experiment " + id + " (see research:s05:plan).");
      refuseFinalOos(manifest);
      if (flags.get("persist") === "true") assertS05ResearchEnvironment(process.env.VIE_ENVIRONMENT);
      const fixture = flags.get("fixture");
      let candles;
      let dataClass: DataClass;
      let integrity: { status: "pass" | "fail"; failures: string[] } | undefined;
      let seriesId: string | null = null;
      let funding: { status: "not_applicable" } | { status: "unavailable"; reason: string } = { status: "not_applicable" };
      if (fixture !== undefined) {
        if (fixture !== "cycles" && fixture !== "whipsaw") throw new Error("--fixture must be cycles or whipsaw.");
        candles = syntheticS05Fixture(fixture, "BTCUSDT", manifest.timeframe, manifest.timeframe === "4h" ? Date.UTC(2022, 0, 1) : undefined);
        dataClass = "fixture";
      } else {
        const series = await new CandleRepository(db).getSeries(required(flags, "series-id"));
        seriesId = series.seriesId;
        dataClass = await seriesDataClass(db, series);
        if (series.key.productType !== "spot") funding = { status: "unavailable", reason: "no_rights_cleared_funding_history_in_this_build" };
        if (dataClass !== "fixture" && dataClass !== "synthetic") {
          const readiness = await s05Readiness(db, series, protocol);
          integrity = { status: readiness["eligible"] === true ? "pass" : "fail", failures: readiness["reasons"] as string[] };
        }
        candles = await new CandleRepository(db).loadCandles(series);
      }
      const result = runS05Experiment({ manifest, protocol, candles, dataClass, funding, fill: DEFAULT_FILL_MODEL, ...(integrity === undefined ? {} : { integrity }) });
      let stored: unknown = "not_persisted";
      if (flags.get("persist") === "true") {
        const repo = new ExperimentRepository(db);
        await repo.register(manifest as unknown as Parameters<ExperimentRepository["register"]>[0], actor);
        stored = await repo.recordResult({ experimentId: manifest.experimentId, status: result.status, dataClass, dataSnapshotHash: result.dataSnapshotHash,
          result: result as unknown as Record<string, unknown>, decisionLog: result.decisionLog, recordedBy: actor });
      }
      print({ label: LABEL + (dataClass === "fixture" || dataClass === "synthetic" ? " — FIXTURE RESULT, NOT EVIDENCE" : " — real-data research result, not validated"),
        ...roleOf(protocol), seriesId, manifestHash: manifest.manifestHash, configHash: manifest.configHash, protocolHash: manifest.protocolHash, stored, result });
      return true;
    }
    case "research:s05:compare": {
      const ids = required(flags, "experiments").split(",").map(s => s.trim()).filter(Boolean);
      const rows = (await db.query(
        `SELECT DISTINCT ON (r.experiment_id) r.experiment_id, r.run_seq, r.status, r.data_class, r.evidence_label, r.result_hash, r.result->'outputs' AS outputs
           FROM vie.research_experiment_results r WHERE r.experiment_id = ANY($1::text[]) ORDER BY r.experiment_id, r.run_seq DESC`, [ids])).rows;
      print({ label: LABEL + " — comparison of stored results (each labelled with its data class)", requested: ids, results: rows });
      return true;
    }
    case "research:s05:report": {
      const repo = new ExperimentRepository(db);
      print({ label: LABEL, trialCountsByFamily: await repo.trialCounts(), experiments: await repo.list() });
      return true;
    }
    case "research:s05:readiness": {
      const protocol = protocolFrom(flags);
      const offline = flags.get("offline") === "true";
      const series = [];
      if (!offline) {
        for (const s of await new CandleRepository(db).listSeries()) {
          const dataClass = await seriesDataClass(db, s);
          const r = s.key.timeframe === protocol.timeframe && dataClass !== "fixture" && dataClass !== "synthetic" ? await s05Readiness(db, s, protocol) : null;
          series.push({ venue: s.key.venue, productType: s.key.productType, symbol: s.key.symbol, timeframe: s.key.timeframe, sourceKind: s.sourceKind, dataClass,
            eligible: r?.["eligible"] === true, reasons: (r?.["reasons"] as string[] | undefined) ?? [dataClass === "fixture" || dataClass === "synthetic" ? "fixture_or_synthetic" : "not_protocol_timeframe"] });
        }
      }
      print(buildS05Readiness({ protocol, series, costRegister: costRegister() }));
      return true;
    }
    default:
      return false;
  }
}
