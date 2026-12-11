DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='vie' AND table_name='funding_rates' AND column_name='mark_price'
  ) THEN RAISE EXCEPTION 'funding_rates.mark_price was not rolled back'; END IF;
END $$;
