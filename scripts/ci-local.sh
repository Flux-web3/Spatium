#!/usr/bin/env bash
# Local equivalent of .github/workflows/ci.yml for when GitHub Actions cannot run (e.g. billing).
# Same steps, same order; needs Node 26 and Docker. A local pass is NOT a CI pass: report it as
# "verified locally" and re-run CI once Actions are available.
#   bash scripts/ci-local.sh            all steps
#   bash scripts/ci-local.sh --no-e2e   skip the Playwright browser suite
set -euo pipefail
cd "$(dirname "$0")/.."
log="${CI_LOCAL_LOG_DIR:-$(mktemp -d)}"
# Machine-readable evidence for scripts/release-certificate.mjs. Class is always "local": a local run
# is never reported as CI. Written on every exit, including a failure.
commit="$(git rev-parse HEAD 2>/dev/null || echo unknown)"
dirty="$( [ -z "$(git status --porcelain 2>/dev/null)" ] && echo false || echo true )"
started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
: > "$log/steps.tsv"
write_evidence() {
  node -e '
    const [file, commit, dirty, started, tsv, complete] = process.argv.slice(1);
    const steps = require("fs").readFileSync(tsv, "utf8").split("\n").filter(Boolean).map(l => { const [name, result] = l.split("\t"); return { name, pass: result === "pass" }; });
    require("fs").writeFileSync(file, JSON.stringify({ class: "local", complete: complete === "true", commit, dirtyWorkingTree: dirty === "true", startedAt: started, finishedAt: new Date().toISOString(), node: process.version, steps }, null, 2) + "\n");
  ' "$log/evidence.json" "$commit" "$dirty" "$started" "$log/steps.tsv" "${completed:-false}"
  echo "evidence: $log/evidence.json"
}
trap write_evidence EXIT
step() { local name="$1"; shift; printf '== %s\n' "$name"; if "$@" > "$log/$(echo "$name" | tr ' /' '__').log" 2>&1; then echo "   pass"; printf '%s\tpass\n' "$name" >> "$log/steps.tsv"; else echo "   FAIL (log: $log)"; printf '%s\tfail\n' "$name" >> "$log/steps.tsv"; exit 1; fi; }
step "toolchain preflight" node scripts/check-release-toolchain.mjs
step "install" npm ci --include=dev
step "migration consistency and release gate" bash -c "node scripts/check-migrations.mjs && node scripts/release-gate.mjs"
step "verify (typecheck + unit tests)" npm run verify
step "validate postgres migrations" bash test/postgres/validate-migrations.sh
step "postgres integration" bash test/postgres/run-integration.sh
step "worker safe-mode smoke" node apps/worker/dist/main.js --once
if [ "${1:-}" != "--no-e2e" ]; then step "mini app browser e2e" bash test/e2e/run-e2e.sh; fi
completed=true
echo "local CI equivalent passed (logs: $log)"
