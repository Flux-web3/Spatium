#!/usr/bin/env bash
# SPATIUM integrated recovery rehearsal: DISPOSABLE PostgreSQL 17 containers only, never production.
#
# Runs the real production sequence end to end against two local containers, using the real scripts:
#   A  migration history through 039 with the known 019–025 checksum drift (taken from the C1 SQL itself) plus
#      Supabase's apply log rebuilt from the repository files, real pg_cron, and deterministic application data
#   B  complete backup (scripts/ops/full-backup-oneoff.mjs, non-production mode)
#   C  AES-256-GCM artifacts, SHA256SUMS, restore into an isolated PostgreSQL 17 server
#   D  restored schema, data, policies, grants, functions, triggers, indexes, sequences and cron definitions
#      (the backup script's 26 checks) + independent sha256 verification before and after decryption
#   E  C1 reconciliation              F  exactly 7 checksum cells changed, the other 32 rows unchanged
#   G  C1 post-check, schema-status   H  guarded rollback: ledger byte-identical to the original and to the backup
#   I  re-apply C1, re-run refused, migration runner is a no-op
#   J  migration plan 040–050 from the release tree (applies nothing; ledger unchanged)
#   K  nothing deployed, cleaned up, retained or vacuumed (cron jobs and the table set are unchanged)
#
#   scripts/ops/rehearse-recovery.sh <evidence-dir> [<release-tree>]
# <release-tree>: a built checkout of the release candidate (PR #80) for step J; without it J is reported NOT RUN.
# Requires docker, node (repository built: npm run build) and the PostgreSQL 17 client in SPATIUM_PG_BIN_DIR.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${1:?usage: rehearse-recovery.sh <evidence-dir> [<release-tree>]}"
RELEASE="${2:-}"
PGBIN="${SPATIUM_PG_BIN_DIR:-/usr/lib/postgresql/17/bin}"
IMAGE="spatium-rehearsal-pg17-cron"
SRC_PORT=55481 RST_PORT=55482
SRC_C=spatium-rehearsal-src RST_C=spatium-rehearsal-restore
SRC_URL="postgres://postgres:rehearsal@127.0.0.1:${SRC_PORT}/postgres"
RST_URL="postgres://postgres:rehearsal@127.0.0.1:${RST_PORT}/postgres"
C1="$REPO/docs/release/sql"

mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
LOG="$OUT/rehearsal.log"; : > "$LOG"
WORK="$(mktemp -d)"
cleanup() { docker rm -f "$SRC_C" "$RST_C" >/dev/null 2>&1 || true; rm -rf "${WORK:?}"; }
trap cleanup EXIT

say()  { echo "$*" | tee -a "$LOG"; }
pass() { say "PASS $1${2:+ — $2}"; }
die()  { say "FAIL $1${2:+ — $2}"; exit 1; }
psrc() { "$PGBIN/psql" "$SRC_URL" -X -q -v ON_ERROR_STOP=1 -tA "$@"; }
admin(){ (cd "$1" && DATABASE_URL="$SRC_URL" VIE_DATABASE_SSL_MODE=disable node apps/worker/dist/admin.js "${@:2}"); }
status_of() { { admin "$REPO" schema-status 2>/dev/null || true; } | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(j.status+" "+(j.problems||j.issues||[]).join(","))})'; }
ledger() { psrc -c "SELECT version || '|' || coalesce(checksum, '') || '|' || applied_at FROM vie.schema_migrations ORDER BY version"; }

# Disposable targets only.
for u in "$SRC_URL" "$RST_URL"; do [[ "$u" == *"@127.0.0.1:"* ]] || die guard "non-local URL"; done
[[ -x "$PGBIN/psql" && -x "$PGBIN/pg_dump" ]] || die prerequisites "PostgreSQL 17 client not found in $PGBIN"
[[ -f "$REPO/apps/worker/dist/admin.js" ]] || die prerequisites "build the repository first (npm run build)"

say "SPATIUM recovery rehearsal — $(date -u +%FT%TZ) — repository $(git -C "$REPO" rev-parse --short HEAD)"
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  printf 'FROM postgres:17\nRUN apt-get update && apt-get install -y --no-install-recommends postgresql-17-cron && rm -rf /var/lib/apt/lists/*\n' \
    | docker build -q -t "$IMAGE" - >/dev/null
fi
docker rm -f "$SRC_C" "$RST_C" >/dev/null 2>&1 || true
docker run -d --name "$SRC_C" --network host -e POSTGRES_PASSWORD=rehearsal "$IMAGE" -c port=$SRC_PORT -c listen_addresses=127.0.0.1 \
  -c shared_preload_libraries=pg_cron -c cron.database_name=postgres >/dev/null
docker run -d --name "$RST_C" --network host -e POSTGRES_PASSWORD=rehearsal postgres:17 -c port=$RST_PORT -c listen_addresses=127.0.0.1 >/dev/null
for p in $SRC_PORT $RST_PORT; do
  for _ in $(seq 60); do "$PGBIN/pg_isready" -q -h 127.0.0.1 -p "$p" && break; sleep 1; done
done
sleep 3

# ------------------------------------------------------------------ A. production-like state through 039 with drift
psrc -c "CREATE EXTENSION pg_cron" >/dev/null
admin "$REPO" migrate > "$WORK/migrate.json" 2>&1 || die A "migrate through 039 failed"
[[ "$(psrc -c "SELECT count(*) || ' ' || max(version) FROM vie.schema_migrations")" == "39 039_volume_profile_baseline_ranges" ]] || die A "ledger is not 001–039"
# Supabase's own apply log (supabase_migrations.schema_migrations) holds the SQL that production executed, which is
# byte-identical to the repository files; the ledger holds the drifted values recorded on 22 Dec (from the C1 SQL).
node --input-type=module - "$REPO" "$C1/c1-reconcile-019-025.sql" > "$WORK/drift.sql" <<'JS'
import { readFileSync, readdirSync } from "node:fs";
const [repo, c1] = process.argv.slice(2);
const rows = [...readFileSync(c1, "utf8").matchAll(/\('(0(?:19|2[0-5])_[a-z0-9_]+)', '([0-9a-f]{64})', '([0-9a-f]{64})'\)/gu)];
if (rows.length !== 7) throw new Error("expected 7 C1 rows, found " + rows.length);
const q = s => "$spatium$" + s + "$spatium$";
let sql = "CREATE SCHEMA supabase_migrations;\nCREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);\n";
for (const [, version, recorded] of rows) {
  const file = readdirSync(repo + "/db/migrations").find(f => f === version + ".up.sql");
  sql += `INSERT INTO supabase_migrations.schema_migrations VALUES ('${version.slice(0, 3)}', ARRAY[${q(readFileSync(repo + "/db/migrations/" + file, "utf8"))}], '${version}');\n`;
  sql += `UPDATE vie.schema_migrations SET checksum = '${recorded}' WHERE version = '${version}';\n`;
}
process.stdout.write(sql);
JS
psrc -f "$WORK/drift.sql" >/dev/null
st="$(status_of)"; [[ "$st" == invalid* && "$st" == *checksum_mismatch*019* && "$st" == *025* ]] || die A "expected checksum drift, got: $st"
drift_n="$(grep -o 'checksum_mismatch:[0-9]*' <<<"$st" | sort -u | wc -l)"
[[ "$drift_n" -eq 7 ]] || die A "expected 7 drifted versions, got $drift_n ($st)"
psrc -f "$REPO/scripts/ops/rehearsal/seed.sql" > /dev/null 2>&1
nonempty="$(psrc -c "SELECT count(*) FILTER (WHERE n > 0) || '/' || count(*) FROM (SELECT (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text::int AS n FROM pg_tables WHERE schemaname IN ('vie','vie_app','vie_pub')) s")"
bars="$(psrc -c "SELECT count(*) FROM vie.scan_bars")"; reqs="$(psrc -c "SELECT count(*) FROM vie.scan_requests")"
crons="$(psrc -c "SELECT string_agg(jobname || ' ' || schedule, '; ' ORDER BY jobname) FROM cron.job")"
[[ "$bars" -gt 0 && "$reqs" -gt 0 && -n "$crons" ]] || die A "seed incomplete (scan_bars=$bars scan_requests=$reqs cron='$crons')"
pass A "ledger 001–039, schema-status invalid with checksum_mismatch on exactly 7 versions (019–025); data in $nonempty tables (scan_bars $bars, scan_requests $reqs); pg_cron jobs: $crons"
ledger > "$OUT/ledger-0-original.txt"
tables_before="$(psrc -c "SELECT md5(string_agg(schemaname || '.' || tablename, ',' ORDER BY 1, 2)) FROM pg_tables WHERE schemaname IN ('vie','vie_app','vie_pub')")"
cron_before="$(psrc -c "SELECT md5(coalesce(string_agg(jobname || schedule || command || active, ',' ORDER BY jobname), '')) FROM cron.job")"

# ------------------------------------------------------------------ B–D. backup, encrypt, restore, verify
KEY="$(head -c 32 /dev/urandom | base64)"
BK="$OUT/backup"; rm -rf "${BK:?}"; mkdir -p "$BK"
(cd "$REPO" && SPATIUM_ENVIRONMENT=rehearsal SPATIUM_SOURCE_DATABASE_URL="$SRC_URL" SPATIUM_RESTORE_ADMIN_URL="$RST_URL" \
  SPATIUM_PG_BIN_DIR="$PGBIN" SPATIUM_OUT_DIR="$BK" SPATIUM_BACKUP_KEY_PRODUCTION="$KEY" \
  node scripts/ops/full-backup-oneoff.mjs) > "$OUT/backup.log" 2>&1 || { tail -20 "$OUT/backup.log" | tee -a "$LOG"; die B "backup script failed"; }
grep -q "^result: passed" "$OUT/backup.log" || die B "backup report did not pass"
checks="$(grep -o 'result: passed ([0-9]*/[0-9]* checks)' "$OUT/backup.log")"
pass B "complete backup — $(grep -E '^tables:' "$OUT/backup.log")"
for f in "$BK"/*; do
  [[ "$(basename "$f")" == SHA256SUMS ]] && continue
  [[ "$(head -c 17 "$f")" == "SPATIUM-BACKUP-1" ]] || die C "$(basename "$f") is not an encrypted artifact"
done
(cd "$BK" && sha256sum -c --quiet SHA256SUMS) || die C "SHA256SUMS verification failed"
pass C "$(ls "$BK" | grep -vc SHA256SUMS) files, all AES-256-GCM artifacts; sha256sum -c OK before decryption"
# Independent decryption with the owner's helper; plaintext hashes must equal the ones recorded at backup time.
id="$(grep -o '^backup id: .*' "$OUT/backup.log" | cut -d' ' -f3)"
for kind in report dump; do
  SPATIUM_BACKUP_KEY_PRODUCTION="$KEY" node "$REPO/scripts/ops/decrypt-backup-artifact.mjs" "$BK/$id.$kind.spatium-backup" "$WORK/$kind.plain" > /dev/null
done
dump_expected="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(r.artifacts.dump.plaintextSha256)' "$WORK/report.plain")"
[[ "$(sha256sum "$WORK/dump.plain" | cut -d' ' -f1)" == "$dump_expected" ]] || die D "decrypted dump hash differs from the report"
grep -qE '^(FAIL|failed)' "$OUT/backup.log" && die D "backup log contains a failed check"
guards="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(r.checks.append_only_guards_enforced.detail)' "$WORK/report.plain")"
[[ "$guards" == *"vie.market_candles refused"* ]] || die D "the append-only guard was not exercised on rows: $guards"
restored_db="spatium_restore_$(tr -c 'a-z0-9\n' '_' <<<"$id" | cut -c1-40)"
"$PGBIN/psql" "${RST_URL%/postgres}/$restored_db" -X -tA -c "SELECT version || '|' || coalesce(checksum, '') || '|' || applied_at FROM vie.schema_migrations ORDER BY version" > "$OUT/ledger-backup-restored.txt"
cmp -s "$OUT/ledger-0-original.txt" "$OUT/ledger-backup-restored.txt" || die D "restored ledger differs from the original"
pass D "$checks (schema, data, policies, grants, functions, triggers, indexes, sequences, cron); decrypted dump sha256 equals the recorded plaintext hash; restored ledger byte-identical to the original (drift preserved)"

# ------------------------------------------------------------------ E–G. C1, exact change, post-check
psrc -f "$C1/c1-reconcile-019-025.sql" > /dev/null || die E "C1 failed"
pass E "C1 committed"
ledger > "$OUT/ledger-1-reconciled.txt"
delta="$(diff "$OUT/ledger-0-original.txt" "$OUT/ledger-1-reconciled.txt" || true)"   # diff exits 1 when files differ
changed="$(grep -c '^>' <<<"$delta" || true)"
versions="$(grep '^>' <<<"$delta" | cut -c3-5 | paste -sd, -)"
[[ "$changed" -eq 7 && "$versions" == "019,020,021,022,023,024,025" ]] || die F "changed rows: $changed ($versions)"
diff <(cut -d'|' -f1,3 "$OUT/ledger-0-original.txt") <(cut -d'|' -f1,3 "$OUT/ledger-1-reconciled.txt") > /dev/null || die F "a version or applied_at changed"
untouched="$(comm -12 "$OUT/ledger-0-original.txt" "$OUT/ledger-1-reconciled.txt" | wc -l)"
[[ "$untouched" -eq 32 ]] || die F "expected 32 untouched rows, got $untouched"
pass F "exactly 7 checksum cells changed (019–025); versions and applied_at unchanged; the other 32 rows byte-identical"
post="$( { psrc -f "$C1/c1-postcheck-019-025.sql" || true; } | grep -cE '^0(19|2[0-5])_[a-z0-9_]+\|[0-9a-f]{64}\|[0-9a-f]{64}\|t$' || true)"
[[ "$post" -eq 7 ]] || die G "post-check: $post of 7 rows equal the applied SQL with the original preserved"
st="$(status_of)"; [[ "$st" == ok* ]] || die G "schema-status after C1: $st"
pass G "post-check: 7/7 ledger checksums equal the applied SQL, originals preserved in the audit trail; schema-status ok"

# ------------------------------------------------------------------ H. rollback
psrc -f "$C1/c1-rollback-019-025.sql" > /dev/null || die H "rollback failed"
ledger > "$OUT/ledger-2-rolled-back.txt"
cmp -s "$OUT/ledger-0-original.txt" "$OUT/ledger-2-rolled-back.txt" || die H "rolled-back ledger differs from the original"
cmp -s "$OUT/ledger-backup-restored.txt" "$OUT/ledger-2-rolled-back.txt" || die H "rolled-back ledger differs from the backup"
psrc -f "$C1/c1-rollback-019-025.sql" > /dev/null 2>&1 && die H "a second rollback was not refused"
st="$(status_of)"; [[ "$st" == invalid* ]] || die H "schema-status after rollback: $st"
pass H "ledger byte-identical to the original and to the backup copy (incl. applied_at); second rollback refused; drift back (status invalid)"

# ------------------------------------------------------------------ I. re-apply, idempotency, runner
sleep 1
psrc -f "$C1/c1-reconcile-019-025.sql" > /dev/null || die I "re-apply failed"
psrc -f "$C1/c1-reconcile-019-025.sql" > /dev/null 2>&1 && die I "a second apply was not refused"
cmp -s "$OUT/ledger-1-reconciled.txt" <(ledger) || die I "re-applied ledger differs from the first reconciliation"
admin "$REPO" migrate > "$WORK/migrate2.json" 2>&1 || die I "migration runner failed after C1"
applied_now="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log((j.applied||[]).length)' "$WORK/migrate2.json")"
[[ "$applied_now" -eq 0 ]] || die I "migration runner applied $applied_now migrations"
st="$(status_of)"; [[ "$st" == ok* ]] || die I "schema-status: $st"
events="$(psrc -c "SELECT string_agg(event_type || '=' || n, ', ' ORDER BY event_type) FROM (SELECT event_type, count(*) n FROM vie.audit_events WHERE event_type LIKE 'schema_migration.%' GROUP BY 1) e")"
pass I "re-applied (ledger equals the first reconciliation); third apply refused; migrate applied 0; schema-status ok; audit: $events"

# ------------------------------------------------------------------ J. 040–050 plan (applies nothing)
if [[ -n "$RELEASE" && -f "$RELEASE/apps/worker/dist/admin.js" ]]; then
  before="$(ledger | md5sum)"
  admin "$RELEASE" migrate --plan true > "$OUT/plan-040-050.json" 2>&1 || die J "plan failed"
  plan="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const p=(j.plan||[]).map(x=>x.version||x);console.log(j.appliesNothing+" "+p.join(","))' "$OUT/plan-040-050.json")"
  [[ "$plan" == "true 040_"* && "$plan" == *"050_"* ]] || die J "unexpected plan: $plan"
  [[ "$(ledger | md5sum)" == "$before" ]] || die J "the plan changed the ledger"
  pass J "release tree $(git -C "$RELEASE" rev-parse --short HEAD): pending ${plan#true } (appliesNothing=true; ledger unchanged)"
else
  say "NOT RUN J — no built release tree given"
fi

# ------------------------------------------------------------------ K. nothing else required
[[ "$(psrc -c "SELECT md5(string_agg(schemaname || '.' || tablename, ',' ORDER BY 1, 2)) FROM pg_tables WHERE schemaname IN ('vie','vie_app','vie_pub')")" == "$tables_before" ]] || die K "the table set changed"
[[ "$(psrc -c "SELECT md5(coalesce(string_agg(jobname || schedule || command || active, ',' ORDER BY jobname), '')) FROM cron.job")" == "$cron_before" ]] || die K "cron jobs changed"
[[ "$(psrc -c "SELECT count(*) FROM vie.scan_bars")" == "$bars" ]] || die K "scan_bars row count changed"
pass K "no deployment, cleanup, retention change or VACUUM was needed: table set, cron jobs and scan_bars rows unchanged; no Render or production call was made"
say "REHEARSAL PASSED"
