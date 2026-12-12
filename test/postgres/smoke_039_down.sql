DO $test$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='vie' AND table_name='strategy_evaluations' AND column_name IN ('evaluation_payload_version','evaluation_payload')) THEN RAISE EXCEPTION 'migration 039 rollback left generic payload columns behind'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='vie.strategy_evaluations'::regclass AND tgname='strategy_evaluations_append_only' AND NOT tgisinternal AND tgenabled <> 'D') THEN RAISE EXCEPTION 'rollback unexpectedly removed the evaluation append-only trigger'; END IF;
END;
$test$;
