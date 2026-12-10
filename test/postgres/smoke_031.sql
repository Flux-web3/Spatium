-- Migration 031: live 5m baseline series, provenance, policy and mirror.
\set ON_ERROR_STOP on
DO $test$
DECLARE v_series INTEGER; v_bars BIGINT; v_policy TEXT;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='vie' AND table_name='scan_markets' AND column_name='series_5m_id') THEN
   RAISE EXCEPTION 'scan_markets.series_5m_id is missing';
 END IF;
 SELECT count(*) INTO v_series FROM vie.scan_markets WHERE active AND series_5m_id IS NOT NULL;
 IF v_series=0 THEN RAISE EXCEPTION 'no active 5m baseline series were linked'; END IF;
 SELECT count(*) INTO v_bars FROM vie.market_candles mc JOIN vie.scan_markets sm ON sm.series_5m_id=mc.series_id;
 IF v_bars=0 THEN RAISE EXCEPTION '5m baseline candles were not backfilled'; END IF;
 SELECT status INTO v_policy FROM vie.baseline_policies WHERE policy_version='vie-baseline-v2-proposed-1';
 IF v_policy IS DISTINCT FROM 'provisional' THEN RAISE EXCEPTION 'V2 policy must be registered as provisional'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='scan_bars_mirror_baseline' AND NOT tgisinternal) THEN
   RAISE EXCEPTION 'live scan-bar mirror trigger is missing';
 END IF;
END $test$;
