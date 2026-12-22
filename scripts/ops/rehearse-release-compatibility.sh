#!/usr/bin/env bash
# Old-application compatibility rehearsal on disposable PostgreSQL 17 containers. Local only: it never
# connects to production, never deploys and never applies migrations anywhere but throwaway containers.
#
#   scripts/ops/rehearse-release-compatibility.sh [old-ref] [report-dir]
#
# old-ref   the production application commit (default: release/release-plan.json productionApplication)
# 1. builds old-ref in a temporary worktree;
# 2. runs test/integration/old-app-compatibility.integration.mjs (old build, release migrations);
# 3. overlays the release's migrations onto a copy of the old tree and runs the OLD application's own
#    integration and Mini App E2E suites against the post-migration schema.
# Needs docker, node, npm, and Playwright with Chromium for step 3's E2E (NODE_PATH may point at it).
set -Eeuo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"
OLD_REF="${1:-$(node -e "process.stdout.write(require('./release/release-plan.json').productionApplication)")}"
REPORT="${2:-$(mktemp -d)}"
WORK="$(mktemp -d)"
cleanup() { git worktree remove --force "$WORK/old" >/dev/null 2>&1 || true; rm -rf "${WORK:?}"; }
trap cleanup EXIT
mkdir -p "$REPORT"

echo "== building old application ${OLD_REF}"
git worktree add --detach "$WORK/old" "$OLD_REF" >/dev/null
(cd "$WORK/old" && npm ci --include=dev --no-audit --no-fund >"$REPORT/old-npm-ci.log" 2>&1 && npm run -s build >"$REPORT/old-build.log" 2>&1)

echo "== old-application hazard tests (release migrations, old build)"
VIE_OLD_APP_DIR="$WORK/old" VIE_INTEGRATION_FILES="test/integration/old-app-compatibility.integration.mjs" \
  GITHUB_RUN_ID="compat-hazards" bash test/postgres/run-integration.sh 2>&1 | tee "$REPORT/old-app-hazards.log" | grep -E "^ℹ (tests|pass|fail|skipped)"

echo "== old application's own suites against the post-migration schema"
cp "$ROOT"/db/migrations/*.sql "$WORK/old/db/migrations/"
(cd "$WORK/old" && GITHUB_RUN_ID="compat-old-int" bash test/postgres/run-integration.sh) >"$REPORT/old-integration-on-release-schema.log" 2>&1
grep -E "^ℹ (tests|pass|fail)" "$REPORT/old-integration-on-release-schema.log"
(cd "$WORK/old" && GITHUB_RUN_ID="compat-old-e2e" bash test/e2e/run-e2e.sh) >"$REPORT/old-e2e-on-release-schema.log" 2>&1
grep -E "^ℹ (tests|pass|fail)" "$REPORT/old-e2e-on-release-schema.log"
echo "== reports in $REPORT"
