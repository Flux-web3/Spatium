-- Migration 030 rollback: restore the previous two-retry budget without rewriting retry history.
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM vie.liquidity_assessments WHERE retry_count>2) THEN
   RAISE EXCEPTION 'cannot roll back retry budget while assessments have retry_count > 2';
 END IF;
END $$;
ALTER TABLE vie.liquidity_assessments DROP CONSTRAINT liquidity_assessments_retry_count_check;
ALTER TABLE vie.liquidity_assessments ADD CONSTRAINT liquidity_assessments_retry_count_check CHECK (retry_count BETWEEN 0 AND 2);
COMMENT ON COLUMN vie.liquidity_assessments.retry_count IS
 'Number of re-dispatched order-book snapshots after the initial assessment; capped at two retries.';
DELETE FROM vie.schema_migrations WHERE version='030_orderbook_retry_budget';
