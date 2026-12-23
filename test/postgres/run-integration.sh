#!/usr/bin/env bash
# Run the TypeScript/PostgreSQL integration suite against a disposable PostgreSQL 17 container.
set -Eeuo pipefail

CONTAINER_NAME="vie-mavi-pg-integration-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
POSTGRES_IMAGE="${POSTGRES_TEST_IMAGE:-postgres:17-alpine}"

cleanup() {
  local exit_code=$?
  if [[ "${exit_code}" -ne 0 ]]; then
    echo "Integration tests failed (exit ${exit_code}); PostgreSQL logs:" >&2
    docker logs "${CONTAINER_NAME}" >&2 || true
  fi
  docker rm --force --volumes "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  return "${exit_code}"
}
trap cleanup EXIT

# A fixed host port (chosen free) survives `docker restart`, which the durability test uses.
HOST_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
docker run --detach --rm --name "${CONTAINER_NAME}" \
  --env POSTGRES_USER=vie_it --env POSTGRES_PASSWORD=vie_it_password --env POSTGRES_DB=vie_it \
  --publish "127.0.0.1:${HOST_PORT}:5432" "${POSTGRES_IMAGE}" >/dev/null

for attempt in $(seq 1 60); do
  if docker exec "${CONTAINER_NAME}" psql --username vie_it --dbname vie_it --tuples-only --command "SELECT 1" >/dev/null 2>&1; then
    break
  fi
  if [[ "${attempt}" -eq 60 ]]; then echo "PostgreSQL not ready" >&2; exit 1; fi
  sleep 1
done

PORT="$(docker port "${CONTAINER_NAME}" 5432/tcp | head -n1 | awk -F: '{print $NF}')"
echo "PostgreSQL $(docker exec "${CONTAINER_NAME}" psql --username vie_it --dbname vie_it --tuples-only --no-align --command 'SHOW server_version') on port ${PORT}"
export VIE_TEST_PG_CONTAINER="${CONTAINER_NAME}"
export VIE_TEST_DATABASE_URL="postgres://vie_it:vie_it_password@127.0.0.1:${PORT}/vie_it"
node --test --test-concurrency=1 ${VIE_INTEGRATION_FILES:-"test/integration/**/*.integration.mjs"}
