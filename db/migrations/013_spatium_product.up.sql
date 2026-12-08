-- Migration 013: SPATIUM product (VIE-009, Stage 10). Schema vie_app holds
-- product users, Telegram identities, sessions, entitlements, commercial
-- state, payment orders, preferences, watchlists, inbound Telegram updates,
-- the per-user bot message outbox, alert state, stored feature-flag
-- overrides and an append-only audit log.
--
-- Recurring Telegram Stars subscriptions are disabled by owner decision
-- (7 December 2026): payment_orders.recurring is constrained to false and no
-- code path creates a subscriptions row. The table exists so that enabling
-- recurring billing later is a reviewed code change, not a schema change.

CREATE SCHEMA vie_app;

CREATE TABLE vie_app.users (
  user_id TEXT PRIMARY KEY CHECK (user_id ~ '^usr_[0-9a-f]{24}$'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  display_name TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 256),
  language_code TEXT CHECK (language_code IS NULL OR char_length(language_code) <= 16),
  consent_version TEXT,
  consented_at TIMESTAMPTZ,
  -- Set by the operator erasure command: personal display data has been removed and the account stays suspended.
  erased_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((consent_version IS NULL) = (consented_at IS NULL)),
  CHECK (erased_at IS NULL OR status = 'suspended')
);

-- One Telegram user id maps to exactly one SPATIUM user (AC-AUTH-04).
CREATE TABLE vie_app.telegram_identities (
  telegram_user_id BIGINT PRIMARY KEY CHECK (telegram_user_id > 0),
  user_id TEXT NOT NULL UNIQUE REFERENCES vie_app.users (user_id),
  username TEXT CHECK (username IS NULL OR char_length(username) <= 64),
  chat_id BIGINT,
  bot_blocked BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE vie_app.user_roles (
  user_id TEXT NOT NULL REFERENCES vie_app.users (user_id),
  role TEXT NOT NULL CHECK (role IN ('support', 'admin', 'owner')),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  granted_by TEXT NOT NULL CHECK (char_length(granted_by) BETWEEN 1 AND 128),
  PRIMARY KEY (user_id, role)
);

-- Opaque sessions: only the SHA-256 of the token is stored.
CREATE TABLE vie_app.sessions (
  token_hash TEXT PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id TEXT NOT NULL REFERENCES vie_app.users (user_id),
  created_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  auth_date TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoke_reason TEXT,
  CHECK (last_seen_at >= created_at),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE INDEX sessions_user_idx ON vie_app.sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE vie_app.payment_orders (
  order_id TEXT PRIMARY KEY CHECK (order_id ~ '^ord_[0-9a-f]{32}$'),
  user_id TEXT NOT NULL REFERENCES vie_app.users (user_id),
  telegram_user_id BIGINT NOT NULL CHECK (telegram_user_id > 0),
  kind TEXT NOT NULL CHECK (kind IN ('first_month_offer', 'plan')),
  plan_id TEXT NOT NULL CHECK (plan_id IN ('monthly', 'quarterly', 'annual')),
  route TEXT CHECK (route IS NULL OR route IN ('trial_path', 'no_trial_path')),
  amount_stars INTEGER NOT NULL CHECK (amount_stars > 0),
  currency TEXT NOT NULL CHECK (currency = 'XTR'),
  recurring BOOLEAN NOT NULL DEFAULT false CHECK (recurring = false),
  state TEXT NOT NULL CHECK (state IN ('pending_payment', 'paid', 'expired', 'declined', 'refunded', 'flagged')),
  provider TEXT NOT NULL CHECK (provider IN ('telegram_stars', 'fake_provider')),
  invoice_url TEXT,
  entitlement_unit TEXT NOT NULL CHECK (entitlement_unit IN ('seconds', 'utc_calendar_months')),
  entitlement_amount INTEGER NOT NULL CHECK (entitlement_amount > 0),
  telegram_payment_charge_id TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  paid_at TIMESTAMPTZ,
  refunded_at TIMESTAMPTZ,
  CHECK (expires_at > created_at),
  CHECK ((kind = 'first_month_offer') = (route IS NOT NULL)),
  CHECK (state NOT IN ('paid', 'refunded') OR (paid_at IS NOT NULL AND telegram_payment_charge_id IS NOT NULL)),
  CHECK (state <> 'refunded' OR refunded_at IS NOT NULL)
);
CREATE INDEX payment_orders_user_idx ON vie_app.payment_orders (user_id, created_at DESC);
-- At most one fulfilled discounted first month per user (AC-COM-02). "Once ever" is also held by
-- commercial_state.first_monthly_purchased, which cannot be reset; a duplicate charge that was never
-- fulfilled is flagged and then refunded, so refunded orders are not counted here.
CREATE UNIQUE INDEX payment_orders_one_first_month_paid ON vie_app.payment_orders (user_id) WHERE kind = 'first_month_offer' AND state = 'paid';

CREATE TABLE vie_app.entitlement_grants (
  grant_id TEXT PRIMARY KEY CHECK (grant_id ~ '^gr_[0-9a-f]{24}$'),
  user_id TEXT NOT NULL REFERENCES vie_app.users (user_id),
  kind TEXT NOT NULL CHECK (kind IN ('admin_grant', 'promotional_grant', 'trial', 'purchase')),
  tier TEXT NOT NULL CHECK (tier = 'pro'),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoke_reason TEXT,
  reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  granted_by TEXT NOT NULL CHECK (char_length(granted_by) BETWEEN 1 AND 128),
  order_id TEXT UNIQUE REFERENCES vie_app.payment_orders (order_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  CHECK ((kind = 'purchase') = (order_id IS NOT NULL)),
  CHECK (kind = 'admin_grant' OR ends_at IS NOT NULL),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE INDEX entitlement_grants_user_idx ON vie_app.entitlement_grants (user_id);
-- One trial per user, ever (AC-COM-01).
CREATE UNIQUE INDEX entitlement_grants_one_trial ON vie_app.entitlement_grants (user_id) WHERE kind = 'trial';

-- Grants are never deleted, and only revocation fields may change once.
CREATE FUNCTION vie_app.guard_grant_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'entitlement grants are never deleted' USING ERRCODE = '55000';
  END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'a revoked grant cannot change' USING ERRCODE = '55000';
  END IF;
  IF (NEW.grant_id, NEW.user_id, NEW.kind, NEW.tier, NEW.starts_at, NEW.ends_at, NEW.reason, NEW.granted_by, NEW.order_id, NEW.created_at)
     IS DISTINCT FROM (OLD.grant_id, OLD.user_id, OLD.kind, OLD.tier, OLD.starts_at, OLD.ends_at, OLD.reason, OLD.granted_by, OLD.order_id, OLD.created_at) THEN
    RAISE EXCEPTION 'only revocation may change a grant' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER entitlement_grants_guard BEFORE UPDATE OR DELETE ON vie_app.entitlement_grants FOR EACH ROW EXECUTE FUNCTION vie_app.guard_grant_update();

-- Recurring subscriptions (disabled in this build; see header).
CREATE TABLE vie_app.subscriptions (
  subscription_id TEXT PRIMARY KEY CHECK (subscription_id ~ '^sub_[0-9a-f]{24}$'),
  user_id TEXT NOT NULL REFERENCES vie_app.users (user_id),
  plan_id TEXT NOT NULL CHECK (plan_id = 'monthly'),
  state TEXT NOT NULL CHECK (state IN ('pending_payment', 'active', 'cancelled', 'expired', 'refunded', 'suspended', 'revoked')),
  period_start TIMESTAMPTZ,
  period_end TIMESTAMPTZ,
  telegram_payment_charge_id TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_end IS NULL OR period_end > period_start)
);

-- Commercial history: one row per user; route selection is final (AC-COM-01/02).
CREATE TABLE vie_app.commercial_state (
  user_id TEXT PRIMARY KEY REFERENCES vie_app.users (user_id),
  trial_state TEXT NOT NULL DEFAULT 'eligible' CHECK (trial_state IN ('eligible', 'active', 'expired', 'waived', 'revoked', 'ineligible')),
  trial_started_at TIMESTAMPTZ,
  trial_ends_at TIMESTAMPTZ,
  route TEXT CHECK (route IS NULL OR route IN ('trial_path', 'no_trial_path')),
  first_monthly_purchased BOOLEAN NOT NULL DEFAULT false,
  paid_purchases INTEGER NOT NULL DEFAULT 0 CHECK (paid_purchases >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((trial_started_at IS NULL) = (trial_ends_at IS NULL)),
  CHECK (trial_state NOT IN ('active', 'expired') OR trial_started_at IS NOT NULL)
);

CREATE FUNCTION vie_app.guard_commercial_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.route IS NOT NULL AND NEW.route IS DISTINCT FROM OLD.route THEN
    RAISE EXCEPTION 'the promotional route is final' USING ERRCODE = '55000';
  END IF;
  IF OLD.trial_state <> 'eligible' AND NEW.trial_state = 'eligible' THEN
    RAISE EXCEPTION 'trial eligibility cannot be restored' USING ERRCODE = '55000';
  END IF;
  IF OLD.first_monthly_purchased AND NOT NEW.first_monthly_purchased THEN
    RAISE EXCEPTION 'first-month purchase cannot be undone' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER commercial_state_guard BEFORE UPDATE ON vie_app.commercial_state FOR EACH ROW EXECUTE FUNCTION vie_app.guard_commercial_state();

CREATE TABLE vie_app.payment_events (
  event_id BIGSERIAL PRIMARY KEY,
  order_id TEXT REFERENCES vie_app.payment_orders (order_id),
  kind TEXT NOT NULL CHECK (kind IN ('invoice_created', 'pre_checkout_approved', 'pre_checkout_declined', 'paid', 'refunded', 'flagged', 'expired')),
  telegram_payment_charge_id TEXT,
  amount_stars INTEGER,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER payment_events_append_only BEFORE UPDATE OR DELETE ON vie_app.payment_events FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE TABLE vie_app.notification_preferences (
  user_id TEXT PRIMARY KEY REFERENCES vie_app.users (user_id),
  alerts JSONB NOT NULL CHECK (jsonb_typeof(alerts) = 'object'),
  display JSONB NOT NULL CHECK (jsonb_typeof(display) = 'object'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE vie_app.watchlists (
  watchlist_id TEXT PRIMARY KEY CHECK (watchlist_id ~ '^wl_[0-9a-f]{24}$'),
  user_id TEXT NOT NULL REFERENCES vie_app.users (user_id),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  instruments JSONB NOT NULL CHECK (jsonb_typeof(instruments) = 'array' AND jsonb_array_length(instruments) <= 50),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
);

-- Inbound webhook updates: stored before the 200 is returned, processed once (AC-BOT-01).
CREATE TABLE vie_app.telegram_updates (
  update_id BIGINT PRIMARY KEY CHECK (update_id >= 0),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'processing', 'done', 'failed', 'ignored')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  locked_until TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  last_error TEXT
);
CREATE INDEX telegram_updates_pending_idx ON vie_app.telegram_updates (update_id) WHERE state IN ('pending', 'processing');

-- Per-user bot message outbox; dedupe_key makes every alert unique per recipient (AC-NOT-01).
CREATE TABLE vie_app.bot_messages (
  message_id BIGSERIAL PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE CHECK (char_length(dedupe_key) BETWEEN 3 AND 512),
  user_id TEXT REFERENCES vie_app.users (user_id),
  chat_id BIGINT NOT NULL,
  event TEXT NOT NULL,
  feature TEXT,
  priority TEXT NOT NULL CHECK (priority IN ('critical', 'high', 'medium', 'summary', 'reply')),
  body JSONB NOT NULL CHECK (jsonb_typeof(body) = 'object'),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'dead', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  not_before TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  telegram_message_id BIGINT,
  last_error TEXT,
  skip_reason TEXT,
  CHECK (state <> 'sent' OR sent_at IS NOT NULL),
  CHECK (state <> 'skipped' OR skip_reason IS NOT NULL)
);
CREATE INDEX bot_messages_due_idx ON vie_app.bot_messages (not_before, message_id) WHERE state IN ('pending', 'failed');

-- Fan-out bookkeeping: last alerted lifecycle state per published signal and alerted report snapshots.
CREATE TABLE vie_app.signal_alert_state (
  public_id TEXT PRIMARY KEY CHECK (public_id ~ '^sg_[0-9a-f]{24}$'),
  last_state TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE vie_app.report_alert_state (
  snapshot_public_id TEXT PRIMARY KEY CHECK (snapshot_public_id ~ '^rp_[0-9a-f]{24}$'),
  alerted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Stored flag overrides on top of contract defaults (absent row = contract default).
CREATE TABLE vie_app.feature_flags (
  flag_id TEXT PRIMARY KEY CHECK (flag_id ~ '^[a-z][a-z0-9_.]{2,63}$'),
  enabled BOOLEAN NOT NULL,
  reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 3 AND 500),
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Append-only audit trail (AC-ACC-04, AC-SEC-04).
CREATE TABLE vie_app.audit_log (
  audit_id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'admin', 'system', 'telegram', 'operator_cli')),
  actor_id TEXT,
  action TEXT NOT NULL CHECK (char_length(action) BETWEEN 3 AND 64),
  entity TEXT NOT NULL CHECK (char_length(entity) BETWEEN 2 AND 64),
  entity_id TEXT,
  request_id TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object')
);
CREATE INDEX audit_log_entity_idx ON vie_app.audit_log (entity, entity_id);
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON vie_app.audit_log FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- Product runtime role: read/write vie_app (no DELETE on audit or payment history), read-only on the vie_pub views.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    BEGIN
      CREATE ROLE vie_product_app NOLOGIN;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'vie_product_app not created (no CREATEROLE); create it and re-run the grants in docs/OPERATIONS.md';
    END;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT USAGE ON SCHEMA vie_app TO vie_product_app;
    GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA vie_app TO vie_product_app;
    GRANT DELETE ON vie_app.sessions, vie_app.watchlists, vie_app.telegram_updates, vie_app.user_roles, vie_app.bot_messages TO vie_product_app;
    REVOKE UPDATE ON vie_app.audit_log, vie_app.payment_events FROM vie_product_app;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA vie_app TO vie_product_app;
    GRANT USAGE ON SCHEMA vie_pub TO vie_product_app;
    GRANT SELECT ON vie_pub.v_signals, vie_pub.v_snapshots, vie_pub.v_methodology, vie_pub.v_status TO vie_product_app;
  END IF;
END;
$$;

INSERT INTO vie.schema_migrations (version) VALUES ('013_spatium_product');
