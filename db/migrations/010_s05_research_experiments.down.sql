-- Reverse migration 010 (disposable databases only).
DROP TABLE vie.research_experiment_results;
DROP FUNCTION vie.guard_experiment_result();
DROP TABLE vie.research_experiments;

DELETE FROM vie.schema_migrations WHERE version = '010_s05_research_experiments';
