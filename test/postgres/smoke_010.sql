-- Migration 010 direct-SQL enforcement (S05 experiment registry).
CREATE FUNCTION pg_temp.expect_reject(label TEXT, stmt TEXT, pattern TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
    RAISE EXCEPTION 'SMOKE10_NOT_REJECTED';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'SMOKE10_NOT_REJECTED' THEN RAISE EXCEPTION 'smoke_010 [%]: accepted but must be rejected', label;
    ELSIF SQLERRM !~ pattern THEN RAISE EXCEPTION 'smoke_010 [%]: wrong reason: %', label, SQLERRM; END IF;
  END;
END;
$$;

INSERT INTO vie.research_experiments (experiment_id, manifest_hash, family, kind, strategy_id, strategy_version, config_hash, protocol_hash, phase, manifest, registered_by)
VALUES ('s05.core.final-oos.1d', repeat('1', 64), 's05.core.final-oos', 'core', 'VIE-S05', 's05-v1', repeat('2', 64), repeat('3', 64), 'final_oos',
  '{"features":["price"],"selectionUsesOutOfSample":false}', 'smoke');

DO $$
DECLARE
  exp TEXT := 'INSERT INTO vie.research_experiments (experiment_id, manifest_hash, family, kind, strategy_id, strategy_version, config_hash, protocol_hash, phase, manifest, registered_by) VALUES (%L, %L, ''f'', %L, ''VIE-S05'', %L, repeat(''2'', 64), repeat(''3'', 64), ''diagnostic'', %L::jsonb, ''smoke'')';
  res TEXT := 'INSERT INTO vie.research_experiment_results (experiment_id, run_seq, status, data_class, data_snapshot_hash, evidence_label, result, result_hash, recorded_by) VALUES (''s05.core.final-oos.1d'', %s, %L, %L, %s, %L, ''{}'', repeat(''4'', 64), ''smoke'')';
BEGIN
  PERFORM pg_temp.expect_reject('rvol in price-only S05', format(exp, 'x.rvol', repeat('5', 64), 'core', 's05-v1', '{"features":["price","rvol"],"selectionUsesOutOfSample":false}'), 'check constraint');
  PERFORM pg_temp.expect_reject('volume variant reusing s05-v1', format(exp, 'x.rvol', repeat('5', 64), 'volume_enhanced_variant', 's05-v1', '{"features":["price","rvol"],"selectionUsesOutOfSample":false}'), 'check constraint');
  PERFORM pg_temp.expect_reject('selection using OOS', format(exp, 'x.oos', repeat('6', 64), 'core', 's05-v1', '{"features":["price"],"selectionUsesOutOfSample":true}'), 'check constraint');
  EXECUTE format(exp, 'x.rvol', repeat('5', 64), 'volume_enhanced_variant', 's05-v2-rvol', '{"features":["price","rvol"],"selectionUsesOutOfSample":false}');
  PERFORM pg_temp.expect_reject('fixture labelled as real evidence', format(res, 1, 'completed', 'fixture', 'repeat(''7'', 64)', 'real_data_research_not_validated'), 'check constraint');
  PERFORM pg_temp.expect_reject('completed without snapshot', format(res, 1, 'completed', 'exchange', 'NULL', 'real_data_research_not_validated'), 'check constraint');
  PERFORM pg_temp.expect_reject('non-contiguous run', format(res, 2, 'blocked', 'exchange', 'NULL', 'real_data_research_not_validated'), 'contiguous');
  EXECUTE format(res, 1, 'completed', 'exchange', 'repeat(''7'', 64)', 'real_data_research_not_validated');
  PERFORM pg_temp.expect_reject('second final OOS', format(res, 2, 'completed', 'exchange', 'repeat(''7'', 64)', 'real_data_research_not_validated'), 'one-shot');
  PERFORM pg_temp.expect_reject('result rewrite', 'UPDATE vie.research_experiment_results SET status = ''failed''', 'append-only');
  PERFORM pg_temp.expect_reject('experiment delete', 'DELETE FROM vie.research_experiments WHERE experiment_id = ''x.rvol''', 'append-only');
END;
$$;
