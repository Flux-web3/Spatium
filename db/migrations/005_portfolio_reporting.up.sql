-- VIE migration 005: constrained benchmark portfolio, periodic report
-- snapshots, durable report jobs, sanitized publication schema (vie_pub) and
-- a read-only publication role (VIE-004).
-- SHADOW / SIMULATED records only: no orders, accounts, balances, real
-- positions, user data or keys.

-- ---------------------------------------------------------------------------
-- Per-signal ledger hardening (vie-shadow-sim-v2).
-- ---------------------------------------------------------------------------
ALTER TABLE vie.signal_simulation_runs
  ADD COLUMN content_hash TEXT CHECK (content_hash IS NULL OR content_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN net_completeness TEXT CHECK (net_completeness IS NULL OR net_completeness IN ('complete', 'costs_missing', 'funding_missing'));
-- Net results exist only when net is complete (costs and, for perpetuals, funding). Legacy v1 rows are not re-checked.
ALTER TABLE vie.signal_simulation_runs
  ADD CONSTRAINT signal_simulation_net_complete CHECK (
    net_completeness IS NULL OR net_completeness = 'complete'
    OR (realized_net_pnl IS NULL AND net_return IS NULL AND unrealized_net_pnl IS NULL)
  ) NOT VALID,
  ADD CONSTRAINT signal_simulation_perp_funding_known CHECK (
    net_completeness IS NULL OR product_type <> 'linear_perpetual' OR funding_status = 'available' OR realized_net_pnl IS NULL
  ) NOT VALID;

-- Gap-through-stop execution reference (additive; absent = the stop price).
ALTER TABLE vie.signal_events
  ADD CONSTRAINT signal_events_stop_gap_reference CHECK (
    event_type <> 'stop_hit' OR NOT (event_payload ? 'reference_price')
    OR ((event_payload->>'reference_price')::numeric > 0
      AND (event_payload->>'reference_price')::numeric < (event_payload->>'stop_price')::numeric
      AND (event_payload->>'fill_price')::numeric <= (event_payload->>'reference_price')::numeric)
  );

-- ---------------------------------------------------------------------------
-- Benchmark policies: immutable versions. A draft and its approved successor
-- are different versions; nothing is ever edited in place.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.benchmark_policies (
  policy_id TEXT NOT NULL CHECK (policy_id ~ '^[a-z0-9][a-z0-9._-]{1,63}$'),
  version TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('official', 'test_only')),
  status TEXT NOT NULL CHECK (status IN ('draft', 'awaiting_owner_approval', 'approved', 'retired', 'test_fixture')),
  document JSONB NOT NULL CHECK (jsonb_typeof(document) = 'object'),
  policy_hash TEXT NOT NULL CHECK (policy_hash ~ '^[0-9a-f]{64}$'),
  effective_from TIMESTAMPTZ,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  registered_by TEXT NOT NULL,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (policy_id, version),
  UNIQUE (policy_hash),
  CHECK (purpose <> 'test_only' OR status = 'test_fixture'),
  CHECK (purpose <> 'official' OR status <> 'test_fixture'),
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  CHECK (document->>'policyId' = policy_id AND document->>'version' = version
    AND document->>'purpose' = purpose AND document->>'status' = status),
  -- 25x can never be stored.
  CHECK (document #>> '{leverage,highProbability25x}' = 'disabled'
    AND (document #>> '{leverage,linearPerpetual}')::int BETWEEN 1 AND 10)
);

CREATE TRIGGER benchmark_policies_append_only
  BEFORE UPDATE OR DELETE ON vie.benchmark_policies
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- ---------------------------------------------------------------------------
-- Portfolio runs: one immutable, reproducible run per run key.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.portfolio_runs (
  run_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_key TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL CHECK (scope IN ('forward_shadow', 'backtest')),
  policy_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  policy_hash TEXT NOT NULL CHECK (policy_hash ~ '^[0-9a-f]{64}$'),
  mode TEXT NOT NULL CHECK (mode IN ('official', 'test')),
  status TEXT NOT NULL CHECK (status IN ('completed', 'not_configured')),
  status_detail JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(status_detail) = 'array'),
  cutoff_at TIMESTAMPTZ NOT NULL,
  cutoff_inclusive BOOLEAN NOT NULL,
  engine_version TEXT NOT NULL,
  admission_ordering TEXT NOT NULL,
  input_hash TEXT NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  result_hash TEXT NOT NULL CHECK (result_hash ~ '^[0-9a-f]{64}$'),
  data_classes JSONB NOT NULL CHECK (jsonb_typeof(data_classes) = 'array'),
  summary JSONB,
  supersedes_run_id UUID REFERENCES vie.portfolio_runs(run_id),
  revision_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (policy_id, policy_version) REFERENCES vie.benchmark_policies(policy_id, version),
  CHECK ((status = 'completed') = (summary IS NOT NULL)),
  CHECK (supersedes_run_id IS NULL OR revision_reason IS NOT NULL)
);

-- Official runs need an approved official policy; test runs need a test-only policy.
CREATE FUNCTION vie.enforce_portfolio_run_policy() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  pol RECORD;
BEGIN
  SELECT purpose, status, policy_hash INTO pol FROM vie.benchmark_policies WHERE policy_id = NEW.policy_id AND version = NEW.policy_version;
  IF pol.policy_hash <> NEW.policy_hash THEN
    RAISE EXCEPTION 'Portfolio run policy hash does not match the stored policy' USING ERRCODE = '23514';
  END IF;
  IF NEW.mode = 'test' AND pol.purpose <> 'test_only' THEN
    RAISE EXCEPTION 'Test-mode portfolio runs require a test-only policy' USING ERRCODE = '23514';
  END IF;
  IF NEW.mode = 'official' AND pol.purpose <> 'official' THEN
    RAISE EXCEPTION 'A test-only policy can never produce an official portfolio run' USING ERRCODE = '23514';
  END IF;
  IF NEW.mode = 'official' AND NEW.status = 'completed' AND pol.status <> 'approved' THEN
    RAISE EXCEPTION 'Official monetary portfolio results require an owner-approved policy' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER portfolio_runs_policy_gate
  BEFORE INSERT ON vie.portfolio_runs
  FOR EACH ROW EXECUTE FUNCTION vie.enforce_portfolio_run_policy();

CREATE TABLE vie.portfolio_candidates (
  run_id UUID NOT NULL REFERENCES vie.portfolio_runs(run_id),
  candidate_no INTEGER NOT NULL CHECK (candidate_no > 0),
  signal_id UUID NOT NULL REFERENCES vie.signals(signal_id),
  signal_key TEXT NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('admitted', 'rejected', 'not_filled')),
  reason TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  position_key TEXT,
  partial_fill BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (run_id, candidate_no),
  UNIQUE (run_id, signal_key),
  CHECK ((decision = 'admitted') = (position_key IS NOT NULL)),
  CHECK (decision <> 'rejected' OR reason IN (
    'policy_not_approved', 'unsupported_instrument', 'data_ineligible', 'costs_unavailable', 'funding_unavailable',
    'liquidation_check_unavailable', 'leverage_exceeds_tier', 'liquidation_before_stop', 'risk_limit', 'position_size_below_minimum',
    'insufficient_capital', 'margin_unavailable', 'concurrency_limit', 'gross_exposure_limit', 'net_exposure_limit',
    'scope_exposure_limit', 'no_fill_liquidity', 'same_timestamp_capacity_conflict')),
  CHECK (decision <> 'admitted' OR reason IS NULL),
  CHECK (decision = 'admitted' OR partial_fill = false)
);

CREATE TABLE vie.portfolio_positions (
  run_id UUID NOT NULL REFERENCES vie.portfolio_runs(run_id),
  position_key TEXT NOT NULL,
  position_no INTEGER NOT NULL CHECK (position_no > 0),
  signal_id UUID NOT NULL REFERENCES vie.signals(signal_id),
  venue TEXT NOT NULL CHECK (venue IN ('binance', 'bybit')),
  product_type TEXT NOT NULL CHECK (product_type IN ('spot', 'linear_perpetual')),
  symbol TEXT NOT NULL,
  strategy_id TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  exit_reason TEXT,
  opened_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  leverage NUMERIC,
  quantity_requested NUMERIC NOT NULL,
  quantity_filled NUMERIC NOT NULL,
  quantity_closed NUMERIC NOT NULL CHECK (quantity_closed >= 0),
  quantity_remaining NUMERIC NOT NULL CHECK (quantity_remaining >= 0),
  entry_reference_price NUMERIC NOT NULL CHECK (entry_reference_price > 0),
  entry_fill_price NUMERIC NOT NULL CHECK (entry_fill_price > 0),
  initial_stop_price NUMERIC NOT NULL CHECK (initial_stop_price > 0),
  entry_notional NUMERIC NOT NULL CHECK (entry_notional > 0),
  initial_margin NUMERIC,
  liquidation_price NUMERIC,
  realized_gross_pnl NUMERIC NOT NULL,
  realized_net_pnl NUMERIC NOT NULL,
  fees NUMERIC NOT NULL CHECK (fees >= 0),
  spread_cost NUMERIC NOT NULL CHECK (spread_cost >= 0),
  slippage_cost NUMERIC NOT NULL CHECK (slippage_cost >= 0),
  funding_cost NUMERIC,
  mark_price NUMERIC,
  unrealized_gross_pnl NUMERIC,
  unrealized_net_pnl NUMERIC,
  net_return NUMERIC,
  gross_return NUMERIC,
  r_multiple NUMERIC,
  flags JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(flags) = 'array'),
  PRIMARY KEY (run_id, position_key),
  UNIQUE (run_id, position_no),
  UNIQUE (run_id, signal_id),
  -- Quantity conservation.
  CHECK (quantity_filled > 0 AND quantity_filled <= quantity_requested),
  CHECK (quantity_closed + quantity_remaining = quantity_filled),
  CHECK ((status = 'closed') = (quantity_remaining = 0 AND closed_at IS NOT NULL)),
  CHECK (status = 'closed' OR (net_return IS NULL AND gross_return IS NULL)),
  -- Spot: no leverage, no margin, never funding. Perpetual: 1–10x, never 25x.
  CHECK (product_type <> 'spot' OR (leverage IS NULL AND initial_margin IS NULL AND liquidation_price IS NULL AND funding_cost IS NULL)),
  CHECK (product_type <> 'linear_perpetual' OR (leverage BETWEEN 1 AND 10 AND initial_margin > 0 AND liquidation_price IS NOT NULL))
);

CREATE TABLE vie.portfolio_events (
  run_id UUID NOT NULL REFERENCES vie.portfolio_runs(run_id),
  sequence_no INTEGER NOT NULL CHECK (sequence_no > 0),
  event_id TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'replay_revision', 'candidate_admitted', 'candidate_rejected', 'candidate_not_filled', 'position_opened',
    'entry_partially_filled', 'entry_completed', 'costs_allocated', 'margin_reserved', 'margin_released',
    'position_partially_exited', 'position_stopped', 'position_exited_rule', 'position_closed', 'funding_payment',
    'funding_unavailable', 'mark_to_market')),
  occurred_at TIMESTAMPTZ NOT NULL,
  position_key TEXT,
  signal_key TEXT,
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  provenance JSONB NOT NULL CHECK (jsonb_typeof(provenance) = 'object'),
  PRIMARY KEY (run_id, sequence_no),
  UNIQUE (run_id, idempotency_key),
  CHECK (event_type IN ('replay_revision', 'candidate_rejected', 'candidate_not_filled') OR position_key IS NOT NULL),
  CHECK (event_type <> 'candidate_rejected' OR payload ? 'reason'),
  CHECK (event_type <> 'margin_reserved' OR (payload->>'initialMargin')::numeric > 0),
  CHECK (event_type <> 'margin_released' OR (payload->>'released')::numeric > 0),
  CHECK (event_type <> 'funding_payment' OR payload ?& ARRAY['rate', 'quantity', 'price', 'amount']),
  CHECK (event_type NOT IN ('position_partially_exited', 'position_stopped', 'position_exited_rule')
    OR ((payload->>'quantity')::numeric > 0 AND payload ?& ARRAY['referencePrice', 'fillPrice', 'grossPnl', 'netPnl'])),
  CHECK (event_type <> 'costs_allocated' OR ((payload->>'fee')::numeric >= 0 AND payload ? 'leg'))
);

-- Event order: contiguous sequence per run and non-decreasing time.
CREATE FUNCTION vie.enforce_portfolio_event_order() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  prev RECORD;
BEGIN
  SELECT sequence_no, occurred_at INTO prev FROM vie.portfolio_events
   WHERE run_id = NEW.run_id ORDER BY sequence_no DESC LIMIT 1;
  IF NOT FOUND THEN
    IF NEW.sequence_no <> 1 THEN
      RAISE EXCEPTION 'Portfolio events must start at sequence 1' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.sequence_no <> prev.sequence_no + 1 THEN
    RAISE EXCEPTION 'Portfolio event sequence % does not follow %', NEW.sequence_no, prev.sequence_no USING ERRCODE = '23514';
  ELSIF NEW.occurred_at < prev.occurred_at THEN
    RAISE EXCEPTION 'Portfolio events must be in non-decreasing time order' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER portfolio_events_order
  BEFORE INSERT ON vie.portfolio_events
  FOR EACH ROW EXECUTE FUNCTION vie.enforce_portfolio_event_order();

CREATE TABLE vie.portfolio_ledger (
  run_id UUID NOT NULL REFERENCES vie.portfolio_runs(run_id),
  entry_no INTEGER NOT NULL CHECK (entry_no > 0),
  event_sequence INTEGER NOT NULL,
  position_key TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('entry_fill', 'entry_fee', 'margin_reserve', 'exit_fill', 'exit_fee', 'margin_release', 'funding')),
  cash_delta NUMERIC NOT NULL,
  reserved_margin_delta NUMERIC NOT NULL,
  spot_cost_basis_delta NUMERIC NOT NULL,
  open_entry_fees_delta NUMERIC NOT NULL,
  open_funding_delta NUMERIC NOT NULL,
  realized_gross_delta NUMERIC NOT NULL,
  realized_net_delta NUMERIC NOT NULL,
  cash_after NUMERIC NOT NULL,
  reserved_margin_after NUMERIC NOT NULL CHECK (reserved_margin_after >= 0),
  PRIMARY KEY (run_id, entry_no),
  FOREIGN KEY (run_id, event_sequence) REFERENCES vie.portfolio_events(run_id, sequence_no),
  FOREIGN KEY (run_id, position_key) REFERENCES vie.portfolio_positions(run_id, position_key),
  -- Margin moves between cash and reserve; funding is paid from cash into open funding.
  CHECK (kind NOT IN ('margin_reserve', 'margin_release') OR cash_delta = -reserved_margin_delta),
  CHECK (kind <> 'margin_reserve' OR reserved_margin_delta > 0),
  CHECK (kind <> 'margin_release' OR reserved_margin_delta < 0),
  CHECK (kind <> 'funding' OR cash_delta = -open_funding_delta),
  CHECK (kind <> 'entry_fee' OR (cash_delta <= 0 AND open_entry_fees_delta = -cash_delta)),
  CHECK (kind NOT IN ('margin_reserve', 'margin_release', 'funding', 'entry_fee') OR (realized_gross_delta = 0 AND realized_net_delta = 0))
);

-- Running balances must follow from the previous row (or the starting capital).
CREATE FUNCTION vie.enforce_portfolio_ledger_balance() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  prev RECORD;
  start NUMERIC;
BEGIN
  SELECT cash_after, reserved_margin_after, entry_no INTO prev FROM vie.portfolio_ledger
   WHERE run_id = NEW.run_id ORDER BY entry_no DESC LIMIT 1;
  IF NOT FOUND THEN
    SELECT (summary->>'startingCapital')::numeric INTO start FROM vie.portfolio_runs WHERE run_id = NEW.run_id;
    IF NEW.entry_no <> 1 OR NEW.cash_after <> start + NEW.cash_delta OR NEW.reserved_margin_after <> NEW.reserved_margin_delta THEN
      RAISE EXCEPTION 'First ledger row must start from the run starting capital' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.entry_no <> prev.entry_no + 1
     OR NEW.cash_after <> prev.cash_after + NEW.cash_delta
     OR NEW.reserved_margin_after <> prev.reserved_margin_after + NEW.reserved_margin_delta THEN
    RAISE EXCEPTION 'Ledger running balance does not follow the previous entry' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER portfolio_ledger_balance
  BEFORE INSERT ON vie.portfolio_ledger
  FOR EACH ROW EXECUTE FUNCTION vie.enforce_portfolio_ledger_balance();

CREATE TABLE vie.portfolio_valuations (
  run_id UUID NOT NULL REFERENCES vie.portfolio_runs(run_id),
  valued_at TIMESTAMPTZ NOT NULL,
  cash NUMERIC NOT NULL,
  reserved_margin NUMERIC NOT NULL CHECK (reserved_margin >= 0),
  spot_market_value NUMERIC NOT NULL CHECK (spot_market_value >= 0),
  unrealized_gross_pnl NUMERIC NOT NULL,
  unrealized_net_pnl NUMERIC NOT NULL,
  realized_net_pnl NUMERIC NOT NULL,
  equity NUMERIC NOT NULL,
  gross_exposure NUMERIC NOT NULL CHECK (gross_exposure >= 0),
  net_exposure NUMERIC NOT NULL,
  open_positions INTEGER NOT NULL CHECK (open_positions >= 0),
  PRIMARY KEY (run_id, valued_at)
);

CREATE TRIGGER portfolio_runs_append_only BEFORE UPDATE OR DELETE ON vie.portfolio_runs FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
CREATE TRIGGER portfolio_candidates_append_only BEFORE UPDATE OR DELETE ON vie.portfolio_candidates FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
CREATE TRIGGER portfolio_positions_append_only BEFORE UPDATE OR DELETE ON vie.portfolio_positions FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
CREATE TRIGGER portfolio_events_append_only BEFORE UPDATE OR DELETE ON vie.portfolio_events FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
CREATE TRIGGER portfolio_ledger_append_only BEFORE UPDATE OR DELETE ON vie.portfolio_ledger FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
CREATE TRIGGER portfolio_valuations_append_only BEFORE UPDATE OR DELETE ON vie.portfolio_valuations FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- Independent reconciliation of a stored run (used inside the write transaction and by tests).
CREATE FUNCTION vie.portfolio_reconciliation(p_run_id UUID)
RETURNS TABLE (check_name TEXT, ok BOOLEAN, detail TEXT)
LANGUAGE sql STABLE
AS $$
  WITH run AS (
    SELECT (summary->>'startingCapital')::numeric AS start, (summary->>'realizedNetPnl')::numeric AS realized,
           (summary->>'admitted')::int AS admitted, status FROM vie.portfolio_runs WHERE run_id = p_run_id
  ), led AS (
    SELECT COALESCE(sum(cash_delta), 0) AS cash, COALESCE(sum(reserved_margin_delta), 0) AS reserved,
           COALESCE(sum(spot_cost_basis_delta), 0) AS basis, COALESCE(sum(open_entry_fees_delta), 0) AS fees,
           COALESCE(sum(open_funding_delta), 0) AS funding, COALESCE(sum(realized_net_delta), 0) AS realized
      FROM vie.portfolio_ledger WHERE run_id = p_run_id
  ), last_row AS (
    SELECT cash_after, reserved_margin_after FROM vie.portfolio_ledger WHERE run_id = p_run_id ORDER BY entry_no DESC LIMIT 1
  ), pos AS (
    SELECT count(*) AS n, COALESCE(sum(realized_net_pnl), 0) AS realized FROM vie.portfolio_positions WHERE run_id = p_run_id
  ), exits AS (
    SELECT p.position_key, p.quantity_closed,
           COALESCE((SELECT sum((e.payload->>'quantity')::numeric) FROM vie.portfolio_events e
                      WHERE e.run_id = p.run_id AND e.position_key = p.position_key
                        AND e.event_type IN ('position_partially_exited', 'position_stopped', 'position_exited_rule')), 0) AS exited
      FROM vie.portfolio_positions p WHERE p.run_id = p_run_id
  ), open_margin AS (
    SELECT COALESCE(sum(l.reserved_margin_delta), 0) AS reserved
      FROM vie.portfolio_ledger l JOIN vie.portfolio_positions p ON p.run_id = l.run_id AND p.position_key = l.position_key
     WHERE l.run_id = p_run_id AND p.status = 'open'
  )
  SELECT 'accounting_identity', (run.status = 'not_configured') OR (run.start + led.realized = run.start + led.cash + led.reserved + led.basis + led.fees + led.funding),
         'start + realized_net = cash + reserved + spot basis + open fees + open funding' FROM run, led
  UNION ALL
  SELECT 'running_balance', (SELECT count(*) FROM last_row) = 0 OR ((SELECT cash_after FROM last_row) = run.start + led.cash AND (SELECT reserved_margin_after FROM last_row) = led.reserved),
         'last cash_after/reserved_after equal the summed deltas' FROM run, led
  UNION ALL
  SELECT 'realized_matches_summary', run.status = 'not_configured' OR led.realized = run.realized, 'ledger realized net = run summary' FROM run, led
  UNION ALL
  SELECT 'realized_matches_positions', led.realized = pos.realized, 'ledger realized net = positions realized net' FROM led, pos
  UNION ALL
  SELECT 'positions_match_admissions', run.status = 'not_configured' OR pos.n = run.admitted, 'one position per admitted candidate' FROM run, pos
  UNION ALL
  SELECT 'exit_quantities', NOT EXISTS (SELECT 1 FROM exits WHERE exits.exited <> exits.quantity_closed), 'Σ exit event quantities = closed quantity' FROM run
  UNION ALL
  SELECT 'reserved_margin_open_positions', led.reserved = open_margin.reserved, 'reserved margin belongs to open positions only' FROM led, open_margin;
$$;

-- ---------------------------------------------------------------------------
-- Periodic report snapshots: immutable revisions with correction lineage.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.report_snapshots (
  snapshot_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  scope TEXT NOT NULL CHECK (scope IN ('forward_shadow', 'backtest')),
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'iso_week', 'month', 'quarter', 'year')),
  period_label TEXT NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  cutoff_at TIMESTAMPTZ NOT NULL,
  partial BOOLEAN NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  policy_id TEXT,
  policy_version TEXT,
  portfolio_status TEXT NOT NULL CHECK (portfolio_status IN ('completed', 'not_configured', 'not_applicable')),
  portfolio_mode TEXT CHECK (portfolio_mode IS NULL OR portfolio_mode IN ('official', 'test')),
  data_classes JSONB NOT NULL CHECK (jsonb_typeof(data_classes) = 'array'),
  versions JSONB NOT NULL CHECK (jsonb_typeof(versions) = 'object'),
  input_hash TEXT NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  content JSONB NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  supersedes_snapshot_id UUID REFERENCES vie.report_snapshots(snapshot_id),
  correction_reason TEXT,
  UNIQUE (report_key, revision),
  UNIQUE (report_key, input_hash),
  CHECK (period_end > period_start),
  CHECK (cutoff_at > period_start AND cutoff_at <= period_end),
  CHECK (partial = (cutoff_at < period_end)),
  CHECK ((revision = 1) = (supersedes_snapshot_id IS NULL)),
  CHECK (revision = 1 OR correction_reason IS NOT NULL),
  CHECK (content->>'label' LIKE 'SHADOW / SIMULATED%'),
  CHECK ((policy_id IS NULL) = (policy_version IS NULL))
);

-- A new revision must supersede exactly the latest revision of its report.
CREATE FUNCTION vie.enforce_report_revision() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  latest RECORD;
BEGIN
  SELECT snapshot_id, revision INTO latest FROM vie.report_snapshots WHERE report_key = NEW.report_key ORDER BY revision DESC LIMIT 1;
  IF NOT FOUND THEN
    IF NEW.revision <> 1 THEN
      RAISE EXCEPTION 'First report revision must be 1' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.revision <> latest.revision + 1 OR NEW.supersedes_snapshot_id IS DISTINCT FROM latest.snapshot_id THEN
    RAISE EXCEPTION 'A report revision must supersede the latest revision' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER report_snapshots_revision
  BEFORE INSERT ON vie.report_snapshots
  FOR EACH ROW EXECUTE FUNCTION vie.enforce_report_revision();
CREATE TRIGGER report_snapshots_append_only
  BEFORE UPDATE OR DELETE ON vie.report_snapshots
  FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- Durable report jobs (scheduling state, retries, leases). Mutable status rows;
-- the snapshots they produce are immutable.
CREATE TABLE vie.report_jobs (
  job_key TEXT PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('forward_shadow', 'backtest')),
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'iso_week', 'month', 'quarter', 'year')),
  period_label TEXT NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  policy_id TEXT,
  policy_version TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_snapshot_id UUID REFERENCES vie.report_snapshots(snapshot_id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status <> 'running' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (status <> 'completed' OR last_snapshot_id IS NOT NULL),
  CHECK (status <> 'failed' OR last_error IS NOT NULL)
);

-- ---------------------------------------------------------------------------
-- Viewer access (read-only dashboard). Tokens are stored only as SHA-256.
-- ---------------------------------------------------------------------------
CREATE TABLE vie.viewer_access_grants (
  grant_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  token_sha256 TEXT NOT NULL UNIQUE CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  scope TEXT NOT NULL CHECK (scope = 'performance_read'),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  CHECK (expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);

-- Grants are append-only except a single, permanent revocation.
CREATE FUNCTION vie.protect_viewer_grant() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Viewer grants are never deleted; revoke instead' USING ERRCODE = '23514';
  END IF;
  IF OLD.revoked_at IS NOT NULL
     OR NEW.grant_id <> OLD.grant_id OR NEW.label <> OLD.label OR NEW.token_sha256 <> OLD.token_sha256
     OR NEW.scope <> OLD.scope OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at
     OR NEW.expires_at <> OLD.expires_at OR NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'A viewer grant can only be revoked, once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER viewer_access_grants_protect
  BEFORE UPDATE OR DELETE ON vie.viewer_access_grants
  FOR EACH ROW EXECUTE FUNCTION vie.protect_viewer_grant();

-- ---------------------------------------------------------------------------
-- Publication: audit records (vie) and sanitized read models (vie_pub).
-- ---------------------------------------------------------------------------
CREATE TABLE vie.publication_runs (
  publication_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  publication_key TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL CHECK (mode IN ('production', 'test_demo')),
  as_of TIMESTAMPTZ NOT NULL,
  publication_version TEXT NOT NULL,
  source_snapshot_ids JSONB NOT NULL CHECK (jsonb_typeof(source_snapshot_ids) = 'array'),
  signal_count INTEGER NOT NULL CHECK (signal_count >= 0),
  snapshot_count INTEGER NOT NULL CHECK (snapshot_count >= 0),
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER publication_runs_append_only BEFORE UPDATE OR DELETE ON vie.publication_runs FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

CREATE SCHEMA vie_pub;
REVOKE ALL ON SCHEMA vie_pub FROM PUBLIC;

-- True when the JSON object has exactly the allowlisted keys.
CREATE FUNCTION vie.jsonb_has_exact_keys(doc JSONB, allowed TEXT[]) RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
AS $$
  SELECT jsonb_typeof(doc) = 'object'
     AND doc ?& allowed
     AND NOT EXISTS (SELECT 1 FROM jsonb_object_keys(doc) k WHERE NOT (k = ANY (allowed)));
$$;

CREATE TABLE vie_pub.published_signals (
  publication_id UUID NOT NULL REFERENCES vie.publication_runs(publication_id),
  public_id TEXT NOT NULL CHECK (public_id ~ '^sg_[0-9a-f]{24}$'),
  mode TEXT NOT NULL CHECK (mode IN ('production', 'test_demo')),
  data_class TEXT NOT NULL CHECK (data_class IN ('exchange', 'synthetic', 'local_import')),
  issued_at TIMESTAMPTZ NOT NULL,
  strategy_id TEXT NOT NULL,
  venue TEXT NOT NULL,
  product_type TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  outcome TEXT NOT NULL,
  record JSONB NOT NULL,
  PRIMARY KEY (publication_id, public_id),
  CHECK (mode <> 'production' OR data_class = 'exchange'),
  CHECK (record->>'recordClass' = 'forward_shadow' AND record->>'label' LIKE 'SHADOW / SIMULATED%'),
  CHECK (record->>'publicId' = public_id AND record->>'dataClass' = data_class),
  CHECK (vie.jsonb_has_exact_keys(record, ARRAY[
    'publicId', 'recordClass', 'dataClass', 'label', 'strategyId', 'strategyVersion', 'configHashPrefix', 'venue', 'productType',
    'symbol', 'timeframe', 'direction', 'issuedAt', 'entryReferencePrice', 'initialStopPrice', 'lifecycleState', 'outcome',
    'exitReason', 'entryAt', 'exitAt', 'holdingHours', 'grossReturn', 'netReturn', 'netCompleteness', 'rMultiple',
    'maxFavorableExcursion', 'maxAdverseExcursion', 'unrealizedGrossReturn', 'fundingStatus', 'fillModel', 'flags', 'asOf']))
);

CREATE TABLE vie_pub.published_snapshots (
  publication_id UUID NOT NULL REFERENCES vie.publication_runs(publication_id),
  snapshot_public_id TEXT NOT NULL CHECK (snapshot_public_id ~ '^rp_[0-9a-f]{24}$'),
  mode TEXT NOT NULL CHECK (mode IN ('production', 'test_demo')),
  period_kind TEXT NOT NULL CHECK (period_kind IN ('daily', 'iso_week', 'month', 'quarter', 'year')),
  period_label TEXT NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  record JSONB NOT NULL,
  PRIMARY KEY (publication_id, snapshot_public_id),
  UNIQUE (publication_id, period_kind, period_label),
  CHECK (record->>'label' LIKE 'SHADOW / SIMULATED%'),
  CHECK (mode <> 'production' OR record->>'dataClass' IN ('exchange', 'none')),
  CHECK (mode <> 'production' OR record #>> '{portfolio,mode}' IS NULL OR record #>> '{portfolio,mode}' = 'official'),
  CHECK (vie.jsonb_has_exact_keys(record, ARRAY[
    'snapshotPublicId', 'label', 'dataClass', 'periodKind', 'periodLabel', 'periodStart', 'periodEnd', 'cutoff', 'partial',
    'revision', 'generatedAt', 'funnel', 'independent', 'portfolio', 'limitations', 'sampleAdequacy', 'versions', 'contentHash']))
);

CREATE TABLE vie_pub.published_methodology (
  publication_id UUID PRIMARY KEY REFERENCES vie.publication_runs(publication_id),
  document JSONB NOT NULL CHECK (jsonb_typeof(document) = 'object' AND document->>'label' LIKE 'SHADOW / SIMULATED%')
);

-- Pointer to the publication the dashboard serves (one row).
CREATE TABLE vie_pub.current_publication (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  publication_id UUID NOT NULL REFERENCES vie.publication_runs(publication_id),
  mode TEXT NOT NULL CHECK (mode IN ('production', 'test_demo')),
  as_of TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER published_signals_append_only BEFORE UPDATE OR DELETE ON vie_pub.published_signals FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
CREATE TRIGGER published_snapshots_append_only BEFORE UPDATE OR DELETE ON vie_pub.published_snapshots FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();
CREATE TRIGGER published_methodology_append_only BEFORE UPDATE OR DELETE ON vie_pub.published_methodology FOR EACH ROW EXECUTE FUNCTION vie.reject_mutation();

-- Read models served to viewers: the current publication only.
CREATE VIEW vie_pub.v_signals AS
  SELECT s.public_id, s.issued_at, s.strategy_id, s.venue, s.product_type, s.symbol, s.timeframe, s.outcome, s.data_class, s.mode, s.record
    FROM vie_pub.published_signals s JOIN vie_pub.current_publication c ON c.publication_id = s.publication_id;
CREATE VIEW vie_pub.v_snapshots AS
  SELECT s.snapshot_public_id, s.period_kind, s.period_label, s.period_start, s.revision, s.mode, s.record
    FROM vie_pub.published_snapshots s JOIN vie_pub.current_publication c ON c.publication_id = s.publication_id;
CREATE VIEW vie_pub.v_methodology AS
  SELECT m.document, c.mode, c.as_of, c.published_at
    FROM vie_pub.published_methodology m JOIN vie_pub.current_publication c ON c.publication_id = m.publication_id;
CREATE VIEW vie_pub.v_status AS
  SELECT c.mode, c.as_of, c.published_at,
         (SELECT count(*) FROM vie_pub.published_signals s WHERE s.publication_id = c.publication_id) AS signal_count,
         (SELECT count(*) FROM vie_pub.published_snapshots s WHERE s.publication_id = c.publication_id) AS snapshot_count
    FROM vie_pub.current_publication c;

-- Token check for the read-only API (no table access needed; hashes never exposed).
CREATE FUNCTION vie_pub.viewer_token_valid(p_token_sha256 TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM vie.viewer_access_grants
     WHERE token_sha256 = p_token_sha256 AND scope = 'performance_read' AND revoked_at IS NULL AND expires_at > now()
  );
$$;
REVOKE ALL ON FUNCTION vie_pub.viewer_token_valid(TEXT) FROM PUBLIC;

-- Read-only publication role: USAGE on vie_pub, SELECT on the four views and
-- EXECUTE on the token check. No access to schema vie, no write privileges.
-- Creating a role needs CREATEROLE; where the migration user lacks it, the
-- role is skipped with a notice and must be created by an administrator
-- (docs/OPERATIONS.md).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_publication_reader') THEN
    BEGIN
      CREATE ROLE vie_publication_reader NOLOGIN;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'vie_publication_reader not created (no CREATEROLE); create it and re-run the grants in docs/OPERATIONS.md';
    END;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vie_publication_reader') THEN
    GRANT USAGE ON SCHEMA vie_pub TO vie_publication_reader;
    GRANT SELECT ON vie_pub.v_signals, vie_pub.v_snapshots, vie_pub.v_methodology, vie_pub.v_status TO vie_publication_reader;
    GRANT EXECUTE ON FUNCTION vie_pub.viewer_token_valid(TEXT) TO vie_publication_reader;
  END IF;
END;
$$;

INSERT INTO vie.schema_migrations (version) VALUES ('005_portfolio_reporting');
