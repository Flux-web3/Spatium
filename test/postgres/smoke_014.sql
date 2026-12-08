-- Migration 014 direct-SQL enforcement (free-tier intake). Synthetic values only.
CREATE FUNCTION pg_temp.expect_reject(label TEXT, stmt TEXT, pattern TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    RAISE EXCEPTION 'SMOKE14_NOT_REJECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'SMOKE14_NOT_REJECTED' THEN RAISE EXCEPTION 'smoke_014 [%]: accepted but must be rejected', label;
    ELSIF SQLERRM !~ pattern THEN RAISE EXCEPTION 'smoke_014 [%]: wrong reason: %', label, SQLERRM; END IF;
  END;
END;
$$;

DO $$
DECLARE
  v_secret TEXT := repeat('s', 43);
BEGIN
  -- Fail closed: no hash stored, so every secret is refused and nothing is written.
  IF vie_app.intake_telegram_update(v_secret, '{"update_id": 1}'::jsonb) <> 'unauthorized' THEN
    RAISE EXCEPTION 'smoke_014: intake accepted a secret with no stored hash';
  END IF;
  UPDATE vie_app.runtime_settings SET value = encode(sha256(convert_to(v_secret, 'UTF8')), 'hex') WHERE key = 'telegram_webhook_secret_sha256';
  IF vie_app.intake_telegram_update(v_secret, '{"update_id": 1}'::jsonb) <> 'stored' THEN RAISE EXCEPTION 'smoke_014: valid update not stored'; END IF;
  IF vie_app.intake_telegram_update(v_secret, '{"update_id": 1}'::jsonb) <> 'duplicate' THEN RAISE EXCEPTION 'smoke_014: replay not detected'; END IF;
  IF vie_app.intake_telegram_update(repeat('t', 43), '{"update_id": 2}'::jsonb) <> 'unauthorized' THEN RAISE EXCEPTION 'smoke_014: wrong secret accepted'; END IF;
  IF vie_app.intake_telegram_update(v_secret, '{"update_id": 1.5}'::jsonb) <> 'invalid' THEN RAISE EXCEPTION 'smoke_014: fractional update_id accepted'; END IF;
  IF (SELECT updates FROM vie_app.due_work()) <> 1 THEN RAISE EXCEPTION 'smoke_014: due_work does not count the pending update'; END IF;
  -- No pg_net in plain PostgreSQL: the wake request is a no-op.
  IF vie_app.request_wake('smoke') THEN RAISE EXCEPTION 'smoke_014: wake reported success without pg_net'; END IF;
  IF vie_app.wake_if_work_due() !~ '^debounced:updates=1' THEN RAISE EXCEPTION 'smoke_014: backstop result unexpected'; END IF;
END;
$$;

SELECT pg_temp.expect_reject('wake_url must be the https health path',
  $$UPDATE vie_app.runtime_settings SET value = 'https://example.org/admin' WHERE key = 'wake_url'$$, 'runtime_settings');
SELECT pg_temp.expect_reject('wake_url must be https',
  $$UPDATE vie_app.runtime_settings SET value = 'http://example.org/api/app/v1/health' WHERE key = 'wake_url'$$, 'runtime_settings');
SELECT pg_temp.expect_reject('secret hash must be 64 hex characters',
  $$UPDATE vie_app.runtime_settings SET value = 'not-a-hash' WHERE key = 'telegram_webhook_secret_sha256'$$, 'runtime_settings');
SELECT pg_temp.expect_reject('unknown setting key',
  $$INSERT INTO vie_app.runtime_settings (key, value) VALUES ('anything', 'x')$$, 'runtime_settings');
UPDATE vie_app.runtime_settings SET value = 'https://spatium.example.org/api/app/v1/health' WHERE key = 'wake_url';

-- Leave no fixture rows behind for the down/up cycle.
DELETE FROM vie_app.telegram_updates WHERE update_id = 1;
