-- Migration 026: candidate-preserving volume detection + live order-book liquidity qualification.
-- Owner operational-risk acceptance is recorded separately from provider approval.
-- No provider rights_status, licence, terms review or permission fields are fabricated.

ALTER TABLE vie.provider_entitlements
  DROP CONSTRAINT IF EXISTS provider_entitlements_dataset_values;
ALTER TABLE vie.provider_entitlements
  ADD CONSTRAINT provider_entitlements_dataset_values
  CHECK (dataset IN ('klines','trades','risk_limits','funding_history','fee_schedule','ticker_24h','orderbook')) NOT VALID;
ALTER TABLE vie.provider_entitlements VALIDATE CONSTRAINT provider_entitlements_dataset_values;

-- Extend the existing, append-only owner-risk scope to public order-book snapshots and derived metrics.
CREATE OR REPLACE FUNCTION vie.owner_risk_acceptance_active(p_entitlement_id UUID, p_at TIMESTAMPTZ DEFAULT now()) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
SELECT EXISTS (
 SELECT 1 FROM vie.provider_entitlements e
 JOIN LATERAL (
   SELECT a.action, a.territory_code FROM vie.owner_risk_acceptance_events a
    WHERE a.entitlement_id=e.entitlement_id AND a.recorded_at<=p_at
    ORDER BY a.risk_event_id DESC LIMIT 1
 ) latest ON true
 WHERE e.entitlement_id=p_entitlement_id
   AND latest.action='accepted' AND latest.territory_code=e.territory_code
   AND e.territory_code=vie.current_territory()
   AND e.rights_status IN ('pending_terms_review','pending_written_clarification')
   AND e.provider IN ('binance','bybit') AND e.venue=e.provider
   AND e.product_type IN ('spot','linear_perpetual')
   AND e.access_channel='public_rest'
   AND (
     (e.dataset='klines' AND e.purpose IN ('private_forward_research','third_party_display'))
     OR (e.dataset='ticker_24h' AND e.purpose='internal_derivation')
     OR (e.dataset='orderbook' AND e.purpose IN ('private_forward_research','third_party_display'))
   )
   AND (e.effective_at IS NULL OR e.effective_at<=p_at)
   AND (e.expires_at IS NULL OR e.expires_at>p_at)
);
$$;

WITH requested(provider,venue,product_type,dataset,purpose,status,source_id,endpoint) AS (
 VALUES
 ('binance','binance','spot','orderbook','private_forward_research','pending_terms_review','B13-binance-spot-orderbook-rest','https://api.binance.com/api/v3/depth'),
 ('binance','binance','spot','orderbook','third_party_display','pending_terms_review','B13-binance-spot-orderbook-rest','https://api.binance.com/api/v3/depth'),
 ('binance','binance','linear_perpetual','orderbook','private_forward_research','pending_terms_review','B14-binance-usdm-orderbook-rest','https://fapi.binance.com/fapi/v1/depth'),
 ('binance','binance','linear_perpetual','orderbook','third_party_display','pending_terms_review','B14-binance-usdm-orderbook-rest','https://fapi.binance.com/fapi/v1/depth'),
 ('bybit','bybit','spot','orderbook','private_forward_research','pending_written_clarification','Y9-bybit-spot-orderbook-rest','https://api.bybit.com/v5/market/orderbook?category=spot'),
 ('bybit','bybit','spot','orderbook','third_party_display','pending_written_clarification','Y9-bybit-spot-orderbook-rest','https://api.bybit.com/v5/market/orderbook?category=spot'),
 ('bybit','bybit','linear_perpetual','orderbook','private_forward_research','pending_written_clarification','Y10-bybit-linear-orderbook-rest','https://api.bybit.com/v5/market/orderbook?category=linear'),
 ('bybit','bybit','linear_perpetual','orderbook','third_party_display','pending_written_clarification','Y10-bybit-linear-orderbook-rest','https://api.bybit.com/v5/market/orderbook?category=linear')
)
INSERT INTO vie.provider_entitlements (
 provider,venue,product_type,dataset,access_channel,purpose,territory_code,
 terms_version,rights_status,review_notes,data_type,endpoint,register_source_id,
 terms_document,terms_effective_at,terms_retrieved_at,document_hash,relevant_clauses,
 storage_permission,retention_permission,historical_backtesting_permission,
 forward_research_permission,internal_signal_permission,derived_data_permission,
 internal_display_permission,third_party_display_permission,redistribution_permission,
 commercial_use_permission,service_monitoring_permission,reviewer,review_due_at
)
SELECT r.provider,r.venue,r.product_type,r.dataset,'public_rest',r.purpose,'NG',
 NULL,r.status,
 'Provider terms have not been reviewed/clarified. Owner operational-risk acceptance is recorded separately; it is not provider permission or approval.',
 'L2 order-book snapshot for derived liquidity qualification',r.endpoint,r.source_id,
 NULL,NULL,NULL,NULL,'[]'::jsonb,
 'not_assessed','not_assessed','not_assessed','not_assessed','not_assessed','not_assessed',
 'not_assessed','not_assessed','not_assessed','not_assessed','not_assessed',NULL,NULL
FROM requested r
WHERE NOT EXISTS (
 SELECT 1 FROM vie.provider_entitlements e
 WHERE e.provider=r.provider AND e.venue=r.venue AND e.product_type=r.product_type
   AND e.dataset='orderbook' AND e.access_channel='public_rest' AND e.purpose=r.purpose
   AND e.territory_code='NG' AND e.terms_version IS NULL
);

-- Explicitly record the user's 2026-12-10 instruction to run product validation with order-book snapshots
-- and derived liquidity classifications. This remains an owner operational-risk acceptance, not provider approval.
INSERT INTO vie.owner_risk_acceptance_events(entitlement_id,territory_code,action,actor,reason)
SELECT e.entitlement_id,'NG','accepted','product_owner',
 'Owner instruction dated 2026-12-10: enable public Binance and Bybit Spot/linear-perpetual order-book snapshots for SPATIUM live product validation and derived liquidity qualification/public volume-alert classification. This is the owner operational-risk decision only; it is not a provider licence, terms clearance, permission or approval. Provider clarification and retention/redistribution review remain open.'
FROM vie.provider_entitlements e
WHERE e.register_source_id IN ('B13-binance-spot-orderbook-rest','B14-binance-usdm-orderbook-rest','Y9-bybit-spot-orderbook-rest','Y10-bybit-linear-orderbook-rest')
  AND e.territory_code='NG' AND e.rights_status IN ('pending_terms_review','pending_written_clarification')
  AND NOT EXISTS (SELECT 1 FROM vie.owner_risk_acceptance_events a WHERE a.entitlement_id=e.entitlement_id AND a.territory_code='NG');

CREATE OR REPLACE FUNCTION vie.scan_orderbook_entitlement(p_venue TEXT,p_product TEXT,p_purpose TEXT,p_at TIMESTAMPTZ DEFAULT now())
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT e.entitlement_id FROM vie.provider_entitlements e
 WHERE e.venue=p_venue AND e.product_type=p_product AND e.dataset='orderbook'
   AND e.access_channel='public_rest' AND e.purpose=p_purpose
   AND (e.rights_status='approved' OR vie.owner_risk_acceptance_active(e.entitlement_id,p_at))
   AND vie.entitlement_refusal(e.entitlement_id,p_venue,p_product,'orderbook','public_rest',p_purpose,p_at) IS NULL
 ORDER BY e.reviewed_at DESC NULLS LAST,e.updated_at DESC LIMIT 1;
$$;
REVOKE ALL ON FUNCTION vie.scan_orderbook_entitlement(TEXT,TEXT,TEXT,TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vie.scan_orderbook_entitlement(TEXT,TEXT,TEXT,TIMESTAMPTZ) TO vie_engine;

ALTER TABLE vie.volume_surge_events
 ADD COLUMN IF NOT EXISTS anomaly_flags JSONB NOT NULL DEFAULT '[]'::jsonb
 CHECK (jsonb_typeof(anomaly_flags)='array');

CREATE TABLE IF NOT EXISTS vie.scan_liquidity_policies (
 product_type TEXT PRIMARY KEY CHECK (product_type IN ('spot','linear_perpetual')),
 min_turnover_24h_usdt NUMERIC(24,4) NOT NULL CHECK (min_turnover_24h_usdt>=0),
 preferred_turnover_24h_usdt NUMERIC(24,4) NOT NULL CHECK (preferred_turnover_24h_usdt>=min_turnover_24h_usdt),
 min_turnover_30m_usdt NUMERIC(24,4) NOT NULL CHECK (min_turnover_30m_usdt>=0),
 preferred_turnover_30m_usdt NUMERIC(24,4) NOT NULL CHECK (preferred_turnover_30m_usdt>=min_turnover_30m_usdt),
 min_depth_per_side_1pct_usdt NUMERIC(24,4) NOT NULL CHECK (min_depth_per_side_1pct_usdt>=0),
 preferred_depth_per_side_1pct_usdt NUMERIC(24,4) NOT NULL CHECK (preferred_depth_per_side_1pct_usdt>=min_depth_per_side_1pct_usdt),
 max_spread_pct NUMERIC(12,6) NOT NULL CHECK (max_spread_pct>0),
 preferred_spread_pct NUMERIC(12,6) NOT NULL CHECK (preferred_spread_pct>0 AND preferred_spread_pct<=max_spread_pct),
 depth_band_pct NUMERIC(8,4) NOT NULL DEFAULT 1 CHECK (depth_band_pct>0 AND depth_band_pct<=5),
 max_book_age_ms INTEGER NOT NULL DEFAULT 5000 CHECK (max_book_age_ms BETWEEN 250 AND 60000),
 reference_trade_sizes_usdt JSONB NOT NULL DEFAULT '[500,1000,5000,10000]'::jsonb CHECK (jsonb_typeof(reference_trade_sizes_usdt)='array'),
 policy_version TEXT NOT NULL DEFAULT 'spatium-liquidity-v1-provisional',
 enabled BOOLEAN NOT NULL DEFAULT true,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_by TEXT NOT NULL DEFAULT 'migration_026'
);
INSERT INTO vie.scan_liquidity_policies(
 product_type,min_turnover_24h_usdt,preferred_turnover_24h_usdt,min_turnover_30m_usdt,preferred_turnover_30m_usdt,
 min_depth_per_side_1pct_usdt,preferred_depth_per_side_1pct_usdt,max_spread_pct,preferred_spread_pct)
VALUES
 ('spot',5000000,20000000,100000,250000,10000,25000,0.20,0.10),
 ('linear_perpetual',10000000,30000000,150000,500000,10000,25000,0.15,0.08)
ON CONFLICT(product_type) DO NOTHING;
REVOKE ALL ON vie.scan_liquidity_policies FROM PUBLIC;

CREATE TABLE IF NOT EXISTS vie.liquidity_assessments (
 assessment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 event_id UUID NOT NULL UNIQUE REFERENCES vie.volume_surge_events(event_id),
 market_id INTEGER NOT NULL REFERENCES vie.scan_markets(market_id),
 venue TEXT NOT NULL CHECK (venue IN ('binance','bybit')),
 product_type TEXT NOT NULL CHECK (product_type IN ('spot','linear_perpetual')),
 symbol TEXT NOT NULL,
 assessed_at TIMESTAMPTZ NOT NULL,
 book_timestamp_ms BIGINT,
 book_age_ms INTEGER,
 source_update_id TEXT,
 source_sequence TEXT,
 turnover_24h_usdt NUMERIC(24,4),
 turnover_30m_usdt NUMERIC(24,4),
 best_bid NUMERIC(30,12),
 best_ask NUMERIC(30,12),
 mid_price NUMERIC(30,12),
 spread_pct NUMERIC(14,8),
 bid_depth_1pct_usdt NUMERIC(24,4),
 ask_depth_1pct_usdt NUMERIC(24,4),
 liquidity_tier TEXT CHECK (liquidity_tier IN ('A','B','C')),
 tradeability_status TEXT NOT NULL CHECK (tradeability_status IN ('qualified','restricted','unverified')),
 assessment_status TEXT NOT NULL CHECK (assessment_status IN ('assessed','unverified')),
 flags JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(flags)='array'),
 baseline_quality_flags JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(baseline_quality_flags)='array'),
 slippage_metrics JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(slippage_metrics)='object'),
 policy_version TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS liquidity_assessments_market_time_idx ON vie.liquidity_assessments(market_id,assessed_at DESC);
CREATE INDEX IF NOT EXISTS liquidity_assessments_tier_time_idx ON vie.liquidity_assessments(liquidity_tier,assessed_at DESC);

CREATE TABLE IF NOT EXISTS vie.liquidity_orderbook_requests (
 request_id BIGINT PRIMARY KEY,
 event_id UUID NOT NULL UNIQUE REFERENCES vie.volume_surge_events(event_id),
 market_id INTEGER NOT NULL REFERENCES vie.scan_markets(market_id),
 venue TEXT NOT NULL CHECK (venue IN ('binance','bybit')),
 product_type TEXT NOT NULL CHECK (product_type IN ('spot','linear_perpetual')),
 symbol TEXT NOT NULL,
 url TEXT NOT NULL,
 requested_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS liquidity_orderbook_requests_time_idx ON vie.liquidity_orderbook_requests(requested_at);
REVOKE ALL ON vie.liquidity_assessments FROM PUBLIC;
REVOKE ALL ON vie.liquidity_orderbook_requests FROM PUBLIC;


-- Bybit had returned retCode 10006 on the existing scanner. Reduce its per-product
-- request batch from 30 to 10 per 30-second tick; the candidate-only book worker adds
-- at most one additional request per venue per tick. This leaves headroom for retries.
DO $rate_budget$
DECLARE r RECORD;
BEGIN
 FOR r IN SELECT venue,product_type,max_requests_per_tick AS old_budget
            FROM vie.scan_venues WHERE venue='bybit' AND max_requests_per_tick>10
 LOOP
   UPDATE vie.scan_venues SET max_requests_per_tick=10,updated_at=now(),updated_by='migration_026_liquidity_qualification'
    WHERE venue=r.venue AND product_type=r.product_type;
   PERFORM vie.scan_log_event(r.venue,r.product_type,'warn','bybit_request_budget_reduced',
     jsonb_build_object('previousPerTick',r.old_budget,'newPerTick',10,'reason','prior retCode 10006 rate-limit responses'));
 END LOOP;
END
$rate_budget$;

CREATE OR REPLACE FUNCTION vie.liquidity_walk_book(
 p_levels JSONB,p_side TEXT,p_target NUMERIC,p_mid NUMERIC,p_band_pct NUMERIC
) RETURNS JSONB LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 level JSONB; price NUMERIC; qty NUMERIC; capacity NUMERIC; allocation NUMERIC;
 remaining NUMERIC:=p_target; filled NUMERIC:=0; base_qty NUMERIC:=0;
 boundary NUMERIC; avg_price NUMERIC; slip NUMERIC;
BEGIN
 IF p_side NOT IN ('buy','sell') OR p_target<=0 OR p_mid<=0 OR jsonb_typeof(p_levels)<>'array' THEN
   RAISE EXCEPTION 'invalid order-book walk input';
 END IF;
 boundary:=CASE WHEN p_side='buy' THEN p_mid*(1+p_band_pct/100) ELSE p_mid*(1-p_band_pct/100) END;
 FOR level IN SELECT value FROM jsonb_array_elements(p_levels) LOOP
   price:=(level->>0)::numeric; qty:=(level->>1)::numeric;
   IF price<=0 OR qty<=0 THEN CONTINUE; END IF;
   IF (p_side='buy' AND price>boundary) OR (p_side='sell' AND price<boundary) THEN EXIT; END IF;
   capacity:=price*qty;
   allocation:=LEAST(capacity,remaining);
   filled:=filled+allocation;
   base_qty:=base_qty+(allocation/price);
   remaining:=remaining-allocation;
   EXIT WHEN remaining<=0;
 END LOOP;
 IF remaining>0 OR base_qty<=0 THEN
   RETURN jsonb_build_object('notionalUsdt',p_target,'filledNotionalUsdt',filled,'status','insufficient_depth',
                             'averageFillPrice',NULL,'slippagePctVsMid',NULL);
 END IF;
 avg_price:=filled/base_qty;
 slip:=CASE WHEN p_side='buy' THEN (avg_price-p_mid)/p_mid*100 ELSE (p_mid-avg_price)/p_mid*100 END;
 RETURN jsonb_build_object('notionalUsdt',p_target,'filledNotionalUsdt',filled,'status','filled',
                           'averageFillPrice',avg_price,'slippagePctVsMid',slip);
END;
$$;
REVOKE ALL ON FUNCTION vie.liquidity_walk_book(JSONB,TEXT,NUMERIC,NUMERIC,NUMERIC) FROM PUBLIC;

CREATE OR REPLACE FUNCTION vie.liquidity_assess_and_publish(
 p_event_id UUID,p_payload JSONB,p_received_at TIMESTAMPTZ,p_unverified_reason TEXT DEFAULT NULL
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 e vie.volume_surge_events; m vie.scan_markets; policy vie.scan_liquidity_policies;
 bids JSONB; asks JSONB; book_ms BIGINT; book_age INTEGER; update_id TEXT; seq TEXT;
 bid NUMERIC; ask NUMERIC; mid NUMERIC; spread NUMERIC; bid_depth NUMERIC; ask_depth NUMERIC;
 turnover_30m NUMERIC; latest_close TIMESTAMPTZ; flags JSONB:='[]'::jsonb; baseline_flags JSONB;
 tier TEXT; status TEXT:='assessed'; tradeability TEXT; slippage JSONB:='{}'::jsonb;
 sizes JSONB; size NUMERIC; aud TEXT; v_assessment_id UUID; bid_limit NUMERIC; ask_limit NUMERIC;
BEGIN
 SELECT * INTO e FROM vie.volume_surge_events WHERE event_id=p_event_id;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO m FROM vie.scan_markets WHERE market_id=e.market_id;
 SELECT * INTO policy FROM vie.scan_liquidity_policies WHERE product_type=e.product_type AND enabled;
 baseline_flags:=COALESCE(e.anomaly_flags,'[]'::jsonb);
 IF policy IS NULL THEN p_unverified_reason:=COALESCE(p_unverified_reason,'LIQUIDITY_POLICY_DISABLED'); END IF;
 IF p_unverified_reason IS NOT NULL OR p_payload IS NULL THEN
   status:='unverified'; tradeability:='unverified'; tier:=NULL;
   flags:=jsonb_build_array(COALESCE(p_unverified_reason,'ORDERBOOK_UNAVAILABLE'));
 ELSE
   IF e.venue='bybit' THEN
     bids:=p_payload#>'{result,b}'; asks:=p_payload#>'{result,a}';
     book_ms:=COALESCE(NULLIF(p_payload#>>'{result,ts}','')::bigint,(extract(epoch FROM p_received_at)*1000)::bigint);
     update_id:=p_payload#>>'{result,u}'; seq:=p_payload#>>'{result,seq}';
   ELSE
     bids:=p_payload->'bids'; asks:=p_payload->'asks';
     book_ms:=(extract(epoch FROM p_received_at)*1000)::bigint;
     update_id:=p_payload->>'lastUpdateId'; seq:=NULL;
   END IF;
   book_age:=((extract(epoch FROM p_received_at)*1000)::bigint-book_ms)::integer;
   IF book_age<0 THEN
     status:='unverified'; tradeability:='unverified'; tier:=NULL; flags:=jsonb_build_array('FUTURE_BOOK_TIMESTAMP');
   ELSIF jsonb_typeof(bids) IS DISTINCT FROM 'array' OR COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(bids)='array' THEN bids ELSE '[]'::jsonb END),0)=0
      OR jsonb_typeof(asks) IS DISTINCT FROM 'array' OR COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(asks)='array' THEN asks ELSE '[]'::jsonb END),0)=0 THEN
     status:='unverified'; tradeability:='unverified'; tier:=NULL; flags:=jsonb_build_array('INVALID_OR_INCOMPLETE_BOOK');
   ELSIF book_age>policy.max_book_age_ms THEN
     status:='unverified'; tradeability:='unverified'; tier:=NULL; flags:=jsonb_build_array('STALE_BOOK');
   ELSE
     bid:=(bids->0->>0)::numeric; ask:=(asks->0->>0)::numeric;
     IF bid<=0 OR ask<=bid THEN
       status:='unverified'; tradeability:='unverified'; tier:=NULL; flags:=jsonb_build_array('CROSSED_OR_LOCKED_BOOK');
     ELSE
       mid:=(bid+ask)/2;
       spread:=(ask-bid)/mid*100;
       bid_limit:=mid*(1-policy.depth_band_pct/100);
       ask_limit:=mid*(1+policy.depth_band_pct/100);
       SELECT COALESCE(sum((x->>0)::numeric*(x->>1)::numeric),0) INTO bid_depth
         FROM jsonb_array_elements(bids) x WHERE (x->>0)::numeric>=bid_limit;
       SELECT COALESCE(sum((x->>0)::numeric*(x->>1)::numeric),0) INTO ask_depth
         FROM jsonb_array_elements(asks) x WHERE (x->>0)::numeric<=ask_limit;
       SELECT max(open_time)+interval '5 minutes' INTO latest_close FROM vie.scan_bars
        WHERE market_id=e.market_id AND open_time+interval '5 minutes'<=p_received_at;
       SELECT COALESCE(sum(quote_volume),0) INTO turnover_30m FROM vie.scan_bars
        WHERE market_id=e.market_id AND latest_close IS NOT NULL
          AND open_time>=latest_close-interval '30 minutes' AND open_time+interval '5 minutes'<=latest_close;
       IF COALESCE(e.quote_volume_24h,0)<policy.min_turnover_24h_usdt THEN flags:=flags||jsonb_build_array('LOW_24H_TURNOVER'); END IF;
       IF e.window_minutes=30 AND COALESCE(turnover_30m,0)<policy.min_turnover_30m_usdt THEN flags:=flags||jsonb_build_array('LOW_30M_TURNOVER'); END IF;
       IF bid_depth<policy.min_depth_per_side_1pct_usdt THEN flags:=flags||jsonb_build_array('THIN_BID_DEPTH'); END IF;
       IF ask_depth<policy.min_depth_per_side_1pct_usdt THEN flags:=flags||jsonb_build_array('THIN_ASK_DEPTH'); END IF;
       IF spread>policy.max_spread_pct THEN flags:=flags||jsonb_build_array('WIDE_SPREAD'); END IF;
       -- Do not mistake a truncated depth response for the full +/-1% price band.
       IF (SELECT min((x->>0)::numeric) FROM jsonb_array_elements(bids) x)>bid_limit THEN
         flags:=flags||jsonb_build_array('INCOMPLETE_BID_DEPTH_BAND');
       END IF;
       IF (SELECT max((x->>0)::numeric) FROM jsonb_array_elements(asks) x)<ask_limit THEN
         flags:=flags||jsonb_build_array('INCOMPLETE_ASK_DEPTH_BAND');
       END IF;
       IF flags @> '["INCOMPLETE_BID_DEPTH_BAND"]'::jsonb OR flags @> '["INCOMPLETE_ASK_DEPTH_BAND"]'::jsonb THEN
         status:='unverified'; tradeability:='unverified'; tier:=NULL;
       ELSIF jsonb_array_length(flags)=0 THEN
         IF e.quote_volume_24h>=policy.preferred_turnover_24h_usdt
           AND (e.window_minutes<>30 OR turnover_30m>=policy.preferred_turnover_30m_usdt)
           AND bid_depth>=policy.preferred_depth_per_side_1pct_usdt
           AND ask_depth>=policy.preferred_depth_per_side_1pct_usdt
           AND spread<=policy.preferred_spread_pct THEN tier:='A';
         ELSE tier:='B'; END IF;
       ELSE tier:='C'; END IF;
       IF status<>'unverified' THEN
         tradeability:=CASE WHEN tier='C' OR jsonb_array_length(baseline_flags)>0 THEN 'restricted' ELSE 'qualified' END;
       END IF;
       sizes:=policy.reference_trade_sizes_usdt;
       FOR size IN SELECT value::text::numeric FROM jsonb_array_elements(sizes) LOOP
         slippage:=jsonb_set(slippage,ARRAY['buy_'||size::text],vie.liquidity_walk_book(asks,'buy',size,mid,policy.depth_band_pct),true);
         slippage:=jsonb_set(slippage,ARRAY['sell_'||size::text],vie.liquidity_walk_book(bids,'sell',size,mid,policy.depth_band_pct),true);
       END LOOP;
     END IF;
   END IF;
 END IF;
 INSERT INTO vie.liquidity_assessments(
  event_id,market_id,venue,product_type,symbol,assessed_at,book_timestamp_ms,book_age_ms,
  source_update_id,source_sequence,turnover_24h_usdt,turnover_30m_usdt,best_bid,best_ask,mid_price,
  spread_pct,bid_depth_1pct_usdt,ask_depth_1pct_usdt,liquidity_tier,tradeability_status,
  assessment_status,flags,baseline_quality_flags,slippage_metrics,policy_version
 )
 VALUES (
  e.event_id,e.market_id,e.venue,e.product_type,e.symbol,p_received_at,book_ms,book_age,
  update_id,seq,e.quote_volume_24h,turnover_30m,bid,ask,mid,spread,bid_depth,ask_depth,tier,tradeability,
  status,flags,baseline_flags,slippage,COALESCE(policy.policy_version,'spatium-liquidity-v1-provisional')
 ) ON CONFLICT(event_id) DO NOTHING
 RETURNING assessment_id INTO v_assessment_id;
 IF v_assessment_id IS NULL THEN RETURN NULL; END IF;
 aud:=CASE
  WHEN vie.scan_entitlement(e.venue,e.product_type,'third_party_display',p_received_at) IS NOT NULL
   AND vie.scan_orderbook_entitlement(e.venue,e.product_type,'third_party_display',p_received_at) IS NOT NULL THEN 'public'
  WHEN vie.scan_entitlement(e.venue,e.product_type,'private_forward_research',p_received_at) IS NOT NULL
   AND vie.scan_orderbook_entitlement(e.venue,e.product_type,'private_forward_research',p_received_at) IS NOT NULL THEN 'owner'
  END;
 IF aud IS NOT NULL THEN
   INSERT INTO vie_app.market_alerts(kind,source_ref,venue,product_type,symbol,audience,severity,payload)
   VALUES('volume_surge','surge:'||e.event_id,e.venue,e.product_type,e.symbol,aud,e.severity,
    jsonb_build_object(
     'eventId',e.event_id,'ruleId',e.rule_id,'windowStart',e.window_start,'windowEnd',e.window_end,
     'windowMinutes',e.window_minutes,'baselineMode',e.baseline_mode,'baselineLookbackMinutes',e.baseline_lookback_minutes,
     'baselineLookbackDays',e.baseline_lookback_days,'baselineSamples',e.baseline_samples,
     'turnover',e.window_turnover,'baseline',e.baseline_turnover,'multiple',e.multiple,
     'priceOpen',e.price_open,'priceClose',e.price_close,'priceChangePct',e.price_change_pct,
     'baselineDays',e.baseline_days,'detectedAt',e.detected_at,'anomalyFlags',baseline_flags,
     'liquidity',jsonb_build_object('status',status,'tier',tier,'tradeabilityStatus',tradeability,
       'spreadPct',spread,'midPrice',mid,'turnover24hUsdt',e.quote_volume_24h,'turnover30mUsdt',turnover_30m,
       'bidDepth1PctUsdt',bid_depth,'askDepth1PctUsdt',ask_depth,'bookAgeMs',book_age,
       'flags',flags,'baselineQualityFlags',baseline_flags,'slippage',slippage,'policyVersion',COALESCE(policy.policy_version,'spatium-liquidity-v1-provisional'))
    )
   ) ON CONFLICT(source_ref) DO NOTHING;
   PERFORM vie_app.request_wake('market',30);
 END IF;
 RETURN v_assessment_id;
END;
$$;
REVOKE ALL ON FUNCTION vie.liquidity_assess_and_publish(UUID,JSONB,TIMESTAMPTZ,TEXT) FROM PUBLIC;

CREATE OR REPLACE FUNCTION vie.scan_orderbook_url(p_venue TEXT,p_product TEXT,p_symbol TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE
  WHEN p_venue='binance' AND p_product='spot' THEN 'https://api.binance.com/api/v3/depth?symbol='||p_symbol||'&limit=1000'
  WHEN p_venue='binance' AND p_product='linear_perpetual' THEN 'https://fapi.binance.com/fapi/v1/depth?symbol='||p_symbol||'&limit=1000'
  WHEN p_venue='bybit' AND p_product='spot' THEN 'https://api.bybit.com/v5/market/orderbook?category=spot&symbol='||p_symbol||'&limit=200'
  WHEN p_venue='bybit' AND p_product='linear_perpetual' THEN 'https://api.bybit.com/v5/market/orderbook?category=linear&symbol='||p_symbol||'&limit=200'
 END;
$$;

CREATE OR REPLACE FUNCTION vie.scan_orderbook_tick(p_now TIMESTAMPTZ DEFAULT now()) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
 q RECORD; v RECORD; v_id BIGINT; v_body TEXT; v_status INTEGER; v_headers JSONB; v_found BOOLEAN;
 v_error TEXT; v_timeout BOOLEAN; v_payload JSONB; v_done INTEGER:=0; v_sent INTEGER:=0; v_failed INTEGER:=0;
BEGIN
 IF to_regclass('net._http_response') IS NULL THEN RETURN jsonb_build_object('sent',0,'processed',0,'reason','pg_net_unavailable'); END IF;
 -- Resolve completed L2 requests first.
 FOR q IN SELECT * FROM vie.liquidity_orderbook_requests ORDER BY requested_at LIMIT 50 LOOP
  v_payload:=NULL; v_error:=NULL; v_status:=NULL; v_headers:=NULL; v_timeout:=false;
  EXECUTE 'SELECT true,status_code,content,headers,COALESCE(timed_out,false),error_msg FROM net._http_response WHERE id=$1'
    INTO v_found,v_status,v_body,v_headers,v_timeout,v_error USING q.request_id;
  IF NOT COALESCE(v_found,false) THEN
    IF q.requested_at<p_now-interval '2 minutes' THEN
      PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,p_now,'ORDERBOOK_RESPONSE_TIMEOUT');
      DELETE FROM vie.liquidity_orderbook_requests WHERE request_id=q.request_id;
      v_failed:=v_failed+1;
    END IF;
    CONTINUE;
  END IF;
  DELETE FROM vie.liquidity_orderbook_requests WHERE request_id=q.request_id;
  BEGIN
   IF v_timeout OR v_status IS NULL OR v_status<>200 THEN
     PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,p_now,'ORDERBOOK_HTTP_'||COALESCE(v_status::text,'NO_STATUS'));
     v_failed:=v_failed+1;
   ELSE
     v_payload:=v_body::jsonb;
     IF q.venue='bybit' AND COALESCE(v_payload->>'retCode','')<>'0' THEN
       PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,p_now,'BYBIT_RET_'||COALESCE(v_payload->>'retCode','UNKNOWN'));
       v_failed:=v_failed+1;
     ELSE
       PERFORM vie.liquidity_assess_and_publish(q.event_id,v_payload,p_now,NULL);
       v_done:=v_done+1;
     END IF;
   END IF;
  EXCEPTION WHEN OTHERS THEN
   PERFORM vie.liquidity_assess_and_publish(q.event_id,NULL,p_now,'ORDERBOOK_PROCESSING_ERROR');
   v_failed:=v_failed+1;
  END;
  BEGIN EXECUTE 'DELETE FROM net._http_response WHERE id=$1' USING q.request_id; EXCEPTION WHEN OTHERS THEN NULL; END;
 END LOOP;
 -- Candidate-only requests: maximum one new snapshot per venue per 30-second tick.
 FOR v IN
  SELECT * FROM (
   SELECT e.event_id,e.market_id,e.venue,e.product_type,e.symbol,
          row_number() OVER(PARTITION BY e.venue ORDER BY e.detected_at,e.event_id) AS venue_rank
     FROM vie.volume_surge_events e
     JOIN vie.scan_markets m ON m.market_id=e.market_id
    WHERE NOT EXISTS(SELECT 1 FROM vie.liquidity_assessments a WHERE a.event_id=e.event_id)
      AND NOT EXISTS(SELECT 1 FROM vie.liquidity_orderbook_requests r WHERE r.event_id=e.event_id)
      AND e.detected_at>=p_now-interval '10 minutes'
      AND m.active=true
  ) candidates WHERE venue_rank<=1
 LOOP
  IF vie.scan_orderbook_entitlement(v.venue,v.product_type,'private_forward_research',p_now) IS NULL THEN
    PERFORM vie.liquidity_assess_and_publish(v.event_id,NULL,p_now,'ORDERBOOK_ENTITLEMENT_NOT_ACCEPTED');
    v_failed:=v_failed+1;
  ELSE
    v_id:=vie.scan_http_get(vie.scan_orderbook_url(v.venue,v.product_type,v.symbol));
    INSERT INTO vie.liquidity_orderbook_requests(request_id,event_id,market_id,venue,product_type,symbol,url,requested_at)
    VALUES(v_id,v.event_id,v.market_id,v.venue,v.product_type,v.symbol,vie.scan_orderbook_url(v.venue,v.product_type,v.symbol),p_now)
    ON CONFLICT(event_id) DO NOTHING;
    v_sent:=v_sent+1;
  END IF;
 END LOOP;
 -- Do not lose events if the live book cannot be fetched; after ten minutes publish them explicitly unverified.
 FOR v IN
  SELECT e.event_id FROM vie.volume_surge_events e
  WHERE e.detected_at<p_now-interval '10 minutes'
    AND NOT EXISTS(SELECT 1 FROM vie.liquidity_assessments a WHERE a.event_id=e.event_id)
    AND NOT EXISTS(SELECT 1 FROM vie.liquidity_orderbook_requests r WHERE r.event_id=e.event_id)
  ORDER BY e.detected_at LIMIT 100
 LOOP
  PERFORM vie.liquidity_assess_and_publish(v.event_id,NULL,p_now,'ORDERBOOK_REQUEST_DEFERRED');
  v_failed:=v_failed+1;
 END LOOP;
 RETURN jsonb_build_object('sent',v_sent,'processed',v_done,'unverified',v_failed);
END;
$$;
REVOKE ALL ON FUNCTION vie.scan_orderbook_tick(TIMESTAMPTZ) FROM PUBLIC;

CREATE OR REPLACE FUNCTION vie.scan_detect(p_market_id integer, p_now timestamp with time zone DEFAULT now())
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  s vie.scan_settings;
  m vie.scan_markets;
  r vie.scan_surge_rules;
  v_latest_5m_end TIMESTAMPTZ;
  v_last_window_end TIMESTAMPTZ;
  v_window_start TIMESTAMPTZ;
  v_window_end TIMESTAMPTZ;
  v_turnover NUMERIC;
  v_baseline NUMERIC;
  v_open NUMERIC;
  v_close NUMERIC;
  v_current_bars INTEGER;
  v_expected_bars INTEGER;
  v_samples INTEGER;
  v_status TEXT;
  v_multiple NUMERIC;
  v_severity TEXT;
  v_event UUID;
  v_last_event UUID;
  v_audience TEXT;
  v_anomaly_flags JSONB;
  v_daily RECORD;
BEGIN
  SELECT * INTO s FROM vie.scan_settings;
  SELECT * INTO m FROM vie.scan_markets WHERE market_id=p_market_id AND active;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT max(open_time)+interval '5 minutes' INTO v_latest_5m_end
    FROM vie.scan_bars WHERE market_id=p_market_id;

  FOR r IN SELECT * FROM vie.scan_surge_rules WHERE enabled ORDER BY window_minutes,rule_id LOOP
    INSERT INTO vie.scan_surge_rule_state(market_id,rule_id) VALUES(p_market_id,r.rule_id) ON CONFLICT DO NOTHING;
    SELECT last_window_end INTO v_last_window_end
      FROM vie.scan_surge_rule_state WHERE market_id=p_market_id AND rule_id=r.rule_id;
    v_event:=NULL; v_baseline:=NULL; v_samples:=0; v_turnover:=NULL; v_open:=NULL; v_close:=NULL; v_status:=NULL;

    IF r.source_timeframe='1d' THEN
      SELECT mc.open_time,mc.close_time,mc.quote_volume,mc.open_price,mc.close_price,mc.fetched_at
        INTO v_daily
        FROM vie.market_candles mc
       WHERE mc.series_id=m.series_1d_id AND mc.close_time<=p_now
       ORDER BY mc.close_time DESC LIMIT 1;
      IF NOT FOUND THEN
        UPDATE vie.scan_surge_rule_state SET last_eval_status='daily_history_unavailable',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      v_window_start:=v_daily.open_time; v_window_end:=v_daily.close_time;
      IF v_last_window_end IS NOT NULL AND v_window_end<=v_last_window_end THEN CONTINUE; END IF;
      IF v_daily.fetched_at<p_now-make_interval(mins=>r.max_data_age_minutes) THEN
        UPDATE vie.scan_surge_rule_state SET last_window_end=v_window_end,last_eval_status='stale_daily_candle',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      v_turnover:=v_daily.quote_volume; v_open:=v_daily.open_price; v_close:=v_daily.close_price;
      IF v_turnover IS NULL THEN
        UPDATE vie.scan_surge_rule_state SET last_window_end=v_window_end,last_eval_status='daily_quote_volume_unavailable',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      SELECT count(*)::integer,avg(q.quote_volume) INTO v_samples,v_baseline
        FROM (
          SELECT mc.quote_volume FROM vie.market_candles mc
           WHERE mc.series_id=m.series_1d_id
             AND mc.open_time>=v_window_start-make_interval(days=>r.baseline_lookback_days)
             AND mc.open_time<v_window_start AND mc.close_time<=v_window_start
             AND mc.quote_volume IS NOT NULL
           ORDER BY mc.open_time DESC LIMIT r.baseline_lookback_days
        ) q;
    ELSE
      IF v_latest_5m_end IS NULL THEN
        UPDATE vie.scan_surge_rule_state SET last_eval_status='five_minute_history_unavailable',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      v_window_end:=to_timestamp(floor(extract(epoch FROM v_latest_5m_end)/(r.window_minutes*60))*(r.window_minutes*60));
      IF v_last_window_end IS NOT NULL AND v_window_end<=v_last_window_end THEN CONTINUE; END IF;
      IF p_now-v_latest_5m_end>make_interval(mins=>r.max_data_age_minutes) THEN
        UPDATE vie.scan_surge_rule_state SET last_window_end=v_window_end,last_eval_status='stale_5m_data',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      v_window_start:=v_window_end-make_interval(mins=>r.window_minutes);
      v_expected_bars:=r.window_minutes/5;
      SELECT count(*)::integer,sum(b.quote_volume),
             (array_agg(b.open_price ORDER BY b.open_time))[1],
             (array_agg(b.close_price ORDER BY b.open_time DESC))[1]
        INTO v_current_bars,v_turnover,v_open,v_close
        FROM vie.scan_bars b
       WHERE b.market_id=p_market_id AND b.open_time>=v_window_start AND b.open_time<v_window_end;
      IF v_current_bars<>v_expected_bars THEN
        UPDATE vie.scan_surge_rule_state SET last_window_end=v_window_end,last_eval_status='incomplete_window',updated_at=now()
         WHERE market_id=p_market_id AND rule_id=r.rule_id;
        CONTINUE;
      END IF;
      IF r.baseline_mode='rolling_5m' THEN
        SELECT count(*)::integer,avg(b.quote_volume) INTO v_samples,v_baseline
          FROM vie.scan_bars b
         WHERE b.market_id=p_market_id
           AND b.open_time>=v_window_start-make_interval(mins=>r.baseline_lookback_minutes)
           AND b.open_time<v_window_start;
      ELSE
        WITH samples AS (
          SELECT d.day_offset,count(b.open_time)::integer AS bar_count,sum(b.quote_volume) AS turnover
            FROM generate_series(1,r.baseline_lookback_days) AS d(day_offset)
            LEFT JOIN vie.scan_bars b
              ON b.market_id=p_market_id
             AND b.open_time>=v_window_start-make_interval(days=>d.day_offset)
             AND b.open_time<v_window_end-make_interval(days=>d.day_offset)
           GROUP BY d.day_offset
        )
        SELECT count(*) FILTER (WHERE bar_count=v_expected_bars)::integer,
               avg(turnover) FILTER (WHERE bar_count=v_expected_bars)
          INTO v_samples,v_baseline FROM samples;
      END IF;
    END IF;

    IF v_samples<1 OR v_baseline IS NULL OR v_baseline<=0 THEN
      UPDATE vie.scan_surge_rule_state SET last_eval_status='insufficient_baseline',updated_at=now()
       WHERE market_id=p_market_id AND rule_id=r.rule_id;
      CONTINUE;
    END IF;
    v_anomaly_flags := '[]'::jsonb;
    IF v_samples<r.min_baseline_samples THEN
      v_anomaly_flags := v_anomaly_flags || jsonb_build_array('SPARSE_HISTORY');
    END IF;
    IF v_baseline<r.min_baseline_turnover THEN
      v_anomaly_flags := v_anomaly_flags || jsonb_build_array('LOW_BASELINE_ANOMALY');
    END IF;
    IF COALESCE(m.quote_volume_24h,0)<s.min_quote_volume_24h THEN
      v_anomaly_flags := v_anomaly_flags || jsonb_build_array('LOW_24H_TURNOVER');
    END IF;
    v_multiple:=round(v_turnover/v_baseline,4);
    IF v_multiple<r.alert_multiple THEN
      v_status:='normal';
    ELSIF EXISTS (
      SELECT 1 FROM vie.volume_surge_events e WHERE e.market_id=p_market_id AND e.rule_id=r.rule_id
        AND e.window_end>v_window_end-make_interval(mins=>r.cooldown_minutes)
    ) THEN
      v_status:='cooldown';
    ELSE
      v_severity:=CASE WHEN v_multiple>15 THEN 'critical' WHEN v_multiple>5 THEN 'high' ELSE 'alert' END;
      INSERT INTO vie.volume_surge_events
        (market_id,venue,product_type,symbol,window_start,window_end,window_turnover,baseline_turnover,multiple,severity,
         price_open,price_close,price_change_pct,quote_volume_24h,baseline_days,settings,detected_at,
         rule_id,window_minutes,baseline_mode,baseline_lookback_minutes,baseline_lookback_days,baseline_samples,anomaly_flags)
      VALUES
        (p_market_id,m.venue,m.product_type,m.symbol,v_window_start,v_window_end,v_turnover,round(v_baseline,2),v_multiple,v_severity,
         v_open,v_close,round((v_close-v_open)/v_open*100,2),m.quote_volume_24h,COALESCE(r.baseline_lookback_days,0),
         jsonb_build_object('ruleId',r.rule_id,'alertMultiple',r.alert_multiple,'highMultiple',r.high_multiple,
           'cooldownMinutes',r.cooldown_minutes,'baselineMode',r.baseline_mode,
           'baselineLookbackMinutes',r.baseline_lookback_minutes,'baselineLookbackDays',r.baseline_lookback_days,
           'minBaselineSamples',r.min_baseline_samples,'minBaselineTurnover',r.min_baseline_turnover,
           'anomalyFlags',v_anomaly_flags),
         greatest(p_now,v_window_end),r.rule_id,r.window_minutes,r.baseline_mode,
         r.baseline_lookback_minutes,r.baseline_lookback_days,v_samples,v_anomaly_flags)
      ON CONFLICT (market_id,rule_id,window_end) DO NOTHING
      RETURNING event_id INTO v_event;
      v_status:='surge_'||v_severity||CASE WHEN jsonb_array_length(v_anomaly_flags)>0 THEN '_anomalous' ELSE '' END;
      IF v_event IS NOT NULL THEN v_last_event:=v_event; END IF;
    END IF;
    UPDATE vie.scan_surge_rule_state SET last_window_end=v_window_end,last_eval_status=v_status,updated_at=now()
     WHERE market_id=p_market_id AND rule_id=r.rule_id;
  END LOOP;

  IF v_latest_5m_end IS NOT NULL THEN
    UPDATE vie.scan_markets SET evaluated_through=v_latest_5m_end,last_eval_status='multi_rule_scan'
     WHERE market_id=p_market_id;
  END IF;
  RETURN v_last_event;
END;
$function$;

DO $schedule$
DECLARE j BIGINT;
BEGIN
 IF to_regclass('cron.job') IS NOT NULL THEN
   FOR j IN SELECT jobid FROM cron.job WHERE jobname='spatium-liquidity-qualification' LOOP
     PERFORM cron.unschedule(j);
   END LOOP;
   PERFORM cron.schedule('spatium-liquidity-qualification','30 seconds',
     $job$SELECT vie.scan_orderbook_tick()$job$);
 END IF;
END
$schedule$;

COMMENT ON TABLE vie.liquidity_assessments IS
 'Point-in-time derived liquidity qualification for volume anomalies. Raw order-book levels are not retained; the live snapshot is reduced to two-sided depth, spread, book age and walk-the-book slippage.';
COMMENT ON TABLE vie.scan_liquidity_policies IS
 'Versioned global Spot/linear-perpetual liquidity thresholds. Initial values are product calibration defaults, not exchange minimums.';
COMMENT ON TABLE vie.liquidity_orderbook_requests IS
 'Candidate-only order-book REST requests. At most one per venue is dispatched per 30-second qualification tick; responses are reduced to derived metrics.';
COMMENT ON COLUMN vie.volume_surge_events.anomaly_flags IS
 'Quality flags preserve low historical baselines, sparse history and low 24-hour turnover without deleting or suppressing the raw volume event.';

INSERT INTO vie.schema_migrations(version) VALUES ('026_liquidity_qualification_engine');
