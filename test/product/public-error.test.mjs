// The A0′ backup runs in a public repository's Actions log: client-tool errors must never carry row data or secrets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicToolError, redactPublic } from "../../scripts/ops/lib/public-error.mjs";

const pw = ["s3cr3t", "Pa55"].join("-");

test("pg_restore COPY failure: the data line, CONTEXT and DETAIL never reach the log", () => {
  const stderr = [
    "pg_restore: error: could not execute query: ERROR:  invalid input syntax for type bigint: \"tg-user-778899\"",
    "CONTEXT:  COPY users, line 1, column telegram_id: \"tg-user-778899\"",
    "COPY vie_app.users (id, telegram_id) FROM stdin;",
    "DETAIL:  Key (telegram_id)=(778899) already exists.",
    "123\t778899\tsecret note"
  ].join("\n");
  const out = publicToolError("pg_restore", 1, stderr, [pw]);
  assert.match(out, /^pg_restore exited 1: pg_restore: error: could not execute query: ERROR:  invalid input syntax for type bigint: "…"$/u);
  for (const leak of ["778899", "tg-user", "secret note", "CONTEXT", "DETAIL"]) assert.ok(!out.includes(leak), leak);
});

test("connection failure: password masked, quoted user and host values removed, diagnosis kept", () => {
  const stderr = `pg_dump: error: connection to server at "aws-0-eu-central-1.pooler.supabase.com" (18.0.0.1), port 5432 failed: FATAL:  password authentication failed for user "postgres.abc" using ${pw}`;
  const out = publicToolError("pg_dump", 1, stderr, [pw]);
  assert.ok(!out.includes(pw));
  assert.match(out, /password authentication failed for user "…"/u);
  assert.match(out, /port 5432 failed/u);
});

test("no error line: only the tool and exit code", () => {
  assert.equal(publicToolError("pg_dump", 2, "some progress\nrow 1\trow data"), "pg_dump exited 2 (no error line)");
});

test("redactPublic removes quoted and keyed values", () => {
  assert.equal(redactPublic(`duplicate key value "a" in 'b' Key (id)=(42) ${pw}`, [pw]), `duplicate key value "…" in '…' Key (id)=(…) ***`);
});
