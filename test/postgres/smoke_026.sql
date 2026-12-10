-- Migration 026: liquidity qualification, owner-risk scope and exact execution-cost math.
\set ON_ERROR_STOP on

DO $$
DECLARE
  v JSONB;
  v_fn TEXT;
  v_count INTEGER;
BEGIN
  IF (SELECT count(*) FROM vie.scan_liquidity_policies WHERE enabled) <> 2 THEN
    RAISE EXCEPTION 'expected Spot and linear-perpetual liquidity policies';
  END IF;
  IF (SELECT count(*) FROM vie.provider_entitlements WHERE dataset='orderbook' AND rights_status IN ('pending_terms_review','pending_written_clarification')) <> 8 THEN
    RAISE EXCEPTION 'expected eight pending order-book entitlements (two purposes × two products × two venues)';
  END IF;
  SELECT count(*) INTO v_count FROM vie.provider_entitlements e
   WHERE e.dataset='orderbook' AND NOT vie.owner_risk_acceptance_active(e.entitlement_id,now());
  IF v_count <> 0 THEN RAISE EXCEPTION 'all eight order-book entitlements must have explicit owner-risk acceptance'; END IF;
  IF EXISTS (SELECT 1 FROM vie.provider_entitlements WHERE dataset='orderbook' AND rights_status='approved') THEN
    RAISE EXCEPTION 'owner risk acceptance must not be represented as provider approval';
  END IF;

  v := vie.liquidity_walk_book('[["100.02","10"]]'::jsonb,'buy',500,100,1);
  IF v->>'status' <> 'filled' THEN RAISE EXCEPTION 'expected complete $500 buy fill: %',v; END IF;
  IF abs((v->>'averageFillPrice')::numeric - 100.02) > 0.00000001 THEN
    RAISE EXCEPTION 'wrong average buy fill price: %',v;
  END IF;
  IF abs((v->>'slippagePctVsMid')::numeric - 0.02) > 0.000001 THEN
    RAISE EXCEPTION 'wrong buy slippage vs mid: %',v;
  END IF;

  v := vie.liquidity_walk_book('[["99.98","10"]]'::jsonb,'sell',500,100,1);
  IF v->>'status' <> 'filled' OR abs((v->>'slippagePctVsMid')::numeric - 0.02) > 0.000001 THEN
    RAISE EXCEPTION 'wrong sell fill/slippage: %',v;
  END IF;

  v := vie.liquidity_walk_book('[["100.02","10"]]'::jsonb,'buy',1500,100,1);
  IF v->>'status' <> 'insufficient_depth' OR (v->>'filledNotionalUsdt')::numeric <= 0 THEN
    RAISE EXCEPTION 'insufficient depth must be explicit and retain the partial fill: %',v;
  END IF;

  v_fn := pg_get_functiondef('vie.scan_detect(integer,timestamp with time zone)'::regprocedure);
  IF position('below_liquidity_floor' IN v_fn) > 0 OR position('baseline_below_floor' IN v_fn) > 0 THEN
    RAISE EXCEPTION 'scanner still suppresses raw anomalies before liquidity qualification';
  END IF;
  IF position('SPARSE_HISTORY' IN v_fn) = 0 OR position('LOW_BASELINE_ANOMALY' IN v_fn) = 0
     OR position('LOW_24H_TURNOVER' IN v_fn) = 0 THEN
    RAISE EXCEPTION 'scanner must preserve the three anomaly flags';
  END IF;

  IF (SELECT max_requests_per_tick FROM vie.scan_venues WHERE venue='bybit' AND product_type='spot') <> 10
     OR (SELECT max_requests_per_tick FROM vie.scan_venues WHERE venue='bybit' AND product_type='linear_perpetual') <> 10 THEN
    RAISE EXCEPTION 'Bybit scanner budgets were not reduced to 10 per 30-second tick';
  END IF;
END
$$;
