-- Migration 012 direct-SQL enforcement (VIE-006 feature store and anomaly event store).
CREATE FUNCTION pg_temp.expect_reject(label TEXT, stmt TEXT, pattern TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    RAISE EXCEPTION 'SMOKE12_NOT_REJECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'SMOKE12_NOT_REJECTED' THEN RAISE EXCEPTION 'smoke_012 [%]: accepted but must be rejected', label;
    ELSIF SQLERRM !~ pattern THEN RAISE EXCEPTION 'smoke_012 [%]: wrong reason: %', label, SQLERRM; END IF;
  END;
END;
$$;

INSERT INTO vie.feature_definitions (definition_hash, feature_id, feature_version, feature_group, parameter_status, document, registered_by)
VALUES (repeat('a', 64), 'vie.smoke', '1', 'smoke', 'provisional', '{"featureId":"vie.smoke","version":"1","parameterStatus":"provisional","timeframes":["1m","1h"]}', 'smoke');
INSERT INTO vie.anomaly_policies (policy_hash, policy_id, policy_version, status, document, registered_by)
VALUES (repeat('b', 64), 'vie-anomaly', 'smoke-1', 'provisional', '{"version":"smoke-1","status":"provisional","use":"research_only","notificationAllowed":false}', 'smoke');

DO $$
DECLARE
  def TEXT := 'INSERT INTO vie.feature_definitions (definition_hash, feature_id, feature_version, feature_group, parameter_status, document, registered_by) VALUES (%L, ''vie.smoke'', %L, ''smoke'', ''provisional'', %L::jsonb, ''smoke'')';
  obs TEXT := 'INSERT INTO vie.feature_observations (observation_hash, identity_hash, definition_hash, feature_id, feature_version, engine_version, scope_key, scope, timeframe, observation_open_time, window_start, window_end, availability, reasons, feature_values, inputs, data_class, evidence_class) VALUES (%L, %L, %L, ''vie.smoke'', ''1'', ''e1'', ''s'', ''["s"]'', %L, ''2024-01-29T00:00Z'', ''2024-01-29T00:00Z'', ''2024-01-29T01:00Z'', %L, %L::jsonb, ''{}'', ''[]'', %L, %L)';
  pol TEXT := 'INSERT INTO vie.anomaly_policies (policy_hash, policy_id, policy_version, status, document, registered_by) VALUES (repeat(''c'', 64), ''p'', ''smoke-2'', ''provisional'', %L::jsonb, ''smoke'')';
  ev TEXT := 'INSERT INTO vie.anomaly_events (event_id, idempotency_key, revision, anomaly_class, anomaly_kind, scope_key, scope, timeframe, start_open_time, policy_hash, registry_hash, direction, severity, confidence, magnitude, detection_evidence, detection_evidence_hash, evidence_class, notification_state, limitations, corrects_event_id) VALUES (%L, %L, %s, %L, %L, ''s'', ''["s"]'', ''1h'', ''2024-01-29T00:00Z'', repeat(''b'', 64), repeat(''d'', 64), ''up'', ''low'', ''limited'', ''1'', ''["x"]'', repeat(''e'', 64), ''fixture_not_evidence'', %L, ''["fixture"]'', %L)';
  hist TEXT := 'INSERT INTO vie.anomaly_event_history (event_id, seq, from_state, to_state, observation_open_time, reason, evidence, entry_hash) VALUES (%L, %s, %L, %L, %L, ''r'', ''[]'', repeat(''f'', 64))';
BEGIN
  -- Definitions
  PERFORM pg_temp.expect_reject('1d timeframe', format(def, repeat('1', 64), '2', '{"featureId":"vie.smoke","version":"2","parameterStatus":"provisional","timeframes":["1d"]}'), 'check constraint');
  PERFORM pg_temp.expect_reject('document/column mismatch', format(def, repeat('1', 64), '2', '{"featureId":"vie.other","version":"2","parameterStatus":"provisional","timeframes":["1h"]}'), 'check constraint');
  PERFORM pg_temp.expect_reject('duplicate feature version', format(def, repeat('1', 64), '1', '{"featureId":"vie.smoke","version":"1","parameterStatus":"provisional","timeframes":["1h"]}'), 'duplicate key');
  EXECUTE format(def, repeat('2', 64), '2', '{"featureId":"vie.smoke","version":"2","parameterStatus":"provisional","timeframes":["1h"]}'); -- versions coexist
  PERFORM pg_temp.expect_reject('approved definition without approval record', 'INSERT INTO vie.feature_definitions (definition_hash, feature_id, feature_version, feature_group, parameter_status, document, registered_by) VALUES (repeat(''3'', 64), ''vie.smoke'', ''3'', ''smoke'', ''approved'', ''{"featureId":"vie.smoke","version":"3","parameterStatus":"approved","timeframes":["1h"]}'', ''smoke'')', 'check constraint');
  PERFORM pg_temp.expect_reject('definition rewrite', 'UPDATE vie.feature_definitions SET feature_group = ''x''', 'append-only');
  -- Observations
  EXECUTE format(obs, repeat('3', 64), repeat('4', 64), repeat('a', 64), '1h', 'available', '[]', 'fixture', 'fixture_not_evidence');
  PERFORM pg_temp.expect_reject('same identity twice', format(obs, repeat('5', 64), repeat('4', 64), repeat('a', 64), '1h', 'available', '[]', 'fixture', 'fixture_not_evidence'), 'duplicate key');
  PERFORM pg_temp.expect_reject('unknown definition', format(obs, repeat('5', 64), repeat('6', 64), repeat('9', 64), '1h', 'available', '[]', 'fixture', 'fixture_not_evidence'), 'foreign key');
  PERFORM pg_temp.expect_reject('unavailable without reason', format(obs, repeat('5', 64), repeat('6', 64), repeat('a', 64), '1h', 'stale_input', '[]', 'fixture', 'fixture_not_evidence'), 'check constraint');
  PERFORM pg_temp.expect_reject('fixture labelled real', format(obs, repeat('5', 64), repeat('6', 64), repeat('a', 64), '1h', 'available', '[]', 'fixture', 'real_data_research_not_validated'), 'check constraint');
  PERFORM pg_temp.expect_reject('exchange labelled fixture', format(obs, repeat('5', 64), repeat('6', 64), repeat('a', 64), '1h', 'available', '[]', 'exchange', 'fixture_not_evidence'), 'check constraint');
  PERFORM pg_temp.expect_reject('1d observation', format(obs, repeat('5', 64), repeat('6', 64), repeat('a', 64), '1d', 'available', '[]', 'fixture', 'fixture_not_evidence'), 'check constraint|does not support timeframe 1d');
  PERFORM pg_temp.expect_reject('timeframe the definition lacks', format(obs, repeat('5', 64), repeat('6', 64), repeat('a', 64), '4h', 'available', '[]', 'fixture', 'fixture_not_evidence'), 'does not support');
  PERFORM pg_temp.expect_reject('unknown availability', format(obs, repeat('5', 64), repeat('6', 64), repeat('a', 64), '1h', 'probably_fine', '[]', 'fixture', 'fixture_not_evidence'), 'check constraint');
  PERFORM pg_temp.expect_reject('observation rewrite', 'UPDATE vie.feature_observations SET availability = ''stale_input''', 'append-only');
  PERFORM pg_temp.expect_reject('observation delete', 'DELETE FROM vie.feature_observations', 'append-only');
  -- Policies
  PERFORM pg_temp.expect_reject('notifying policy', format(pol, '{"version":"smoke-2","status":"provisional","use":"research_only","notificationAllowed":true}'), 'check constraint');
  PERFORM pg_temp.expect_reject('approved policy without approval record', 'INSERT INTO vie.anomaly_policies (policy_hash, policy_id, policy_version, status, document, registered_by) VALUES (repeat(''c'', 64), ''p'', ''smoke-3'', ''approved'', ''{"version":"smoke-3","status":"approved","use":"research_only","notificationAllowed":false}'', ''smoke'')', 'check constraint');
  PERFORM pg_temp.expect_reject('policy rewrite', 'UPDATE vie.anomaly_policies SET status = ''approved''', 'append-only');
  -- Events
  PERFORM pg_temp.expect_reject('notification state', format(ev, repeat('1', 64), repeat('7', 64), 1, 'isolated_volume_spike', 'market', 'sent', NULL), 'check constraint');
  PERFORM pg_temp.expect_reject('data quality as market', format(ev, repeat('1', 64), repeat('7', 64), 1, 'ingestion_integrity_warning', 'market', 'suppressed_research_only', NULL), 'check constraint');
  PERFORM pg_temp.expect_reject('unknown class', format(ev, repeat('1', 64), repeat('7', 64), 1, 'pump_detected', 'market', 'suppressed_research_only', NULL), 'check constraint');
  PERFORM pg_temp.expect_reject('revision 2 without correction link', format(ev, repeat('1', 64), repeat('7', 64), 2, 'isolated_volume_spike', 'market', 'suppressed_research_only', NULL), 'check constraint');
  -- A history-less event is rejected at commit (deferred); emulate commit with SET CONSTRAINTS IMMEDIATE inside a subtransaction.
  PERFORM pg_temp.expect_reject('event without history', format(ev, repeat('1', 64), repeat('7', 64), 1, 'isolated_volume_spike', 'market', 'suppressed_research_only', NULL) || '; SET CONSTRAINTS vie.anomaly_events_require_history IMMEDIATE', 'has no history');
  SET CONSTRAINTS vie.anomaly_events_require_history DEFERRED;
  EXECUTE format(ev, repeat('1', 64), repeat('7', 64), 1, 'isolated_volume_spike', 'market', 'suppressed_research_only', NULL);
  PERFORM pg_temp.expect_reject('first entry not detected', format(hist, repeat('1', 64), 1, NULL, 'updated', '2024-01-29T00:00Z'), 'check constraint|Illegal anomaly transition none -> updated');
  EXECUTE format(hist, repeat('1', 64), 1, NULL, 'detected', '2024-01-29T00:00Z');
  PERFORM pg_temp.expect_reject('sequence gap', format(hist, repeat('1', 64), 3, 'detected', 'updated', '2024-01-29T01:00Z'), 'does not follow');
  PERFORM pg_temp.expect_reject('wrong from_state', format(hist, repeat('1', 64), 2, 'suppressed', 'updated', '2024-01-29T01:00Z'), 'does not match');
  PERFORM pg_temp.expect_reject('going back in time', format(hist, repeat('1', 64), 2, 'detected', 'updated', '2023-12-31T00:00Z'), 'precedes');
  PERFORM pg_temp.expect_reject('direct projection update', 'UPDATE vie.anomaly_events SET current_state = ''resolved''', 'appended history');
  PERFORM pg_temp.expect_reject('event delete', 'DELETE FROM vie.anomaly_events', 'never deleted');
  EXECUTE format(hist, repeat('1', 64), 2, 'detected', 'resolved', '2024-01-29T02:00Z');
  PERFORM pg_temp.expect_reject('market update after resolution', format(hist, repeat('1', 64), 3, 'resolved', 'updated', '2024-01-29T03:00Z'), 'Illegal anomaly transition');
  PERFORM pg_temp.expect_reject('history rewrite', 'UPDATE vie.anomaly_event_history SET reason = ''x''', 'append-only');
  PERFORM pg_temp.expect_reject('second active revision', format(ev, repeat('8', 64), repeat('7', 64), 2, 'isolated_volume_spike', 'market', 'suppressed_research_only', repeat('1', 64)), 'duplicate key');
  -- Correction: a resolved revision may be retracted, after which a new revision can be active; nothing follows a retraction.
  EXECUTE format(hist, repeat('1', 64), 3, 'resolved', 'retracted', '2024-01-29T02:00Z');
  PERFORM pg_temp.expect_reject('transition out of retracted', format(hist, repeat('1', 64), 4, 'retracted', 'updated', '2024-01-29T03:00Z'), 'Illegal anomaly transition');
  PERFORM pg_temp.expect_reject('revision 2 linked to nothing', format(ev, repeat('8', 64), repeat('7', 64), 2, 'isolated_volume_spike', 'market', 'suppressed_research_only', repeat('9', 64)), 'foreign key');
  EXECUTE format(ev, repeat('8', 64), repeat('7', 64), 2, 'isolated_volume_spike', 'market', 'suppressed_research_only', repeat('1', 64));
  EXECUTE format(hist, repeat('8', 64), 1, NULL, 'detected', '2024-01-29T00:00Z');
  IF vie.anomaly_projection_mismatch(repeat('8', 64)) IS NOT NULL THEN RAISE EXCEPTION 'smoke_012: projection mismatch (revision 2)'; END IF;
  IF vie.anomaly_projection_mismatch(repeat('1', 64)) IS NOT NULL THEN RAISE EXCEPTION 'smoke_012: projection mismatch'; END IF;
  IF (SELECT current_state FROM vie.anomaly_events WHERE event_id = repeat('1', 64)) <> 'retracted' THEN RAISE EXCEPTION 'smoke_012: projection not maintained'; END IF;
  PERFORM pg_temp.expect_reject('evidence for unknown observation', 'INSERT INTO vie.anomaly_event_evidence VALUES (repeat(''1'', 64), repeat(''9'', 64), ''detection'')', 'foreign key');
  INSERT INTO vie.anomaly_event_evidence VALUES (repeat('1', 64), repeat('3', 64), 'detection');
END;
$$;
