-- Reverse migration 012 (disposable databases only): drops the VIE-006 feature store and anomaly event store.
DROP FUNCTION vie.anomaly_projection_mismatch(TEXT);
DROP TABLE vie.anomaly_event_evidence;
DROP TABLE vie.anomaly_event_history;
DROP FUNCTION vie.apply_anomaly_history();
DROP TABLE vie.anomaly_events;
DROP FUNCTION vie.check_anomaly_event_started();
DROP FUNCTION vie.protect_anomaly_event();
DROP TABLE vie.anomaly_policies;
DROP TABLE vie.feature_observations;
DROP FUNCTION vie.guard_feature_observation();
DROP TABLE vie.feature_definitions;
DELETE FROM vie.schema_migrations WHERE version = '012_vie_feature_store';
