#!/usr/bin/env bash
# Mini App browser E2E against a disposable PostgreSQL 17 container (see test/postgres/run-integration.sh).
# Needs Playwright with Chromium resolvable by `require("playwright")` (CI installs a pinned version).
set -Eeuo pipefail
cd "$(dirname "$0")/../.."
VIE_INTEGRATION_FILES="test/e2e/*.e2e.mjs" bash test/postgres/run-integration.sh
