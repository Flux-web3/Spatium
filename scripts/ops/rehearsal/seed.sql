-- Deterministic seed for the recovery rehearsal (disposable databases only).
-- Puts up to 3 rows into every table of vie, vie_app and vie_pub that its constraints allow, using values derived
-- from the column type, single-column CHECK literals and existing foreign-key targets. No randomness: the same
-- schema always yields the same rows. Tables it cannot satisfy stay empty and are reported, not hidden.
-- 1. Domain rows the generic pass cannot construct: scanner markets, one day of 5-minute bars per market
--    (the scan_bars triggers mirror them into the baseline candle tables), and in-flight scanner requests.
--    binance/spot and bybit/spot carry the approved klines entitlement seeded by the migrations.
INSERT INTO vie.scan_markets (venue, product_type, symbol, base_asset, active, rank, quote_volume_24h, last_price, ranked_at)
VALUES ('binance', 'spot', 'BTCUSDT', 'BTC', true, 1, 1000000, 100000, '2026-12-01 00:00:00+00'),
       ('binance', 'spot', 'ETHUSDT', 'ETH', true, 2, 500000, 4000, '2026-12-01 00:00:00+00'),
       ('bybit', 'spot', 'SOLUSDT', 'SOL', true, 3, 250000, 200, '2026-12-01 00:00:00+00');
-- The BTCUSDT 5m mirror series, linked before the bars so that the mirror trigger fills vie.market_candles as in
-- production (an empty append-only table would leave the backup's guard check untested).
INSERT INTO vie.candle_series (venue, product_type, symbol, timeframe, source_kind, provider, source_endpoint, purpose, collection_enabled, forward_evaluation_enabled, entitlement_id)
VALUES ('binance', 'spot', 'BTCUSDT', '5m', 'exchange_rest', 'binance', 'https://api.binance.com/api/v3/klines', 'private_forward_research', true, false,
        vie.scan_entitlement('binance', 'spot', 'private_forward_research'));
UPDATE vie.scan_markets m SET series_5m_id = s.series_id FROM vie.candle_series s
 WHERE m.symbol = 'BTCUSDT' AND s.symbol = 'BTCUSDT' AND s.timeframe = '5m' AND s.purpose = 'private_forward_research';
INSERT INTO vie.scan_bars (market_id, open_time, open_price, high_price, low_price, close_price, base_volume, quote_volume, trade_count, fetched_at)
SELECT m.market_id, t, 100 + g, 102 + g, 99 + g, 101 + g, 10 + g % 7, (10 + g % 7) * (101 + g), 50 + g, t + interval '6 minutes'
  FROM vie.scan_markets m
 CROSS JOIN generate_series(0, 287) AS g
 CROSS JOIN LATERAL (SELECT '2026-12-01 00:00:00+00'::timestamptz + g * interval '5 minutes' AS t) x
 ORDER BY m.market_id, g;
INSERT INTO vie.scan_requests (request_id, venue, product_type, kind, market_id, start_ms, end_ms, url, dispatched_at)
VALUES (1, 'binance', 'spot', 'tickers', NULL, NULL, NULL, 'https://api.binance.com/api/v3/ticker/24hr', '2026-12-02 00:00:00+00'),
       (2, 'binance', 'spot', 'kline_5m', (SELECT market_id FROM vie.scan_markets WHERE symbol = 'BTCUSDT'),
        1764633600000, 1764633900000, 'https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=5m', '2026-12-02 00:00:00+00');

-- 2. Generic pass for every other table.
CREATE OR REPLACE FUNCTION pg_temp.seed_value(tbl regclass, col name, typ oid, i int, variant int) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE def text; lit text; fk record; tn text := format_type(typ, NULL);
BEGIN
  -- Single-column foreign key: reuse an existing referenced value.
  SELECT c.confrelid::regclass AS rt, a2.attname AS rc INTO fk
    FROM pg_constraint c
    JOIN pg_attribute a1 ON a1.attrelid = c.conrelid AND a1.attnum = c.conkey[1]
    JOIN pg_attribute a2 ON a2.attrelid = c.confrelid AND a2.attnum = c.confkey[1]
   WHERE c.conrelid = tbl AND c.contype = 'f' AND array_length(c.conkey, 1) = 1 AND a1.attname = col LIMIT 1;
  IF FOUND THEN
    RETURN format('(SELECT %I FROM %s ORDER BY 1 OFFSET %s LIMIT 1)', fk.rc, fk.rt, (i - 1) % 3);
  END IF;
  -- A CHECK that lists allowed literals for this column: take one of them.
  FOR def IN SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
              WHERE c.conrelid = tbl AND c.contype = 'c' AND pg_get_constraintdef(c.oid) ~ ('\m' || col || '\M') LOOP
    lit := (regexp_match(def, '''([^'']+)''::(?:text|character varying)'))[1];
    IF lit IS NOT NULL THEN
      DECLARE lits text[] := ARRAY(SELECT m[1] FROM regexp_matches(def, '''([^'']+)''::(?:text|character varying)', 'g') AS m);
      BEGIN RETURN quote_literal(lits[1 + (i - 1) % array_length(lits, 1)]) || '::' || tn; END;
    END IF;
  END LOOP;
  RETURN CASE
    WHEN tn IN ('smallint', 'integer', 'bigint') THEN (i * (CASE WHEN variant = 0 THEN 1 ELSE 7 END))::text
    WHEN tn = 'numeric' OR tn LIKE 'numeric(%' THEN (i * 1.5)::text
    WHEN tn IN ('real', 'double precision') THEN (i + 0.25)::text
    WHEN tn = 'boolean' THEN 'true'
    WHEN tn = 'timestamp with time zone' THEN quote_literal(('2026-12-01 00:00:00+00'::timestamptz + make_interval(mins => 5 * i))::text) || '::timestamptz'
    WHEN tn = 'timestamp without time zone' THEN quote_literal(('2026-12-01 00:00:00'::timestamp + make_interval(mins => 5 * i))::text) || '::timestamp'
    WHEN tn = 'date' THEN quote_literal(('2026-12-01'::date + i)::text) || '::date'
    WHEN tn = 'interval' THEN quote_literal(i || ' minutes') || '::interval'
    WHEN tn = 'uuid' THEN quote_literal(md5(tbl::text || col || i)::uuid::text) || '::uuid'
    WHEN tn IN ('jsonb', 'json') THEN '''{}''::' || tn
    WHEN tn = 'bytea' THEN '''\x00''::bytea'
    WHEN tn = 'inet' THEN quote_literal('192.0.2.' || i) || '::inet'
    WHEN tn LIKE '%[]' THEN '''{}''::' || tn
    WHEN tn IN ('text', 'character varying', 'citext') OR tn LIKE 'character%' THEN
      CASE variant WHEN 0 THEN quote_literal('SEED' || i) WHEN 1 THEN quote_literal('seed_' || i) ELSE quote_literal('Seed row ' || i) END
    ELSE NULL
  END;
END $$;

DO $$
DECLARE t record; c record; cols text; vals text; v text; n bigint; pass int; i int; variant int; inserted int := 0;
BEGIN
  FOR pass IN 1..4 LOOP            -- repeated passes satisfy foreign keys whose targets were seeded later
    FOR t IN SELECT cl.oid::regclass AS rel FROM pg_class cl JOIN pg_namespace ns ON ns.oid = cl.relnamespace
              WHERE ns.nspname IN ('vie', 'vie_app', 'vie_pub') AND cl.relkind IN ('r', 'p') AND NOT cl.relispartition
              ORDER BY ns.nspname, cl.relname LOOP
      EXECUTE format('SELECT count(*) FROM %s', t.rel) INTO n;
      CONTINUE WHEN n >= 3;
      FOR i IN (n + 1)::int..3 LOOP
        FOR variant IN 0..2 LOOP
          cols := ''; vals := '';
          FOR c IN SELECT a.attname, a.atttypid, a.attnotnull FROM pg_attribute a
                    WHERE a.attrelid = t.rel AND a.attnum > 0 AND NOT a.attisdropped AND a.attidentity = '' AND a.attgenerated = ''
                      AND NOT EXISTS (SELECT 1 FROM pg_attrdef d WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum)
                    ORDER BY a.attnum LOOP
            v := pg_temp.seed_value(t.rel, c.attname, c.atttypid, i, variant);
            IF v IS NULL THEN
              IF c.attnotnull THEN cols := NULL; EXIT; END IF;
              CONTINUE;
            END IF;
            cols := cols || CASE WHEN cols = '' THEN '' ELSE ', ' END || quote_ident(c.attname);
            vals := vals || CASE WHEN vals = '' THEN '' ELSE ', ' END || v;
          END LOOP;
          EXIT WHEN cols IS NULL;
          BEGIN
            IF cols = '' THEN EXECUTE format('INSERT INTO %s DEFAULT VALUES', t.rel);
            ELSE EXECUTE format('INSERT INTO %s (%s) VALUES (%s)', t.rel, cols, vals); END IF;
            inserted := inserted + 1;
            EXIT;                    -- this row is in; next row
          EXCEPTION WHEN OTHERS THEN NULL; -- try the next value variant
          END;
        END LOOP;
      END LOOP;
    END LOOP;
  END LOOP;
  RAISE NOTICE 'seed: % rows inserted', inserted;
END $$;
