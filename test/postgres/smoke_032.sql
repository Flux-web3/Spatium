-- Migration 032: least-privilege baseline persistence grants.
\set ON_ERROR_STOP on
DO $test$
BEGIN
 IF NOT has_table_privilege('vie_engine','vie.baseline_policies','SELECT,INSERT') THEN
   RAISE EXCEPTION 'vie_engine needs SELECT,INSERT on baseline_policies';
 END IF;
 IF NOT has_table_privilege('vie_engine','vie.volume_baseline_observations','SELECT,INSERT') THEN
   RAISE EXCEPTION 'vie_engine needs SELECT,INSERT on volume_baseline_observations';
 END IF;
 IF has_schema_privilege('vie_product_app','vie','USAGE') THEN
   RAISE EXCEPTION 'product runtime must remain denied schema vie access';
 END IF;
END $test$;
