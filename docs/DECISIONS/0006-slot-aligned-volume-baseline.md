# ADR-0006: Time-slot-aligned volume baseline implementation (VIE-001)

**Status:** Implemented with **provisional** parameters; the VIE-001 owner decision remains open
**Date:** 2026-12-01
**Issue:** [VIE-001 #1](https://github.com/Flux-web3/VIE-MAVI/issues/1)

## Context

The approved primary statistic is the arithmetic mean of eligible, completed quote-turnover observations from the preceding seven calendar days, per venue/product/instrument/timeframe. Crypto volume has strong time-of-day structure. Averaging unlike intraday slots turns ordinary session peaks into false "abnormal volume". Minimum sample count, alignment, partial-window and missing-window policies were deliberately left open.

## Decision (engineering implementation, versioned `vie-baseline-slot-v1`)

1. **Alignment:** compare an observation opening at t only with candles opening at t − k·24h, k = 1..7 (same UTC slot). UTC throughout; no daylight-saving effects.
2. **Statistic:** arithmetic mean of the eligible slot values (unchanged). Division uses the documented policy `vie-division-v1` (12 fractional digits, round-half-even).
3. **Eligibility:**
   - A slot is excluded, with a reason, when it is before the series history (`before_history`), missing (`missing`) or has no reported volume (`volume_unreported`). Missing is never zero.
   - The current window is the completed candle being evaluated; incomplete candles are never stored, so a partial window cannot enter.
4. **Readiness:** `ready` only when eligible samples ≥ `minimumEligibleSamples`. Otherwise `warmup` (history shorter than seven days) or `insufficient_sample`; a non-ready baseline has no mean and no RVOL. Zero means give `zero_baseline` (no infinite ratio). An optional `minimumBaselineValue` gives `below_floor`. A stale current candle gives `current_stale`.
5. **Outliers:** the primary mean includes all eligible samples, as approved. A separately labelled robust detector (median and MAD) flags slots with |x − median| > threshold·MAD (all non-median values when MAD = 0). It never silently replaces the mean.
6. **Daily timeframe:** supported but flagged `thinDailySample` (at most seven samples). Not suitable as a mature daily-volume model; S05 does not use it.
7. **Provisional parameters (placeholders pending owner decision):** `minimumEligibleSamples = 5`, `outlierMadThreshold = 5`, `minimumBaselineValue = null`, `maxCurrentAgeMs = null`. They are carried with every observation (`provisional: true`).

## Consequences

- RVOL is observable as separate fields (raw volume, mean, sample count, required samples, relative volume, robust statistics, excluded slots, policy version) in code and in `vie.volume_baseline_observations`.
- Tests prove that a recurring 14:00 UTC session spike has RVOL 1 against aligned slots but more than 3 against the unaligned seven-day control.
- No RVOL threshold, S01 rule or anomaly alert is implemented. Issue #1 remains open for the minimum sample count, partial-window policy, maintenance-window handling and launch timeframes.
