# VIE-008 — Historical data qualification and research validation (Stage 9)

**Snapshot:** 7 December 2026 · **Status:** pipeline implemented and tested offline; **NOT qualified** · **Scope:** crypto Spot and linear perpetuals only

Stage 9 turns the frozen S05 protocol and the VIE-001 and VIE-006 policies into a single, reproducible, fail-closed qualification assessment. This build implements the **pipeline**. It has **no accepted real-data evidence**:

- no rights-cleared history has been collected;
- no provider has been contacted;
- the acceptance thresholds, the VIE-001 and VIE-006 policies and every cost source remain unapproved.

Every result in this document comes from labelled synthetic fixtures or from a real-archive declaration that has no rows. **None of it is market evidence, and nothing here is a performance claim.**

## Command

```
npm run admin -- vie:history:qualify --fixture <synthetic-cycles|synthetic-whipsaw|synthetic-perpetual|synthetic-defective|real-unapproved>
npm run admin -- vie:history:qualify --price-manifest <m.json> --price-rows <rows.json>
  [--volume-manifest <m.json> --volume-rows <rows.json>]    # VIE-001 input: 1h candles
  [--trades-manifest <m.json> --trades-rows <rows.json>]    # VIE-006 input: trade-derived one-minute aggregates
  [--acceptance <acceptance.json>] [--at <ISO UTC>] [--format text|json|both] [--output <file.json>] [--repo-root <dir>]
```

**Offline by construction.** The command runs before configuration loading and reads only:

- tracked config: thresholds, the S05 protocol, and the rights and cost registers;
- optionally, local files that the owner supplies.

It opens no network, database, Telegram or payment connection. Test `[V20]` asserts this statically for every Stage 9 module.

**Exit codes:**

| Code | Meaning |
|---|---|
| 0 | qualified (needs accepted real-data evidence; unreachable today) |
| 3 | evaluated, not qualified |
| 1 | evaluation error: bad flags, unreadable, oversize (> 512 MiB) or non-JSON input, malformed thresholds |

**Three inputs, each validated independently.** A run takes up to three local datasets, each a manifest (`spatium-vie008-dataset-v2`) plus a rows file:

| Role | `datasetKind` | Feeds | Rights dataset | If absent |
|---|---|---|---|---|
| `price` (required) | `candles` | S05 protocol, final OOS, robustness | `klines` | error |
| `volume` | `candles` (1h) | VIE-001 baseline | `klines` | `vie001.dataset` = `missing` |
| `trades` | `trade_aggregates_1m` | VIE-006 features and anomalies | `trades` | `vie006.trade_derived_data` = `missing` |

Each role must carry its expected kind (`inputs.<role>.kind`). All inputs must describe the same venue, product and symbol (`inputs.same_instrument`) and the same evidence class (`evidence.single_class`). A missing input is never a pass.

**Runtime validation (fail closed).** Every externally supplied object is validated before use:

- manifests: exact field set, schema version, dataset ID pattern, kind, class, in-scope venue/product/symbol/timeframe, rights-approval shape, instrument mapping (trade aggregates need `mappingId` and `mappingVersion`), window dates, file list with SHA-256, declared row count and content hash. A malformed manifest gives a single `manifest.valid` failure and the dataset is `rejected` without further evaluation;
- rows: must be an array; each row is structurally validated (`integrity.valid_rows`) before any arithmetic;
- registers: the rights and cost registers are validated (`registers.rights_valid`, `registers.costs_valid`); malformed registers fail and are not used, absent registers are `missing`;
- thresholds: a thresholds file missing whole sections is an input error (exit 1); one that is present but relaxes a rule fails `thresholds.valid`.

`--output` writes the JSON report with mode 0600. With a fixed `--at`, identical inputs produce an identical `reportHash`.

## Evidence classes (never mixed)

| Class | Meaning | Can qualify? |
|---|---|---|
| `synthetic` | Generated fixtures, labelled `fixture_not_evidence` | never |
| `historical` | Rights-cleared exchange history (train and validation windows) | yes, with every approval |
| `out_of_sample` | The one-shot final OOS window of the frozen protocol, reported as its own dimension | yes, with every approval |
| `live` | Forward or production data | never Stage 9 evidence; refused |

A run holds exactly one dataset class. Mixed classes are rejected.

Each dataset must show its class consistently in three places:

- the declared class;
- its source kind (`synthetic_fixture` versus an archive, REST or local import);
- the provenance of every row.

The report lists dimension and dataset IDs per class in `evidenceByClass`. In a historical run, the final OOS appears only under `out_of_sample`.

## Qualification states (worst wins)

`rejected` < `blocked` < `evidence_missing` < `fixture_only` < `evidence_complete_pending_acceptance` < `qualified`

| State | Meaning |
|---|---|
| `rejected` | A check failed: defective data, a protocol edit, mixed classes, a failed gate. |
| `blocked` | An owner decision or approval is outstanding: rights, mapping, thresholds, policies, cost sources. |
| `evidence_missing` | Required evidence does not exist. No rows, no trade-derived data, final OOS not run. Missing data is never treated as zero or as a pass. |
| `fixture_only` | The pipeline ran end to end on synthetic fixtures. This shows software behaviour, not market validity. |
| `evidence_complete_pending_acceptance` | The best state a run can reach. |
| `qualified` | **Unreachable in this build.** It needs an owner acceptance that is attributable, bound to this report's exact `evidenceHash`, and verified by a trusted mechanism. No trusted verifier exists (`TRUSTED_ACCEPTANCE_VERIFIER = null`), so complete evidence stays `evidence_complete_pending_acceptance`. |

## Acceptance integrity

An acceptance object is never trusted because it exists. `--acceptance` is assessed and reported, and it **never changes the state or the evidence**:

| Status | Condition |
|---|---|
| `missing` | no acceptance supplied |
| `malformed` | not exactly `{acceptedBy, acceptedAt (ISO UTC), evidenceRef, evidenceHash (lower-case SHA-256)}`: missing, extra or blank fields, bad dates, arrays, the legacy `reportHash` binding |
| `evidence_hash_mismatch` | bound to different evidence |
| `not_applicable_synthetic` | synthetic runs are never accepted |
| `evidence_not_complete` | the evidence state is below `evidence_complete_pending_acceptance` |
| `unverifiable_no_trusted_verifier` | well-formed and bound to complete evidence, but its author cannot be verified |

There is no `verified` status. `evidenceHash` is computed over the report body **without** the acceptance; `reportHash` covers the body, `evidenceHash` and the acceptance assessment. An acceptance can therefore be bound to evidence before it exists, and the evidence never depends on the acceptance. Tests `[V16]`, `[V17]` and `[V21]` cover missing, forged, incomplete, mismatched and correctly bound approvals.

## What is checked

### 1. Dataset qualification

Module: `apps/worker/src/vie008/dataset.ts`. All ratios are exact decimals computed on integer counts. Nothing is filled, interpolated or repaired.

| Area | Checks |
|---|---|
| Evidence class | Known; not live; matches the source kind; every row's provenance matches |
| Scope | Spot or linear perpetual; allowed source kind (`exchange_archive`, `exchange_rest`, `local_import`) |
| Rights | See below; the register entry's dataset must match the kind (`klines` for candles, `trades` for trade aggregates) |
| Instrument mapping | Approved with evidence; symbol = base + quote; linear perpetual needs an exact positive contract size and a settlement asset; spot has none |
| Integrity | Structural row validation; for candles also domain `validateCandle` on every row (decimals, OHLC consistency, close time); a single series; strictly increasing open times (no duplicates); zero-volume share, ceiled to 6 dp |
| Timestamps | UTC grid alignment; `close = open + timeframe`; every row inside the declared window |
| Completeness and continuity | See below |
| Provenance | Delivered rows reproduce the declared row count and `candleSnapshot` content hash; every file is listed with a SHA-256 and no path traversal; provider invalid-row and conflict counts |

**Rights.** `config/market-data-rights-register.v2.json` is authoritative:

- the manifest state must equal the register state;
- the register entry must match the venue, product and `klines` dataset;
- real data needs an `approved_*` state **and** an attributable approval record.

**Trade-derived one-minute aggregates** (VIE-006 input) are checked against `tradeAggregates` thresholds:

- every row belongs to the manifest's mapping (mapping ID and version, venue, product, instrument, quote asset);
- windows are minute-aligned; a `complete` minute has full coverage, measurements, consistent OHLC and, where classified, aggressor turnover that sums exactly to quote turnover;
- the share of complete minutes, missing minutes, the largest gap and the history length (≥ 8 days, the VIE-006 warm-up) over the declared window;
- the delivered rows reproduce the declared row count and content hash (`hashObject` over the rows);
- synthetic rows carry a `fixture:` mapping ID and can never be declared historical.

**Completeness and continuity** are measured over the **declared window**, not just first..last. That window includes:

- the number of expected candles;
- missing candles, including leading and trailing gaps;
- the largest gap;
- coverage, floored to 4 dp.

If ordering, alignment or the window fail, gaps cannot be counted, so completeness fails closed.

**A declaration without rows** has nothing to fail, so its data-quality checks become `missing` and are never passed. The `real-unapproved` declaration is therefore `blocked` (by rights), not `rejected`.

### 2. Costs, funding, margin and liquidation

Module: `costs.ts`.

Every required item must be `approved` in `config/cost-and-margin-source-register.v1.json`:

- **spot:** fees, spread, slippage;
- **perpetual:** additionally funding history, margin tiers, maintenance-margin and liquidation semantics, and mark and index prices.

For real data, any other status is `blocked`.

Funding semantics come from the research engine:

- spot is `not_applicable`;
- a perpetual without supplied funding history is `unavailable`, never zero. Perpetual net results are therefore incomplete (`expectancy: null` in the `synthetic-perpetual` fixture).

Protocol cost scenarios are labelled **sensitivity assumptions**, with exact round-trip bps (`2 × (fee + half-spread + slippage)`). They are never venue costs. No generic liquidation formula is applied across venues.

### 3. S05: frozen protocol, reproducibility, one-shot OOS

Module: `validation.ts`.

**Protocol.** The protocol must be:

- `frozen`;
- hash-equal to the pinned hash in the thresholds (`9d895192…`);
- hash-equal to the tracked `config/s05-real-data-protocol.v1.json`.

The instrument and timeframe must be protocol instruments.

Any edit, drift or scope mismatch rejects the run **before any experiment runs**. S05 never runs on a rejected dataset; its dimensions are `blocked` with `dataset_rejected`.

**Reproducibility.** Every pre-registered experiment in the S05 matrix runs `reproducibilityRuns` (2) times. A result counts only if every run has an identical result hash.

**One-shot final OOS (disabled):**

- `FINAL_OOS_EXECUTION_ENABLED = false` in `validation.ts`; there is no flag or library parameter that runs it. Every report states `finalOosExecutionEnabled: false`.
- On fixtures it is suppressed (reserved for real data).
- On real data the dimension is `blocked` (`oos.final_evaluation`: disabled pending explicit owner authorization). Enabling it is a code change that needs that authorization, a dataset that is otherwise complete and a recorded evaluation (`vie.protocol_oos_evaluations`).
- A recorded evaluation for the same protocol hash and series makes it `blocked` (consumed). It is read, never re-run.

### 4. Robustness, sensitivity, regimes and overfitting

The following gates are exact-decimal comparisons against the thresholds:

- primary-scenario net expectancy (validation window), plus an optional stress scenario;
- final-OOS closed trades and net expectancy;
- deflated Sharpe probability;
- PBO across the registered grid;
- the top trade's share of gross profit;
- the shuffled-path percentile (negative control);
- the largest single calendar year's share of positive profit;
- positive volatility regimes;
- doubled slippage not reversing a positive result.

**Volatility regimes.** For each candle, take the mean of `(high − low) / close` over the preceding 20 candles. Split these into equal-count terciles using **train and validation data only**, never the OOS window. Each trade's net P&L is summed exactly to the regime at its entry.

**Unavailable diagnostics.** These include too few trades for DSR or PBO, or a net result that is unavailable without funding. On real data they are `missing`, never zero.

**On fixtures,** every metric gate is `not_applicable` and its value is reported for transparency only.

### 5. VIE-001 and VIE-006

**VIE-001** evaluates the supplied `volume` dataset (it is never derived from the price input). The policy must be approved; the tracked policy is provisional ([#1](https://github.com/Flux-web3/VIE-MAVI/issues/1)). The dimension also checks:

- the timeframe is supported by the policy (1d is `unsupported_insufficient_sample`, so the volume series uses 1h);
- deterministic re-evaluation of the last 30 points;
- an insufficient-sample share of at most 0.05;
- the volume dataset's state.

**VIE-006** replays the supplied `trades` dataset (it no longer replays an internal fixture). The anomaly policy must be approved; it is provisional and cannot be approved in this build. Without a trades input the dimension is `missing` ([#3](https://github.com/Flux-web3/VIE-MAVI/issues/3)); a rejected or wrong-kind dataset fails and is never replayed; a window shorter than the 8-day history is `missing`. Otherwise the rows are converted to 1h bars and replayed twice through the Stage 7 engine, checking:

- determinism;
- registry and policy hash identity;
- the evidence label matches the class: `fixture_not_evidence` for synthetic, `real_data_research_not_validated` otherwise;
- no event is eligible for notification;
- at least one observation.

### 6. Report and hashes

Module: `report.ts`. The report pins:

- **sources:** dataset manifest hashes;
- **datasets:** content hashes (`candleSnapshot` for candles, `hashObject` for trade aggregates);
- **policies:** S05 protocol, VIE-001 policy, VIE-006 anomaly policy and feature registry, thresholds, and the cost and rights registers;
- **code:** SHA-256 over the Stage 9, research, features and domain sources, or over the compiled `dist` inside the container image;
- **inputs:** a combined hash.

`evidenceHash` covers the evidence body; `reportHash` covers it plus the acceptance assessment. Text output lists every `fail`, `blocked` and `missing` check as a blocker.

## Acceptance thresholds (proposed, unapproved)

The thresholds are in `config/vie008-qualification-thresholds.proposed.v1.json` (`v1-proposed-1`, `status: proposed`, `approval: null`). They were written before any real data existed and were never tuned on it.

`validateThresholds` refuses any relaxation that would:

- accept synthetic or live evidence;
- drop the rights, mapping, hash or row-count requirements;
- unpin or unfreeze the protocol, or allow a repeatable OOS;
- use fewer than 2 reproducibility runs or fewer than 30 OOS trades;
- set probabilities outside [0, 1];
- accept unapproved policies or costs;
- set trade-aggregate completeness below 95 % or history below 8 days;
- remove funding, margin or liquidation items for perpetuals.

Test `[V02]` covers 24 mutations.

| Area | Proposed threshold |
|---|---|
| Coverage | ≥ 99.9 % of the declared window |
| Missing candles | ≤ 2 |
| Largest gap | ≤ 1 candle |
| Zero-volume share | ≤ 0.01 |
| Provider conflicts / invalid rows | 0 / 0 |
| Primary cost scenario | `stress-25bps-round-trip` net expectancy > 0 |
| Stress cost scenario | `stress-50bps-round-trip` (reported) |
| Final OOS | ≥ 30 closed trades; net expectancy > 0 |
| Deflated Sharpe probability | ≥ 0.95 |
| PBO | ≤ 0.5 |
| Top trade share | ≤ 0.5 |
| Shuffled percentile | ≥ 0.95 |
| Single-year profit share | ≤ 0.6 |
| Volatility regimes | ≥ 2 of 3 positive |
| VIE-001 insufficient-sample share | ≤ 0.05 over 30 points |
| Trade aggregates: complete minutes | ≥ 99.5 % of the declared window |
| Trade aggregates: missing / largest gap | ≤ 60 minutes / ≤ 15 minutes |
| Trade aggregates: history | ≥ 8 days |

## Current results (7 December 2026, `--at 2026-12-07T00:00:00Z`)

| Input | State | Blockers | Notes |
|---|---|---|---|
| `synthetic-cycles` | **blocked** | 3 | Price, volume and trade datasets all `fixture_only`; S05 reproducible; OOS suppressed; DSR and PBO unavailable (too few trades); 2/3 regimes positive (fixture value, not evidence); VIE-006 replays the supplied trade fixture deterministically |
| `synthetic-whipsaw` | **blocked** | 3 | Negative fixture expectancy reported, not gated |
| `synthetic-perpetual` | **blocked** | 5 | Perpetual net expectancy `null`: funding unavailable, never zero; no volume or trade input, so `vie001.dataset` and `vie006.trade_derived_data` are `missing` |
| `synthetic-defective` | **rejected** | 16 | 3-candle gap, duplicate, misaligned timestamp and inverted OHLC each detected; S05 not run |
| `real-unapproved` (Binance Spot BTCUSDT: 1d klines B6, 1h klines B6, trade archive B8; no rows) | **blocked** | 31 | See below |

Every run reports `finalOosExecutionEnabled: false` and, without `--acceptance`, acceptance `missing`.

The three blockers in the `synthetic-cycles` and `synthetic-whipsaw` runs are:

- proposed thresholds;
- the provisional VIE-001 policy;
- the provisional VIE-006 policy.

The `real-unapproved` declarations (price, volume and trades) are blocked by:

- rights `owner_acceptance_required` on all three (B6 klines, B8 trades);
- unverified mappings;
- three non-approved cost items;
- proposed thresholds;
- the provisional VIE-001 and VIE-006 policies.

They also have no rows, so completeness, complete minutes, provenance and every research dimension are `evidence_missing`.

**Stage 9 qualification status: NOT QUALIFIED.** No accepted real-data evidence exists.

## Blockers to real qualification (owner decisions)

1. Rights approval for a kline source and its intended use, plus an operating territory ([#3](https://github.com/Flux-web3/VIE-MAVI/issues/3)). Binance Vision B6 and B7 need owner acceptance; Bybit Y1 and Y2 are pending written clarification. **Then** an authorized, recorded collection run. None was performed.
2. Approved instrument mappings, including perpetual contract size and settlement asset.
3. Approval of the Stage 9 acceptance thresholds, or owner-specified replacements.
4. Approved VIE-001 policy ([#1](https://github.com/Flux-web3/VIE-MAVI/issues/1)). The VIE-006 anomaly policy needs an approval-evidence model, which does not exist by design.
5. Approved cost sources for fees, spread and slippage, and for perpetuals also funding history, margin tiers, liquidation semantics and mark/index prices ([#6](https://github.com/Flux-web3/VIE-MAVI/issues/6)).
6. Rights-cleared trade-derived one-minute aggregates for VIE-006 validation.
7. Authorization to enable and consume the one-shot final OOS (a code change; disabled in this build).
8. A trusted mechanism to verify an attributable owner acceptance bound to the evidence hash (none exists; qualification is unreachable until it does).

## Relation to `vie:release:readiness`

Gate 5 (`research_validation`) of the Stage 8 readiness command remains independently fail-closed and reports `NOT_READY`. Linking it to an accepted Stage 9 report needs a persisted acceptance record. That is deliberately not built until real evidence exists.

## Tests

`test/worker/vie008-qualification.test.mjs` contains 27 tests (`[V01]`–`[V27]`):

| Tests | Coverage |
|---|---|
| `[V01]`–`[V03]` | Thresholds and state ordering |
| `[V04]`–`[V12]` | Dataset completeness, gaps (interior, leading, trailing), duplicates, misalignment, OHLC, foreign series, window, exact zero-volume boundary, provenance, evidence-class mixing, rights-register authority, mapping, perpetual contract size, row-less declarations |
| `[V13]` | Costs |
| `[V14]`–`[V15]` | Protocol edit, drift and scope rejection; no research on rejected data |
| `[V16]`–`[V17]` | End-to-end synthetic run with three inputs; real-data code path with forged, in-memory approvals (final OOS disabled, VIE-001/VIE-006 inputs missing, acceptance cannot lift the state, consumed OOS) |
| `[V18]`–`[V19]` | CLI flags, determinism, file mode, exit codes; local price/volume/trade files; malformed files exit 1 |
| `[V20]` | Static offline guarantee |
| `[V21]` | Acceptance: missing, malformed (13 forms), forged, mismatched, synthetic, incomplete evidence and correctly bound but unverifiable; the report's state and `evidenceHash` never change |
| `[V22]` | 22 manifest mutations rejected with a single `manifest.valid` failure; non-array rows and junk rows rejected |
| `[V23]` | Malformed rights and cost registers fail, absent ones are `missing`; thresholds missing sections throw |
| `[V24]` | Trade-aggregate missing minutes, gaps, partial coverage, incomplete minutes, foreign mapping, aggressor sums, misalignment, short history, content hash, synthetic relabelling |
| `[V25]` | VIE-006 on supplied trades: absent → `missing`; rejected or wrong kind → `fail`, never replayed; forged real path labelled `real_data_research_not_validated` and still blocked |
| `[V26]` | Cross-input instrument, role-kind and evidence-class consistency |
| `[V27]` | Final OOS execution disabled |

### Pre-merge remediation (gap audit)

An audit of the first Stage 9 build against its specification found and fixed:

| Gap | Fix |
|---|---|
| A well-formed acceptance object (any `reportHash`) could qualify a report | Acceptance must bind the exact `evidenceHash`; no trusted verifier exists, so qualification is unreachable (`[V21]`) |
| VIE-001 read the price candles' volume; VIE-006 replayed an internal fixture instead of supplied data | Separate `volume` and `trades` inputs with their own manifests, rights dataset, provenance and class (`[V24]`–`[V26]`) |
| Manifests, rows and registers were trusted after a type cast | Runtime validation with exact field sets; malformed input is rejected or exits 1 (`[V22]`, `[V23]`) |
| The final OOS could be run through the library (`runFinalOos`) | Removed; `FINAL_OOS_EXECUTION_ENABLED = false` (`[V17]`, `[V27]`) |
| Inputs for different instruments or kinds could be combined | `inputs.same_instrument` and `inputs.<role>.kind` (`[V26]`) |
| Thresholds missing sections were still evaluated | Input error (exit 1) (`[V23]`) |
| Calendar-invalid window dates (`2026-02-30`) were accepted | Exact calendar-date validation (`[V22]`) |
