DO $$
DECLARE
  definition TEXT;
  predicate TEXT;
BEGIN
  IF to_regclass('vie_app.bot_messages_volume_surge_thread_idx') IS NULL THEN
    RAISE EXCEPTION 'migration 025 did not create the volume-surge thread index';
  END IF;

  SELECT pg_get_indexdef(indexrelid), pg_get_expr(indpred, indrelid)
    INTO definition, predicate
    FROM pg_index
   WHERE indexrelid = 'vie_app.bot_messages_volume_surge_thread_idx'::regclass;

  IF definition NOT LIKE '%(user_id, created_at DESC, message_id DESC)%' THEN
    RAISE EXCEPTION 'volume-surge thread index has unexpected key columns: %', definition;
  END IF;
  IF predicate IS NULL OR position('market.volume_surge' IN predicate) = 0
     OR position('pending' IN predicate) = 0
     OR position('sending' IN predicate) = 0
     OR position('sent' IN predicate) = 0 THEN
    RAISE EXCEPTION 'volume-surge thread index has an unsafe predicate: %', predicate;
  END IF;
END;
$$;
