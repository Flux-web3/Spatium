-- Migration 033: smooth Bybit request bursts and apply exponential backoff on retCode 10006.
UPDATE vie.scan_venues SET max_requests_per_tick=3, updated_at=now()
 WHERE venue='bybit' AND max_requests_per_tick>3;
CREATE OR REPLACE FUNCTION vie.scan_venue_failure(p_venue text, p_product text, p_status integer, p_error text, p_retry_after text)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_failures INTEGER;
  v_backoff INTERVAL;
BEGIN
  UPDATE vie.scan_venues SET consecutive_failures = consecutive_failures + 1, responses_failed = responses_failed + 1,
         last_error = left(p_error, 300), last_error_at = now(), updated_at = now()
   WHERE venue = p_venue AND product_type = p_product RETURNING consecutive_failures INTO v_failures;
  v_backoff := CASE
    WHEN p_status IN (403, 451) THEN interval '1 hour'
    WHEN p_status = 418 THEN interval '30 minutes'
    WHEN p_status = 429 OR p_error LIKE 'bybit_ret_10006%' THEN
      least(interval '30 minutes', greatest(interval '1 minute',
        CASE WHEN p_retry_after ~ '^[0-9]{1,5}
    ELSE least(interval '30 minutes', make_interval(secs => 30 * power(2, least(v_failures - 1, 6))::integer))
  END;
  UPDATE vie.scan_venues SET backoff_until = now() + v_backoff, status = 'backoff'
   WHERE venue = p_venue AND product_type = p_product;
  PERFORM vie.scan_log_event(p_venue, p_product, CASE WHEN v_failures >= 3 THEN 'error' ELSE 'warn' END, 'request_failed',
    jsonb_build_object('status', p_status, 'error', left(p_error, 300), 'backoffSeconds', extract(epoch FROM v_backoff)::integer, 'consecutiveFailures', v_failures));
END;
$function$
 THEN make_interval(secs => p_retry_after::integer) ELSE interval '0' END,
        make_interval(secs => 60 * power(2, least(v_failures - 1, 5))::integer)))
    ELSE least(interval '30 minutes', make_interval(secs => 30 * power(2, least(v_failures - 1, 6))::integer))
  END;
  UPDATE vie.scan_venues SET backoff_until = now() + v_backoff, status = 'backoff'
   WHERE venue = p_venue AND product_type = p_product;
  PERFORM vie.scan_log_event(p_venue, p_product, CASE WHEN v_failures >= 3 THEN 'error' ELSE 'warn' END, 'request_failed',
    jsonb_build_object('status', p_status, 'error', left(p_error, 300), 'backoffSeconds', extract(epoch FROM v_backoff)::integer, 'consecutiveFailures', v_failures));
END;
$function$;

REVOKE ALL ON FUNCTION vie.scan_venue_failure(TEXT,TEXT,INTEGER,TEXT,TEXT) FROM PUBLIC;
INSERT INTO vie.schema_migrations(version) VALUES ('033_bybit_rate_limit_adaptation');
