// The one-off production backup must refuse any source it cannot snapshot safely: another project, a host that is
// not Supabase, or a transaction-mode pooler (port 6543), which cannot share pg_dump's exported snapshot.
// Every case stops before any network connection: refused sources fail on the target check, accepted sources then
// fail on the (deliberately remote) restore target.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const REF = "xvlahjereqrwamjhnqhc";
const POOLER = "aws-0-eu-central-1.pooler.supabase.com";

function run(sourceUrl) {
  const result = spawnSync(process.execPath, ["scripts/ops/full-backup-oneoff.mjs"], {
    encoding: "utf8",
    timeout: 20_000,
    env: {
      PATH: process.env.PATH,
      SPATIUM_ENVIRONMENT: "production",
      SPATIUM_EXPECTED_PROJECT_REF: REF,
      SPATIUM_SOURCE_DATABASE_URL: sourceUrl,
      SPATIUM_RESTORE_ADMIN_URL: "postgres://restore:x@192.0.2.1:5432/postgres",
      SPATIUM_PG_BIN_DIR: "/nonexistent",
      SPATIUM_OUT_DIR: "/nonexistent",
      SPATIUM_BACKUP_KEY_PRODUCTION: Buffer.alloc(32).toString("base64"),
    },
  });
  assert.notEqual(result.status, 0, "the run must stop before contacting anything");
  return result.stdout + result.stderr;
}

const accepted = [
  ["shared session pooler, port 5432", `postgresql://postgres.${REF}:pw@${POOLER}:5432/postgres`, "session pooler"],
  ["shared session pooler, default port", `postgresql://postgres.${REF}:pw@${POOLER}/postgres`, "session pooler"],
  ["direct connection, port 5432", `postgresql://postgres:pw@db.${REF}.supabase.co:5432/postgres`, "direct connection"],
];
for (const [name, url, mode] of accepted) {
  test(`accepts ${name}`, () => {
    const out = run(url);
    assert.match(out, new RegExp(`project ref verified \\(${REF}\\), ${mode}`, "u"));
    assert.match(out, /Restore server must be a local isolated PostgreSQL/u);
    assert.doesNotMatch(out, /pw@/u, "the password must never be logged");
  });
}

const refused = [
  ["the shared transaction pooler (6543)", `postgresql://postgres.${REF}:pw@${POOLER}:6543/postgres`, /port 6543 is a transaction-mode pooler/u],
  ["the dedicated transaction pooler on db.<ref> (6543)", `postgresql://postgres:pw@db.${REF}.supabase.co:6543/postgres`, /port 6543 is a transaction-mode pooler/u],
  ["a pooler user without the project ref", `postgresql://postgres:pw@${POOLER}:5432/postgres`, /does not target Supabase project/u],
  ["another project", `postgresql://postgres.abcdefghijklmnopqrst:pw@${POOLER}:5432/postgres`, /does not target Supabase project/u],
  ["a host that is not Supabase", `postgresql://postgres.${REF}:pw@db.example.com:5432/postgres`, /does not target Supabase project/u],
  ["an sslmode override", `postgresql://postgres.${REF}:pw@${POOLER}:5432/postgres?sslmode=disable`, /Remove sslmode/u],
];
for (const [name, url, reason] of refused) {
  test(`refuses ${name}`, () => {
    const out = run(url);
    assert.match(out, reason);
    assert.doesNotMatch(out, /project ref verified/u);
    assert.doesNotMatch(out, /pw@/u, "the password must never be logged");
  });
}
