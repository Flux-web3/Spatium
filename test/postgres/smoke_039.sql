DO $$
DECLARE definition TEXT;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition FROM pg_constraint
   WHERE conrelid='vie.provider_entitlements'::regclass AND conname='provider_entitlements_dataset_values';
  IF definition IS NULL OR definition NOT LIKE '%instrument_metadata%' THEN
    RAISE EXCEPTION 'instrument_metadata dataset is not allowed by the provider rights register';
  END IF;
END $$;
