#!/usr/bin/env node
// Release gate: blocks a production release when a gated capability is switched on without a recorded
// owner approval, when a flag is not fail-closed, or when migrations would reach production unapproved.
//   node scripts/release-gate.mjs [--render render.yaml] [--approvals release/approvals.json] [--deploy-migrations]
// Prints an objective pass/fail checklist (JSON) and exits 1 when anything blocks.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkMigrations } from "./check-migrations.mjs";
import { LEDGER_FILE } from "./release/deploy-guard.mjs";
import { runValidator } from "./release/compat.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Minimal render.yaml env reader: `- key: NAME` followed by `value: X` (no value → secret/unset). */
export function renderEnv(text) {
  const env = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const k = /^\s*-\s*key:\s*([A-Z0-9_]+)\s*$/u.exec(lines[i]);
    if (!k) continue;
    const v = /^\s*value:\s*"?([^"\n]*)"?\s*$/u.exec(lines[i + 1] ?? "");
    env[k[1]] = v ? v[1] : null;
  }
  return env;
}

/** Flags the code reads must be strict (`=== "true"` or the strict bool() helper): anything else is off. */
export function failClosedViolations(root = ROOT) {
  const files = ["apps/product/src/config.ts", "apps/worker/src/config.ts", "apps/publication/src/config.ts", "packages/notifications/src/telegram.ts"];
  const out = [];
  for (const f of files) {
    const src = readFileSync(path.join(root, f), "utf8");
    for (const m of src.matchAll(/env(?:\.|\[")([A-Z0-9_]*(?:ENABLED|APPROVED|AUTHORIZED))"?\]?\s*(!==|===|!=|==|\?\?)\s*("[^"]*"|true|false)?/gu)) {
      const [, name, op, rhs] = m;
      const strictOn = (op === "===" && rhs === '"true"') || (op === "!==" && rhs === '"true"');
      if (!strictOn) out.push(`${f}: ${name} ${op} ${rhs ?? ""} is not a strict "true" comparison`);
    }
    // Strict helpers (bool(): only "true"/"false" accepted, anything else throws) must default to false.
    for (const m of src.matchAll(/bool\(\s*env(?:\.[A-Z0-9_]+)?\s*,\s*"([A-Z0-9_]*(?:ENABLED|APPROVED|AUTHORIZED))"\s*,\s*(true|false)\s*\)/gu)) {
      if (m[2] !== "false") out.push(`${f}: ${m[1]} defaults to ${m[2]}`);
    }
  }
  return out;
}

/** `recordedLevel` is for fixtures only; the CLI always reads release/production-ledger.json. */
export function evaluateGate({ root = ROOT, renderText, approvals, deployMigrations = false, recordedLevel }) {
  const env = renderEnv(renderText);
  const checks = [];
  for (const c of approvals.capabilities) {
    const value = env[c.env];
    const enabled = value === c.enabledWhen;
    const pass = !enabled || c.approved === true;
    checks.push({ id: "capability:" + c.id, pass, detail: `${c.env}=${value ?? "unset"}; ${enabled ? (c.approved ? "enabled with approval (" + c.status + ")" : "ENABLED WITHOUT APPROVAL") : "off"}` });
  }
  const known = new Set(approvals.capabilities.map(c => c.env));
  for (const [k, v] of Object.entries(env)) {
    if (/(ENABLED|APPROVED|AUTHORIZED)$/u.test(k) && v === "true" && !known.has(k)) checks.push({ id: "capability:unregistered:" + k, pass: false, detail: k + "=true is not registered in release/approvals.json" });
  }
  const fc = failClosedViolations(root);
  checks.push({ id: "flags:fail_closed", pass: fc.length === 0, detail: fc.length === 0 ? "all gated flags compare strictly to \"true\"" : fc.join("; ") });
  const { migrations, problems } = checkMigrations(root);
  checks.push({ id: "migrations:consistency", pass: problems.length === 0, detail: problems.length === 0 ? `${migrations.length} migrations consistent` : problems.join("; ") });
  const applied = approvals.migrations.productionApplied;
  const pending = migrations.filter(m => m.version > applied).map(m => m.version);
  const unapproved = pending.filter(v => !approvals.migrations.pendingApprovedForProduction.some(a => a.version === v && a.approver));
  checks.push({ id: "migrations:production_approval", pass: !deployMigrations || unapproved.length === 0,
    detail: pending.length === 0 ? "nothing pending" : `${pending.length} pending (${pending[0]}…${pending.at(-1)}); unapproved: ${unapproved.length}${deployMigrations ? "" : " (informational: --deploy-migrations not requested)"}` });
  // The level the approvals record and the level the deploy guard reads must be the same fact.
  const recorded = recordedLevel ?? JSON.parse(readFileSync(path.join(root, LEDGER_FILE), "utf8")).latest;
  checks.push({ id: "migrations:recorded_level", pass: recorded === applied, detail: recorded === applied ? `approvals and ${LEDGER_FILE} both record ${applied}` : `approvals record ${applied}, ${LEDGER_FILE} records ${recorded}` });
  // Old/new application compatibility across the planned release (scripts/release/compat.mjs): analysis
  // only, it never applies a migration or deploys.
  const compat = runValidator({ root });
  const blocking = compat.findings.filter(f => f.severity === "error" || f.severity === "warning");
  checks.push({ id: "migrations:release_compatibility", pass: compat.ok,
    detail: compat.ok ? `plan and manifest consistent; ${compat.findings.filter(f => f.severity === "acknowledged").length} warning(s) owner-acknowledged; inputs ${compat.inputsSha256.slice(0, 12)}` : blocking.map(f => `${f.code}[${f.subject}]`).join("; ") });
  return { pass: checks.every(c => c.pass), checks };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i < 0 ? dflt : process.argv[i + 1]; };
  const result = evaluateGate({
    renderText: readFileSync(path.resolve(ROOT, arg("--render", "render.yaml")), "utf8"),
    approvals: JSON.parse(readFileSync(path.resolve(ROOT, arg("--approvals", "release/approvals.json")), "utf8")),
    deployMigrations: process.argv.includes("--deploy-migrations")
  });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exitCode = result.pass ? 0 : 1;
}
