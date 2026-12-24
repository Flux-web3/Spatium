// The one-off production backup workflow (.github/workflows/spatium-full-backup.yml) runs against production in a
// PUBLIC repository. Its gates are pinned here so an edit cannot quietly remove one. The script's own source check is
// covered by full-backup-target.test.mjs; its behaviour end to end by scripts/ops/rehearse-recovery.sh.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const wf = readFileSync(".github/workflows/spatium-full-backup.yml", "utf8");
const script = readFileSync("scripts/ops/full-backup-oneoff.mjs", "utf8");
const body = wf.replace(/^\s*#.*$/gmu, "");
const step = name => {
  const start = body.indexOf("- name: " + name);
  assert.ok(start >= 0, "missing step: " + name);
  const next = body.indexOf("\n      - name:", start + 1);
  return body.slice(start, next < 0 ? undefined : next);
};

test("manual dispatch only, from main only, with the exact confirmation string", () => {
  const on = /\non:\n([\s\S]*?)\n\S/u.exec(body)[1];
  assert.deepEqual([...on.matchAll(/^  ([a-z_]+):/gmu)].map(m => m[1]), ["workflow_dispatch"], "no push, schedule, pull_request or workflow_call trigger");
  assert.match(body, /if: \$\{\{ github\.ref == 'refs\/heads\/main' && github\.run_attempt == 1 && inputs\.confirm == 'full-backup xvlahjereqrwamjhnqhc' \}\}/u);
});

test("production environment gate, read-only token, serialised with the database workflow", () => {
  assert.match(body, /\n    environment: spatium-production\n/u);
  assert.match(body, /\npermissions:\n  contents: read\n/u);
  assert.doesNotMatch(body, /\n\s+permissions:\n(?!  contents: read)/u, "no job-level permission widening");
  assert.match(body, /concurrency:\n  group: spatium-database\n  cancel-in-progress: false/u);
  assert.match(body, /persist-credentials: false/u);
});

test("third-party actions are pinned to full commit SHAs", () => {
  const uses = [...body.matchAll(/uses: ([^\s]+)/gu)].map(m => m[1]);
  assert.ok(uses.length >= 3);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u, u);
});

test("production mode with project-ref and CA pinning; the restore target is the local service container", () => {
  assert.match(body, /SPATIUM_ENVIRONMENT: production/u);
  assert.match(body, /SPATIUM_EXPECTED_PROJECT_REF: xvlahjereqrwamjhnqhc/u);
  assert.match(body, /SPATIUM_SOURCE_SSL_ROOT_CERT: \$\{\{ github\.workspace \}\}\/deploy\/supabase\/prod-ca-2021\.crt/u);
  assert.match(body, /SPATIUM_RESTORE_ADMIN_URL: postgres:\/\/postgres:restore-only-local@127\.0\.0\.1:55432\/postgres/u);
  assert.match(body, /image: postgres:17\n/u);
});

test("secrets reach only the steps that need them, and a malformed key fails before anything runs", () => {
  // The gate job only asks whether a repository-level copy exists (production-gate.test.mjs [PG1]).
  const secretSteps = [...body.slice(body.indexOf("\n  full-backup:\n")).matchAll(/- name: ([^\n]+)[\s\S]*?(?=\n      - name:|$)/gu)].filter(m => m[0].includes("secrets.")).map(m => m[1].trim());
  assert.deepEqual(secretSteps, ["Required secrets are present (values are never printed)", "Full backup, encryption and isolated PostgreSQL 17 restore verification"]);
  assert.match(step("Required secrets are present"), /base64 -d .* wc -c\)" = 32 \]/u);
  assert.doesNotMatch(body, /echo[^\n]*\$\{\{ secrets\./u, "no secret is echoed");
});

test("only encrypted files are uploaded, after verification, for 30 days, and never after a failed backup", () => {
  const verify = step("Only encrypted files leave the runner");
  assert.match(verify, /sha256sum -c SHA256SUMS/u);
  assert.match(verify, /SPATIUM-BACKUP-1/u);
  const upload = step("Keep the encrypted artifacts");
  assert.match(upload, /retention-days: 30/u);
  assert.match(upload, /if-no-files-found: error/u);
  assert.doesNotMatch(upload, /if:/u, "runs only when every earlier step succeeded (no always())");
  assert.ok(body.indexOf("Only encrypted files leave the runner") < body.indexOf("Keep the encrypted artifacts"));
});

test("the script keeps production read-only and never targets production with DDL or deletes", () => {
  assert.match(script, /default_transaction_read_only = on/u);
  assert.match(script, /ISOLATION LEVEL REPEATABLE READ, READ ONLY/u);
  assert.match(script, /pg_export_snapshot\(\)/u);
  assert.match(script, /"--snapshot"|--snapshot=/u);
  assert.match(script, /Restore server must be a local isolated PostgreSQL/u);
  assert.match(script, /source_not_written/u, "write evidence compared before and after");
  for (const schema of ["vie", "vie_app", "vie_pub"]) assert.ok(script.includes(`"${schema}"`) || script.includes(`'${schema}'`), schema + " covered");
  assert.match(script, /vie\.scan_bars/u);
  assert.match(script, /vie\.scan_requests/u);
  assert.match(script, /cron\.job/u);
});
