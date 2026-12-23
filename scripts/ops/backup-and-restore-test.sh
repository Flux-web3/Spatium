#!/usr/bin/env bash
# Encrypted SPATIUM backup + restore test from an operator machine, independent of GitHub Actions.
#
# The backup is taken from SPATIUM_SOURCE_DATABASE_URL with the repository's backup engine
# (admin backup:run: pg_dump --format=custom of vie, vie_app, vie_pub; AES-256-GCM; manifest with
# per-table row counts and hashes). The restore test then restores it into a disposable database
# on an ISOLATED PostgreSQL 17 started here in Docker, compares integrity with the source, and
# records the result. Nothing is restored on the source server, so the Supabase Free quota is not
# touched. The container is removed at the end; the encrypted artifact, manifest and restore
# report stay in SPATIUM_BACKUP_DESTINATION_DIR.
#
# Required:
#   SPATIUM_SOURCE_DATABASE_URL           source (production: the owner-held Supabase URL)
#   SPATIUM_BACKUP_DESTINATION_DIR        durable directory for artifacts (not a temp dir)
#   SPATIUM_BACKUP_KEY_REFERENCE          e.g. production
#   SPATIUM_BACKUP_KEY_<REFERENCE>        base64 32-byte key (kept out of the repository and logs)
# Production (SPATIUM_ENVIRONMENT=production) additionally needs:
#   SPATIUM_BACKUP_PG_BIN_DIR             local PostgreSQL 17 client tools (docker tools are refused)
#   SPATIUM_BACKUP_PRODUCTION_DESTINATION_APPROVED=true   owner approval of destination and key custody
# Optional: SPATIUM_RESTORE_PORT (default 55433), SPATIUM_BACKUP_RETENTION_DAYS (default 30),
#           SPATIUM_BACKUP_COVERAGE (default complete: every row incl. vie.scan_bars/vie.scan_requests, plus
#           cron.job definitions where pg_cron exists; "operational" reproduces the Build 24 daily backup)
set -euo pipefail
cd "$(dirname "$0")/../.."

die() { echo "backup-and-restore-test: $*" >&2; exit 1; }
[ -n "${SPATIUM_SOURCE_DATABASE_URL:-}" ] || die "SPATIUM_SOURCE_DATABASE_URL is required"
[ -n "${SPATIUM_BACKUP_DESTINATION_DIR:-}" ] || die "SPATIUM_BACKUP_DESTINATION_DIR is required"
[ -n "${SPATIUM_BACKUP_KEY_REFERENCE:-}" ] || die "SPATIUM_BACKUP_KEY_REFERENCE is required"
key_var="SPATIUM_BACKUP_KEY_$(echo "$SPATIUM_BACKUP_KEY_REFERENCE" | tr 'a-z-' 'A-Z_')"
[ -n "${!key_var:-}" ] || die "$key_var is required (base64, 32 bytes)"
case "$SPATIUM_BACKUP_DESTINATION_DIR" in /tmp/*|"${RUNNER_TEMP:-/nonexistent}"/*) echo "warning: destination is a temporary directory; copy the artifacts somewhere durable" >&2;; esac
command -v docker >/dev/null || die "docker is required for the isolated restore server"
[ -f apps/worker/dist/admin.js ] || die "build first: npm ci && npm run build"
mkdir -p "$SPATIUM_BACKUP_DESTINATION_DIR"

port="${SPATIUM_RESTORE_PORT:-55433}"
name="spatium-restore-$(date +%s)-$$"
pw="$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --name "$name" --network host -e POSTGRES_PASSWORD="$pw" postgres:17 -c port="$port" -c listen_addresses=127.0.0.1 >/dev/null
for _ in $(seq 1 60); do docker exec "$name" pg_isready -h 127.0.0.1 -p "$port" -U postgres >/dev/null 2>&1 && break; sleep 1; done
docker exec "$name" pg_isready -h 127.0.0.1 -p "$port" -U postgres >/dev/null || die "isolated restore server did not start"

export DATABASE_URL="$SPATIUM_SOURCE_DATABASE_URL"
export SPATIUM_RESTORE_ADMIN_DATABASE_URL="postgres://postgres:${pw}@127.0.0.1:${port}/postgres"
export SPATIUM_BACKUP_RETENTION_DAYS="${SPATIUM_BACKUP_RETENTION_DAYS:-30}"
if [ -z "${SPATIUM_BACKUP_PG_BIN_DIR:-}" ]; then
  [ "${SPATIUM_ENVIRONMENT:-development}" != production ] || die "production needs SPATIUM_BACKUP_PG_BIN_DIR (local PostgreSQL 17 client tools)"
  # Non-production: run pg_dump/pg_restore inside the isolated container (same host network).
  export SPATIUM_BACKUP_PG_TOOLS_MODE=docker SPATIUM_BACKUP_PG_CONTAINER="$name"
fi

job="local:$(date -u +%Y%m%dT%H%M%SZ)"
out="$SPATIUM_BACKUP_DESTINATION_DIR/$job"
out="${out//:/_}"
coverage="${SPATIUM_BACKUP_COVERAGE:-complete}"
node apps/worker/dist/admin.js backup:run --job-key "$job" --coverage "$coverage" > "$out.backup.json"
id="$(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if (r.status!=="completed"||!r.backupId) { console.error("backup failed: "+(r.error??"unknown")); process.exit(1) } console.log(r.backupId)' "$out.backup.json")"
set +e
node apps/worker/dist/admin.js backup:restore-test --backup-id "$id" > "$out.restore.json"
rc=$?
set -e
node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const bad=Object.entries(r.checks??{}).filter(([,v])=>v.ok!==true).map(([k,v])=>k+": "+(v.detail??"failed")); console.log(JSON.stringify({backupId:r.backupId,result:r.result,targetDatabase:r.targetDatabase,failedChecks:bad}))' "$out.restore.json"
result="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).result ?? "unknown")' "$out.restore.json")"
[ "$rc" -eq 0 ] && [ "$result" = passed ] || die "restore test did not pass (exit $rc, result $result); report: $out.restore.json"
echo "backup $id verified by restore into an isolated PostgreSQL 17; artifacts in $SPATIUM_BACKUP_DESTINATION_DIR"
