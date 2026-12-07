import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Candle } from "@vie-mavi/domain";
import { canonicalJson } from "@vie-mavi/research";
import { defaultRepoRoot } from "../readiness/evidence.js";
import type { CostRegister } from "./costs.js";
import type { RightsRegisterLike } from "./dataset.js";
import { VIE008_FIXTURES, vie008Fixture, type Vie008Fixture, type Vie008Inputs } from "./fixtures.js";
import { loadThresholds, type DatasetManifest } from "./model.js";
import { buildVie008Report, renderVie008Text, type Vie008Report } from "./report.js";

/**
 * `vie:history:qualify`: offline Stage 9 qualification and research validation.
 * Reads only local files (tracked config and, optionally, a local dataset the
 * owner supplies); never opens a network or database connection.
 * Exit 0 = qualified (needs accepted real-data evidence; unreachable today),
 * 3 = evaluated, not qualified; 1 = evaluation error.
 */
export const VIE008_USAGE = `VIE-008 historical qualification (OFFLINE; no network, no collection, no database writes)
  vie:history:qualify --fixture <${VIE008_FIXTURES.join("|")}> | --manifest <dataset.json> --candles <rows.json>
                      [--at <iso>] [--format <text|json|both>] [--output <file.json>] [--repo-root <dir>]
                      Exit 0 = qualified (accepted real-data evidence only), 3 = not qualified, 1 = error.`;

export const VIE008_EXIT = { qualified: 0, notQualified: 3 } as const;
const ALLOWED = new Set(["fixture", "manifest", "candles", "at", "format", "output", "repo-root"]);

export function isVie008Command(command: string): boolean {
  return command === "vie:history:qualify";
}

function readJson<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return null; }
}

/** A locally supplied dataset (owner-provided files only); its manifest decides its evidence class and rights. */
function localInputs(manifestFile: string, candlesFile: string): Vie008Inputs {
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as DatasetManifest;
  const candles = JSON.parse(readFileSync(candlesFile, "utf8")) as Candle[];
  if (!Array.isArray(candles)) throw new Error("--candles must contain a JSON array of candles.");
  return { label: "local dataset " + manifest.datasetId, price: { manifest, candles }, volume: null };
}

export function runVie008(flags: Map<string, string>, out = { stdout: (s: string): void => { process.stdout.write(s); }, stderr: (s: string): void => { process.stderr.write(s); } }): Vie008Report {
  for (const key of flags.keys()) if (!ALLOWED.has(key)) throw new Error("Unknown flag --" + key + " for vie:history:qualify.");
  const fixture = flags.get("fixture");
  if ((fixture === undefined) === (flags.get("manifest") === undefined)) throw new Error("Give exactly one of --fixture or --manifest (with --candles).");
  const at = flags.get("at") ?? (fixture !== undefined ? "2026-12-07T00:00:00.000Z" : new Date().toISOString());
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/u.test(at) || !Number.isFinite(Date.parse(at))) throw new Error("--at must be an ISO-8601 UTC timestamp.");
  const format = flags.get("format") ?? "both";
  if (format !== "text" && format !== "json" && format !== "both") throw new Error("--format must be text, json or both.");
  const root = flags.get("repo-root") ?? defaultRepoRoot();
  let inputs: Vie008Inputs;
  if (fixture !== undefined) {
    if (!(VIE008_FIXTURES as readonly string[]).includes(fixture)) throw new Error("--fixture must be one of " + VIE008_FIXTURES.join(", ") + ".");
    inputs = vie008Fixture(fixture as Vie008Fixture);
  } else {
    const candles = flags.get("candles");
    if (candles === undefined) throw new Error("--manifest needs --candles.");
    inputs = localInputs(flags.get("manifest")!, candles);
  }
  const report = buildVie008Report(inputs, {
    root, at: new Date(Date.parse(at)).toISOString(), thresholds: loadThresholds(root),
    costRegister: readJson<CostRegister>(path.join(root, "config/cost-and-margin-source-register.v1.json")),
    rightsRegister: readJson<RightsRegisterLike>(path.join(root, "config/market-data-rights-register.v2.json")),
    acceptance: null
  });
  const json = canonicalJson(report);
  const output = flags.get("output");
  if (output !== undefined) writeFileSync(output, json + "\n", { encoding: "utf8", mode: 0o600 });
  if (format !== "text") out.stdout(json + "\n");
  if (format === "text") out.stdout(renderVie008Text(report));
  if (format === "both") out.stderr(renderVie008Text(report));
  process.exitCode = report.qualified ? VIE008_EXIT.qualified : VIE008_EXIT.notQualified;
  return report;
}
