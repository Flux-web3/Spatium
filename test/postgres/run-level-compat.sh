#!/usr/bin/env bash
# Run this tree's application integration tests against an EARLIER migration level, as production will be between
# release stages: the application is deployed before the later migrations are applied.
#   test/postgres/run-level-compat.sh 044
set -Eeuo pipefail
LEVEL="${1:?usage: run-level-compat.sh <three-digit level>}"
[[ "${LEVEL}" =~ ^[0-9]{3}$ ]] || { echo "level must be three digits" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "${WORK:?}"' EXIT
# A copy without the later migration files: the tests build their database from db/migrations.
# node_modules is copied, not linked: its workspace links must point at the copy, or every package loads twice.
tar -C "${ROOT}" --exclude=./.git -cf - . | tar -C "${WORK}" -xf -
for file in "${WORK}"/db/migrations/*.sql; do
  if [[ "$(basename "${file}" | cut -c1-3)" > "${LEVEL}" ]]; then rm "${file}"; fi
done
LAST="$(basename "$(ls "${WORK}"/db/migrations/*.up.sql | tail -1)")"
[[ "${LAST}" == "${LEVEL}_"* ]] || { echo "level ${LEVEL} is not shipped" >&2; exit 2; }
echo "application tests at migration level ${LAST%.up.sql}"
cd "${WORK}"
export VIE_INTEGRATION_FILES="test/integration/product.integration.mjs test/integration/admin-web.integration.mjs test/integration/engine.integration.mjs"
export GITHUB_RUN_ID="${GITHUB_RUN_ID:-local}-level-${LEVEL}"
bash test/postgres/run-integration.sh
