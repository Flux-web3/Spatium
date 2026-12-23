-- Migration 052 rollback smoke: objects gone, 014/015 behaviour restored.
\set ON_ERROR_STOP on
DO $test$
BEGIN
  IF to_regclass('vie_app.alert_lifecycle') IS NOT NULL OR to_regclass('vie_app.alert_market_stats') IS NOT NULL OR to_regclass('vie_app.alert_user_stats') IS NOT NULL
     OR to_regclass('vie_app.v_alert_market_counts') IS NOT NULL THEN RAISE EXCEPTION '052 relations remain'; END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'vie_app' AND column_name = 'expires_at' AND table_name IN ('market_alerts', 'bot_messages')) THEN RAISE EXCEPTION '052 columns remain'; END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'vie_app'::regnamespace AND (proname LIKE 'alert\_%' OR proname LIKE '%\_alerts' AND proname LIKE '%expire%' OR proname LIKE 'count_deleted%' OR proname IN ('is_alert_message', 'market_alert_max_age'))) THEN
    RAISE EXCEPTION '052 functions remain'; END IF;
  IF pg_get_functiondef('vie_app.retention_prune()'::regprocedure) LIKE '%alert_purge%' OR pg_get_functiondef('vie_app.due_work()'::regprocedure) LIKE '%expires_at%' THEN RAISE EXCEPTION 'functions not restored'; END IF;
  IF to_regclass('vie.surge_event_stats') IS NOT NULL OR to_regclass('vie_app.v_surge_event_counts') IS NOT NULL OR to_regprocedure('vie.surge_event_purge(timestamptz, integer)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'vie' AND column_name = 'last_surge_window_end')
     OR pg_get_functiondef('vie.scan_detect(integer, timestamptz)'::regprocedure) LIKE '%last_surge_window_end%' THEN RAISE EXCEPTION '052 scanner objects remain'; END IF;
  IF (SELECT string_agg(tgname || ':' || tgfoid::regproc, ',' ORDER BY tgname) FROM pg_trigger WHERE tgrelid IN ('vie.volume_surge_events'::regclass, 'vie.liquidity_assessments'::regclass, 'vie.fi_surge_investigations'::regclass, 'vie.fi_surge_investigation_events'::regclass) AND NOT tgisinternal)
     <> 'fi_surge_investigation_events_append_only:vie.reject_mutation,fi_surge_investigation_events_guard:vie.fi_surge_investigation_event_guard,fi_surge_investigations_append_only:vie.reject_mutation,fi_surge_investigations_guard:vie.fi_surge_investigation_guard,volume_surge_events_append_only:vie.reject_mutation' THEN RAISE EXCEPTION 'surge events are not append-only as before 052'; END IF;
  PERFORM vie_app.retention_prune(); PERFORM * FROM vie_app.due_work();
  IF EXISTS (SELECT 1 FROM vie.schema_migrations WHERE version = '052_alert_lifecycle_retention') OR EXISTS (SELECT 1 FROM vie.schema_migration_compatibility WHERE version LIKE '052%') THEN RAISE EXCEPTION '052 version still recorded'; END IF;
  IF (SELECT tgenabled FROM pg_trigger WHERE tgname = 'schema_migration_compatibility_append_only') <> 'O' THEN RAISE EXCEPTION 'append-only trigger left disabled'; END IF;
END
$test$;
