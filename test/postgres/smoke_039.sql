DO $test$
DECLARE v_version_default TEXT; v_payload_default TEXT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='vie' AND table_name='strategy_evaluations' AND column_name='evaluation_payload_version' AND data_type='text' AND is_nullable='NO') THEN RAISE EXCEPTION 'strategy evaluation payload version column is missing or nullable'; END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='vie' AND table_name='strategy_evaluations' AND column_name='evaluation_payload' AND data_type='jsonb' AND is_nullable='NO') THEN RAISE EXCEPTION 'strategy evaluation JSON payload column is missing or nullable'; END IF;
  SELECT column_default INTO v_version_default FROM information_schema.columns WHERE table_schema='vie' AND table_name='strategy_evaluations' AND column_name='evaluation_payload_version';
  SELECT column_default INTO v_payload_default FROM information_schema.columns WHERE table_schema='vie' AND table_name='strategy_evaluations' AND column_name='evaluation_payload';
  IF position('legacy-columns-v1' IN coalesce(v_version_default,''))=0 THEN RAISE EXCEPTION 'legacy payload marker default missing'; END IF;
  IF position('{}' IN coalesce(v_payload_default,''))=0 THEN RAISE EXCEPTION 'empty JSON object default missing'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='vie.strategy_evaluations'::regclass AND conname='strategy_evaluations_payload_version_check') THEN RAISE EXCEPTION 'payload version validation constraint missing'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='vie.strategy_evaluations'::regclass AND conname='strategy_evaluations_payload_object_check') THEN RAISE EXCEPTION 'payload object validation constraint missing'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='vie.strategy_evaluations'::regclass AND tgname='strategy_evaluations_append_only' AND NOT tgisinternal AND tgenabled <> 'D') THEN RAISE EXCEPTION 'evaluation append-only trigger must remain enabled'; END IF;
END;
$test$;
