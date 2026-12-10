-- Migration 029: bounded clock skew without relaxing stale-book protection.
\set ON_ERROR_STOP on

DO $$
DECLARE
  v_assess TEXT;
BEGIN
  v_assess:=pg_get_functiondef('vie.liquidity_assess_and_publish(uuid,jsonb,timestamp with time zone,text)'::regprocedure);
  IF position('book_age < -250' IN v_assess)=0 THEN
    RAISE EXCEPTION 'fresh exchange books must tolerate no more than 250ms future clock skew';
  END IF;
  IF position('GREATEST(book_age,0)>policy.max_book_age_ms' IN v_assess)=0 THEN
    RAISE EXCEPTION 'future-skew clamping must not relax the configured maximum book age';
  END IF;
  IF position('GREATEST(book_age,0)' IN v_assess)=0 THEN
    RAISE EXCEPTION 'persisted book age must never be negative';
  END IF;
  IF position('FUTURE_BOOK_TIMESTAMP' IN v_assess)=0 OR position('STALE_BOOK' IN v_assess)=0 THEN
    RAISE EXCEPTION 'materially future-dated and stale books must remain unverified';
  END IF;
END
$$;
