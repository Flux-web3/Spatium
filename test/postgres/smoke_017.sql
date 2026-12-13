-- Migration 017 enforcement smoke: owner risk acceptance is a separate, explicit approval basis, limited to the
-- scanner's public kline sources and purposes, recorded with who accepted the risk and why, shown as such, and
-- never confused with a terms review. Runs in one transaction and rolls back.
BEGIN;

CREATE FUNCTION pg_temp.expect_reject(label TEXT, stmt TEXT, pattern TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    RAISE EXCEPTION 'SMOKE17_NOT_REJECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'SMOKE17_NOT_REJECTED' THEN RAISE EXCEPTION 'smoke_017 [%]: accepted but must be rejected', label;
    ELSIF SQLERRM !~ pattern THEN RAISE EXCEPTION 'smoke_017 [%]: wrong reason: %', label, SQLERRM; END IF;
  END;
END;
$$;
CREATE FUNCTION pg_temp.check(label TEXT, ok BOOLEAN) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'smoke_017 [%] failed', label; END IF;
END;
$$;

INSERT INTO vie.operating_profiles (territory_code, location_label, location_kind, purpose, recorded_by)
  VALUES ('ZZ', 'smoke 017', 'test', 'private_research', 'smoke_017');

-- Pending register rows, as rights:sync-register records them (no terms read).
CREATE TEMP TABLE ids (purpose TEXT, entitlement_id UUID);
WITH ins AS (
  INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version, rights_status)
  SELECT 'binance', 'binance', 'spot', 'klines', 'public_rest', p, 'ZZ', 'smoke17-not-retrieved', 'pending_terms_review'
    FROM unnest(ARRAY['private_forward_research', 'internal_display', 'third_party_display', 'private_historical_research', 'commercial_use']) p
  RETURNING purpose, entitlement_id)
INSERT INTO ids SELECT purpose, entitlement_id FROM ins;
WITH ins AS (
  INSERT INTO vie.provider_entitlements (provider, venue, product_type, dataset, access_channel, purpose, territory_code, terms_version, rights_status,
    forward_research_permission, third_party_display_permission, redistribution_permission, commercial_use_permission)
  VALUES ('binance-vision', 'binance', 'spot', 'klines', 'archive_download', 'private_historical_research', 'ZZ', 'smoke17-vision', 'pending_terms_review',
    'not_permitted', 'not_permitted', 'not_permitted', 'not_permitted') RETURNING entitlement_id)
INSERT INTO ids SELECT 'vision', entitlement_id FROM ins;
CREATE FUNCTION pg_temp.id(p TEXT) RETURNS UUID LANGUAGE sql AS $$ SELECT entitlement_id FROM ids WHERE purpose = p $$;

-- 1. Existing rows default to the terms-review basis; nothing is approved; nothing is collected or shown.
SELECT pg_temp.check('default basis', (SELECT bool_and(approval_basis = 'terms_review') FROM vie.provider_entitlements));
SELECT pg_temp.check('no rights yet', vie.scan_entitlement('binance', 'spot', 'private_forward_research') IS NULL AND vie.market_alert_audience('binance', 'spot') IS NULL);

-- 2. Out of scope or incomplete: refused.
SELECT pg_temp.expect_reject('historical research is not a scanner purpose',
  format('SELECT vie.accept_owner_risk(%L, ''Owner'', ''I accept the risk of running without a terms review.'', 30, ''smoke'', ''https://example.invalid/run'')', pg_temp.id('private_historical_research')), 'covers only');
SELECT pg_temp.expect_reject('commercial use never on this basis',
  format('SELECT vie.accept_owner_risk(%L, ''Owner'', ''I accept the risk of running without a terms review.'', 30, ''smoke'', ''https://example.invalid/run'')', pg_temp.id('commercial_use')), 'covers only');
SELECT pg_temp.expect_reject('archive source never on this basis',
  format('SELECT vie.accept_owner_risk(%L, ''Owner'', ''I accept the risk of running without a terms review.'', 30, ''smoke'', ''https://example.invalid/run'')', pg_temp.id('vision')), 'covers only');
SELECT pg_temp.expect_reject('statement required',
  format('SELECT vie.accept_owner_risk(%L, ''Owner'', ''ok'', 30, ''smoke'', ''https://example.invalid/run'')', pg_temp.id('third_party_display')), 'risk statement');
SELECT pg_temp.expect_reject('owner required',
  format('SELECT vie.accept_owner_risk(%L, '' '', ''I accept the risk of running without a terms review.'', 30, ''smoke'', ''https://example.invalid/run'')', pg_temp.id('third_party_display')), 'owner name');
SELECT pg_temp.expect_reject('review window bounded',
  format('SELECT vie.accept_owner_risk(%L, ''Owner'', ''I accept the risk of running without a terms review.'', 400, ''smoke'', ''https://example.invalid/run'')', pg_temp.id('third_party_display')), 'review_due_days');
-- Bypassing the function: an approval with no terms evidence and no risk acceptance is refused by the table.
SELECT pg_temp.expect_reject('approval without evidence',
  format($q$UPDATE vie.provider_entitlements SET rights_status = 'approved', reviewer = 'x', review_due_at = now() + interval '30 days',
     storage_permission = 'permitted', retention_permission = 'permitted', third_party_display_permission = 'permitted' WHERE entitlement_id = %L$q$,
     pg_temp.id('third_party_display')), 'provider_entitlements_approval_evidence');
-- A risk basis without the risk record is refused.
SELECT pg_temp.expect_reject('risk basis without the record',
  format($q$UPDATE vie.provider_entitlements SET approval_basis = 'owner_risk_acceptance' WHERE entitlement_id = %L$q$, pg_temp.id('third_party_display')),
  'provider_entitlements_risk_acceptance');
-- A terms-review row cannot carry a risk record.
SELECT pg_temp.expect_reject('terms review with a risk record',
  format($q$UPDATE vie.provider_entitlements SET risk_accepted_by = 'x' WHERE entitlement_id = %L$q$, pg_temp.id('private_forward_research')),
  'provider_entitlements_risk_acceptance');
-- Redistribution cannot be permitted on this basis.
SELECT pg_temp.expect_reject('redistribution never on risk basis',
  format($q$UPDATE vie.provider_entitlements SET approval_basis = 'owner_risk_acceptance', risk_accepted_by = 'Owner', risk_accepted_at = now(),
     risk_statement = 'I accept the risk of running without a terms review.', redistribution_permission = 'permitted' WHERE entitlement_id = %L$q$,
     pg_temp.id('third_party_display')), 'provider_entitlements_risk_acceptance');

-- 3. The owner accepts the risk for collection, owner alerts and public display.
SELECT pg_temp.check('accept forward research',
  vie.accept_owner_risk(pg_temp.id('private_forward_research'), 'Owner', 'I accept the risk of running without a terms review.', 90, 'smoke', 'https://example.invalid/run') ->> 'approval_basis' = 'owner_risk_acceptance');
SELECT pg_temp.check('collection rights now', vie.scan_entitlement('binance', 'spot', 'private_forward_research') = pg_temp.id('private_forward_research'));
SELECT pg_temp.check('collection alone shows nothing', vie.market_alert_audience('binance', 'spot') IS NULL);
SELECT vie.accept_owner_risk(pg_temp.id('internal_display'), 'Owner', 'I accept the risk of running without a terms review.', 90, 'smoke', 'https://example.invalid/run');
SELECT pg_temp.check('owner audience', vie.market_alert_audience('binance', 'spot') = 'owner');
SELECT vie.accept_owner_risk(pg_temp.id('third_party_display'), 'Owner', 'I accept the risk of running without a terms review.', 90, 'smoke', 'https://example.invalid/run');
SELECT pg_temp.check('public audience', vie.market_alert_audience('binance', 'spot') = 'public');
SELECT pg_temp.check('other venues untouched', vie.market_alert_audience('bybit', 'spot') IS NULL AND vie.scan_entitlement('binance', 'linear_perpetual', 'private_forward_research') IS NULL);

-- 4. The record says what it is: no terms claimed, the owner's statement and the basis are kept and shown.
SELECT pg_temp.check('record', (SELECT bool_and(approval_basis = 'owner_risk_acceptance' AND rights_status = 'approved' AND risk_accepted_by = 'Owner'
    AND risk_accepted_at IS NOT NULL AND terms_document IS NULL AND terms_retrieved_at IS NULL
    AND review_due_at BETWEEN now() + interval '89 days' AND now() + interval '91 days'
    AND review_notes LIKE '%provider terms NOT reviewed%')
  FROM vie.provider_entitlements WHERE entitlement_id IN (pg_temp.id('private_forward_research'), pg_temp.id('internal_display'), pg_temp.id('third_party_display'))));
SELECT pg_temp.check('register shows basis', (SELECT approval_basis = 'owner_risk_acceptance' AND permission_state = 'approved_third_party_display'
  FROM vie.entitlement_register WHERE entitlement_id = pg_temp.id('third_party_display')));
SELECT pg_temp.check('history kept', (SELECT count(*) FILTER (WHERE operation = 'INSERT' AND row_after ->> 'approval_basis' = 'terms_review') = 1
  AND count(*) FILTER (WHERE operation = 'UPDATE' AND row_after ->> 'approval_basis' = 'owner_risk_acceptance' AND row_after ->> 'rights_status' = 'approved') = 1
  FROM vie.entitlement_history WHERE entitlement_id = pg_temp.id('third_party_display')));
SELECT pg_temp.check('scanner status shows basis', (SELECT collection_basis = 'owner_risk_acceptance' AND alert_basis = 'owner_risk_acceptance'
  AND alert_audience = 'public' FROM vie_app.v_scan_venues WHERE venue = 'binance' AND product_type = 'spot'));
SELECT pg_temp.check('other venue status', (SELECT collection_basis IS NULL AND alert_basis IS NULL FROM vie_app.v_scan_venues WHERE venue = 'bybit' AND product_type = 'spot'));

-- 5. The gate still applies everything else: territory, review date, revocation.
INSERT INTO vie.operating_profiles (territory_code, location_label, location_kind, purpose, recorded_by) VALUES ('YY', 'moved', 'test', 'private_research', 'smoke_017');
SELECT pg_temp.check('territory mismatch refuses', vie.market_alert_audience('binance', 'spot') IS NULL);
INSERT INTO vie.operating_profiles (territory_code, location_label, location_kind, purpose, recorded_by) VALUES ('ZZ', 'back', 'test', 'private_research', 'smoke_017');
SELECT pg_temp.check('review overdue refuses',
  vie.entitlement_refusal(pg_temp.id('third_party_display'), 'binance', 'spot', 'klines', 'public_rest', 'third_party_display', now() + interval '91 days') = 'entitlement_review_overdue');
UPDATE vie.provider_entitlements SET rights_status = 'revoked' WHERE entitlement_id = pg_temp.id('third_party_display');
SELECT pg_temp.check('revoked: back to owner only', vie.market_alert_audience('binance', 'spot') = 'owner');
SELECT pg_temp.check('revoked row keeps its record', (SELECT approval_basis = 'owner_risk_acceptance' AND risk_statement IS NOT NULL
  FROM vie.provider_entitlements WHERE entitlement_id = pg_temp.id('third_party_display')));

-- 6. A real terms review later replaces the basis (the repository clears the risk record in the same update).
UPDATE vie.provider_entitlements SET approval_basis = 'terms_review', risk_accepted_by = NULL, risk_accepted_at = NULL, risk_statement = NULL,
       terms_document = 'smoke terms', terms_retrieved_at = now(), reviewer = 'reviewer'
 WHERE entitlement_id = pg_temp.id('private_forward_research');
SELECT pg_temp.check('terms review basis', vie.scan_entitlement('binance', 'spot', 'private_forward_research') = pg_temp.id('private_forward_research'));

-- 7. Only the database owner may record it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    IF has_function_privilege('vie_product_app', 'vie.accept_owner_risk(uuid, text, text, integer, text, text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'smoke_017: product role can record risk acceptance';
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_engine') THEN
    IF has_function_privilege('vie_engine', 'vie.accept_owner_risk(uuid, text, text, integer, text, text)', 'EXECUTE')
       OR has_table_privilege('vie_engine', 'vie.provider_entitlements', 'UPDATE') THEN
      RAISE EXCEPTION 'smoke_017: engine role can change rights';
    END IF;
  END IF;
END $$;

ROLLBACK;
