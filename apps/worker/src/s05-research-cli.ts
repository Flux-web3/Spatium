import { readFileSync } from "node:fs";
import { CandleRepository, ExperimentRepository, QualificationRepository, type Database } from "@vie-mavi/persistence";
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
  type CostRegisterLike,
  type DataClass,
  type S05Protocol
} from "@vie-mavi/research";
import { seriesDataClass, type CliHelpers } from "./baseline-cli.js";
import { loadProtocol, s05Readiness } from "./qualification-cli.js";

/**
 * S05 research-readiness commands. Nothing here contacts an exchange,
 * enables collection or promotes a strategy. Plans write nothing; fixture
 * results are labelled FIXTURE — NOT EVIDENCE; the final out-of-sample run is
 * one-shot and only for eligible real data.
 */
export const S05_RESEARCH_USAGE = `S05 research readiness (RESEARCH ONLY; SHADOW / SIMULATED; no exchange access)
  research:s05:plan [--protocol <frozen.json>]               Pre-registered experiment matrix (writes nothing)
  research:s05:run --experiment <id> (--fixture cycles|whipsaw | --series-id <id>) [--protocol <frozen.json>] [--persist true]
  research:s05:compare --experiments <id,id,...>             Latest stored results side by side (needs DB)
  research:s05:report                                        Registered experiments, trial counts, latest statuses (needs DB)
  research:s05:readiness [--offline true] [--protocol <frozen.json>]   Machine-readable readiness (no performance)`;

const LABEL = "RESEARCH ONLY — SHADOW / SIMULATED; not validated, not approved";

export function isOfflineS05Command(command: string, flags: Map<string, string>): boolean {
  // Only the read-only readiness view survives retirement. New experiment
  // plans and fixture/real-data runs are not part of the active product.
  return command === "research:s05:readiness" && flags.get("offline") === "true";
}

function protocolFrom(flags: Map<string, string>): S05Protocol {
  const path = flags.get("protocol");
  return path === undefined ? validateProtocol(s05ProtocolV1()) : loadProtocol(path);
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
      throw new Error("S05 is retired. New experiment plans and runs are disabled.");
      const protocol = protocolFrom(flags);
      const matrix = buildS05ExperimentMatrix(protocol);
      h.print({ label: LABEL + " — PLAN ONLY (nothing written)", protocolId: protocol.protocolId, protocolHash: protocolHash(protocol),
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
      throw new Error("S05 is retired. New fixture and real-data experiment runs are disabled.");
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
  const fixture = flags.get("fixture");
  if (fixture !== "cycles" && fixture !== "whipsaw") throw new Error("--fixture must be cycles or whipsaw.");
  const candles = syntheticS05Fixture(fixture, "BTCUSDT", manifest.timeframe, manifest.timeframe === "4h" ? Date.UTC(2022, 0, 1) : undefined);
  const result = runS05Experiment({ manifest, protocol, candles, dataClass: "fixture", funding: { status: "not_applicable" }, fill: DEFAULT_FILL_MODEL });
  return { label: LABEL + " — FIXTURE RESULT, NOT EVIDENCE (not persisted)", manifestHash: manifest.manifestHash, configHash: manifest.configHash, protocolHash: manifest.protocolHash, result };
}

export async function runS05ResearchCommand(db: Database, command: string, flags: Map<string, string>, h: CliHelpers): Promise<boolean> {
  const { required, print, actor } = h;
  switch (command) {
    case "research:s05:run": {
      throw new Error("S05 is retired. New fixture and real-data experiment runs are disabled.");
      const protocol = protocolFrom(flags);
      const matrix = buildS05ExperimentMatrix(protocol);
      const id = required(flags, "experiment");
      const manifest = matrix.find(m => m.experimentId === id);
      if (manifest === undefined) throw new Error("Unknown experiment " + id + " (see research:s05:plan).");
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
        if (manifest.phase === "final_oos" && (dataClass === "exchange" || dataClass === "local_import") && integrity?.status === "pass") {
          await new QualificationRepository(db).claimOutOfSample({ protocolHash: protocolHash(protocol), seriesId: series.seriesId,
            runKey: "experiment:" + manifest.experimentId + ":" + series.seriesId, configHash: manifest.configHash, evaluatedBy: actor });
        }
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
        seriesId, manifestHash: manifest.manifestHash, configHash: manifest.configHash, protocolHash: manifest.protocolHash, stored, result });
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
