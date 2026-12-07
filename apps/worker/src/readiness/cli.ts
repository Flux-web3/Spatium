import { writeFileSync } from "node:fs";
import type { Database } from "@vie-mavi/persistence";
import { evaluateReadiness, readinessJson, renderReadinessText, type ReadinessReport } from "./engine.js";
import { FIXTURE_NOW_MS, FIXTURE_SCENARIOS, databaseEvidence, defaultRepoRoot, fixtureEvidence, repositoryEvidence, type Env, type FixtureScenario } from "./evidence.js";

/**
 * `vie:release:readiness`: unified, fail-closed VIE-007 release readiness.
 * Exit codes separate "the evaluation ran" from "the release is ready":
 *   0 = evaluated and every gate is green (never reachable with fixtures);
 *   3 = evaluated, not ready (blockers listed);
 *   1 = the evaluation itself failed (bad input, unreadable database, ...).
 */
export const RELEASE_READINESS_USAGE = `VIE-007 release readiness (READ-ONLY; no network, no Telegram, no publication, no payments)
  vie:release:readiness [--offline true | --fixture <partial|qualified>] [--at <iso>] [--format <text|json|both>] [--output <file.json>] [--repo-root <dir>]
                        Nine fail-closed gates. Database mode (default) reads PostgreSQL in a READ ONLY transaction;
                        --offline uses tracked config + environment only; --fixture uses labelled synthetic evidence (never passes).
                        Exit 0 = ready, 3 = evaluated but not ready, 1 = evaluation error.`;

export const READINESS_EXIT = { ready: 0, notReady: 3 } as const;

export function isOfflineReadinessCommand(command: string, flags: Map<string, string>): boolean {
  return command === "vie:release:readiness" && (flags.get("offline") === "true" || flags.has("fixture"));
}

const ALLOWED_FLAGS = new Set(["offline", "fixture", "at", "format", "output", "repo-root"]);

function options(flags: Map<string, string>): { nowMs: number | null; format: "text" | "json" | "both"; output: string | null; root: string } {
  for (const key of flags.keys()) if (!ALLOWED_FLAGS.has(key)) throw new Error("Unknown flag --" + key + " for vie:release:readiness.");
  const at = flags.get("at");
  let nowMs: number | null = null;
  if (at !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/u.test(at) || !Number.isFinite(Date.parse(at))) throw new Error("--at must be an ISO-8601 UTC timestamp (e.g. 2026-12-07T00:00:00Z).");
    nowMs = Date.parse(at);
  }
  const format = flags.get("format") ?? "both";
  if (format !== "text" && format !== "json" && format !== "both") throw new Error("--format must be text, json or both.");
  if (flags.has("offline") && flags.get("offline") !== "true") throw new Error("--offline only accepts true.");
  return { nowMs, format, output: flags.get("output") ?? null, root: flags.get("repo-root") ?? defaultRepoRoot() };
}

function emit(report: ReadinessReport, o: { format: "text" | "json" | "both"; output: string | null }, out: { stdout: (s: string) => void; stderr: (s: string) => void }): void {
  const json = readinessJson(report);
  if (o.output !== null) writeFileSync(o.output, json + "\n", { encoding: "utf8", mode: 0o600 });
  if (o.format === "json" || o.format === "both") out.stdout(json + "\n");
  if (o.format === "text") out.stdout(renderReadinessText(report));
  if (o.format === "both") out.stderr(renderReadinessText(report));
  process.exitCode = report.releaseReady ? READINESS_EXIT.ready : READINESS_EXIT.notReady;
}

const STDIO = { stdout: (s: string): void => { process.stdout.write(s); }, stderr: (s: string): void => { process.stderr.write(s); } };

/** Offline evaluation (tracked config or built-in fixture). Never opens a network or database connection. */
export function runOfflineReadiness(flags: Map<string, string>, env: Env = process.env, out = STDIO): ReadinessReport {
  const o = options(flags);
  const base = repositoryEvidence({ root: o.root, env });
  const fixture = flags.get("fixture");
  let report: ReadinessReport;
  if (fixture !== undefined) {
    if (!(FIXTURE_SCENARIOS as readonly string[]).includes(fixture)) throw new Error("--fixture must be one of " + FIXTURE_SCENARIOS.join(", ") + ".");
    report = evaluateReadiness(fixtureEvidence(fixture as FixtureScenario, base), { nowMs: o.nowMs ?? FIXTURE_NOW_MS });
  } else {
    report = evaluateReadiness(base, { nowMs: o.nowMs ?? Date.now() });
  }
  emit(report, o, out);
  return report;
}

/** Database evaluation through existing repositories inside a READ ONLY transaction. */
export async function runDatabaseReadiness(db: Database, flags: Map<string, string>, migrationsDir: string, env: Env = process.env, out = STDIO): Promise<ReadinessReport> {
  const o = options(flags);
  const evidence = await databaseEvidence(db, { root: o.root, env, migrationsDir });
  const report = evaluateReadiness(evidence, { nowMs: o.nowMs ?? Date.now() });
  emit(report, o, out);
  return report;
}
