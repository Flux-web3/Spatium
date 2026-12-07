import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canonicalJson } from "@vie-mavi/research";
import { defaultRepoRoot } from "../readiness/evidence.js";
import { VIE008_FIXTURES, vie008Fixture, type DatasetInput, type Vie008Fixture, type Vie008Inputs } from "./fixtures.js";
import { loadThresholds } from "./model.js";
import { Vie008InputError, buildVie008Report, renderVie008Text, type Vie008Report } from "./report.js";

/**
 * `vie:history:qualify`: offline Stage 9 qualification and research validation.
 * Reads only local files (tracked config and, optionally, local datasets the owner
 * supplies); never opens a network or database connection; never runs the final OOS.
 * Exit 0 = qualified (unreachable: no trusted acceptance verifier exists),
 * 3 = evaluated, not qualified; 1 = evaluation error (malformed input fails closed).
 */
export const VIE008_USAGE = `VIE-008 historical qualification (OFFLINE; no network, no collection, no database writes, final OOS disabled)
  vie:history:qualify --fixture <${VIE008_FIXTURES.join("|")}>
  vie:history:qualify --price-manifest <m.json> --price-rows <rows.json>
                      [--volume-manifest <m.json> --volume-rows <rows.json>]     (VIE-001: 1h candles)
                      [--trades-manifest <m.json> --trades-rows <rows.json>]     (VIE-006: trade-derived one-minute aggregates)
                      [--acceptance <acceptance.json>] [--at <iso>] [--format <text|json|both>] [--output <file.json>] [--repo-root <dir>]
                      Exit 0 = qualified (unreachable in this build), 3 = not qualified, 1 = error.`;

export const VIE008_EXIT = { qualified: 0, notQualified: 3 } as const;
const ROLES = ["price", "volume", "trades"] as const;
const ALLOWED = new Set(["fixture", "acceptance", "at", "format", "output", "repo-root", ...ROLES.flatMap(r => [r + "-manifest", r + "-rows"])]);
const MAX_INPUT_BYTES = 512 * 1024 * 1024;

export function isVie008Command(command: string): boolean {
  return command === "vie:history:qualify";
}

/** Owner-supplied file: must exist and parse; anything else is an error (fail closed). */
function readInput(file: string, what: string): unknown {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { throw new Vie008InputError(what + " " + file + " cannot be read."); }
  if (text.length > MAX_INPUT_BYTES) throw new Vie008InputError(what + " " + file + " exceeds the input size limit.");
  try { return JSON.parse(text) as unknown; } catch { throw new Vie008InputError(what + " " + file + " is not valid JSON."); }
}

/** Tracked register: absent = null (missing evidence); present but unparseable = a malformed marker that fails validation. */
function readRegister(file: string): unknown {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, "utf8")) as unknown; } catch { return { malformed: true }; }
}

function localInputs(flags: Map<string, string>): Vie008Inputs {
  const pick = (role: (typeof ROLES)[number]): DatasetInput | null => {
    const m = flags.get(role + "-manifest"), r = flags.get(role + "-rows");
    if (m === undefined && r === undefined) return null;
    if (m === undefined || r === undefined) throw new Vie008InputError("--" + role + "-manifest and --" + role + "-rows must be given together.");
    return { manifest: readInput(m, role + " manifest"), rows: readInput(r, role + " rows") };
  };
  const price = pick("price");
  if (price === null) throw new Vie008InputError("--price-manifest and --price-rows are required without --fixture.");
  const id = (price.manifest as { datasetId?: unknown } | null)?.datasetId;
  return { label: "local datasets (" + (typeof id === "string" ? id : "unnamed") + ")", price, volume: pick("volume"), trades: pick("trades") };
}

export function runVie008(flags: Map<string, string>, out = { stdout: (s: string): void => { process.stdout.write(s); }, stderr: (s: string): void => { process.stderr.write(s); } }): Vie008Report {
  for (const key of flags.keys()) if (!ALLOWED.has(key)) throw new Vie008InputError("Unknown flag --" + key + " for vie:history:qualify.");
  const fixture = flags.get("fixture");
  const local = ROLES.some(r => flags.has(r + "-manifest") || flags.has(r + "-rows"));
  if ((fixture === undefined) === !local) throw new Vie008InputError("Give exactly one of --fixture or local datasets (--price-manifest/--price-rows ...).");
  const at = flags.get("at") ?? (fixture !== undefined ? "2026-12-07T00:00:00.000Z" : new Date().toISOString());
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/u.test(at) || !Number.isFinite(Date.parse(at))) throw new Vie008InputError("--at must be an ISO-8601 UTC timestamp.");
  const format = flags.get("format") ?? "both";
  if (format !== "text" && format !== "json" && format !== "both") throw new Vie008InputError("--format must be text, json or both.");
  const root = flags.get("repo-root") ?? defaultRepoRoot();
  let inputs: Vie008Inputs;
  if (fixture !== undefined) {
    if (!(VIE008_FIXTURES as readonly string[]).includes(fixture)) throw new Vie008InputError("--fixture must be one of " + VIE008_FIXTURES.join(", ") + ".");
    inputs = vie008Fixture(fixture as Vie008Fixture);
  } else inputs = localInputs(flags);
  const acceptanceFile = flags.get("acceptance");
  const report = buildVie008Report(inputs, {
    root, at: new Date(Date.parse(at)).toISOString(), thresholds: loadThresholds(root),
    costRegister: readRegister(path.join(root, "config/cost-and-margin-source-register.v1.json")),
    rightsRegister: readRegister(path.join(root, "config/market-data-rights-register.v2.json")),
    acceptance: acceptanceFile === undefined ? null : readInput(acceptanceFile, "acceptance")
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
