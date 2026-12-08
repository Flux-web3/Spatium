-- Migration 015 direct-SQL enforcement (admin website, coupons). Synthetic values only; removed at the end.
CREATE FUNCTION pg_temp.expect_reject(label TEXT, stmt TEXT, pattern TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    RAISE EXCEPTION 'SMOKE15_NOT_REJECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'SMOKE15_NOT_REJECTED' THEN RAISE EXCEPTION 'smoke_015 [%]: accepted but must be rejected', label;
    ELSIF SQLERRM !~ pattern THEN RAISE EXCEPTION 'smoke_015 [%]: wrong reason: %', label, SQLERRM; END IF;
  END;
END;
$$;

INSERT INTO vie_app.users (user_id, display_name) VALUES ('usr_' || repeat('f', 24), 'Smoke 015');
INSERT INTO vie_app.coupons (coupon_id, code, promotion, pro_days, max_redemptions, valid_from, created_by, created_at)
  VALUES ('cpn_' || repeat('a', 24), 'SPX-SMOK-E015', 'Smoke promotion', 30, 1, now(), 'smoke', now());

SELECT pg_temp.expect_reject('coupon code must be upper case',
  $$INSERT INTO vie_app.coupons (coupon_id, code, promotion, pro_days, valid_from, created_by, created_at) VALUES ('cpn_' || repeat('b', 24), 'spx-lower', 'p', 30, now(), 'smoke', now())$$, 'coupons_code_check');
SELECT pg_temp.expect_reject('pro_days at most 366',
  $$INSERT INTO vie_app.coupons (coupon_id, code, promotion, pro_days, valid_from, created_by, created_at) VALUES ('cpn_' || repeat('b', 24), 'SPX-LONG', 'p', 367, now(), 'smoke', now())$$, 'pro_days');
SELECT pg_temp.expect_reject('duplicate coupon code',
  $$INSERT INTO vie_app.coupons (coupon_id, code, promotion, pro_days, valid_from, created_by, created_at) VALUES ('cpn_' || repeat('b', 24), 'SPX-SMOK-E015', 'p', 30, now(), 'smoke', now())$$, 'duplicate key');
SELECT pg_temp.expect_reject('a coupon code never changes',
  $$UPDATE vie_app.coupons SET code = 'SPX-OTHER' WHERE code = 'SPX-SMOK-E015'$$, 'immutable');
SELECT pg_temp.expect_reject('a promotion name is required',
  $$UPDATE vie_app.coupons SET promotion = '  ' WHERE code = 'SPX-SMOK-E015'$$, 'promotion');
-- Terms are editable: more Pro days, a higher limit, a new end date.
UPDATE vie_app.coupons SET pro_days = 60, max_redemptions = 5, valid_until = now() + interval '30 days', updated_by = 'smoke', updated_at = now() WHERE code = 'SPX-SMOK-E015';
SELECT pg_temp.expect_reject('counter cannot exceed the maximum',
  $$UPDATE vie_app.coupons SET redeemed_count = 2, max_redemptions = 1 WHERE code = 'SPX-SMOK-E015'$$, 'check');
SELECT pg_temp.expect_reject('coupons are never deleted',
  $$DELETE FROM vie_app.coupons WHERE code = 'SPX-SMOK-E015'$$, 'never deleted');
UPDATE vie_app.coupons SET redeemed_count = 2 WHERE code = 'SPX-SMOK-E015';
SELECT pg_temp.expect_reject('the counter only increases',
  $$UPDATE vie_app.coupons SET redeemed_count = 1 WHERE code = 'SPX-SMOK-E015'$$, 'only increases');
SELECT pg_temp.expect_reject('the limit cannot drop below the redemptions made',
  $$UPDATE vie_app.coupons SET max_redemptions = 1 WHERE code = 'SPX-SMOK-E015'$$, 'check');
-- Pause and resume.
UPDATE vie_app.coupons SET disabled_at = now(), disabled_by = 'smoke', disable_reason = 'smoke pause' WHERE code = 'SPX-SMOK-E015';
UPDATE vie_app.coupons SET disabled_at = NULL, disabled_by = NULL, disable_reason = NULL WHERE code = 'SPX-SMOK-E015';

SELECT pg_temp.expect_reject('session token must be a sha-256 hex digest',
  $$INSERT INTO vie_app.admin_sessions (token_hash, user_id, provider, created_at, last_seen_at) VALUES ('plain-token', 'usr_' || repeat('f', 24), 'telegram', now(), now())$$, 'token_hash');
SELECT pg_temp.expect_reject('sign-in requests live at most ten minutes',
  $$INSERT INTO vie_app.admin_login_requests (state_hash, binding_hash, provider, purpose, code_verifier, created_at, expires_at) VALUES (repeat('a', 64), repeat('b', 64), 'github', 'login', repeat('v', 43), now(), now() + interval '11 minutes')$$, 'check');
SELECT pg_temp.expect_reject('a link request names its user',
  $$INSERT INTO vie_app.admin_login_requests (state_hash, binding_hash, provider, purpose, code_verifier, created_at, expires_at) VALUES (repeat('a', 64), repeat('b', 64), 'github', 'link', repeat('v', 43), now(), now() + interval '5 minutes')$$, 'check');
SELECT pg_temp.expect_reject('only GitHub identities are linked here',
  $$INSERT INTO vie_app.admin_identities (provider, subject, user_id, linked_at, linked_by) VALUES ('google', '1', 'usr_' || repeat('f', 24), now(), 'smoke')$$, 'provider');

-- Retention removes old admin sessions and expired sign-in requests.
INSERT INTO vie_app.admin_sessions (token_hash, user_id, provider, created_at, last_seen_at)
  VALUES (repeat('c', 64), 'usr_' || repeat('f', 24), 'github', now() - interval '9 days', now() - interval '8 days');
INSERT INTO vie_app.admin_login_requests (state_hash, binding_hash, provider, purpose, code_verifier, created_at, expires_at)
  VALUES (repeat('d', 64), repeat('e', 64), 'github', 'login', repeat('v', 43), now() - interval '2 days', now() - interval '2 days' + interval '10 minutes');
DO $$
DECLARE r JSONB := vie_app.retention_prune();
BEGIN
  IF (r->>'prunedAdminSessions')::int <> 1 OR (r->>'prunedLoginRequests')::int <> 1 THEN RAISE EXCEPTION 'smoke_015: retention result %', r; END IF;
END;
$$;

-- Leave no fixture rows behind for the down/up cycle (the trigger blocks coupon deletes, so drop it briefly).
ALTER TABLE vie_app.coupons DISABLE TRIGGER coupons_guard;
DELETE FROM vie_app.coupons WHERE coupon_id = 'cpn_' || repeat('a', 24);
ALTER TABLE vie_app.coupons ENABLE TRIGGER coupons_guard;
DELETE FROM vie_app.users WHERE user_id = 'usr_' || repeat('f', 24);
