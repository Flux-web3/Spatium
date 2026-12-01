#!/usr/bin/env bash
set -Eeuo pipefail

CONTAINER_NAME="vie-mavi-postgres-test-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
POSTGRES_IMAGE="${POSTGRES_TEST_IMAGE:-postgres:17-alpine}"

cleanup() {
  docker rm --force "${CONTAINER_NAME}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run --detach --rm \
  --name "${CONTAINER_NAME}" \
  --env POSTGRES_USER=vie_test \
  --env POSTGRES_PASSWORD=vie_test_password \
  --env POSTGRES_DB=vie_test \
  "${POSTGRES_IMAGE}" >/dev/null

ready=0
for attempt in $(seq 1 40); do
  if docker exec "${CONTAINER_NAME}" pg_isready --username vie_test --dbname vie_test >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done

if [[ "${ready}" -ne 1 ]]; then
  echo "PostgreSQL did not become ready within 40 seconds." >&2
  docker logs "${CONTAINER_NAME}" >&2 || true
  exit 1
fi

docker cp db/migrations/001_initial.up.sql "${CONTAINER_NAME}:/tmp/001_initial.up.sql"
docker cp db/migrations/001_initial.down.sql "${CONTAINER_NAME}:/tmp/001_initial.down.sql"
docker cp db/migrations/002_rpi_reporting.up.sql "${CONTAINER_NAME}:/tmp/002_rpi_reporting.up.sql"
docker cp db/migrations/002_rpi_reporting.down.sql "${CONTAINER_NAME}:/tmp/002_rpi_reporting.down.sql"
docker cp test/postgres/smoke.sql "${CONTAINER_NAME}:/tmp/smoke.sql"

docker exec "${CONTAINER_NAME}" psql \
  --username vie_test --dbname vie_test --set ON_ERROR_STOP=1 \
  --file /tmp/001_initial.up.sql

docker exec "${CONTAINER_NAME}" psql \
  --username vie_test --dbname vie_test --set ON_ERROR_STOP=1 \
  --file /tmp/002_rpi_reporting.up.sql

docker exec "${CONTAINER_NAME}" psql \
  --username vie_test --dbname vie_test --set ON_ERROR_STOP=1 \
  --file /tmp/smoke.sql

docker exec "${CONTAINER_NAME}" psql \
  --username vie_test --dbname vie_test --set ON_ERROR_STOP=1 \
  --file /tmp/002_rpi_reporting.down.sql

docker exec "${CONTAINER_NAME}" psql \
  --username vie_test --dbname vie_test --set ON_ERROR_STOP=1 \
  --file /tmp/001_initial.down.sql

schema_count="$(
  docker exec "${CONTAINER_NAME}" psql \
    --username vie_test --dbname vie_test --tuples-only --no-align \
    --command "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = 'vie';"
)"

if [[ "${schema_count}" != "0" ]]; then
  echo "Down migrations did not remove the VIE schema." >&2
  exit 1
fi

echo "PostgreSQL migration smoke test passed: 001 up, 002 up, constraints, fixtures, 002 down, 001 down."
