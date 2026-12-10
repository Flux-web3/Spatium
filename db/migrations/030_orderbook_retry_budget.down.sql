-- Migration 030 rollback: restore the previous two-retry budget.
ALTER TABLE vie.liquidity_assessments DROP CONSTRAINT liquidity_assessments_retry_count_check;
ALTER TABLE vie.liquidity_assessments ADD CONSTRAINT liquidity_assessments_retry_count_check CHECK (retry_count BETWEEN 0 AND 2);
UPDATE vie.liquidity_assessments SET retry_count=2 WHERE retry_count>2;
COMMENT ON COLUMN vie.liquidity_assessments.retry_count IS
 'Number of re-dispatched order-book snapshots after the initial assessment; capped at two retries.';
