-- Reverse migration 011 (disposable databases only): drops the breakdown columns.
ALTER TABLE vie.market_aggregates_1m
  DROP CONSTRAINT market_aggregates_aggressor_breakdown_consistent,
  DROP COLUMN duplicate_event_count,
  DROP COLUMN aggressor_unknown_trade_count,
  DROP COLUMN aggressor_sell_trade_count,
  DROP COLUMN aggressor_buy_trade_count,
  DROP COLUMN aggressor_unknown_quote_turnover,
  DROP COLUMN aggressor_sell_quote_turnover,
  DROP COLUMN aggressor_buy_quote_turnover,
  DROP COLUMN aggressor_classification_status;
DELETE FROM vie.schema_migrations WHERE version = '011_trade_flow_breakdown';
