#!/usr/bin/env node
// SPATIUM production preflight: is it safe to enter a release stage (default: A0, the one-off full backup)?
//
// It reads two inputs and never contacts production:
//   1. The repository at a git ref (default origin/main): what production will actually run and dispatch.
//   2. A live evidence file (JSON), recorded by an operator from read-only sources (Render API, Supabase read-only
//      SQL, GitHub). Each observation carries its source and time; stale or missing evidence is BLOCKED, never PASS.
//
// Every check is PASS, FAIL or BLOCKED. A stage is READY only when every check it requires is PASS.
// It does not dispatch workflows, change settings, apply SQL or deploy. Exit 0 = READY, 1 = NOT READY, 2 = usage.
//
//   node scripts/release/preflight.mjs [--ref origin/main] [--evidence <file>] [--stage A0] [--now <ISO>] [--json]
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_REF = "xvlahjereqrwamjhnqhc";
export const CONFIRM_PHRASE = "full-backup " + PROJECT_REF;
export const HEALTH_PATH = "/api/app/v1/health";
export const DEFAULT_MAX_AGE_HOURS = 24;
const C1_VERSIONS = ["019_crypto_only_market_universe", "020_product_market_catalogue", "021_user_volume_alert_controls",
  "022_user_volume_alert_budget", "023_cross_exchange_alert_grouping", "024_extended_volume_baselines_and_severity",
  "025_volume_surge_thread_history"];

const pass = detail => ({ status: "PASS", detail });
const fail = detail => ({ status: "FAIL", detail });
const blocked = detail => ({ status: "BLOCKED", detail });

// ------------------------------------------------------------------------------------------- repository checks
// `repo` is { read(path) -> string|null, readBuffer(path) -> Buffer|null, list(dir) -> string[], fileTime(path) -> ISO|null }.
function workflowTriggers(text) {
  const m = /^on:\n((?: {2}[^\n]*\n|\s*\n|\s*#[^\n]*\n)*)/mu.exec(text);
  if (!m) return null;
  return [...m[1].matchAll(/^ {2}([a-z_]+):/gmu)].map(x => x[1]);
}

export const REPO_CHECKS = [
  {
    // Owner decision: auto-deploy stays on. It is safe because CI blocks an unsafe commit, so it must stay behind CI.
    id: "repo.render_auto_deploy_after_checks", title: "render.yaml auto-deploys only after CI checks pass",
    run(repo) {
      const t = repo.read("render.yaml");
      if (t === null) return fail("render.yaml missing");
      const triggers = [...t.matchAll(/^ +autoDeployTrigger: *("?)([a-zA-Z]+)\1 *$/gmu)].map(m => m[2]);
      if (triggers.length !== 1) return fail("expected exactly one autoDeployTrigger, found " + triggers.length);
      if (triggers[0] !== "checksPass") return fail("autoDeployTrigger is " + triggers[0] + ": it must stay checksPass");
      if (/^\s+autoDeploy:/mu.test(t)) return fail("legacy autoDeploy switch present");
      if (/^\s+preDeployCommand:/mu.test(t)) return fail("preDeployCommand present: a deploy must never run migrations");
      if (!t.includes("healthCheckPath: " + HEALTH_PATH)) return fail("healthCheckPath is not " + HEALTH_PATH);
      return pass("autoDeployTrigger: checksPass; no pre-deploy command; healthCheckPath " + HEALTH_PATH);
    }
  },
  {
    id: "repo.bridge_release", title: "Bridge release on main: deploy guard, staged migrate, 040-051 files (PR #85)",
    run(repo) {
      const missing = ["scripts/release/deploy-guard.mjs", "scripts/release/migrate-guard.mjs", "release/production-ledger.json",
        "packages/persistence/src/candle-source.ts", "db/migrations/051_product_schema_status.up.sql"].filter(f => repo.read(f) === null);
      if (missing.length) return fail("missing: " + missing.join(", "));
      const ci = repo.read(".github/workflows/ci.yml") ?? "";
      if (!/run: node scripts\/release\/deploy-guard\.mjs --verify-evidence \$MODE/u.test(ci)) return fail("CI does not run the deploy guard");
      if (/continue-on-error/u.test(ci)) return fail("CI has continue-on-error: a failed guard could pass");
      if (!/migrate-guard\.mjs/u.test(repo.read(".github/workflows/spatium-production-database.yml") ?? "")) return fail("the migrate operation does not run the migrate guard");
      if (/new SchemaGate\(/u.test(repo.read("apps/product/src/runtime.ts") ?? "")) return fail("the product schema gate is on main before the migrations: PR #80 merged too early");
      return pass("deploy guard in CI, migrate guard in the workflow, migrations shipped, no schema gate yet");
    }
  },
  {
    id: "repo.daily_backup_unscheduled", title: "Database backup has no automatic schedule (PR #84)",
    run(repo) {
      const t = repo.read(".github/workflows/spatium-production-database.yml");
      if (t === null) return fail("spatium-production-database.yml missing");
      const on = workflowTriggers(t);
      if (on === null) return fail("cannot read the workflow triggers");
      if (on.includes("schedule")) return fail("spatium-production-database.yml still has a schedule (it fails daily on the 019-025 drift and logs raw output)");
      return pass("triggers: " + on.join(", "));
    }
  },
  {
    id: "repo.daily_backup_sidecars_encrypted", title: "Database backup uploads ciphertext only (PR #84)",
    run(repo) {
      const t = repo.read(".github/workflows/spatium-production-database.yml");
      if (t === null) return fail("spatium-production-database.yml missing");
      if (repo.read("scripts/ops/encrypt-backup-sidecars.mjs") === null) return fail("scripts/ops/encrypt-backup-sidecars.mjs missing");
      if (!t.includes("node scripts/ops/encrypt-backup-sidecars.mjs")) return fail("workflow does not encrypt the manifest and restore report");
      if (!t.includes("backup-run-summary.mjs")) return fail("workflow does not use the allow-listed log summary");
      if (/cat "\$RUNNER_TEMP\/(backup|restore)\.(stderr|json)"/u.test(t)) return fail("workflow still prints raw backup output to the public log");
      return pass("sidecars encrypted; allow-listed summary only");
    }
  },
  {
    id: "repo.a0_workflow", title: "A0′ workflow is manual, gated and uploads ciphertext only (PR #82)",
    run(repo) {
      const t = repo.read(".github/workflows/spatium-full-backup.yml");
      if (t === null) return fail(".github/workflows/spatium-full-backup.yml missing (PR #82 not on this ref)");
      const on = workflowTriggers(t);
      if (!on || on.length !== 1 || on[0] !== "workflow_dispatch") return fail("triggers must be workflow_dispatch only, found " + JSON.stringify(on));
      const need = [
        ["confirmation phrase", "inputs.confirm == '" + CONFIRM_PHRASE + "'"],
        ["main-only guard", "github.ref == 'refs/heads/main'"],
        ["production environment", "environment: spatium-production"],
        ["read-only token", "permissions:\n  contents: read"],
        ["no persisted checkout credentials", "persist-credentials: false"],
        ["ciphertext-only check", "SPATIUM-BACKUP-1"],
        ["hash list check", "sha256sum -c SHA256SUMS"],
        ["upload fails when empty", "if-no-files-found: error"],
        ["serialised with the daily database job", "group: spatium-database"],
        ["key format check", "base64 32-byte key"]
      ];
      const missing = need.filter(([, s]) => !t.includes(s)).map(([n]) => n);
      if (missing.length) return fail("missing: " + missing.join(", "));
      if (/\bsecrets\.(?!SPATIUM_DATABASE_URL\b|SPATIUM_BACKUP_KEY_PRODUCTION\b)[A-Z_]+/u.test(t)) return fail("references a secret other than SPATIUM_DATABASE_URL / SPATIUM_BACKUP_KEY_PRODUCTION");
      return pass("dispatch only; phrase '" + CONFIRM_PHRASE + "'; main only; spatium-production; ciphertext + SHA256SUMS");
    }
  },
  {
    id: "repo.a0_script", title: "A0′ script refuses unsafe sources before connecting (PR #82)",
    run(repo) {
      const t = repo.read("scripts/ops/full-backup-oneoff.mjs");
      if (t === null) return fail("scripts/ops/full-backup-oneoff.mjs missing");
      const need = [
        ["project ref check", "does not target Supabase project"],
        ["transaction-pooler refusal", "is a transaction-mode pooler"],
        ["IPv4 reachability check", "GitHub-hosted runners are IPv4-only"],
        ["verify-full TLS", "verify-full"],
        ["read-only source sessions", "READ ONLY"],
        ["local-only restore target", "Restore server must be a local isolated PostgreSQL"]
      ];
      const missing = need.filter(([, s]) => !t.includes(s)).map(([n]) => n);
      return missing.length ? fail("missing: " + missing.join(", ")) : pass(need.map(([n]) => n).join("; "));
    }
  },
  {
    id: "repo.c1_sql", title: "C1 changes exactly the seven drifted checksums to the repository's (PR #82)",
    run(repo) {
      const dir = "docs/release/sql/";
      const sql = repo.read(dir + "c1-reconcile-019-025.sql");
      if (sql === null) return fail("C1 SQL missing (PR #82 not on this ref)");
      for (const f of ["c1-postcheck-019-025.sql", "c1-rollback-019-025.sql"]) if (repo.read(dir + f) === null) return fail(f + " missing");
      const rows = [...sql.matchAll(/\('(0\d\d_[a-z0-9_]+)', '([0-9a-f]{64})', '([0-9a-f]{64})'\)/gu)].map(m => ({ v: m[1], from: m[2], to: m[3] }));
      if (rows.length !== 7 || rows.map(r => r.v).join() !== C1_VERSIONS.join()) return fail("expected the seven 019-025 rows, found " + rows.map(r => r.v).join(", "));
      const wrong = [];
      for (const r of rows) {
        const file = repo.readBuffer("db/migrations/" + r.v + ".up.sql");
        if (file === null) { wrong.push(r.v + " (file missing)"); continue; }
        if (createHash("sha256").update(file).digest("hex") !== r.to) wrong.push(r.v);
      }
      if (wrong.length) return fail("target checksum differs from the repository file: " + wrong.join(", "));
      return pass("7 rows; every target equals sha256 of its migration file at this ref");
    }
  }
];

// ------------------------------------------------------------------------------------------- live evidence checks
// Evidence shape: { observations: { <key>: { value, observedAt, source, attestedBy? } } }.
function observation(evidence, key, now, maxAgeHours) {
  const o = evidence?.observations?.[key];
  if (!o || o.value === undefined || o.value === null) return { error: blocked("not observed: record " + key + " in the evidence file") };
  const at = Date.parse(o.observedAt ?? "");
  if (!Number.isFinite(at)) return { error: blocked(key + " has no valid observedAt") };
  const ageH = (now - at) / 3_600_000;
  if (ageH < -0.1) return { error: blocked(key + " is observed in the future") };
  if (ageH > maxAgeHours) return { error: blocked(key + " is stale (" + ageH.toFixed(1) + " h old; limit " + maxAgeHours + " h)") };
  if (!o.source) return { error: blocked(key + " has no source") };
  return { o };
}

export const LIVE_CHECKS = [
  {
    id: "live.render_auto_deploy_on", title: "Render service spatium-mbym: auto-deploy is on, after CI checks pass",
    keys: ["render.service"],
    run([s]) {
      if (s.autoDeploy !== "yes") return fail("live autoDeploy is " + JSON.stringify(s.autoDeploy) + ": it must stay on (a dashboard rollback or specific-commit deploy switches it off)");
      if (s.autoDeployTrigger !== "checksPass") return fail("live trigger is " + JSON.stringify(s.autoDeployTrigger) + ": a commit with a failed deploy guard would deploy");
      return pass("autoDeploy yes, trigger checksPass");
    }
  },
  {
    id: "live.render_health_path", title: "Render health check is the gated product path",
    keys: ["render.service"],
    run([s]) { return s.healthCheckPath === HEALTH_PATH ? pass(HEALTH_PATH) : fail("healthCheckPath is " + s.healthCheckPath); }
  },
  {
    id: "live.render_blueprint_durable", title: "Blueprint auto-sync has applied render.yaml from this ref",
    keys: ["render.blueprint"],
    run([b], ctx) {
      if (b.autoSync !== true || b.branch !== "main" || b.path !== "render.yaml") return fail("Blueprint must auto-sync render.yaml from main (autoSync " + b.autoSync + ", branch " + b.branch + ")");
      if (b.status !== "in_sync") return fail("Blueprint status " + b.status);
      const changed = ctx.renderYamlChangedAt;
      if (!changed) return blocked("cannot date the last render.yaml change at this ref");
      if (!(Date.parse(b.lastSync) >= Date.parse(changed))) return fail("last Blueprint sync " + b.lastSync + " predates the render.yaml change at " + changed + ": the setting is not yet durable");
      return pass("synced " + b.lastSync + " after the render.yaml change at " + changed);
    }
  },
  {
    id: "live.github_environment_reviewer", title: "spatium-production needs a reviewer, admits no administrator bypass and accepts main only",
    keys: ["github.environment"],
    run([e]) {
      // The same settings production-gate.mjs reads in every run: without them the workflows refuse to start.
      if (!Number.isInteger(e.requiredReviewers) || e.requiredReviewers < 1) return fail("no required reviewer");
      if (e.adminsCanBypass !== false) return fail("administrators can bypass the environment's rules, or it was not recorded");
      if (JSON.stringify(e.deploymentBranches) !== '["main"]') return fail("the environment must accept the branch main only");
      return pass(e.requiredReviewers + " required reviewer(s); no administrator bypass; main only");
    }
  },
  {
    id: "live.github_secrets_present", title: "A0′ secrets exist in spatium-production (names only)",
    keys: ["github.secrets"],
    run([s]) {
      const missing = ["SPATIUM_DATABASE_URL", "SPATIUM_BACKUP_KEY_PRODUCTION"].filter(n => s[n] !== true);
      return missing.length ? fail("not confirmed: " + missing.join(", ")) : pass("both present");
    }
  },
  {
    id: "live.github_database_url_shape", title: "SPATIUM_DATABASE_URL is the session pooler on port 5432 (IPv4)",
    keys: ["github.databaseUrl"],
    run([u]) {
      if (u.hostKind !== "session_pooler") return fail("host kind " + u.hostKind + ": GitHub-hosted runners need the IPv4 session pooler (<region>.pooler.supabase.com)");
      if (u.port !== 5432) return fail("port " + u.port + ": only 5432 can share pg_dump's snapshot");
      if (u.projectRef !== PROJECT_REF) return fail("user does not name project " + PROJECT_REF);
      if (u.sslmode) return fail("remove sslmode from the URL");
      return pass("session pooler, 5432, postgres." + PROJECT_REF);
    }
  },
  {
    id: "live.github_backup_key_format", title: "SPATIUM_BACKUP_KEY_PRODUCTION is a base64 32-byte key stored apart from artifacts",
    keys: ["github.backupKey"],
    run([k]) {
      if (k.base64Bytes !== 32) return fail("key is not 32 bytes base64");
      if (k.offlineCopy !== true) return fail("no confirmed offline copy: the artifacts could not be decrypted if the secret is lost");
      return pass("32-byte key; offline copy confirmed");
    }
  },
  {
    id: "live.db_ledger_precondition", title: "Production ledger: 001-039, only 019-025 drifted, exactly as C1 expects",
    keys: ["supabase.ledger"],
    run([l]) {
      const bad = [];
      if (l.count !== 39) bad.push("count " + l.count);
      if (l.latest !== "039_volume_profile_baseline_ranges") bad.push("latest " + l.latest);
      if (l.otherMatching !== 32) bad.push(l.otherMatching + "/32 other checksums match");
      if (l.driftMatchingC1From !== 7) bad.push(l.driftMatchingC1From + "/7 drift rows equal C1's expected values");
      if (l.unknown !== 0) bad.push(l.unknown + " unknown version(s)");
      return bad.length ? fail(bad.join("; ")) : pass("39 rows; 32 match the repository; 7 match C1's expected values; none unknown");
    }
  },
  {
    id: "live.supabase_size", title: "Database size recorded (storage emergency context)",
    keys: ["supabase.size"], informational: true,
    run([z]) { return pass((z.bytes / 1e6).toFixed(1) + " MB (Free threshold 500 MB)"); }
  },
  {
    id: "live.render_suspended", title: "Render service state (A0 and the migrations do not need it running; the health check after merging #80 does)",
    keys: ["render.service"], informational: true,
    run([s]) { return s.suspended === "not_suspended" ? pass("running") : pass("suspended (" + (s.suspenders ?? []).join(", ") + ")"); }
  }
];

export const STAGES = {
  A0: {
    title: "A0′ one-off full production backup",
    requires: ["repo.render_auto_deploy_after_checks", "repo.bridge_release", "repo.daily_backup_unscheduled", "repo.daily_backup_sidecars_encrypted", "repo.a0_workflow",
      "repo.a0_script", "repo.c1_sql", "live.render_auto_deploy_on", "live.render_health_path", "live.render_blueprint_durable",
      "live.github_environment_reviewer", "live.github_secrets_present", "live.github_database_url_shape",
      "live.github_backup_key_format", "live.db_ledger_precondition"]
  }
};

export function evaluate({ repo, evidence, now = Date.now(), maxAgeHours = DEFAULT_MAX_AGE_HOURS, stage = "A0" }) {
  const spec = STAGES[stage];
  if (!spec) throw new Error("unknown stage " + stage);
  const ctx = { renderYamlChangedAt: repo.fileTime?.("render.yaml") ?? null };
  const results = [];
  for (const c of REPO_CHECKS) {
    let r; try { r = c.run(repo); } catch (e) { r = fail("check error: " + e.message); }
    results.push({ id: c.id, title: c.title, kind: "repository", ...r });
  }
  for (const c of LIVE_CHECKS) {
    const got = c.keys.map(k => observation(evidence, k, now, maxAgeHours));
    const err = got.find(g => g.error);
    let r;
    if (err) r = err.error;
    else { try { r = c.run(got.map(g => g.o.value), ctx); } catch (e) { r = fail("check error: " + e.message); } }
    const sources = err ? [] : got.map(g => g.o.source + " @ " + g.o.observedAt + (g.o.attestedBy ? " (attested by " + g.o.attestedBy + ")" : ""));
    results.push({ id: c.id, title: c.title, kind: c.informational ? "informational" : "live", ...r, sources });
  }
  const required = new Set(spec.requires);
  for (const r of results) r.required = required.has(r.id);
  const missingIds = spec.requires.filter(id => !results.some(r => r.id === id));
  if (missingIds.length) throw new Error("stage requires unknown checks: " + missingIds.join(", "));
  const req = results.filter(r => r.required);
  const verdict = req.every(r => r.status === "PASS") ? "READY" : req.some(r => r.status === "FAIL") ? "NOT READY (FAIL)" : "NOT READY (BLOCKED)";
  return { stage, title: spec.title, verdict, results };
}

// ------------------------------------------------------------------------------------------- git-backed repository view
export function gitRepo(ref, cwd = process.cwd()) {
  const git = (args, enc = "utf8") => execFileSync("git", args, { cwd, encoding: enc, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  const show = (p, enc) => { try { return git(["show", ref + ":" + p], enc); } catch { return null; } };
  return {
    ref,
    commit: git(["rev-parse", ref]).trim(),
    read: p => show(p, "utf8"),
    readBuffer: p => show(p, "buffer"),
    fileTime: p => { try { return git(["log", "-1", "--format=%cI", ref, "--", p]).trim() || null; } catch { return null; } }
  };
}

function render(report, repo) {
  const lines = ["SPATIUM production preflight — stage " + report.stage + ": " + report.title,
    "repository: " + repo.ref + " @ " + repo.commit.slice(0, 12), ""];
  for (const r of report.results) {
    lines.push((r.status + "    ").slice(0, 8) + (r.required ? "required  " : r.kind === "informational" ? "info      " : "optional  ") + r.id + " — " + r.title);
    lines.push("          " + r.detail);
    for (const s of r.sources ?? []) lines.push("          source: " + s);
  }
  lines.push("", "verdict: " + report.verdict);
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => { const i = args.indexOf("--" + name); return i >= 0 ? args[i + 1] : dflt; };
  try {
    const repo = gitRepo(opt("ref", "origin/main"));
    const evFile = opt("evidence", null);
    const evidence = evFile ? JSON.parse(readFileSync(evFile, "utf8")) : {};
    const now = opt("now", null) ? Date.parse(opt("now")) : Date.now();
    if (!Number.isFinite(now)) throw new Error("--now is not a valid time");
    const report = evaluate({ repo, evidence, now, stage: opt("stage", "A0"), maxAgeHours: Number(opt("max-age-hours", DEFAULT_MAX_AGE_HOURS)) });
    console.log(args.includes("--json") ? JSON.stringify({ ref: repo.ref, commit: repo.commit, ...report }, null, 1) : render(report, repo));
    process.exit(report.verdict === "READY" ? 0 : 1);
  } catch (e) {
    console.error("preflight: " + e.message);
    process.exit(2);
  }
}
