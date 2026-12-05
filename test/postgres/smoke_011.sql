-- Migration 011 direct-SQL enforcement: the aggressor breakdown either reconciles exactly or is rejected.
-- No NULL component can make the CHECK evaluate to UNKNOWN (which PostgreSQL would accept).
CREATE FUNCTION pg_temp.expect_reject(label TEXT, stmt TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    RAISE EXCEPTION 'SMOKE11_NOT_REJECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'SMOKE11_NOT_REJECTED' THEN RAISE EXCEPTION 'smoke_011 [%]: accepted but must be rejected', label;
    ELSIF SQLERRM !~ 'market_aggregates_aggressor_breakdown_consistent' THEN RAISE EXCEPTION 'smoke_011 [%]: wrong reason: %', label, SQLERRM; END IF;
  END;
END;
$$;

DO $$
DECLARE
  id UUID;
  q NUMERIC;
  n BIGINT;
  -- Template: status, buy, sell, unknown, buy count, sell count, unknown count, taker buy, taker sell (SQL expressions).
  upd TEXT := 'UPDATE vie.market_aggregates_1m SET aggressor_classification_status = %s, aggressor_buy_quote_turnover = %s, aggressor_sell_quote_turnover = %s,
    aggressor_unknown_quote_turnover = %s, aggressor_buy_trade_count = %s, aggressor_sell_trade_count = %s, aggressor_unknown_trade_count = %s,
    taker_buy_quote_turnover = %s, taker_sell_quote_turnover = %s WHERE aggregate_id = %L';
BEGIN
  SELECT aggregate_id, quote_turnover, trade_count INTO id, q, n FROM vie.market_aggregates_1m
   WHERE provenance = 'trade_derived' AND quote_turnover > 0 AND trade_count >= 2 ORDER BY window_start LIMIT 1;
  IF id IS NULL THEN RAISE EXCEPTION 'smoke_011: no trade-derived aggregate with turnover to test against'; END IF;

  -- Accepted: complete breakdowns, including a zero known side (all buyer-initiated, then all seller-initiated, then mixed).
  EXECUTE format(upd, '''complete''', '0', 'quote_turnover', '0', '0', 'trade_count', '0', '0', 'quote_turnover', id);
  EXECUTE format(upd, '''complete''', 'quote_turnover - 1', '1', '0', 'trade_count - 1', '1', '0', 'quote_turnover - 1', '1', id);
  EXECUTE format(upd, '''complete''', 'quote_turnover', '0', '0', 'trade_count', '0', '0', 'quote_turnover', '0', id);

  -- complete: each NULL trade-count component is rejected (no UNKNOWN loophole).
  PERFORM pg_temp.expect_reject('complete, buy count NULL', format(upd, '''complete''', 'quote_turnover', '0', '0', 'NULL', '0', '0', 'quote_turnover', '0', id));
  PERFORM pg_temp.expect_reject('complete, sell count NULL', format(upd, '''complete''', 'quote_turnover', '0', '0', 'trade_count', 'NULL', '0', 'quote_turnover', '0', id));
  PERFORM pg_temp.expect_reject('complete, unknown count NULL', format(upd, '''complete''', 'quote_turnover', '0', '0', 'trade_count', '0', 'NULL', 'quote_turnover', '0', id));
  -- complete: each NULL quote component is rejected.
  PERFORM pg_temp.expect_reject('complete, sell quote NULL', format(upd, '''complete''', 'quote_turnover', 'NULL', '0', 'trade_count', '0', '0', 'quote_turnover', '0', id));
  PERFORM pg_temp.expect_reject('complete, buy quote NULL', format(upd, '''complete''', 'NULL', '0', '0', 'trade_count', '0', '0', 'quote_turnover', '0', id));
  PERFORM pg_temp.expect_reject('complete, unknown quote NULL', format(upd, '''complete''', 'quote_turnover', '0', 'NULL', 'trade_count', '0', '0', 'quote_turnover', '0', id));
  -- complete: inconsistent classification by count or by amount.
  PERFORM pg_temp.expect_reject('complete with an unknown trade', format(upd, '''complete''', 'quote_turnover', '0', '0', 'trade_count - 1', '0', '1', 'quote_turnover', '0', id));
  PERFORM pg_temp.expect_reject('complete with unknown amount but zero unknown trades', format(upd, '''complete''', 'quote_turnover / 2', '0', 'quote_turnover / 2', 'trade_count', '0', '0', 'quote_turnover / 2', '0', id));
  PERFORM pg_temp.expect_reject('counts do not sum to trade_count', format(upd, '''complete''', 'quote_turnover', '0', '0', 'trade_count + 1', '0', '0', 'quote_turnover', '0', id));
  PERFORM pg_temp.expect_reject('amounts do not sum to quote_turnover', format(upd, '''complete''', 'quote_turnover + 1', '0', '0', 'trade_count', '0', '0', 'quote_turnover + 1', '0', id));
  -- complete: the legacy taker columns are two-valued (present and equal), never NULL.
  PERFORM pg_temp.expect_reject('complete, taker sell NULL', format(upd, '''complete''', 'quote_turnover', '0', '0', 'trade_count', '0', '0', 'quote_turnover', 'NULL', id));
  PERFORM pg_temp.expect_reject('complete, taker buy NULL', format(upd, '''complete''', 'quote_turnover', '0', '0', 'trade_count', '0', '0', 'NULL', '0', id));
  PERFORM pg_temp.expect_reject('complete, both taker NULL', format(upd, '''complete''', 'quote_turnover', '0', '0', 'trade_count', '0', '0', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('complete, taker disagrees', format(upd, '''complete''', 'quote_turnover', '0', '0', 'trade_count', '0', '0', '0', 'quote_turnover', id));

  -- Accepted: partial breakdowns. Everything unclassified; a known part plus an unclassified part; and a zero-turnover
  -- unknown trade, which is still an unknown trade (never inferred to be complete from a zero amount).
  EXECUTE format(upd, '''partial''', 'quote_turnover - 1', '0', '1', 'trade_count - 1', '0', '1', 'NULL', 'NULL', id);
  EXECUTE format(upd, '''partial''', 'quote_turnover', '0', '0', 'trade_count - 1', '0', '1', 'NULL', 'NULL', id);
  PERFORM pg_temp.expect_reject('zero-turnover unknown trade labelled complete', format(upd, '''complete''', 'quote_turnover', '0', '0', 'trade_count - 1', '0', '1', 'quote_turnover', '0', id));
  EXECUTE format(upd, '''partial''', '0', '0', 'quote_turnover', '0', '0', 'trade_count', 'NULL', 'NULL', id);
  PERFORM pg_temp.expect_reject('partial, buy count NULL', format(upd, '''partial''', '0', '0', 'quote_turnover', 'NULL', '0', 'trade_count', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('partial, sell count NULL', format(upd, '''partial''', '0', '0', 'quote_turnover', '0', 'NULL', 'trade_count', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('partial, unknown count NULL', format(upd, '''partial''', '0', '0', 'quote_turnover', '0', '0', 'NULL', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('partial without an unknown trade', format(upd, '''partial''', 'quote_turnover', '0', '0', 'trade_count', '0', '0', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('partial, buy quote NULL', format(upd, '''partial''', 'NULL', '0', 'quote_turnover', '0', '0', 'trade_count', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('partial, sell quote NULL', format(upd, '''partial''', '0', 'NULL', 'quote_turnover', '0', '0', 'trade_count', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('partial, unknown quote NULL', format(upd, '''partial''', 'quote_turnover', '0', 'NULL', 'trade_count - 1', '0', '1', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('partial, amounts do not sum', format(upd, '''partial''', '0', '0', 'quote_turnover + 1', '0', '0', 'trade_count', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('partial, counts do not sum', format(upd, '''partial''', '0', '0', 'quote_turnover', '0', '0', 'trade_count + 1', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('partial with taker sell only', format(upd, '''partial''', '0', '0', 'quote_turnover', '0', '0', 'trade_count', 'NULL', '0', id));
  PERFORM pg_temp.expect_reject('partial with taker buy only', format(upd, '''partial''', '0', '0', 'quote_turnover', '0', '0', 'trade_count', '0', 'NULL', id));
  PERFORM pg_temp.expect_reject('partial with taker columns', format(upd, '''partial''', '0', '0', 'quote_turnover', '0', '0', 'trade_count', 'quote_turnover', '0', id));
  -- not_reported carries no breakdown; it is accepted with every breakdown column NULL.
  EXECUTE format(upd, '''not_reported''', 'NULL', 'NULL', 'NULL', 'NULL', 'NULL', 'NULL', 'NULL', 'NULL', id);
  PERFORM pg_temp.expect_reject('not_reported with an amount', format(upd, '''not_reported''', 'quote_turnover', 'NULL', 'NULL', 'NULL', 'NULL', 'NULL', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('legacy NULL status with a breakdown value', format(upd, 'NULL', 'NULL', 'NULL', 'NULL', 'NULL', 'NULL', '1', 'NULL', 'NULL', id));
  PERFORM pg_temp.expect_reject('not_reported with a count', 'UPDATE vie.market_aggregates_1m SET aggressor_classification_status = ''not_reported'', aggressor_unknown_trade_count = 1 WHERE aggregate_id = ''' || id || '''');

  -- Back to a legacy (pre-011) row: NULL status with no breakdown is accepted.
  UPDATE vie.market_aggregates_1m SET aggressor_classification_status = NULL, aggressor_buy_quote_turnover = NULL, aggressor_sell_quote_turnover = NULL,
    aggressor_unknown_quote_turnover = NULL, aggressor_buy_trade_count = NULL, aggressor_sell_trade_count = NULL, aggressor_unknown_trade_count = NULL WHERE aggregate_id = id;
  IF (SELECT count(*) FROM vie.market_aggregates_1m WHERE aggressor_classification_status IS NULL) = 0 THEN
    RAISE EXCEPTION 'smoke_011: expected pre-migration rows with NULL classification status';
  END IF;
END;
$$;

-- A measured-zero window (no trades, zero turnover) is a valid complete breakdown of zeros, distinct from not_reported.
-- Run on a copy of a real row inside a rolled-back block so the disposable data is left as it was.
DO $$
DECLARE
  id UUID;
BEGIN
  SELECT aggregate_id INTO id FROM vie.market_aggregates_1m WHERE provenance = 'trade_derived' AND trade_count IS NOT NULL ORDER BY window_start LIMIT 1;
  BEGIN
    UPDATE vie.market_aggregates_1m SET trade_count = 0, quote_turnover = 0, base_quantity = 0,
      open_price = NULL, high_price = NULL, low_price = NULL, close_price = NULL,
      rpi_classification_status = 'not_reported', rpi_quote_turnover = NULL, non_rpi_quote_turnover = NULL, rpi_unclassified_quote_turnover = NULL,
      block_trade_classification_status = 'not_reported', block_trade_quote_turnover = NULL, non_block_trade_quote_turnover = NULL, block_trade_unclassified_quote_turnover = NULL,
      taker_buy_quote_turnover = 0, taker_sell_quote_turnover = 0,
      aggressor_classification_status = 'complete', aggressor_buy_quote_turnover = 0, aggressor_sell_quote_turnover = 0, aggressor_unknown_quote_turnover = 0,
      aggressor_buy_trade_count = 0, aggressor_sell_trade_count = 0, aggressor_unknown_trade_count = 0
    WHERE aggregate_id = id;
    IF NOT FOUND THEN RAISE EXCEPTION 'smoke_011: no row for the measured-zero case'; END IF;
    PERFORM pg_temp.expect_reject('measured-zero window labelled partial',
      'UPDATE vie.market_aggregates_1m SET aggressor_classification_status = ''partial'', taker_buy_quote_turnover = NULL, taker_sell_quote_turnover = NULL WHERE aggregate_id = ''' || id || '''');
    RAISE EXCEPTION 'SMOKE11_ROLLBACK';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'SMOKE11_ROLLBACK' THEN RAISE; END IF;
  END;
END;
$$;
