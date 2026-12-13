-- Migration 044 rollback. LOSSY: drops forecast research runs and metrics (research evidence only).
DROP TABLE IF EXISTS vie.fi_forecast_research_target_metrics;
DROP TABLE IF EXISTS vie.fi_forecast_research_runs;
DROP FUNCTION IF EXISTS vie.fi_forecast_metric_guard();
DELETE FROM vie.schema_migrations WHERE version = '044_fundamental_forecast_research';
