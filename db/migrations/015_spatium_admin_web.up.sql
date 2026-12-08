-- Migration 015: SPATIUM admin website and coupon codes (Stage 12).
--
-- The admin panel moves out of the Telegram Mini App to its own website (/admin on the product service).
-- Staff sign in with Telegram (OpenID Connect) or with a GitHub account linked to their SPATIUM user.
-- Only token hashes are stored. Coupon codes belong to a promotion and grant Pro access for a number of days;
-- they never take or discount a payment (payments are switched off). Admins can edit a coupon's terms (Pro days,
-- maximum redemptions, start and end, promotion, note) and pause or resume it; the code itself never changes.

-- External sign-in accounts linked to a SPATIUM user. Telegram sign-in uses vie_app.telegram_identities.
CREATE TABLE vie_app.admin_identities (
  provider TEXT NOT NULL CHECK (provider IN ('github')),
  subject TEXT NOT NULL CHECK (subject ~ '^[1-9][0-9]{0,19}$'),
  user_id TEXT NOT NULL REFERENCES vie_app.users (user_id),
  login TEXT CHECK (login IS NULL OR login ~ '^[A-Za-z0-9-]{1,39}$'),
  linked_at TIMESTAMPTZ NOT NULL,
  linked_by TEXT NOT NULL CHECK (char_length(linked_by) BETWEEN 1 AND 128),
  PRIMARY KEY (provider, subject),
  UNIQUE (provider, user_id)
);

-- Admin website sessions: an HttpOnly cookie holds the token, the database holds its SHA-256.
CREATE TABLE vie_app.admin_sessions (
  token_hash TEXT PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id TEXT NOT NULL REFERENCES vie_app.users (user_id),
  provider TEXT NOT NULL CHECK (provider IN ('telegram', 'github')),
  created_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  user_agent TEXT CHECK (user_agent IS NULL OR char_length(user_agent) <= 200),
  revoked_at TIMESTAMPTZ,
  revoke_reason TEXT,
  CHECK (last_seen_at >= created_at),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE INDEX admin_sessions_user_idx ON vie_app.admin_sessions (user_id) WHERE revoked_at IS NULL;

-- Pending sign-ins (OAuth state + PKCE). Bound to the browser that started them; single use; ten minutes.
CREATE TABLE vie_app.admin_login_requests (
  state_hash TEXT PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  binding_hash TEXT NOT NULL CHECK (binding_hash ~ '^[0-9a-f]{64}$'),
  provider TEXT NOT NULL CHECK (provider IN ('telegram', 'github')),
  purpose TEXT NOT NULL CHECK (purpose IN ('login', 'link')),
  link_user_id TEXT REFERENCES vie_app.users (user_id),
  code_verifier TEXT NOT NULL CHECK (code_verifier ~ '^[A-Za-z0-9_-]{43,128}$'),
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes'),
  CHECK ((purpose = 'link') = (link_user_id IS NOT NULL))
);

-- Coupon codes: Pro access for pro_days days from redemption. No payment and no discount. Edits apply to future
-- redemptions only; access already granted keeps its end date.
CREATE TABLE vie_app.coupons (
  coupon_id TEXT PRIMARY KEY CHECK (coupon_id ~ '^cpn_[0-9a-f]{24}$'),
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{2,30}[A-Z0-9]$'),
  promotion TEXT NOT NULL CHECK (char_length(btrim(promotion)) BETWEEN 1 AND 80),
  pro_days INTEGER NOT NULL CHECK (pro_days BETWEEN 1 AND 366),
  max_redemptions INTEGER CHECK (max_redemptions IS NULL OR max_redemptions BETWEEN 1 AND 1000000),
  redeemed_count INTEGER NOT NULL DEFAULT 0 CHECK (redeemed_count >= 0),
  valid_from TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ,
  note TEXT CHECK (note IS NULL OR char_length(note) <= 200),
  created_by TEXT NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 128),
  created_at TIMESTAMPTZ NOT NULL,
  updated_by TEXT CHECK (updated_by IS NULL OR char_length(updated_by) BETWEEN 1 AND 128),
  updated_at TIMESTAMPTZ,
  -- Paused coupons accept no redemptions until resumed.
  disabled_at TIMESTAMPTZ,
  disabled_by TEXT,
  disable_reason TEXT,
  CHECK (valid_until IS NULL OR valid_until > valid_from),
  CHECK ((updated_at IS NULL) = (updated_by IS NULL)),
  CHECK (max_redemptions IS NULL OR redeemed_count <= max_redemptions),
  CHECK ((disabled_at IS NULL) = (disabled_by IS NULL) AND (disabled_at IS NULL) = (disable_reason IS NULL))
);

-- One redemption per user per coupon; each redemption is backed by exactly one promotional grant.
CREATE TABLE vie_app.coupon_redemptions (
  coupon_id TEXT NOT NULL REFERENCES vie_app.coupons (coupon_id),
  user_id TEXT NOT NULL REFERENCES vie_app.users (user_id),
  grant_id TEXT NOT NULL UNIQUE REFERENCES vie_app.entitlement_grants (grant_id),
  redeemed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (coupon_id, user_id)
);
CREATE INDEX coupon_redemptions_user_idx ON vie_app.coupon_redemptions (user_id);
CREATE INDEX coupons_promotion_idx ON vie_app.coupons (lower(promotion));

-- Bounded guessing: refused redemptions per user per hour are counted from the audit log.
CREATE INDEX audit_log_redeem_refusals_idx ON vie_app.audit_log (actor_id, at) WHERE action = 'coupon.redeem_refused';

-- A coupon's identity (id, code, creator) never changes and it is never deleted (redemptions and the audit log
-- refer to it); its terms may be edited and it may be paused and resumed. The counter only increases.
CREATE FUNCTION vie_app.guard_coupon_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'coupons are never deleted; pause them instead' USING ERRCODE = '55000';
  END IF;
  IF (NEW.coupon_id, NEW.code, NEW.created_by, NEW.created_at) IS DISTINCT FROM (OLD.coupon_id, OLD.code, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a coupon code and its creation record are immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.redeemed_count < OLD.redeemed_count THEN
    RAISE EXCEPTION 'the redemption counter only increases' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER coupons_guard BEFORE UPDATE OR DELETE ON vie_app.coupons FOR EACH ROW EXECUTE FUNCTION vie_app.guard_coupon_update();

-- Retention (pg_cron, hourly): migration 014's rules plus admin sessions (7 days after last use or revocation)
-- and sign-in requests (1 day after expiry).
CREATE OR REPLACE FUNCTION vie_app.retention_prune() RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_updates INTEGER;
  v_sessions INTEGER;
  v_messages INTEGER;
  v_admin_sessions INTEGER;
  v_logins INTEGER;
BEGIN
  DELETE FROM vie_app.telegram_updates WHERE state IN ('done', 'ignored', 'failed') AND processed_at < now() - interval '14 days';
  GET DIAGNOSTICS v_updates = ROW_COUNT;
  DELETE FROM vie_app.sessions WHERE COALESCE(revoked_at, last_seen_at) < now() - interval '7 days';
  GET DIAGNOSTICS v_sessions = ROW_COUNT;
  DELETE FROM vie_app.bot_messages WHERE state IN ('sent', 'skipped', 'dead') AND created_at < now() - interval '30 days';
  GET DIAGNOSTICS v_messages = ROW_COUNT;
  DELETE FROM vie_app.admin_sessions WHERE COALESCE(revoked_at, last_seen_at) < now() - interval '7 days';
  GET DIAGNOSTICS v_admin_sessions = ROW_COUNT;
  DELETE FROM vie_app.admin_login_requests WHERE expires_at < now() - interval '1 day';
  GET DIAGNOSTICS v_logins = ROW_COUNT;
  RETURN jsonb_build_object('prunedUpdates', v_updates, 'prunedSessions', v_sessions, 'prunedMessages', v_messages,
    'prunedAdminSessions', v_admin_sessions, 'prunedLoginRequests', v_logins);
END;
$$;
REVOKE ALL ON FUNCTION vie_app.retention_prune() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_product_app') THEN
    GRANT SELECT, INSERT, UPDATE ON vie_app.admin_identities, vie_app.admin_sessions, vie_app.admin_login_requests,
      vie_app.coupons, vie_app.coupon_redemptions TO vie_product_app;
    -- Unlinking a GitHub account deletes its row (the audit log keeps the record).
    GRANT DELETE ON vie_app.admin_identities TO vie_product_app;
  END IF;
END;
$$;

INSERT INTO vie.schema_migrations (version) VALUES ('015_spatium_admin_web');
