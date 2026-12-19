#!/usr/bin/env bash
# Local equivalent of .github/workflows/ci.yml for when GitHub Actions cannot run (e.g. billing).
# Same steps, same order; needs Node 26 and Docker. A local pass is NOT a CI pass: report it as
# "verified locally" and re-run CI once Actions are available.
#   bash scripts/ci-local.sh            all steps
#   bash scripts/ci-local.sh --no-e2e   skip the Playwright browser suite
set -euo pipefail
cd "$(dirname "$0")/.."
log="${CI_LOCAL_LOG_DIR:-$(mktemp -d)}"
step() { local name="$1"; shift; printf '== %s\n' "$name"; if "$@" > "$log/$(echo "$name" | tr ' /' '__').log" 2>&1; then echo "   pass"; else echo "   FAIL (log: $log)"; exit 1; fi; }
step "toolchain preflight" node scripts/check-release-toolchain.mjs
step "install" npm ci --include=dev
step "migration consistency and release gate" bash -c "node scripts/check-migrations.mjs && node scripts/release-gate.mjs"
step "verify (typecheck + unit tests)" npm run verify
step "validate postgres migrations" bash test/postgres/validate-migrations.sh
step "postgres integration" bash test/postgres/run-integration.sh
step "worker safe-mode smoke" node apps/worker/dist/main.js --once
if [ "${1:-}" != "--no-e2e" ]; then step "mini app browser e2e" bash test/e2e/run-e2e.sh; fi
echo "local CI equivalent passed (logs: $log)"
