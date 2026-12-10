-- Migration 031: live 5m baseline series, provenance, policy and mirror.
\set ON_ERROR_STOP on
DO $test$
DECLARE v_series INTEGER; v_bars BIGINT; v_policy TEXT; v_bad_series INTEGER;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='vie' AND table_name='scan_markets' AND column_name='series_5m_id') THEN
   RAISE EXCEPTION 'scan_markets.series_5m_id is missing';
 END IF;
 SELECT count(*) INTO v_series FROM vie.scan_markets sm
   JOIN vie.candle_series cs ON cs.series_id=sm.series_5m_id
  WHERE sm.active AND cs.timeframe='5m' AND cs.collection_enabled AND cs.entitlement_id IS NOT NULL;
 IF v_series=0 THEN RAISE EXCEPTION 'no active rights-enabled 5m baseline series were linked'; END IF;
 SELECT count(*) INTO v_bad_series FROM vie.scan_markets sm
   JOIN vie.candle_series cs ON cs.series_id=sm.series_5m_id
  WHERE sm.active AND (cs.source_endpoint NOT IN (
    'https://api.binance.com/api/v3/klines','https://fapi.binance.com/fapi/v1/klines','https://api.bybit.com/v5/market/kline'
  ) OR cs.purpose<>'private_forward_research');
 IF v_bad_series>0 THEN RAISE EXCEPTION '5m baseline series provenance or purpose is invalid'; END IF;
 SELECT count(*) INTO v_bars FROM vie.market_candles mc JOIN vie.scan_markets sm ON sm.series_5m_id=mc.series_id;
 IF v_bars=0 THEN RAISE EXCEPTION '5m baseline candles were not backfilled'; END IF;
 SELECT status INTO v_policy FROM vie.baseline_policies
  WHERE policy_version='vie-baseline-v2-proposed-1'
    AND policy_hash='f7aaa033e8c30780c60f1d6062e34fd3ff7e25f0eb279ec76aa277b59c4cf547';
 IF v_policy IS DISTINCT FROM 'provisional' THEN RAISE EXCEPTION 'V2 policy hash/status is not registered as provisional'; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='scan_bars_mirror_baseline' AND NOT tgisinternal) THEN
   RAISE EXCEPTION 'live scan-bar mirror trigger is missing';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='scan_markets_ensure_baseline_series' AND NOT tgisinternal) THEN
   RAISE EXCEPTION 'new-market baseline provisioning trigger is missing';
 END IF;
END $test$;
