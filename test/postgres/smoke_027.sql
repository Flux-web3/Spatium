-- Migration 027: make the liquidity qualification rollout boundary explicit.
\set ON_ERROR_STOP on

DO $$
DECLARE
  v_fn TEXT;
  v_count INTEGER;
BEGIN
  IF (SELECT count(*) FROM vie.scan_liquidity_policies WHERE enabled) <> 2 THEN
    RAISE EXCEPTION 'expected both enabled liquidity policies';
  END IF;
  IF EXISTS (SELECT 1 FROM vie.scan_liquidity_policies WHERE qualified_from IS NULL OR qualified_from>now()+interval '1 second') THEN
    RAISE EXCEPTION 'qualified_from must be a valid non-future timestamp';
  END IF;
  SELECT count(*) INTO v_count FROM vie.scan_liquidity_policies WHERE qualified_from<=now();
  IF v_count<>2 THEN RAISE EXCEPTION 'both market policies need an activation boundary'; END IF;

  v_fn:=pg_get_functiondef('vie.scan_orderbook_tick(timestamp with time zone)'::regprocedure);
  IF (length(v_fn)-length(replace(v_fn,'qualified_from','')))/length('qualified_from') < 2 THEN
    RAISE EXCEPTION 'both new-candidate and delayed-fallback paths must enforce qualified_from';
  END IF;
  IF position('spatium-liquidity-qualification' IN v_fn)>0 THEN
    RAISE EXCEPTION 'cron schedule must not be part of the worker function body';
  END IF;
END
$$;
