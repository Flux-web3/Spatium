#!/usr/bin/env bash
set -Eeuo pipefail

CONTAINER_NAME="vie-mavi-postgres-test-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
POSTGRES_IMAGE="${POSTGRES_TEST_IMAGE:-postgres:17-alpine}"
SUCCESS=0

cleanup() {
  local exit_code=$?
  if [[ "${exit_code}" -ne 0 ]]; then
    echo "PostgreSQL migration smoke failed (exit ${exit_code}); preserving diagnostic logs:" >&2
    docker logs "${CONTAINER_NAME}" >&2 || true
  fi
  docker rm --force "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  return "${exit_code}"
}
trap cleanup EXIT

run_psql() {
  local label="$1"
  local file="$2"
  echo "==> PostgreSQL: ${label}"
  docker exec "${CONTAINER_NAME}" psql \
    --username vie_test --dbname vie_test --set ON_ERROR_STOP=1 \
    --file "${file}"
  echo "<== PostgreSQL completed: ${label}"
}

docker run --detach --rm \
  --name "${CONTAINER_NAME}" \
  --env POSTGRES_USER=vie_test \
  --env POSTGRES_PASSWORD=vie_test_password \
  --env POSTGRES_DB=vie_test \
  "${POSTGRES_IMAGE}" >/dev/null

ready=0
for attempt in $(seq 1 60); do
  if docker exec "${CONTAINER_NAME}" pg_isready --username vie_test --dbname vie_test >/dev/null 2>&1 \
    && docker exec "${CONTAINER_NAME}" psql --username vie_test --dbname vie_test --tuples-only --no-align --command "SELECT 1" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done

if [[ "${ready}" -ne 1 ]]; then
  echo "PostgreSQL did not pass a live SELECT readiness check within 60 seconds." >&2
  exit 1
fi

docker cp db/migrations/001_initial.up.sql "${CONTAINER_NAME}:/tmp/001_initial.up.sql"
docker cp db/migrations/001_initial.down.sql "${CONTAINER_NAME}:/tmp/001_initial.down.sql"
docker cp db/migrations/002_rpi_reporting.up.sql "${CONTAINER_NAME}:/tmp/002_rpi_reporting.up.sql"
docker cp db/migrations/002_rpi_reporting.down.sql "${CONTAINER_NAME}:/tmp/002_rpi_reporting.down.sql"
docker cp db/migrations/003_ingestion_runtime.up.sql "${CONTAINER_NAME}:/tmp/003_ingestion_runtime.up.sql"
docker cp db/migrations/003_ingestion_runtime.down.sql "${CONTAINER_NAME}:/tmp/003_ingestion_runtime.down.sql"
docker cp db/migrations/004_research_engine.up.sql "${CONTAINER_NAME}:/tmp/004_research_engine.up.sql"
docker cp db/migrations/004_research_engine.down.sql "${CONTAINER_NAME}:/tmp/004_research_engine.down.sql"
docker cp db/migrations/005_portfolio_reporting.up.sql "${CONTAINER_NAME}:/tmp/005_portfolio_reporting.up.sql"
docker cp db/migrations/005_portfolio_reporting.down.sql "${CONTAINER_NAME}:/tmp/005_portfolio_reporting.down.sql"
docker cp test/postgres/smoke_005.sql "${CONTAINER_NAME}:/tmp/smoke_005.sql"
docker cp db/migrations/006_market_data_qualification.up.sql "${CONTAINER_NAME}:/tmp/006_market_data_qualification.up.sql"
docker cp db/migrations/006_market_data_qualification.down.sql "${CONTAINER_NAME}:/tmp/006_market_data_qualification.down.sql"
docker cp test/postgres/smoke_006.sql "${CONTAINER_NAME}:/tmp/smoke_006.sql"
docker cp db/migrations/007_operational_durability.up.sql "${CONTAINER_NAME}:/tmp/007_operational_durability.up.sql"
docker cp db/migrations/007_operational_durability.down.sql "${CONTAINER_NAME}:/tmp/007_operational_durability.down.sql"
docker cp test/postgres/smoke_007.sql "${CONTAINER_NAME}:/tmp/smoke_007.sql"
docker cp db/migrations/008_signal_lifecycle_integrity.up.sql "${CONTAINER_NAME}:/tmp/008_signal_lifecycle_integrity.up.sql"
docker cp db/migrations/008_signal_lifecycle_integrity.down.sql "${CONTAINER_NAME}:/tmp/008_signal_lifecycle_integrity.down.sql"
docker cp test/postgres/smoke_008_seed.sql "${CONTAINER_NAME}:/tmp/smoke_008_seed.sql"
docker cp test/postgres/smoke_008.sql "${CONTAINER_NAME}:/tmp/smoke_008.sql"
for f in 009_baseline_policy_framework 010_s05_research_experiments 011_trade_flow_breakdown 012_vie_feature_store; do
  docker cp "db/migrations/${f}.up.sql" "${CONTAINER_NAME}:/tmp/${f}.up.sql"
  docker cp "db/migrations/${f}.down.sql" "${CONTAINER_NAME}:/tmp/${f}.down.sql"
done
docker cp test/postgres/smoke_009_seed.sql "${CONTAINER_NAME}:/tmp/smoke_009_seed.sql"
docker cp test/postgres/smoke_009.sql "${CONTAINER_NAME}:/tmp/smoke_009.sql"
docker cp test/postgres/smoke_010.sql "${CONTAINER_NAME}:/tmp/smoke_010.sql"
docker cp test/postgres/smoke_011.sql "${CONTAINER_NAME}:/tmp/smoke_011.sql"
docker cp test/postgres/smoke_012.sql "${CONTAINER_NAME}:/tmp/smoke_012.sql"
docker cp db/migrations/013_spatium_product.up.sql "${CONTAINER_NAME}:/tmp/013_spatium_product.up.sql"
docker cp db/migrations/013_spatium_product.down.sql "${CONTAINER_NAME}:/tmp/013_spatium_product.down.sql"
docker cp test/postgres/smoke_013.sql "${CONTAINER_NAME}:/tmp/smoke_013.sql"
docker cp db/migrations/014_spatium_free_tier.up.sql "${CONTAINER_NAME}:/tmp/014_spatium_free_tier.up.sql"
docker cp db/migrations/014_spatium_free_tier.down.sql "${CONTAINER_NAME}:/tmp/014_spatium_free_tier.down.sql"
docker cp test/postgres/smoke_014.sql "${CONTAINER_NAME}:/tmp/smoke_014.sql"
docker cp db/migrations/015_spatium_admin_web.up.sql "${CONTAINER_NAME}:/tmp/015_spatium_admin_web.up.sql"
docker cp db/migrations/015_spatium_admin_web.down.sql "${CONTAINER_NAME}:/tmp/015_spatium_admin_web.down.sql"
docker cp test/postgres/smoke_015.sql "${CONTAINER_NAME}:/tmp/smoke_015.sql"
docker cp db/migrations/016_spatium_live_market_scan.up.sql "${CONTAINER_NAME}:/tmp/016_spatium_live_market_scan.up.sql"
docker cp db/migrations/016_spatium_live_market_scan.down.sql "${CONTAINER_NAME}:/tmp/016_spatium_live_market_scan.down.sql"
docker cp test/postgres/smoke_016.sql "${CONTAINER_NAME}:/tmp/smoke_016.sql"
docker cp db/migrations/017_owner_risk_acceptance_public_access.up.sql "${CONTAINER_NAME}:/tmp/017_owner_risk_acceptance_public_access.up.sql"
docker cp db/migrations/017_owner_risk_acceptance_public_access.down.sql "${CONTAINER_NAME}:/tmp/017_owner_risk_acceptance_public_access.down.sql"
docker cp test/postgres/smoke_017.sql "${CONTAINER_NAME}:/tmp/smoke_017.sql"
docker cp db/migrations/018_multi_timeframe_volume_profiles.up.sql "${CONTAINER_NAME}:/tmp/018_multi_timeframe_volume_profiles.up.sql"
docker cp db/migrations/018_multi_timeframe_volume_profiles.down.sql "${CONTAINER_NAME}:/tmp/018_multi_timeframe_volume_profiles.down.sql"
docker cp test/postgres/smoke_018.sql "${CONTAINER_NAME}:/tmp/smoke_018.sql"
docker cp db/migrations/019_crypto_only_market_universe.up.sql "${CONTAINER_NAME}:/tmp/019_crypto_only_market_universe.up.sql"
docker cp db/migrations/019_crypto_only_market_universe.down.sql "${CONTAINER_NAME}:/tmp/019_crypto_only_market_universe.down.sql"
docker cp test/postgres/seed_019.sql "${CONTAINER_NAME}:/tmp/seed_019.sql"
docker cp test/postgres/smoke_019.sql "${CONTAINER_NAME}:/tmp/smoke_019.sql"
docker cp test/postgres/smoke_019_down.sql "${CONTAINER_NAME}:/tmp/smoke_019_down.sql"
for f in 020_product_market_catalogue 021_user_volume_alert_controls 022_user_volume_alert_budget; do
  docker cp "db/migrations/${f}.up.sql" "${CONTAINER_NAME}:/tmp/${f}.up.sql"
  docker cp "db/migrations/${f}.down.sql" "${CONTAINER_NAME}:/tmp/${f}.down.sql"
done
docker cp test/postgres/smoke_020.sql "${CONTAINER_NAME}:/tmp/smoke_020.sql"
docker cp test/postgres/smoke_021.sql "${CONTAINER_NAME}:/tmp/smoke_021.sql"
docker cp test/postgres/smoke_022.sql "${CONTAINER_NAME}:/tmp/smoke_022.sql"
docker cp db/migrations/023_cross_exchange_alert_grouping.up.sql "${CONTAINER_NAME}:/tmp/023_cross_exchange_alert_grouping.up.sql"
docker cp db/migrations/023_cross_exchange_alert_grouping.down.sql "${CONTAINER_NAME}:/tmp/023_cross_exchange_alert_grouping.down.sql"
docker cp test/postgres/seed_023.sql "${CONTAINER_NAME}:/tmp/seed_023.sql"
docker cp test/postgres/smoke_023.sql "${CONTAINER_NAME}:/tmp/smoke_023.sql"
docker cp test/postgres/smoke_023_down.sql "${CONTAINER_NAME}:/tmp/smoke_023_down.sql"
docker cp test/postgres/seed_023_down.sql "${CONTAINER_NAME}:/tmp/seed_023_down.sql"
docker cp db/migrations/024_extended_volume_baselines_and_severity.up.sql "${CONTAINER_NAME}:/tmp/024_extended_volume_baselines_and_severity.up.sql"
docker cp db/migrations/024_extended_volume_baselines_and_severity.down.sql "${CONTAINER_NAME}:/tmp/024_extended_volume_baselines_and_severity.down.sql"
docker cp test/postgres/smoke_024.sql "${CONTAINER_NAME}:/tmp/smoke_024.sql"
docker cp test/postgres/smoke_024_down.sql "${CONTAINER_NAME}:/tmp/smoke_024_down.sql"
docker cp db/migrations/025_volume_surge_thread_history.up.sql "${CONTAINER_NAME}:/tmp/025_volume_surge_thread_history.up.sql"
docker cp db/migrations/025_volume_surge_thread_history.down.sql "${CONTAINER_NAME}:/tmp/025_volume_surge_thread_history.down.sql"
docker cp test/postgres/smoke_025.sql "${CONTAINER_NAME}:/tmp/smoke_025.sql"
docker cp db/migrations/026_liquidity_qualification_engine.up.sql "${CONTAINER_NAME}:/tmp/026_liquidity_qualification_engine.up.sql"
docker cp db/migrations/026_liquidity_qualification_engine.down.sql "${CONTAINER_NAME}:/tmp/026_liquidity_qualification_engine.down.sql"
docker cp test/postgres/smoke_026.sql "${CONTAINER_NAME}:/tmp/smoke_026.sql"
docker cp db/migrations/027_liquidity_qualification_activation_boundary.up.sql "${CONTAINER_NAME}:/tmp/027_liquidity_qualification_activation_boundary.up.sql"
docker cp db/migrations/027_liquidity_qualification_activation_boundary.down.sql "${CONTAINER_NAME}:/tmp/027_liquidity_qualification_activation_boundary.down.sql"
docker cp test/postgres/smoke_027.sql "${CONTAINER_NAME}:/tmp/smoke_027.sql"
docker cp db/migrations/028_orderbook_response_time_and_retry.up.sql "${CONTAINER_NAME}:/tmp/028_orderbook_response_time_and_retry.up.sql"
docker cp db/migrations/028_orderbook_response_time_and_retry.down.sql "${CONTAINER_NAME}:/tmp/028_orderbook_response_time_and_retry.down.sql"
docker cp test/postgres/smoke_028.sql "${CONTAINER_NAME}:/tmp/smoke_028.sql"
docker cp db/migrations/036_forward_shadow_daily_priority_and_surge_profiles.up.sql "${CONTAINER_NAME}:/tmp/036_forward_shadow_daily_priority_and_surge_profiles.up.sql"
docker cp db/migrations/036_forward_shadow_daily_priority_and_surge_profiles.down.sql "${CONTAINER_NAME}:/tmp/036_forward_shadow_daily_priority_and_surge_profiles.down.sql"
docker cp test/postgres/smoke_036_down.sql "${CONTAINER_NAME}:/tmp/smoke_036_down.sql"
docker cp db/migrations/037_intraday_same_slot_sample_completeness.up.sql "${CONTAINER_NAME}:/tmp/037_intraday_same_slot_sample_completeness.up.sql"
docker cp db/migrations/037_intraday_same_slot_sample_completeness.down.sql "${CONTAINER_NAME}:/tmp/037_intraday_same_slot_sample_completeness.down.sql"
docker cp test/postgres/smoke_037_down.sql "${CONTAINER_NAME}:/tmp/smoke_037_down.sql"
docker cp db/migrations/038_forward_shadow_daily_backfill_throughput.up.sql "${CONTAINER_NAME}:/tmp/038_forward_shadow_daily_backfill_throughput.up.sql"
docker cp db/migrations/038_forward_shadow_daily_backfill_throughput.down.sql "${CONTAINER_NAME}:/tmp/038_forward_shadow_daily_backfill_throughput.down.sql"
docker cp test/postgres/smoke_038_down.sql "${CONTAINER_NAME}:/tmp/smoke_038_down.sql"

for f in \
  029_bounded_orderbook_clock_skew \
  030_orderbook_retry_budget \
  031_live_5m_baseline_series \
  032_baseline_engine_table_grants \
  033_bybit_rate_limit_adaptation \
  034_dynamic_liquidity_reassessment \
  035_liquidity_refresh_payload_clock_age \
  039_provider_scoped_local_import_series \
  040_bybit_trade_archive_rights \
  041_funding_history_store \
  042_bybit_funding_metadata_rights \
  043_funding_instrument_metadata_snapshots \
  044_funding_mark_price; do
  docker cp "db/migrations/${f}.up.sql" "${CONTAINER_NAME}:/tmp/${f}.up.sql"
  docker cp "db/migrations/${f}.down.sql" "${CONTAINER_NAME}:/tmp/${f}.down.sql"
done
for n in 029 030 031 032 033 034 035 036 037 038 039 040 041; do
  docker cp "test/postgres/smoke_${n}.sql" "${CONTAINER_NAME}:/tmp/smoke_${n}.sql"
done
docker cp test/postgres/smoke_039_down.sql "${CONTAINER_NAME}:/tmp/smoke_039_down.sql"
docker cp test/postgres/smoke_040_down.sql "${CONTAINER_NAME}:/tmp/smoke_040_down.sql"
docker cp test/postgres/smoke_041_down.sql "${CONTAINER_NAME}:/tmp/smoke_041_down.sql"
docker cp test/postgres/smoke_042_down.sql "${CONTAINER_NAME}:/tmp/smoke_042_down.sql"
docker cp test/postgres/smoke_043_down.sql "${CONTAINER_NAME}:/tmp/smoke_043_down.sql"
docker cp test/postgres/smoke_044_down.sql "${CONTAINER_NAME}:/tmp/smoke_044_down.sql"
docker cp test/postgres/smoke.sql "${CONTAINER_NAME}:/tmp/smoke.sql"
docker cp test/postgres/smoke_003.sql "${CONTAINER_NAME}:/tmp/smoke_003.sql"

run_psql "migration 001 up" "/tmp/001_initial.up.sql"
run_psql "migration 002 up" "/tmp/002_rpi_reporting.up.sql"
run_psql "schema and constraint smoke fixtures" "/tmp/smoke.sql"
run_psql "migration 003 up over existing data" "/tmp/003_ingestion_runtime.up.sql"
run_psql "migration 003 constraint smoke fixtures" "/tmp/smoke_003.sql"
run_psql "migration 004 up over existing data" "/tmp/004_research_engine.up.sql"
run_psql "migration 005 up over existing data" "/tmp/005_portfolio_reporting.up.sql"
run_psql "migration 005 constraint smoke fixtures" "/tmp/smoke_005.sql"
run_psql "migration 006 up over existing data" "/tmp/006_market_data_qualification.up.sql"
run_psql "migration 006 rights-gate smoke fixtures" "/tmp/smoke_006.sql"
run_psql "migration 006 down (with data)" "/tmp/006_market_data_qualification.down.sql"
run_psql "migration 006 re-apply" "/tmp/006_market_data_qualification.up.sql"
run_psql "migration 007 up over existing data" "/tmp/007_operational_durability.up.sql"
run_psql "migration 007 durability smoke fixtures" "/tmp/smoke_007.sql"
run_psql "migration 007 down (with data)" "/tmp/007_operational_durability.down.sql"
run_psql "migration 007 re-apply" "/tmp/007_operational_durability.up.sql"
run_psql "migration 008 typed-lifecycle seed (pre-008)" "/tmp/smoke_008_seed.sql"
run_psql "migration 008 up over existing data" "/tmp/008_signal_lifecycle_integrity.up.sql"
run_psql "migration 008 lifecycle enforcement smoke" "/tmp/smoke_008.sql"
run_psql "migration 008 down (with data)" "/tmp/008_signal_lifecycle_integrity.down.sql"
run_psql "migration 008 re-apply over data" "/tmp/008_signal_lifecycle_integrity.up.sql"
run_psql "migration 009 legacy baseline seed (pre-009)" "/tmp/smoke_009_seed.sql"
run_psql "migration 009 up over existing data" "/tmp/009_baseline_policy_framework.up.sql"
run_psql "migration 009 baseline policy smoke" "/tmp/smoke_009.sql"
run_psql "migration 009 down (with data)" "/tmp/009_baseline_policy_framework.down.sql"
run_psql "migration 009 re-apply over data" "/tmp/009_baseline_policy_framework.up.sql"
run_psql "migration 010 up over existing data" "/tmp/010_s05_research_experiments.up.sql"
run_psql "migration 010 experiment registry smoke" "/tmp/smoke_010.sql"
run_psql "migration 010 down (with data)" "/tmp/010_s05_research_experiments.down.sql"
run_psql "migration 010 re-apply" "/tmp/010_s05_research_experiments.up.sql"
run_psql "migration 011 up over existing aggregates" "/tmp/011_trade_flow_breakdown.up.sql"
run_psql "migration 011 breakdown reconciliation smoke" "/tmp/smoke_011.sql"
run_psql "migration 011 down (with data)" "/tmp/011_trade_flow_breakdown.down.sql"
run_psql "migration 011 re-apply" "/tmp/011_trade_flow_breakdown.up.sql"
run_psql "migration 012 up over existing data" "/tmp/012_vie_feature_store.up.sql"
run_psql "migration 012 feature/anomaly store enforcement smoke" "/tmp/smoke_012.sql"
run_psql "migration 012 down (with data)" "/tmp/012_vie_feature_store.down.sql"
run_psql "migration 012 re-apply" "/tmp/012_vie_feature_store.up.sql"
run_psql "migration 013 up over existing data" "/tmp/013_spatium_product.up.sql"
run_psql "migration 013 product schema enforcement smoke" "/tmp/smoke_013.sql"
run_psql "migration 013 down (with data)" "/tmp/013_spatium_product.down.sql"
run_psql "migration 013 re-apply" "/tmp/013_spatium_product.up.sql"
run_psql "migration 014 up over existing data" "/tmp/014_spatium_free_tier.up.sql"
run_psql "migration 014 intake and settings enforcement smoke" "/tmp/smoke_014.sql"
run_psql "migration 014 down (with data)" "/tmp/014_spatium_free_tier.down.sql"
run_psql "migration 014 re-apply" "/tmp/014_spatium_free_tier.up.sql"
run_psql "migration 015 up over existing data" "/tmp/015_spatium_admin_web.up.sql"
run_psql "migration 015 admin website and coupon enforcement smoke" "/tmp/smoke_015.sql"
run_psql "migration 015 down (with data)" "/tmp/015_spatium_admin_web.down.sql"
run_psql "migration 015 re-apply" "/tmp/015_spatium_admin_web.up.sql"
run_psql "migration 016 up over existing data" "/tmp/016_spatium_live_market_scan.up.sql"
run_psql "migration 016 live scan, rights gate and surge detection smoke" "/tmp/smoke_016.sql"
run_psql "migration 016 down (with data)" "/tmp/016_spatium_live_market_scan.down.sql"
run_psql "migration 016 re-apply" "/tmp/016_spatium_live_market_scan.up.sql"
run_psql "migration 017 up over existing data" "/tmp/017_owner_risk_acceptance_public_access.up.sql"
run_psql "migration 017 owner risk acceptance and public display smoke" "/tmp/smoke_017.sql"
run_psql "migration 017 down (with data)" "/tmp/017_owner_risk_acceptance_public_access.down.sql"
run_psql "migration 017 re-apply" "/tmp/017_owner_risk_acceptance_public_access.up.sql"
run_psql "migration 018 up over existing data" "/tmp/018_multi_timeframe_volume_profiles.up.sql"
run_psql "migration 018 five-profile smoke" "/tmp/smoke_018.sql"
run_psql "migration 018 down (with data)" "/tmp/018_multi_timeframe_volume_profiles.down.sql"
run_psql "migration 018 re-apply" "/tmp/018_multi_timeframe_volume_profiles.up.sql"
run_psql "pre-019 excluded-market fixture" "/tmp/seed_019.sql"
run_psql "migration 019 crypto-only market universe" "/tmp/019_crypto_only_market_universe.up.sql"
run_psql "migration 019 crypto-only universe smoke" "/tmp/smoke_019.sql"
run_psql "migration 019 down (with data)" "/tmp/019_crypto_only_market_universe.down.sql"
run_psql "migration 019 rollback crypto-only guard smoke" "/tmp/smoke_019_down.sql"
run_psql "migration 019 re-apply" "/tmp/019_crypto_only_market_universe.up.sql"
run_psql "migration 020 product market catalogue" "/tmp/020_product_market_catalogue.up.sql"
run_psql "migration 020 scanner catalogue smoke" "/tmp/smoke_020.sql"
run_psql "migration 020 down (with data)" "/tmp/020_product_market_catalogue.down.sql"
run_psql "migration 020 re-apply" "/tmp/020_product_market_catalogue.up.sql"
run_psql "migration 021 user volume alert controls" "/tmp/021_user_volume_alert_controls.up.sql"
run_psql "migration 021 per-user cooldown smoke" "/tmp/smoke_021.sql"
run_psql "migration 021 down (with data)" "/tmp/021_user_volume_alert_controls.down.sql"
run_psql "migration 021 re-apply" "/tmp/021_user_volume_alert_controls.up.sql"
run_psql "migration 022 user volume alert budget" "/tmp/022_user_volume_alert_budget.up.sql"
run_psql "migration 022 per-user budget smoke" "/tmp/smoke_022.sql"
run_psql "migration 022 down (with data)" "/tmp/022_user_volume_alert_budget.down.sql"
run_psql "migration 022 re-apply" "/tmp/022_user_volume_alert_budget.up.sql"
run_psql "migration 023 legacy preference seed" "/tmp/seed_023.sql"
run_psql "migration 023 30m minimum and cross-exchange grouping" "/tmp/023_cross_exchange_alert_grouping.up.sql"
run_psql "migration 023 grouping smoke" "/tmp/smoke_023.sql"
run_psql "migration 023 grouped cooldown rollback seed" "/tmp/seed_023_down.sql"
run_psql "migration 024 extended baseline horizons" "/tmp/024_extended_volume_baselines_and_severity.up.sql"
run_psql "migration 024 baseline boundary and 30-day detector smoke" "/tmp/smoke_024.sql"
run_psql "migration 024 down (with data)" "/tmp/024_extended_volume_baselines_and_severity.down.sql"
run_psql "migration 024 rollback smoke" "/tmp/smoke_024_down.sql"
run_psql "migration 024 re-apply" "/tmp/024_extended_volume_baselines_and_severity.up.sql"
run_psql "migration 024 re-apply smoke" "/tmp/smoke_024.sql"
run_psql "migration 025 volume-surge thread-history index" "/tmp/025_volume_surge_thread_history.up.sql"
run_psql "migration 025 thread-history index smoke" "/tmp/smoke_025.sql"
run_psql "migration 025 down (with data)" "/tmp/025_volume_surge_thread_history.down.sql"
run_psql "migration 025 re-apply" "/tmp/025_volume_surge_thread_history.up.sql"
run_psql "migration 025 re-apply smoke" "/tmp/smoke_025.sql"
run_psql "migration 026 liquidity qualification engine" "/tmp/026_liquidity_qualification_engine.up.sql"
run_psql "migration 026 live-orderbook owner-risk and execution-cost smoke" "/tmp/smoke_026.sql"
run_psql "migration 026 rollback preserves append-only owner-risk evidence" "/tmp/026_liquidity_qualification_engine.down.sql"
run_psql "migration 026 re-apply" "/tmp/026_liquidity_qualification_engine.up.sql"
run_psql "migration 026 re-apply smoke" "/tmp/smoke_026.sql"
run_psql "migration 027 activation boundary" "/tmp/027_liquidity_qualification_activation_boundary.up.sql"
run_psql "migration 027 legacy-event exclusion smoke" "/tmp/smoke_027.sql"
run_psql "migration 027 down (with data)" "/tmp/027_liquidity_qualification_activation_boundary.down.sql"
run_psql "migration 027 re-apply" "/tmp/027_liquidity_qualification_activation_boundary.up.sql"
run_psql "migration 027 re-apply smoke" "/tmp/smoke_027.sql"
run_psql "migration 028 response-arrival timestamps and retry recovery" "/tmp/028_orderbook_response_time_and_retry.up.sql"
run_psql "migration 028 response timestamp and retry smoke" "/tmp/smoke_028.sql"
run_psql "migration 028 down (with data)" "/tmp/028_orderbook_response_time_and_retry.down.sql"
run_psql "migration 028 re-apply" "/tmp/028_orderbook_response_time_and_retry.up.sql"
run_psql "migration 028 re-apply smoke" "/tmp/smoke_028.sql"

run_psql "migration 029 bounded orderbook clock skew" "/tmp/029_bounded_orderbook_clock_skew.up.sql"
run_psql "migration 029 smoke" "/tmp/smoke_029.sql"
run_psql "migration 029 down (with data)" "/tmp/029_bounded_orderbook_clock_skew.down.sql"
run_psql "migration 029 re-apply" "/tmp/029_bounded_orderbook_clock_skew.up.sql"
run_psql "migration 029 re-apply smoke" "/tmp/smoke_029.sql"

run_psql "migration 030 orderbook retry budget" "/tmp/030_orderbook_retry_budget.up.sql"
run_psql "migration 030 smoke" "/tmp/smoke_030.sql"
run_psql "migration 030 down (with data)" "/tmp/030_orderbook_retry_budget.down.sql"
run_psql "migration 030 re-apply" "/tmp/030_orderbook_retry_budget.up.sql"
run_psql "migration 030 re-apply smoke" "/tmp/smoke_030.sql"

run_psql "migration 031 live 5m baseline series" "/tmp/031_live_5m_baseline_series.up.sql"
run_psql "migration 031 smoke" "/tmp/smoke_031.sql"
run_psql "migration 031 down (with data)" "/tmp/031_live_5m_baseline_series.down.sql"
run_psql "migration 031 re-apply" "/tmp/031_live_5m_baseline_series.up.sql"
run_psql "migration 031 re-apply smoke" "/tmp/smoke_031.sql"

run_psql "migration 032 baseline engine grants" "/tmp/032_baseline_engine_table_grants.up.sql"
run_psql "migration 032 smoke" "/tmp/smoke_032.sql"
run_psql "migration 032 down (with data)" "/tmp/032_baseline_engine_table_grants.down.sql"
run_psql "migration 032 re-apply" "/tmp/032_baseline_engine_table_grants.up.sql"
run_psql "migration 032 re-apply smoke" "/tmp/smoke_032.sql"

run_psql "migration 033 Bybit rate-limit adaptation" "/tmp/033_bybit_rate_limit_adaptation.up.sql"
run_psql "migration 033 smoke" "/tmp/smoke_033.sql"
run_psql "migration 033 down (with data)" "/tmp/033_bybit_rate_limit_adaptation.down.sql"
run_psql "migration 033 re-apply" "/tmp/033_bybit_rate_limit_adaptation.up.sql"
run_psql "migration 033 re-apply smoke" "/tmp/smoke_033.sql"

run_psql "migration 034 dynamic liquidity reassessment" "/tmp/034_dynamic_liquidity_reassessment.up.sql"
run_psql "migration 034 smoke" "/tmp/smoke_034.sql"
run_psql "migration 034 down (with data)" "/tmp/034_dynamic_liquidity_reassessment.down.sql"
run_psql "migration 034 re-apply" "/tmp/034_dynamic_liquidity_reassessment.up.sql"
run_psql "migration 034 re-apply smoke" "/tmp/smoke_034.sql"

run_psql "migration 035 liquidity refresh payload clock age" "/tmp/035_liquidity_refresh_payload_clock_age.up.sql"
run_psql "migration 035 smoke" "/tmp/smoke_035.sql"
run_psql "migration 035 down (with data)" "/tmp/035_liquidity_refresh_payload_clock_age.down.sql"
run_psql "migration 035 re-apply" "/tmp/035_liquidity_refresh_payload_clock_age.up.sql"
run_psql "migration 035 re-apply smoke" "/tmp/smoke_035.sql"

run_psql "migration 036 daily-priority scanner and surge profiles" "/tmp/036_forward_shadow_daily_priority_and_surge_profiles.up.sql"
run_psql "migration 036 profile/admin/scheduler smoke" "/tmp/smoke_036.sql"
run_psql "migration 036 down (with data)" "/tmp/036_forward_shadow_daily_priority_and_surge_profiles.down.sql"
run_psql "migration 036 rollback smoke" "/tmp/smoke_036_down.sql"
run_psql "migration 036 re-apply" "/tmp/036_forward_shadow_daily_priority_and_surge_profiles.up.sql"
run_psql "migration 036 re-apply smoke" "/tmp/smoke_036.sql"

run_psql "migration 037 intraday sample completeness" "/tmp/037_intraday_same_slot_sample_completeness.up.sql"
run_psql "migration 037 sample completeness smoke" "/tmp/smoke_037.sql"
run_psql "migration 037 down" "/tmp/037_intraday_same_slot_sample_completeness.down.sql"
run_psql "migration 037 rollback smoke" "/tmp/smoke_037_down.sql"
run_psql "migration 037 re-apply" "/tmp/037_intraday_same_slot_sample_completeness.up.sql"
run_psql "migration 037 re-apply smoke" "/tmp/smoke_037.sql"

run_psql "migration 038 daily backfill throughput" "/tmp/038_forward_shadow_daily_backfill_throughput.up.sql"
run_psql "migration 038 throughput/rate-cap smoke" "/tmp/smoke_038.sql"
run_psql "migration 038 down" "/tmp/038_forward_shadow_daily_backfill_throughput.down.sql"
run_psql "migration 038 rollback smoke" "/tmp/smoke_038_down.sql"
run_psql "migration 038 re-apply" "/tmp/038_forward_shadow_daily_backfill_throughput.up.sql"
run_psql "migration 038 re-apply smoke" "/tmp/smoke_038.sql"

run_psql "migration 039 provider-scoped local import series" "/tmp/039_provider_scoped_local_import_series.up.sql"
run_psql "migration 039 provider-scoped series smoke" "/tmp/smoke_039.sql"
run_psql "migration 039 down (with data)" "/tmp/039_provider_scoped_local_import_series.down.sql"
run_psql "migration 039 rollback smoke" "/tmp/smoke_039_down.sql"
run_psql "migration 039 re-apply" "/tmp/039_provider_scoped_local_import_series.up.sql"
run_psql "migration 039 re-apply smoke" "/tmp/smoke_039.sql"

run_psql "migration 040 Bybit trade archive rights" "/tmp/040_bybit_trade_archive_rights.up.sql"
run_psql "migration 040 rights smoke" "/tmp/smoke_040.sql"
run_psql "migration 040 down (with data)" "/tmp/040_bybit_trade_archive_rights.down.sql"
run_psql "migration 040 rollback smoke" "/tmp/smoke_040_down.sql"
run_psql "migration 040 re-apply" "/tmp/040_bybit_trade_archive_rights.up.sql"
run_psql "migration 040 re-apply smoke" "/tmp/smoke_040.sql"

run_psql "migration 041 funding history store" "/tmp/041_funding_history_store.up.sql"
run_psql "migration 041 rights and immutability smoke" "/tmp/smoke_041.sql"
run_psql "migration 041 down (with data)" "/tmp/041_funding_history_store.down.sql"
run_psql "migration 041 rollback smoke" "/tmp/smoke_041_down.sql"
run_psql "migration 041 re-apply" "/tmp/041_funding_history_store.up.sql"
run_psql "migration 041 re-apply smoke" "/tmp/smoke_041.sql"

run_psql "migration 042 instrument metadata rights scope" "/tmp/042_bybit_funding_metadata_rights.up.sql"
run_psql "migration 042 rights scope smoke" "/tmp/smoke_042.sql"
run_psql "migration 042 down" "/tmp/042_bybit_funding_metadata_rights.down.sql"
run_psql "migration 042 rollback smoke" "/tmp/smoke_042_down.sql"
run_psql "migration 042 re-apply" "/tmp/042_bybit_funding_metadata_rights.up.sql"
run_psql "migration 042 re-apply smoke" "/tmp/smoke_042.sql"

run_psql "migration 043 funding-specific metadata snapshot table" "/tmp/043_funding_instrument_metadata_snapshots.up.sql"
run_psql "migration 043 metadata rights and append-only smoke" "/tmp/smoke_043.sql"
run_psql "migration 043 down" "/tmp/043_funding_instrument_metadata_snapshots.down.sql"
run_psql "migration 043 rollback smoke" "/tmp/smoke_043_down.sql"
run_psql "migration 043 re-apply" "/tmp/043_funding_instrument_metadata_snapshots.up.sql"
run_psql "migration 043 re-apply smoke" "/tmp/smoke_043.sql"

run_psql "migration 044 funding mark price" "/tmp/044_funding_mark_price.up.sql"
run_psql "migration 044 mark-price and conflict smoke" "/tmp/smoke_044.sql"
run_psql "migration 044 down" "/tmp/044_funding_mark_price.down.sql"
run_psql "migration 044 rollback smoke" "/tmp/smoke_044_down.sql"
run_psql "migration 044 re-apply" "/tmp/044_funding_mark_price.up.sql"
run_psql "migration 044 re-apply smoke" "/tmp/smoke_044.sql"

run_psql "migration 044 down (final)" "/tmp/044_funding_mark_price.down.sql"
run_psql "migration 044 final rollback smoke" "/tmp/smoke_044_down.sql"
run_psql "migration 043 down (final)" "/tmp/043_funding_instrument_metadata_snapshots.down.sql"
run_psql "migration 043 final rollback smoke" "/tmp/smoke_043_down.sql"
run_psql "migration 042 down (final)" "/tmp/042_bybit_funding_metadata_rights.down.sql"
run_psql "migration 042 final rollback smoke" "/tmp/smoke_042_down.sql"
run_psql "migration 041 down (final)" "/tmp/041_funding_history_store.down.sql"
run_psql "migration 041 final rollback smoke" "/tmp/smoke_041_down.sql"
run_psql "migration 040 down (final)" "/tmp/040_bybit_trade_archive_rights.down.sql"
run_psql "migration 040 final rollback smoke" "/tmp/smoke_040_down.sql"
run_psql "migration 039 down (final)" "/tmp/039_provider_scoped_local_import_series.down.sql"
run_psql "migration 039 final rollback smoke" "/tmp/smoke_039_down.sql"
run_psql "migration 038 down (final)" "/tmp/038_forward_shadow_daily_backfill_throughput.down.sql"
run_psql "migration 038 final rollback smoke" "/tmp/smoke_038_down.sql"
run_psql "migration 037 down (final)" "/tmp/037_intraday_same_slot_sample_completeness.down.sql"
run_psql "migration 037 final rollback smoke" "/tmp/smoke_037_down.sql"
run_psql "migration 036 down (final)" "/tmp/036_forward_shadow_daily_priority_and_surge_profiles.down.sql"
run_psql "migration 036 final rollback smoke" "/tmp/smoke_036_down.sql"
run_psql "migration 035 down (final)" "/tmp/035_liquidity_refresh_payload_clock_age.down.sql"
run_psql "migration 034 down (final)" "/tmp/034_dynamic_liquidity_reassessment.down.sql"
run_psql "migration 033 down (final)" "/tmp/033_bybit_rate_limit_adaptation.down.sql"
run_psql "migration 032 down (final)" "/tmp/032_baseline_engine_table_grants.down.sql"
run_psql "migration 031 down (final)" "/tmp/031_live_5m_baseline_series.down.sql"
run_psql "migration 030 down (final)" "/tmp/030_orderbook_retry_budget.down.sql"
run_psql "migration 029 down (final)" "/tmp/029_bounded_orderbook_clock_skew.down.sql"
run_psql "migration 028 down (final)" "/tmp/028_orderbook_response_time_and_retry.down.sql"
run_psql "migration 027 down (final)" "/tmp/027_liquidity_qualification_activation_boundary.down.sql"
run_psql "migration 026 down (final)" "/tmp/026_liquidity_qualification_engine.down.sql"
run_psql "migration 025 down (final)" "/tmp/025_volume_surge_thread_history.down.sql"
run_psql "migration 024 down (final)" "/tmp/024_extended_volume_baselines_and_severity.down.sql"
run_psql "migration 024 final rollback smoke" "/tmp/smoke_024_down.sql"
run_psql "migration 023 down (with data)" "/tmp/023_cross_exchange_alert_grouping.down.sql"
run_psql "migration 023 rollback smoke" "/tmp/smoke_023_down.sql"
run_psql "migration 023 re-apply" "/tmp/023_cross_exchange_alert_grouping.up.sql"
run_psql "migration 023 down (final)" "/tmp/023_cross_exchange_alert_grouping.down.sql"
run_psql "migration 022 down (final)" "/tmp/022_user_volume_alert_budget.down.sql"
run_psql "migration 021 down (final)" "/tmp/021_user_volume_alert_controls.down.sql"
run_psql "migration 020 down (final)" "/tmp/020_product_market_catalogue.down.sql"
run_psql "migration 019 down (final)" "/tmp/019_crypto_only_market_universe.down.sql"
run_psql "migration 018 down (final)" "/tmp/018_multi_timeframe_volume_profiles.down.sql"
run_psql "migration 017 down (final)" "/tmp/017_owner_risk_acceptance_public_access.down.sql"
run_psql "migration 016 down (final)" "/tmp/016_spatium_live_market_scan.down.sql"
run_psql "migration 015 down (final)" "/tmp/015_spatium_admin_web.down.sql"
run_psql "migration 014 down (final)" "/tmp/014_spatium_free_tier.down.sql"
run_psql "migration 013 down (final)" "/tmp/013_spatium_product.down.sql"
run_psql "migration 012 down (final)" "/tmp/012_vie_feature_store.down.sql"
run_psql "migration 011 down (final)" "/tmp/011_trade_flow_breakdown.down.sql"
run_psql "migration 010 down (final)" "/tmp/010_s05_research_experiments.down.sql"
run_psql "migration 009 down (final)" "/tmp/009_baseline_policy_framework.down.sql"
run_psql "migration 008 down (final)" "/tmp/008_signal_lifecycle_integrity.down.sql"
run_psql "migration 007 down (final)" "/tmp/007_operational_durability.down.sql"
run_psql "migration 006 down (final)" "/tmp/006_market_data_qualification.down.sql"
run_psql "migration 005 down (with data)" "/tmp/005_portfolio_reporting.down.sql"
run_psql "migration 005 re-apply" "/tmp/005_portfolio_reporting.up.sql"
run_psql "migration 005 down (final)" "/tmp/005_portfolio_reporting.down.sql"
run_psql "migration 004 down" "/tmp/004_research_engine.down.sql"
run_psql "migration 004 re-apply" "/tmp/004_research_engine.up.sql"
run_psql "migration 004 down (final)" "/tmp/004_research_engine.down.sql"
run_psql "migration 003 down" "/tmp/003_ingestion_runtime.down.sql"
run_psql "migration 003 re-apply" "/tmp/003_ingestion_runtime.up.sql"
run_psql "migration 003 down (final)" "/tmp/003_ingestion_runtime.down.sql"
run_psql "migration 002 down" "/tmp/002_rpi_reporting.down.sql"
run_psql "migration 001 down" "/tmp/001_initial.down.sql"

schema_count="$(
  docker exec "${CONTAINER_NAME}" psql \
    --username vie_test --dbname vie_test --tuples-only --no-align \
    --command "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = 'vie';"
)"

if [[ "${schema_count}" != "0" ]]; then
  echo "Down migrations did not remove the VIE schema." >&2
  exit 1
fi

echo "PostgreSQL migration smoke test passed: migration sequence 001–044, up/down/reapply, rights, append-only and rollback safety fixtures completed successfully."
