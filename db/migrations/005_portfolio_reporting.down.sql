-- Reverse migration 005. WARNING: lossy — drops benchmark policies, every
-- portfolio run, position, event, ledger entry and valuation, all report
-- snapshots and jobs, viewer grants, publication audit records and the
-- published read models. Disposable databases only, or with an approved
-- backup and rollback plan. Per-signal simulation rows written by
-- vie-shadow-sim-v2 keep their values; only the v2 columns are dropped.

DROP VIEW vie_pub.v_status;
DROP VIEW vie_pub.v_methodology;
DROP VIEW vie_pub.v_snapshots;
DROP VIEW vie_pub.v_signals;
DROP TABLE vie_pub.current_publication;
DROP TABLE vie_pub.published_methodology;
DROP TABLE vie_pub.published_snapshots;
DROP TABLE vie_pub.published_signals;
DROP FUNCTION vie_pub.viewer_token_valid(TEXT);
DROP SCHEMA vie_pub;
DROP FUNCTION vie.jsonb_has_exact_keys(JSONB, TEXT[]);
DROP TABLE vie.publication_runs;

DROP TABLE vie.viewer_access_grants;
DROP FUNCTION vie.protect_viewer_grant();

DROP TABLE vie.report_jobs;
DROP TABLE vie.report_snapshots;
DROP FUNCTION vie.enforce_report_revision();

DROP FUNCTION vie.portfolio_reconciliation(UUID);
DROP TABLE vie.portfolio_valuations;
DROP TABLE vie.portfolio_ledger;
DROP FUNCTION vie.enforce_portfolio_ledger_balance();
DROP TABLE vie.portfolio_events;
DROP FUNCTION vie.enforce_portfolio_event_order();
DROP TABLE vie.portfolio_positions;
DROP TABLE vie.portfolio_candidates;
DROP TABLE vie.portfolio_runs;
DROP FUNCTION vie.enforce_portfolio_run_policy();
DROP TABLE vie.benchmark_policies;

ALTER TABLE vie.signal_events DROP CONSTRAINT signal_events_stop_gap_reference;
ALTER TABLE vie.signal_simulation_runs
  DROP CONSTRAINT signal_simulation_perp_funding_known,
  DROP CONSTRAINT signal_simulation_net_complete,
  DROP COLUMN net_completeness,
  DROP COLUMN content_hash;

-- The role is cluster-wide; drop it only if nothing else still depends on it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_publication_reader') THEN
    BEGIN
      DROP ROLE vie_publication_reader;
    EXCEPTION WHEN dependent_objects_still_exist OR insufficient_privilege THEN
      RAISE NOTICE 'vie_publication_reader kept (still referenced or no privilege)';
    END;
  END IF;
END;
$$;

DELETE FROM vie.schema_migrations WHERE version = '005_portfolio_reporting';
