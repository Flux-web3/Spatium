-- Migration 013 direct-SQL enforcement (VIE-009 SPATIUM product schema vie_app).
-- Fixture rows only; every identifier below is synthetic.
CREATE FUNCTION pg_temp.expect_reject(label TEXT, stmt TEXT, pattern TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    RAISE EXCEPTION 'SMOKE13_NOT_REJECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'SMOKE13_NOT_REJECTED' THEN RAISE EXCEPTION 'smoke_013 [%]: accepted but must be rejected', label;
    ELSIF SQLERRM !~ pattern THEN RAISE EXCEPTION 'smoke_013 [%]: wrong reason: %', label, SQLERRM; END IF;
  END;
END;
$$;

INSERT INTO vie_app.users (user_id, display_name) VALUES ('usr_' || repeat('a', 24), 'Fixture A'), ('usr_' || repeat('b', 24), 'Fixture B');
INSERT INTO vie_app.telegram_identities (telegram_user_id, user_id, chat_id) VALUES (1001, 'usr_' || repeat('a', 24), 1001), (1002, 'usr_' || repeat('b', 24), 1002);
INSERT INTO vie_app.payment_orders (order_id, user_id, telegram_user_id, kind, plan_id, route, amount_stars, currency, state, provider, entitlement_unit, entitlement_amount, created_at, expires_at)
VALUES ('ord_' || repeat('1', 32), 'usr_' || repeat('a', 24), 1001, 'plan', 'quarterly', NULL, 7500, 'XTR', 'pending_payment', 'fake_provider', 'utc_calendar_months', 3, now(), now() + interval '30 minutes');
INSERT INTO vie_app.commercial_state (user_id, trial_state, trial_started_at, trial_ends_at, route) VALUES ('usr_' || repeat('a', 24), 'active', now(), now() + interval '14 days', 'trial_path');
INSERT INTO vie_app.entitlement_grants (grant_id, user_id, kind, tier, starts_at, ends_at, reason, granted_by) VALUES ('gr_' || repeat('1', 24), 'usr_' || repeat('a', 24), 'trial', 'pro', now(), now() + interval '14 days', 'trial started', 'system');
INSERT INTO vie_app.audit_log (actor_kind, actor_id, action, entity, entity_id) VALUES ('system', NULL, 'trial.start', 'user', 'usr_' || repeat('a', 24));
INSERT INTO vie_app.payment_events (order_id, kind) VALUES ('ord_' || repeat('1', 32), 'invoice_created');
INSERT INTO vie_app.bot_messages (dedupe_key, user_id, chat_id, event, priority, body) VALUES ('signal.confirmed|sg:x|u:a', 'usr_' || repeat('a', 24), 1001, 'signal.confirmed', 'high', '{}');

DO $$
DECLARE
  ord TEXT := 'INSERT INTO vie_app.payment_orders (order_id, user_id, telegram_user_id, kind, plan_id, route, amount_stars, currency, recurring, state, provider, entitlement_unit, entitlement_amount, telegram_payment_charge_id, created_at, expires_at, paid_at) VALUES (%L, ''usr_' || repeat('a', 24) || ''', 1001, %L, %L, %L, %s, %L, %L, %L, ''fake_provider'', ''seconds'', 2592000, %L, now(), now() + interval ''30 minutes'', %L)';
  ua TEXT := 'usr_' || repeat('a', 24);
BEGIN
  -- Identity (AC-AUTH-04)
  PERFORM pg_temp.expect_reject('second user for one Telegram id', 'INSERT INTO vie_app.telegram_identities (telegram_user_id, user_id) VALUES (1001, ''usr_' || repeat('b', 24) || ''')', 'duplicate key');
  PERFORM pg_temp.expect_reject('second Telegram id for one user', 'INSERT INTO vie_app.telegram_identities (telegram_user_id, user_id) VALUES (1003, ''usr_' || repeat('a', 24) || ''')', 'duplicate key');
  PERFORM pg_temp.expect_reject('malformed user id', 'INSERT INTO vie_app.users (user_id, display_name) VALUES (''user1'', ''x'')', 'check constraint');
  PERFORM pg_temp.expect_reject('consent version without timestamp', 'UPDATE vie_app.users SET consent_version = ''v1'' WHERE user_id = ''' || ua || '''', 'check constraint');
  PERFORM pg_temp.expect_reject('session with a raw token', 'INSERT INTO vie_app.sessions (token_hash, user_id, created_at, last_seen_at, auth_date) VALUES (''raw-token'', ''' || ua || ''', now(), now(), now())', 'check constraint');
  -- Orders: recurring disabled; XTR only; route iff first-month; paid needs charge id
  PERFORM pg_temp.expect_reject('recurring order', format(ord, 'ord_' || repeat('2', 32), 'plan', 'monthly', NULL, 3000, 'XTR', 'true', 'pending_payment', NULL, NULL), 'check constraint');
  PERFORM pg_temp.expect_reject('non-XTR order', format(ord, 'ord_' || repeat('2', 32), 'plan', 'quarterly', NULL, 7500, 'USD', 'false', 'pending_payment', NULL, NULL), 'check constraint');
  PERFORM pg_temp.expect_reject('first month without route', format(ord, 'ord_' || repeat('2', 32), 'first_month_offer', 'monthly', NULL, 1500, 'XTR', 'false', 'pending_payment', NULL, NULL), 'check constraint');
  PERFORM pg_temp.expect_reject('paid without charge id', format(ord, 'ord_' || repeat('2', 32), 'plan', 'quarterly', NULL, 7500, 'XTR', 'false', 'paid', NULL, now()), 'check constraint');
  PERFORM pg_temp.expect_reject('zero amount', format(ord, 'ord_' || repeat('2', 32), 'plan', 'quarterly', NULL, 0, 'XTR', 'false', 'pending_payment', NULL, NULL), 'check constraint');
  -- One discounted first month per user, ever (AC-COM-02)
  EXECUTE format(ord, 'ord_' || repeat('3', 32), 'first_month_offer', 'monthly', 'trial_path', 2250, 'XTR', 'false', 'paid', 'ch_fixture_1', now());
  PERFORM pg_temp.expect_reject('second paid first month', format(ord, 'ord_' || repeat('4', 32), 'first_month_offer', 'monthly', 'trial_path', 2250, 'XTR', 'false', 'paid', 'ch_fixture_2', now()), 'duplicate key');
  PERFORM pg_temp.expect_reject('charge id reused', format(ord, 'ord_' || repeat('5', 32), 'plan', 'quarterly', NULL, 7500, 'XTR', 'false', 'paid', 'ch_fixture_1', now()), 'duplicate key');
  -- Grants: one trial ever; never deleted; only revocation changes, once (AC-COM-01, AC-ACC-04)
  PERFORM pg_temp.expect_reject('second trial', 'INSERT INTO vie_app.entitlement_grants (grant_id, user_id, kind, tier, starts_at, ends_at, reason, granted_by) VALUES (''gr_' || repeat('2', 24) || ''', ''' || ua || ''', ''trial'', ''pro'', now(), now() + interval ''1 day'', ''again'', ''system'')', 'duplicate key');
  PERFORM pg_temp.expect_reject('purchase without order', 'INSERT INTO vie_app.entitlement_grants (grant_id, user_id, kind, tier, starts_at, ends_at, reason, granted_by) VALUES (''gr_' || repeat('3', 24) || ''', ''' || ua || ''', ''purchase'', ''pro'', now(), now() + interval ''1 day'', ''paid'', ''system'')', 'check constraint');
  PERFORM pg_temp.expect_reject('time-limited grant without end', 'INSERT INTO vie_app.entitlement_grants (grant_id, user_id, kind, tier, starts_at, ends_at, reason, granted_by) VALUES (''gr_' || repeat('3', 24) || ''', ''' || ua || ''', ''promotional_grant'', ''pro'', now(), NULL, ''promo'', ''system'')', 'check constraint');
  PERFORM pg_temp.expect_reject('grant delete', 'DELETE FROM vie_app.entitlement_grants', 'never deleted');
  PERFORM pg_temp.expect_reject('grant extended', 'UPDATE vie_app.entitlement_grants SET ends_at = ends_at + interval ''1 year''', 'only revocation');
  UPDATE vie_app.entitlement_grants SET revoked_at = now(), revoke_reason = 'smoke revoke' WHERE grant_id = 'gr_' || repeat('1', 24);
  PERFORM pg_temp.expect_reject('revoked grant changed', 'UPDATE vie_app.entitlement_grants SET revoked_at = NULL, revoke_reason = NULL', 'cannot change');
  -- Commercial state: route final; eligibility never restored; first month never undone (AC-COM-01/02)
  PERFORM pg_temp.expect_reject('route switched', 'UPDATE vie_app.commercial_state SET route = ''no_trial_path''', 'route is final');
  PERFORM pg_temp.expect_reject('trial eligibility restored', 'UPDATE vie_app.commercial_state SET trial_state = ''eligible'', trial_started_at = NULL, trial_ends_at = NULL', 'cannot be restored');
  UPDATE vie_app.commercial_state SET first_monthly_purchased = true, trial_state = 'expired';
  PERFORM pg_temp.expect_reject('first month undone', 'UPDATE vie_app.commercial_state SET first_monthly_purchased = false', 'cannot be undone');
  -- Append-only audit and payment history (AC-SEC-04)
  PERFORM pg_temp.expect_reject('audit update', 'UPDATE vie_app.audit_log SET action = ''tampered''', 'append-only');
  PERFORM pg_temp.expect_reject('audit delete', 'DELETE FROM vie_app.audit_log', 'append-only');
  PERFORM pg_temp.expect_reject('payment event update', 'UPDATE vie_app.payment_events SET amount_stars = 1', 'append-only');
  PERFORM pg_temp.expect_reject('payment event delete', 'DELETE FROM vie_app.payment_events', 'append-only');
  -- Outbox dedupe (AC-NOT-01) and state invariants
  PERFORM pg_temp.expect_reject('duplicate alert', 'INSERT INTO vie_app.bot_messages (dedupe_key, user_id, chat_id, event, priority, body) VALUES (''signal.confirmed|sg:x|u:a'', ''' || ua || ''', 1001, ''signal.confirmed'', ''high'', ''{}'')', 'duplicate key');
  PERFORM pg_temp.expect_reject('sent without timestamp', 'UPDATE vie_app.bot_messages SET state = ''sent''', 'check constraint');
  PERFORM pg_temp.expect_reject('skipped without reason', 'UPDATE vie_app.bot_messages SET state = ''skipped''', 'check constraint');
  PERFORM pg_temp.expect_reject('subscription for a non-monthly plan', 'INSERT INTO vie_app.subscriptions (subscription_id, user_id, plan_id, state) VALUES (''sub_' || repeat('1', 24) || ''', ''' || ua || ''', ''quarterly'', ''active'')', 'check constraint');
  PERFORM pg_temp.expect_reject('watchlist over 50 instruments', 'INSERT INTO vie_app.watchlists (watchlist_id, user_id, name, instruments) VALUES (''wl_' || repeat('1', 24) || ''', ''' || ua || ''', ''big'', (SELECT jsonb_agg(i) FROM generate_series(1, 51) i))', 'check constraint');
END;
$$;

-- Runtime role privileges: no UPDATE/DELETE on audit or payment history; read-only publication views; no access to vie.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN RAISE EXCEPTION 'smoke_013: role vie_product_app missing'; END IF;
  IF has_table_privilege('vie_product_app', 'vie_app.audit_log', 'UPDATE') OR has_table_privilege('vie_product_app', 'vie_app.audit_log', 'DELETE') THEN RAISE EXCEPTION 'smoke_013: audit_log writable'; END IF;
  IF has_table_privilege('vie_product_app', 'vie_app.payment_events', 'UPDATE') OR has_table_privilege('vie_product_app', 'vie_app.payment_events', 'DELETE') THEN RAISE EXCEPTION 'smoke_013: payment_events writable'; END IF;
  IF has_table_privilege('vie_product_app', 'vie_app.entitlement_grants', 'DELETE') THEN RAISE EXCEPTION 'smoke_013: grants deletable'; END IF;
  IF NOT has_table_privilege('vie_product_app', 'vie_app.audit_log', 'INSERT') THEN RAISE EXCEPTION 'smoke_013: audit_log not insertable'; END IF;
  IF NOT has_table_privilege('vie_product_app', 'vie_pub.v_signals', 'SELECT') THEN RAISE EXCEPTION 'smoke_013: v_signals unreadable'; END IF;
  IF has_table_privilege('vie_product_app', 'vie_pub.v_signals', 'INSERT') THEN RAISE EXCEPTION 'smoke_013: v_signals writable'; END IF;
  IF has_schema_privilege('vie_product_app', 'vie', 'USAGE') THEN RAISE EXCEPTION 'smoke_013: runtime role can use schema vie'; END IF;
END;
$$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM vie.schema_migrations WHERE version = '013_spatium_product') THEN RAISE EXCEPTION 'smoke_013: migration not recorded'; END IF;
END $$;
