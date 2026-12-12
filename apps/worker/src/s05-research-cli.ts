import { readFileSync } from "node:fs";
import { CandleRepository, ExperimentRepository, type Database } from "@vie-mavi/persistence";
import {
  buildS05Readiness,
  s05ProtocolV1,
  validateProtocol,
  type CostRegisterLike,
  type S05Protocol
} from "@vie-mavi/research";
import { seriesDataClass, type CliHelpers } from "./baseline-cli.js";
import { loadProtocol, s05Readiness } from "./qualification-cli.js";

/**
 * Read-only access to archived S05 readiness and stored experiment reports.
 * S05 is retired: no new plans, fixtures, backtests, walk-forward runs or
 * forward evaluation are permitted through this CLI.
 */
export const S05_RESEARCH_USAGE = `S05 (RETIRED; READ-ONLY ARCHIVE)
  research:s05:compare --experiments <id,id,...>  Compare previously stored results (needs DB)
  research:s05:report                             List previously stored experiments/results (needs DB)
  research:s05:readiness [--offline true] [--protocol <frozen.json>]  Read-only readiness view`;

const LABEL = "S05 ARCHIVE — RETIRED; READ-ONLY; NOT APPROVED FOR TRADING";

export function isOfflineS05Command(command: string, flags: Map<string, string>): boolean {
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
  if (command !== "research:s05:readiness" || flags.get("offline") !== "true") return false;
  h.print(buildS05Readiness({ protocol: protocolFrom(flags), series: [], costRegister: costRegister() }));
  return true;
}

export async function runS05ResearchCommand(db: Database, command: string, flags: Map<string, string>, h: CliHelpers): Promise<boolean> {
  const { required, print } = h;
  switch (command) {
    case "research:s05:plan":
    case "research:s05:run":
    case "research:walk-forward":
      throw new Error("S05 is retired. New experiment plans, fixture/real-data runs and walk-forward runs are disabled.");
    case "research:s05:compare": {
      const ids = required(flags, "experiments").split(",").map(s => s.trim()).filter(Boolean);
      const rows = (await db.query(
        `SELECT DISTINCT ON (r.experiment_id) r.experiment_id, r.run_seq, r.status, r.data_class, r.evidence_label, r.result_hash, r.result->'outputs' AS outputs
           FROM vie.research_experiment_results r WHERE r.experiment_id = ANY($1::text[]) ORDER BY r.experiment_id, r.run_seq DESC`, [ids])).rows;
      print({ label: LABEL, requested: ids, results: rows });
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
          const result = s.key.timeframe === protocol.timeframe && dataClass !== "fixture" && dataClass !== "synthetic"
            ? await s05Readiness(db, s, protocol)
            : null;
          series.push({
            venue: s.key.venue,
            productType: s.key.productType,
            symbol: s.key.symbol,
            timeframe: s.key.timeframe,
            sourceKind: s.sourceKind,
            dataClass,
            eligible: result?.["eligible"] === true,
            reasons: (result?.["reasons"] as string[] | undefined) ??
              [dataClass === "fixture" || dataClass === "synthetic" ? "fixture_or_synthetic" : "not_protocol_timeframe"]
          });
        }
      }
      print(buildS05Readiness({ protocol, series, costRegister: costRegister() }));
      return true;
    }
    default:
      return false;
  }
}
