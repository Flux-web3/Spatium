#!/usr/bin/env node
// Merge/auto-deploy guard (docs/release/AUTO-DEPLOY-RELEASE.md).
//
// Render deploys main automatically once every check on the commit has passed (render.yaml:
// autoDeployTrigger checksPass). So a commit that must not be deployed yet has to fail a check on main. This
// is that check: it compares what the tree needs from the database with the recorded production level
// (release/production-ledger.json) and fails when deploying the tree now would be an outage or a regression.
//
// It reads files (and, with --verify-evidence, one public GitHub Actions run). It never connects to a
// database, never deploys and never changes a Render setting.
//
//   node scripts/release/deploy-guard.mjs                      report; exit 1 when the tree may not deploy
//   node scripts/release/deploy-guard.mjs --report-only        report; always exit 0 (draft pull requests)
//   node scripts/release/deploy-guard.mjs --verify-evidence    also check evidenceRun against GitHub
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DATABASE_WORKFLOW } from "./lib/workflow-policy.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const LEDGER_FILE = "release/production-ledger.json";
export const HEALTH_PATH = "/api/app/v1/health";
export const START_COMMAND = "node apps/product/dist/main.js";
// The first migration after which an application that reads 5m bars from vie.market_candles goes stale.
export const RESOLVED_READER_FROM = "046";
const RUN_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)$/u;
const num = version => String(version).slice(0, 3);

const readIf = p => (existsSync(p) ? readFileSync(p, "utf8") : "");
const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:])\/\/[^\n]*/gu, "$1");
const yamlValue = (text, key) => new RegExp(`^\\s+${key}:\\s*"?([^"\\n#]*?)"?\\s*(?:#.*)?$`, "mu").exec(text)?.[1] ?? null;

/** What a source tree needs from the database and how Render would deploy it. Derived from the code, not declared. */
export function describeTree(root) {
  const dir = path.join(root, "db/migrations");
  const shipped = readdirSync(dir).filter(f => f.endsWith(".up.sql")).sort().map(f => f.replace(/\.up\.sql$/u, ""));
  const productDir = path.join(root, "apps/product/src");
  const product = readdirSync(productDir).filter(f => f.endsWith(".ts") && f !== "admin.ts").map(f => stripComments(readFileSync(path.join(productDir, f), "utf8"))).join("\n");
  const reader = stripComments(readIf(path.join(root, "packages/persistence/src/candle-repository.ts")));
  const render = readIf(path.join(root, "render.yaml")).split("\n").filter(l => !/^\s*#/u.test(l)).join("\n");
  return {
    shipped,
    // The product schema gate refuses readiness until every shipped migration is applied.
    schemaGate: /\bnew SchemaGate\s*\(/u.test(product),
    // Reads vie.market_candles_resolved when it exists, vie.market_candles before 046.
    resolvedReader: /\bcandleReadRelation\s*\(/u.test(reader),
    migratesAtStart: /\bapplyMigrations\b/u.test(product),
    render: {
      trigger: yamlValue(render, "autoDeployTrigger"), healthCheckPath: yamlValue(render, "healthCheckPath"),
      dockerCommand: yamlValue(render, "dockerCommand"), preDeployCommand: yamlValue(render, "preDeployCommand"), plan: yamlValue(render, "plan")
    }
  };
}

/** Problems in the recorded level itself. A level after 039 needs the run that applied it. */
export function ledgerProblems(ledger, shipped) {
  const out = [];
  const add = (code, detail) => out.push({ code, detail });
  if (typeof ledger?.latest !== "string" || !/^\d{3}_[a-z0-9_]+$/u.test(ledger.latest)) { add("ledger_record_invalid", "latest must be a migration version"); return out; }
  if (!Array.isArray(ledger.checksumDrift)) add("ledger_record_invalid", "checksumDrift must be a list (empty when reconciled)");
  if (!shipped.includes(ledger.latest)) add("tree_missing_applied_migration", `production has ${ledger.latest}; this tree does not ship it, so its database tooling would refuse the ledger`);
  if (num(ledger.latest) > "039") {
    if (!RUN_URL.test(ledger.evidenceRun ?? "")) add("ledger_record_without_evidence", "evidenceRun must be the GitHub Actions URL of the migrate run that applied this level");
    if ((ledger.checksumDrift ?? []).length > 0) add("ledger_record_contradictory", "migrations cannot have been applied while checksum drift remained: the runner refuses it");
  }
  return out;
}

/** May this tree be auto-deployed against this production level? Pure and deterministic. */
export function evaluateDeploy({ tree, ledger }) {
  const problems = ledgerProblems(ledger, tree.shipped);
  const add = (code, detail) => problems.push({ code, detail });
  if (typeof ledger?.latest === "string") {
    const pending = tree.shipped.filter(v => v > ledger.latest);
    if (tree.schemaGate && pending.length > 0) add("deploy_before_migration", `the product schema gate refuses readiness until ${pending.length} migration(s) are applied (${pending[0]} … ${pending.at(-1)})`);
    if (tree.schemaGate && (ledger.checksumDrift ?? []).length > 0) add("deploy_with_ledger_drift", "the product schema gate refuses a ledger with checksum drift; reconcile (C1) first");
    if (num(ledger.latest) >= RESOLVED_READER_FROM && !tree.resolvedReader) add("reader_predates_046", "046 stopped the 5m mirror; this tree still reads vie.market_candles and its baselines would go stale");
  }
  // Render settings this guard depends on. Auto-deploy stays ON (owner decision); "commit" would skip CI, and so this guard.
  if (tree.render.trigger !== "checksPass") add("auto_deploy_trigger_changed", `autoDeployTrigger is ${tree.render.trigger ?? "unset"}; it must stay checksPass`);
  if (tree.render.healthCheckPath !== HEALTH_PATH) add("health_check_changed", `healthCheckPath is ${tree.render.healthCheckPath ?? "unset"}; it must be ${HEALTH_PATH}`);
  if (tree.render.plan !== "free") add("plan_changed", `plan is ${tree.render.plan ?? "unset"}; it must stay free`);
  if (tree.migratesAtStart || tree.render.preDeployCommand !== null || tree.render.dockerCommand !== START_COMMAND) {
    add("deploy_could_migrate", "a deploy must never run migrations: no preDeployCommand, no applyMigrations in the product, and the plain start command");
  }
  return { ok: problems.length === 0, problems };
}

/** Title the database workflow gives a migrate run (its run-name). */
export const migrateRunTitle = through => `SPATIUM database: migrate ${through}`;

/** Check the recorded evidence run against GitHub. `run` is the API's workflow-run object. */
export function evidenceRunProblems(run, ledger, repository) {
  const url = RUN_URL.exec(ledger.evidenceRun ?? "");
  const out = [];
  if (url === null) return ["evidenceRun is not a run URL"];
  if (repository && url[1].toLowerCase() !== repository.toLowerCase()) out.push("the run belongs to another repository");
  if (String(run?.id) !== url[2]) out.push("run id mismatch");
  if (String(run?.path ?? "").split("@")[0] !== DATABASE_WORKFLOW) out.push("not a run of the database workflow");
  if (run?.event !== "workflow_dispatch" || run?.head_branch !== "main") out.push("not dispatched from main");
  if (run?.status !== "completed" || run?.conclusion !== "success") out.push("the run did not succeed");
  if (run?.display_title !== migrateRunTitle(ledger.latest)) out.push(`the run is "${run?.display_title}", not "${migrateRunTitle(ledger.latest)}"`);
  return out;
}

async function main(args) {
  const tree = describeTree(ROOT);
  const ledger = JSON.parse(readFileSync(path.join(ROOT, LEDGER_FILE), "utf8"));
  const result = evaluateDeploy({ tree, ledger });
  if (args.includes("--verify-evidence") && ledger.evidenceRun !== null) {
    const m = RUN_URL.exec(ledger.evidenceRun ?? "");
    let problems = ["evidenceRun is not a run URL"];
    if (m) {
      const headers = { accept: "application/vnd.github+json", "user-agent": "deploy-guard" };
      if (process.env.GITHUB_TOKEN) headers.authorization = "Bearer " + process.env.GITHUB_TOKEN;
      try {
        const r = await fetch(`https://api.github.com/repos/${m[1]}/actions/runs/${m[2]}`, { headers, signal: AbortSignal.timeout(20_000) });
        problems = r.ok ? evidenceRunProblems(await r.json(), ledger, process.env.GITHUB_REPOSITORY) : ["GitHub answered " + r.status];
      } catch { problems = ["GitHub could not be reached"]; }
    }
    for (const p of problems) result.problems.push({ code: "ledger_evidence_not_verified", detail: p });
    result.ok = result.problems.length === 0;
  }
  const reportOnly = args.includes("--report-only");
  console.log(`recorded production level: ${ledger.latest}${ledger.checksumDrift?.length ? ` (checksum drift: ${ledger.checksumDrift.join(", ")})` : ""}`);
  console.log(`this tree: ships through ${tree.shipped.at(-1)}; product schema gate ${tree.schemaGate ? "yes" : "no"}; reader works after 046 ${tree.resolvedReader ? "yes" : "no"}`);
  for (const p of result.problems) console.log(`${reportOnly ? "::warning::" : "::error::"}${p.code}: ${p.detail}`);
  console.log(result.ok ? "deploy guard: this tree may auto-deploy" : `deploy guard: DO NOT MERGE; this tree must not auto-deploy yet${reportOnly ? " (draft: reported, not enforced)" : ""}`);
  return result.ok || reportOnly ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
