-- SPATIUM migration 011: exact aggressor (taker-side) breakdown per one-minute
-- trade-derived aggregate. Before this, a window with any unknown-side trade
-- dropped BOTH known sides (taker_buy/sell = NULL) and kept no unknown total.
-- Additive. Rows written before 011 keep aggressor_classification_status NULL
-- ("not recorded by this aggregation version"), never zero.
ALTER TABLE vie.market_aggregates_1m
  ADD COLUMN aggressor_classification_status TEXT
    CHECK (aggressor_classification_status IS NULL OR aggressor_classification_status IN ('not_reported', 'partial', 'complete')),
  ADD COLUMN aggressor_buy_quote_turnover NUMERIC CHECK (aggressor_buy_quote_turnover IS NULL OR aggressor_buy_quote_turnover >= 0),
  ADD COLUMN aggressor_sell_quote_turnover NUMERIC CHECK (aggressor_sell_quote_turnover IS NULL OR aggressor_sell_quote_turnover >= 0),
  ADD COLUMN aggressor_unknown_quote_turnover NUMERIC CHECK (aggressor_unknown_quote_turnover IS NULL OR aggressor_unknown_quote_turnover >= 0),
  ADD COLUMN aggressor_buy_trade_count BIGINT CHECK (aggressor_buy_trade_count IS NULL OR aggressor_buy_trade_count >= 0),
  ADD COLUMN aggressor_sell_trade_count BIGINT CHECK (aggressor_sell_trade_count IS NULL OR aggressor_sell_trade_count >= 0),
  ADD COLUMN aggressor_unknown_trade_count BIGINT CHECK (aggressor_unknown_trade_count IS NULL OR aggressor_unknown_trade_count >= 0),
  ADD COLUMN duplicate_event_count INTEGER CHECK (duplicate_event_count IS NULL OR duplicate_event_count >= 0),
  ADD CONSTRAINT market_aggregates_aggressor_breakdown_consistent CHECK (
    aggressor_classification_status IS NULL
    OR (
      aggressor_classification_status = 'not_reported'
      AND aggressor_buy_quote_turnover IS NULL AND aggressor_sell_quote_turnover IS NULL AND aggressor_unknown_quote_turnover IS NULL
      AND aggressor_buy_trade_count IS NULL AND aggressor_sell_trade_count IS NULL AND aggressor_unknown_trade_count IS NULL
    )
    OR (
      -- Every component is required to be NOT NULL before any arithmetic, so no comparison below can be
      -- UNKNOWN (a CHECK accepts UNKNOWN): the breakdown either reconciles exactly or the row is rejected.
      aggressor_classification_status IN ('partial', 'complete')
      AND provenance = 'trade_derived'
      AND quote_turnover IS NOT NULL AND trade_count IS NOT NULL
      AND aggressor_buy_quote_turnover IS NOT NULL AND aggressor_sell_quote_turnover IS NOT NULL AND aggressor_unknown_quote_turnover IS NOT NULL
      AND aggressor_buy_trade_count IS NOT NULL AND aggressor_sell_trade_count IS NOT NULL AND aggressor_unknown_trade_count IS NOT NULL
      AND aggressor_buy_quote_turnover + aggressor_sell_quote_turnover + aggressor_unknown_quote_turnover = quote_turnover
      AND aggressor_buy_trade_count + aggressor_sell_trade_count + aggressor_unknown_trade_count = trade_count
      AND (
        -- complete: nothing unclassified, by count AND by amount; the legacy taker columns carry the same known split.
        (aggressor_classification_status = 'complete'
          AND aggressor_unknown_trade_count = 0 AND aggressor_unknown_quote_turnover = 0
          AND taker_buy_quote_turnover IS NOT NULL AND taker_sell_quote_turnover IS NOT NULL
          AND taker_buy_quote_turnover = aggressor_buy_quote_turnover AND taker_sell_quote_turnover = aggressor_sell_quote_turnover)
        OR
        -- partial: at least one unclassified trade carrying a positive unclassified amount (trades have positive
        -- price and quantity); the legacy complete-only taker columns stay NULL.
        (aggressor_classification_status = 'partial'
          AND aggressor_unknown_trade_count > 0 AND aggressor_unknown_quote_turnover > 0
          AND taker_buy_quote_turnover IS NULL AND taker_sell_quote_turnover IS NULL)
      )
    )
  );

INSERT INTO vie.schema_migrations (version) VALUES ('011_trade_flow_breakdown');
