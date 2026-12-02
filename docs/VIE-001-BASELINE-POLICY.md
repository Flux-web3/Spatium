# VIE-001 baseline policy framework, options and calibration evidence

**Status (2 December 2026):**

- Implemented, tested locally and merged into `main` via PR #17 (`ab740a0`). Integrated-main CI run [46882704375](https://github.com/Flux-web3/VIE-MAVI/actions/runs/46882704375) passed. **Not deployed and not evaluated against qualified real-market history.**
- **Every setting below is PROPOSED and needs an owner decision.** Nothing has been approved.
- The owner-approved statistic is unchanged: the arithmetic mean of eligible completed observations over the preceding seven calendar days.
- No real market history was used. All evidence comes from deterministic synthetic fixtures. It shows how the calculation behaves; it is not real-market predictive evidence.

Related documents:

- Issue [#1](https://github.com/Flux-web3/VIE-MAVI/issues/1)
- [ADR-0007](DECISIONS/0007-slot-aligned-volume-baseline.md) (amended)
- Machine-readable output: [`research/vie001/baseline-policy-comparison.v1.json`](../research/vie001/baseline-policy-comparison.v1.json)
- Proposed policy: [`config/vie001-baseline-policy.proposed.v2.json`](../config/vie001-baseline-policy.proposed.v2.json), hash `f7aaa033e8c30780c60f1d6062e34fd3ff7e25f0eb279ec76aa277b59c4cf547`

## 1. Audit of the existing implementation (`vie-baseline-slot-v1`, PR #10)

**Correct and preserved:**

- The arithmetic mean over same-UTC-slot candidates `t − k·24h` (k = 1..7), each inside `[t − 7d, t)`.
- UTC epoch arithmetic, so there are no daylight-saving effects.
- Missing slots are excluded and never treated as zero.
- Explicit `warmup` and `insufficient_sample` states.
- `zero_baseline` produces no infinite ratio.
- The robust median/MAD detector is diagnostic only.
- Series isolation.
- The v1 tests still pass unchanged.

**Defects and gaps found:**

| # | Finding | Impact | Resolution |
|---|---|---|---|
| B1 | `saveBaselineObservation` hard-coded `volume_field = quoteVolume`. | A base-volume policy would have been stored as quote turnover (silent substitution). | The observation now carries `volumeField`. Unhashed v1 persistence is retired in migration 009 (see B2). Regression tests: `baseline-policy.test.mjs` and integration `[R3]`. |
| B2 | Policy identity was a version string only, and persistence used `ON CONFLICT DO NOTHING`. | Two different policies, or changed inputs under the same version, were silently indistinguishable; a conflicting recomputation was dropped without notice. | A hashed policy document, a registry with one hash per version, input and observation hashes, a typed `observation_conflict`, and append-only rows (migration 009). Tests: `[R2]`, `[R3]`, `smoke_009.sql`. |
| B3 | There were no distinct exclusion reasons for maintenance, stale, unverified-mapping or incomplete windows. The calculator also did not check `isFinal` itself. | Data-quality causes were invisible, and a non-final candle passed in would have counted. | `ObservationFlag` inputs with explicit reasons, plus `current_incomplete`, `current_maintenance` and `current_unverified_mapping` states. Tests: baseline-policy cases. |
| B4 | No provenance or measure guard. | Trade-derived and candle-derived turnover, or base and quote volume, could be mixed. | Every observation declares its measure and provenance; a mismatch with the policy throws, and the database repeats the check. Tests: isolation cases and `[R3]`. |
| B5 | 1d was "supported" but flagged `thinDailySample` (at most 7 samples). | A seven-sample daily baseline could be presented as if it were mature. | The proposal marks 1d `unsupported_insufficient_sample`. It returns a reason and never widens the lookback. |

## 2. Policy framework (`vie-baseline-policy-v2`)

A policy is a canonical JSON document, and its SHA-256 hash is its identity. A policy fixes:

- the statistic (`arithmetic_mean`, invariant);
- the lookback (7 days, invariant);
- alignment;
- the timestamp rule;
- the minimum number of eligible samples;
- which timeframes are supported;
- the partial current-window rule and the maximum current age;
- the missing, maintenance, stale and unverified-mapping rules;
- the measured-zero rule;
- the outlier mode and threshold;
- the floor;
- the volume measure and provenance;
- the zero-baseline and recalculation rules;
- its status (`provisional` / `approved`, where approval requires an approval record) and its purpose (`production_candidate` / `research_control`).

Additional rules:

- Unaligned windows are allowed only as a research control.
- The same policy applied to the same inputs always produces the same `inputHash`, `observationHash` and status.
- A policy change creates a new version and hash. Stored observations are never recomputed under a different identity (enforced by the database).

## 3. Options matrix (owner decisions)

Each choice below lists the options analysed and the proposed option. The proposal is marked **P**, and every **P** requires an owner decision.

For each option the matrix gives its definition, advantages, disadvantages and failure modes, plus its effect on:

- sample sufficiency (S);
- false positives (FP);
- delayed or suppressed detections (D);
- computation and storage (C).

It also states what evidence would justify the choice (E).

### 3.1 Minimum eligible sample count

| Option | Definition | + | − / failure modes | S | FP | D | C | E |
|---|---|---|---|---|---|---|---|---|
| 3 | ≥3 of the 7 aligned slots. | Highest availability: 80% with 20% of windows missing; 86% through a 3-day mapping outage. | Mean of 3 → relative standard error ∝ 1/√3 = 0.577; weekday imbalance. | high | more (noisy mean) | fewest suppressions | – | Real-data FP rate at n=3 acceptable. |
| 4 | ≥4 of 7. | Within 0.2% of the min-3 outcomes on fixtures. | Unbalanced week. | high | moderate | few | – | as above |
| **5 (P)** | ≥5 of 7 (the v1 placeholder). | Majority of the week; relative standard error 0.447. | 76% availability at 20% missing; a 3-day outage suppresses 86% of the next week. | medium | lower | moderate | – | Real coverage statistics per venue. |
| 6 | ≥6 of 7. | Near-full week. | 49% availability at 20% missing. | low | low | many | – | Very clean feeds. |
| 7 | All 7. | Weekday-balanced, fully comparable. | 25% availability at 20% missing; one maintenance window suppresses a whole week's slot. | very low | lowest | most | – | Near-perfect coverage only. |

### 3.2 Observation window and boundary alignment

- **P: `same_utc_slot`.** The 7 candidates are `t − k·24h`, k = 1..7, all in `[t − 7d, t)`, keyed on the candle open-time grid.
- **Alternative: `all_prior_7d`.** Every window in `[t − 7d, t)`. This gives 168 samples for 1h but mixes time-of-day.

On the diurnal fixture, the unaligned control raises 15 false positives (8.9%) and the aligned proposal raises 0. Unaligned is allowed only as a research control.

**E:** real intraday seasonality per venue and instrument.

### 3.3 Intraday slot alignment

- **P: exact same UTC open time.** No tolerance: a slot either exists on the grid or is missing.
- **Alternative: a ±1-window tolerance.** More samples, but it blends adjacent hours and breaks exactness.

Computation is O(7) reads per evaluation (aligned) against O(7 × windows per day) (unaligned).

### 3.4 UTC handling and timestamp normalisation

- **P: UTC epoch milliseconds on the open-time grid.** Day boundaries are UTC midnight. Source timestamps are normalised by the adapters, and validated candles must be grid-aligned.
- **Alternative: the exchange's local trading day.** Not meaningful for 24/7 crypto, and it introduces daylight-saving ambiguity.

Fixture: the 1 February 00:00 UTC observation uses 25–31 January 00:00 UTC.

### 3.5 Partial current window

- **P: exclude** (`current_incomplete`).
- **Alternative: elapsed-time normalisation**, scaling the partial value by `tf / elapsed`. Faster alerts, but it amplifies early-window noise and needs a fixture-tested formula and approval. The validator currently refuses it.

Effect: 1 window of delay at most, with no false positives from scaling.

### 3.6 Missing candles and exchange maintenance

- **P: exclude with a reason** (`missing` / `maintenance`). The sample count falls, and nothing is counted as zero.
- **Alternative A: treat maintenance as a measured zero.** Rejected: it violates "missing ≠ zero" and drags the mean down, creating false highs after the outage.
- **Alternative B: replace with the previous value.** Rejected as fabrication.

Fixture: a weekly 4-hour maintenance block costs 2.4% availability under the proposal and 16.7% under min 7.

### 3.7 Stale observations

- **P: exclude stale historical windows**, and report `current_stale` for the current window. An optional `maxCurrentAgeMs` is offered, but no limit is proposed: null is an owner decision.
- **Alternative: keep stale windows with a flag.** More samples, but stale data silently becomes "valid".

Fixture: 15% stale gives 82% availability under the proposal.

### 3.8 Invalid or unverified contract metadata

- **P: exclude** (`unverified_mapping`); the current window reports `current_unverified_mapping`.
- **Alternative: accept with a flag.** Risks a wrong unit, contracts against base volume, distorting the mean.

Fixture: a 3-day outage suppresses 86% of the following week under min 5, but only 14% under min 3. This is the strongest trade-off for the minimum-sample decision.

### 3.9 Measured zero-turnover windows

- **P: eligible**, because a measured zero is a real observation and an all-zero window gives `zero_baseline` with no ratio.
- **Alternative: exclude.** Avoids small denominators, but hides genuine market inactivity.

Fixture: the proposal and the exclude variant agree on 98% of outcomes.

### 3.10 Candle-derived vs trade-derived quote turnover

- **P: candle-derived quote turnover** for the candle research path. Trade-derived turnover from the one-minute aggregates is a separate provenance with its own policy version.
- **Alternative: trade-derived** (1m only; aggregate coverage states map to flags via `flagsFromCoverageState`).

The two are never substituted for each other; mixing them throws, and the database refuses it.

**E:** a reconciliation study of trade-derived against kline turnover per venue (`qualify:trades` exists offline).

### 3.11 Outlier handling

- **P: diagnostic only.** The median/MAD flag is reported, and the mean includes every eligible sample, as approved.
- **Alternative: exclude MAD outliers from eligibility.** The statistic is still a mean, but it changes the sample.

On fixtures the exclusion variant:

- removes the 20× outlier's effect (+208% shift in the mean → 0);
- **misses the sustained surge entirely** (0% detection, compared with 100% for the proposal);
- changes 71% of outcomes;
- suppresses ordinary weekend samples whenever the MAD is 0.

**It is not recommended.** One historic 20× outlier inflates up to 5 later baselines under the proposal; this is reported, not hidden.

### 3.12 Minimum-volume floor

- **P: none.** The floor is an optional `below_floor` state.
- **Alternative: a quote-currency floor.** Suppresses ratios on near-empty markets, but needs a per-instrument calibration.

Fixture: a floor of 100 changes nothing on these fixtures.

**E:** real near-zero turnover distribution per instrument.

### 3.13 Policy versioning and recalculation

- **P: a hashed policy document**, one hash per version, a new version for every change, append-only observations, a conflict on changed inputs, and no rewriting.
- **Alternative: recompute in place.** Rejected: it destroys auditability and silently changes history.

The storage cost is one row per series, window and policy version (for example 1,440 rows per day per 1m series).

## 4. Timeframes and sample sufficiency

| Timeframe | Windows per day | Aligned samples (max) | Unaligned samples | Proposal |
|---|---|---|---|---|
| 1m | 1440 | 7 | 10080 | supported |
| 5m | 288 | 7 | 2016 | supported |
| 15m | 96 | 7 | 672 | supported |
| 1h | 24 | 7 | 168 | supported |
| 4h | 6 | 7 | 42 | supported |
| 1d | 1 | 7 | 7 | **unsupported_insufficient_sample** |

- Under same-slot alignment, **every** timeframe has at most 7 samples. Finer timeframes add windows per day, not samples per baseline.
- With the full 7 samples the relative standard error factor is 1/√7 = 0.378; at the minimum of 5 it is 0.447.
- A seven-calendar-day window is weekday-balanced only when all 7 samples are eligible.
- For 1d, aligned and unaligned are the same 7 daily candles. Because the lookback is never widened, the proposal returns `unsupported_timeframe` with the reason `seven_calendar_days_give_at_most_7_daily_observations_lookback_is_never_widened`.
- Alternatives for 1d (owner decision): accept 7-sample daily baselines (`daily_supported` variant), or a separately approved daily statistic.

## 5. Sensitivity results (synthetic fixtures; analysis threshold RVOL ≥ 3)

The evaluation spans 7 days (168 hourly evaluations per scenario) after 8 days of history, crossing the January → February boundary. The results show calculation behaviour on fixtures; they are not real-market performance.

| Scenario | Proposal availability | min 7 | outlier-exclude | Unaligned control | Detection (P / unaligned) | False positives (P / unaligned) |
|---|---|---|---|---|---|---|
| diurnal session (5×, 13–15 UTC) | 1 | 1 | 1 | 1 | – | **0 / 15** |
| single 6× spike | 1 | 1 | 0.98 | 1 | 1 / 1 | 0 / 15 |
| sustained 4× surge (6 h) | 1 | 1 | 1 | 1 | **1 (delay 0) / 0.33 (delay 4)**; outlier-exclude 0 | 0 / 15 |
| gradual expansion | 1 | 1 | 1 | 1 | – | 0 / 15 |
| sudden decline to 30% | 1 | 1 | 0.71 | 1 | low-RVOL windows: 96 / 105 | 0 / 6 |
| 20% missing | 0.76 | 0.25 | 0.36 | 0.80 | – | 0 / 0 |
| 15% stale | 0.82 | 0.30 | 0.52 | 0.88 | – | 0 / 0 |
| weekly maintenance | 0.98 | 0.83 | 0.83 | 0.98 | – | 0 / 0 |
| partial current day | 0.86 | 0.57 | 0.86 | 0.86 | – | – |
| mapping unverified 3 days | 0.14 | 0 | 0 | 0.86 | – | – |
| sparse daily (1d) | 0 (unsupported) | 0 | 0 | 1 | – | – |

Other measurements:

- **Missing sensitivity (proposal):** availability is 1, 0.85, 0.64, 0.45, 0.28 and 0.08 at 0%, 10%, 20%, 30%, 40% and 50% missing windows.
- **Stability between adjacent policies:** min3 vs min4 0.998 identical; min4 vs proposal 0.939; proposal vs min6 0.955; min6 vs min7 0.922; proposal vs outlier-exclude 0.292; proposal vs zero-exclude 0.981; proposal vs floor 1.0.
- **Isolation:** other-venue, Spot-vs-perpetual, base-for-quote and trade-for-candle substitutions are all refused.

## 6. Unresolved owner decisions (issue #1)

1. Minimum eligible samples (3–7), possibly per timeframe.
2. Whether 1d is supported at 7 samples, or stays unsupported.
3. Launch timeframes among 1m, 5m, 15m, 1h and 4h.
4. Maximum current age (stale limit) per timeframe.
5. Outlier mode (diagnostic only is recommended).
6. Floor value (none, or per instrument).
7. Measured-zero treatment.
8. Candle-derived or trade-derived turnover per use case.
9. Whether partial-window normalisation should ever be allowed.
10. Approval of a policy version (status `approved` with an approval record).

No RVOL alert threshold is proposed: 3 is only an analysis constant.

## 7. What can proceed without these decisions

- Collecting and qualifying data (once rights are approved).
- Computing and storing baselines under the provisional policy, labelled provisional.
- Coverage reports (`baseline:coverage`).
- Real-data replication of this sensitivity study.
- S05 research, which is price-only and independent of VIE-001.

The following **cannot** proceed without these decisions: any RVOL-based alert, S01 rule or published anomaly claim.

## 8. Test evidence

- `test/research/baseline-policy.test.mjs`: 16 cases covering the window, UTC boundaries, alignment, minimum samples, missing vs measured zero, partial windows, maintenance, stale, outliers, zero baseline, provenance and series isolation, hashing and invariants, deterministic replay, policy change, timeframes, and committed-report reproducibility.
- `test/postgres/smoke_009.sql` (direct SQL).
- `test/integration/research-readiness.integration.mjs` `[R1]`–`[R4]` and `[R6]`: registry, hashed append-only observations, conflict on changed inputs, the database refusing substitutions, replay after a PostgreSQL restart, and the CLI.
