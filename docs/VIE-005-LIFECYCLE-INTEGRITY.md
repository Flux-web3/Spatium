# VIE-005 signal lifecycle integrity, idempotency and database enforcement

**Status (2 December 2026):** Implemented, tested (unit + PostgreSQL 17 integration + migration smoke; PR CI run 46835617968 passed) and merged into `main` via PR #16 (`0b42d32`) on 2 December 2026. **Not deployed, not operationally verified; owner review of issue #8 remains open.** All lifecycle records remain hypothetical SHADOW / SIMULATED signal records; none is a trade.

Related: [ADR-0006](DECISIONS/0006-typed-signal-lifecycle.md) (amended), [DATABASE-SCHEMA.md](DATABASE-SCHEMA.md#migration-008-vie-005-signal-lifecycle-integrity), [RESEARCH-ENGINE.md](RESEARCH-ENGINE.md#1-signal-lifecycle-vie-005), issue [#8](https://github.com/Flux-web3/VIE-MAVI/issues/8).

## 1. What was already implemented (PR #10, merged)

The typed lifecycle itself predates this phase: domain reducer `applySignalEvent` / `replaySignalLifecycle` (exact decimals, frozen issuance, typed errors), typed append-only events, the `signals` projection, migration 004's immutability trigger, payload `CHECK`s, sequence/terminal trigger and `vie.signal_effective_stop` view. Issue #8's original description is therefore largely delivered; this phase does not re-implement it.

## 2. Defects found by the audit

| # | Defect | Impact | Fix | Regression test |
|---|---|---|---|---|
| D1 | `issue()` replay check compared only 7 issuance columns; strategy/version, series, record class, run, evidence and source references were not compared | A changed request could silently reuse an earlier signal (`created: false`) with different evidence | Complete SHA-256 issuance fingerprint over every domain field + persistence context, persisted in `signals.issuance_fingerprint` (migration 008) | `lifecycle-integrity [I1]`, `issuance-fingerprint.test.mjs` |
| D2 | No candle-series identity validation: venue/product/symbol/timeframe of a stored signal come from the series join, so a mismatched `candleSeriesId` silently changed the signal's identity | A signal could be stored under a market it was not evaluated on | Series loaded and compared before any write (`series_identity_mismatch` / `unknown_series`) | `[I1]`, `[I2]` |
| D3 | Check-then-insert without serialisation | Concurrent identical issuance surfaced a unique-violation error (not an idempotent replay) and could create an orphan evidence snapshot in the losing transaction | `pg_advisory_xact_lock(hashtextextended('vie.signal:'‖key, 0))` before lookup; domain validation and series check before any write | `[I3]`, `[I4]` |
| D4 | Migration 004 SQL enforced only payload shape, sequence contiguity and terminal state | Direct SQL (or a buggy writer) could store wrong `from_state`, illegal transitions, earlier timestamps, entry after / expiry before the deadline, stale or non-tightening stops, `previous_stop` ≠ effective stop, partial/final quantity errors, wrong stop price or kind, and a projection that disagrees with history | Migration 008: per-event validation against the state rebuilt from the append-only history, plus deferred, commit-time projection reconciliation | `smoke_008.sql`, `[I6]`, `[I7]` |

No defect was found in the domain reducer. During implementation, the full suite was re-run after every fix (the restart rule): `npm run verify`, migration smoke 001–008, the full PostgreSQL integration suite, container non-root safe-mode and publication-disabled smoke, and a secret scan of the diff.

## 3. Canonical lifecycle contract (domain = SQL)

States `qualified` → `active` → terminal `stopped` | `exited` | `expired` | `invalidated` | `cancelled`. Legal events: from `qualified`: `entry_filled`, `expired`, `invalidated`, `cancelled`; from `active`: `stop_adjusted`, `partial_exit`, `stop_hit`, `rule_exit`. Nothing after a terminal state.

| Rule | Domain (`signal-lifecycle.ts`) | SQL (`vie.signal_event_violation`) |
|---|---|---|
| Sequence = previous + 1 | `out_of_order` | `does not follow` / `non_contiguous_sequence` |
| Event time ≥ previous event (issuance time initially) | `stale_event` | `event_time_before_previous_event` |
| `from_state` = current state | implicit (reducer state) | `from_state_mismatch` |
| Legal transition | `invalid_transition` | `illegal_transition` |
| Entry ≤ entry deadline | `entry_window_elapsed` | `entry_after_deadline` |
| Expiry ≥ entry deadline | `premature_expiry` | `expired_before_deadline` |
| Stop adjust: previous = effective stop | `stale_event` | `previous_stop_not_effective_stop` |
| Stop adjust: new > effective (long tightens only) | `loosening_stop` | `stop_not_tightened` |
| Stop adjust: new < decision reference | `invalid_stop` | `stop_not_below_reference` |
| Stop adjust: source candle present and newer than the last stop decision (issuance candle initially) | `missing_evidence` / `stale_event` | `missing_source_candle` / `stale_source_candle` |
| Partial: 0 < qty < remaining; declared remaining = remaining − qty | `quantity_exceeded` / `quantity_mismatch` | `partial_exit_closes_position` / `remaining_quantity_mismatch` |
| Final (stop hit / rule exit) qty = remaining | `quantity_mismatch` | `final_quantity_mismatch` |
| Stop hit price = effective stop; fill ≤ stop; gap reference < stop and fill ≤ reference | `stale_event` / `invalid_fill` | `stop_price_not_effective_stop` / `stop_fill_better_than_stop` / `invalid_gap_reference` |
| Stop kind: `initial` iff no adjustment, else `trailing` | `invalid_stop_kind` | `stop_kind_mismatch` |
| Terminal reason: `<kind>_stop_hit`, rule-exit reason, or expiry/invalidation/cancellation reason | reducer | `signal_projection_mismatch` |
| Projection (state, current stop, closed, remaining, last sequence, terminal reason) = replay of history; closed + remaining = issued | reducer | deferred `signals_projection_integrity` / `signal_events_projection_integrity` |

Decimals are compared exactly in both (`decCmp` / `NUMERIC`). The repository still replays the domain reducer first, so a valid write never reaches the SQL gate with a domain-invalid event; the SQL gate exists for writes that bypass the repository.

## 4. Issuance fingerprint (`vie-issuance-fingerprint-v1`)

SHA-256 (hex) over canonical JSON (code-point key order, `undefined` members dropped) of:

- `issuance`: signalId, strategyId, strategyVersion, configHash, venue, productType, symbol, timeframe, direction, issuedAtMs, sourceCandleOpenTimeMs, entryReferencePrice, initialStopPrice, quantity (all three exact-normalised with `dec`, no floating point), entryDeadlineMs, dataSnapshotRef;
- `context`: candleSeriesId (lower-case), recordClass, researchRunId (lower-case or null), evidence (JSON-normalised exactly as JSONB stores it), sourceReferences (order-sensitive).

Excluded: the signal UUID and evidence-snapshot UUID (generated per write). `candleSeriesId` and `researchRunId` are UUIDs too, but they identify the evaluated series and run and are stable across replays, so they are part of identity.

Replay rules: same fingerprint → existing signal, nothing written; different → `SignalConflictError` with `code = "issuance_conflict"`. The column is immutable once set (trigger) and must carry its version (`signals_fingerprint_versioned`).

**Legacy rows (pre-008, fingerprint NULL).** Migration 008 does not backfill: a fingerprint is evidence that a specific request was proven equivalent, and no request exists at migration time. On the next issuance with that key, the repository reconstructs the full input from the stored row, series and evidence snapshot, fingerprints it and compares. Only if equal does it set the fingerprint, in a projection-neutral update the trigger permits once. Limitation: a legacy row whose evidence snapshot is not reconstructable (non-array `source_references`, payload stored only by URI), or whose JSONB evidence no longer round-trips identically, can never be proven equivalent and always conflicts (fail-closed). No historical evidence is invented.

## 5. Concurrency, transactions and recovery

- Per-key `pg_advisory_xact_lock`: concurrent identical calls serialise; the first creates, the rest replay. Conflicting concurrent calls have exactly one winner.
- Domain validation and series identity run before the evidence snapshot is written; a rolled-back transaction leaves neither signal nor evidence.
- `appendEvent` remains a row-locked replay → insert one event → update projection in one transaction. The deferred projection triggers check the result at COMMIT, so the existing repository transaction model is unchanged. A failed append rolls back event and projection together.
- `NotifyingSignalWriter` still commits issuance/event and outbox intent atomically; replays return `duplicate` for both, so no duplicate intent is created, including after a PostgreSQL restart.

## 6. Requirements → implementation → test matrix (16 invariants)

| # | Invariant | Application | Database | Tests |
|---|---|---|---|---|
| 1 | Immutable signal issuance | frozen issuance; fingerprint replay/conflict | `protect_signal_issuance` (incl. fingerprint immutability) | domain `signal-lifecycle.test.mjs`; `research.integration` (immutable); `[I1]`, `[I5]`; `smoke_008` (issuance field change, fingerprint rewrite) |
| 2 | Immutable entry reference and initial stop | issuance never rewritten | same trigger; view derives effective stop from events | `research.integration`; `smoke_008`; `[I8]` (initial stop 90 preserved; `stop_price` unchanged) |
| 3 | Qualified → active entry | reducer | legal-transition + deadline check | `[I6]` (entry after deadline, illegal transition); `[I8]` |
| 4 | Stop adjustment / effective stop | reducer | `signal_history_state` + `signal_event_violation` | `[I6]` (previous ≠ effective, stale/missing candle); `[I8]` (SQL replay = domain) |
| 5 | Long-only tightening | `loosening_stop`, `invalid_stop` | `stop_not_tightened`, `stop_not_below_reference` | `[I6]`, `smoke_008`, `research.integration` |
| 6 | Initial vs trailing classification | `invalid_stop_kind` | `stop_kind_mismatch` | `[I6]` (both directions), `[I7]`, `[I8]` |
| 7 | Partial exit conservation | `quantity_exceeded/mismatch` | `partial_exit_closes_position`, `remaining_quantity_mismatch`, projection reconcile, 004 `closed+remaining=quantity` | `[I6]`, `[I8]` (two partials then rule exit) |
| 8 | Rule exit and distinct `exited` | reducer | payload CHECK (`rule_exit`→`exited`), `final_quantity_mismatch` | `research.integration`, `[I6]`, `[I8]` |
| 9 | Expiry / invalidation / cancellation | reducer | transition + `expired_before_deadline` | `[I6]`, `[I8]`, `smoke_008` (expiry exactly at deadline accepted) |
| 10 | Terminal enforcement | `terminal` | trigger + `event_after_terminal_state` + protect trigger | `[I6]`, `[I8]` (after restart), `smoke_008` |
| 11 | Sequencing and timestamp order | `out_of_order`, `stale_event` | contiguity + `event_time_before_previous_event` | `[I6]`, `smoke_008` |
| 12 | Duplicate delivery / conflicting event IDs | fingerprint equality → `duplicate`; else `event_conflict` | `signal_events_key_unique` | `research.integration`, `[I6]`, `[I8]` |
| 13 | Deterministic reconstruction | `replaySignalLifecycle`; `load` = `loadAll` | `signal_history_state` | `[I8]` (domain = reload = bulk = SQL replay = projection) |
| 14 | Projection reconciliation | repository writes projection from reducer | deferred constraint triggers | `[I6]` (changed without event, event without projection, wrong value, wrong quantity, wrong terminal reason), `smoke_008`, `[I7]` |
| 15 | Idempotent, concurrent issuance | fingerprint + advisory lock + series check | fingerprint columns/immutability | `[I1]`–`[I5]`, durability `[1]` |
| 16 | Restart and recovery | replay is read-only | n/a | `[I8]` (PostgreSQL restart + new repository/writer; state hashes of signals, events, evidence, outbox, simulations unchanged), durability E2E, `forward.integration` |

`[In]` = `test/integration/lifecycle-integrity.integration.mjs`. Migration coverage: `validate-migrations.sh` (008 up over seeded typed lifecycles, enforcement smoke, down with data, re-apply, down); `[I7]` (008 refuses an invalid existing history and rewrites nothing; down/up round-trip); `[I9]` (runner re-application idempotent, checksum recorded and tamper detected).

## 7. Interaction with simulation, portfolio, reports and outbox

Migration 008 changes no row, column or rule outside `vie.signals` / `vie.signal_events`. Simulation runs and legs, portfolio and report records reference signals but are not rewritten. The full PostgreSQL suite (research, forward, performance, durability, backup/restore) passes unchanged. Encrypted restore is unaffected because `pg_dump` creates triggers after loading data.

## 8. Known limitations

- SQL history validation is O(events) per insert (O(n²) per signal). Lifecycles hold tens of events, so this is negligible; it would need a cached history row if lifecycles ever grow large.
- The SQL gate validates typed (lifecycle-versioned) signals only; legacy mapping-based signals keep their 001 rules.
- Down migration 008 is for disposable databases; it drops the fingerprint columns (fingerprints would have to be re-established after a re-apply).
