# S05 real-data validation protocol (frozen, v1)

**Protocol:** `s05-real-data-v1` · **status:** frozen 2026-12-01, before any real data existed in SPATIUM · **hash:** `9d8951922091a989156e8d9bdd004a0fa85673d116c6b256fea7938bf4ba6d76` · **source:** [`config/s05-real-data-protocol.v1.json`](../config/s05-real-data-protocol.v1.json) (a unit test asserts it equals `s05ProtocolV1()` in `packages/research/src/s05-protocol.ts`).

S05 stays: daily primary, 4h research-only, long-only, research-only, no live execution, price-only (VIE-001 RVOL parameters are unresolved and **not** used). This protocol is not a strategy approval and makes no profitability claim.

> **13 December 2026 ([ADR 0017](DECISIONS/0017-s05-research-baseline-policy.md)):** this protocol defines the immutable **S05-v1 research baseline**. Its hash and its matrix hash are pinned in `packages/research/src/s05-policy.ts`. A successor candidate needs its own frozen protocol: a successor `baseConfig.version` (`s05-vN[-name]`, N ≥ 2) and a different `protocolId`. The one-shot final out-of-sample run is refused in this build until the owner records that decision. S05 is disabled in production. **22 Dec 2026 ([ADR 0018](DECISIONS/0018-s05-discontinued.md)): S05 is discontinued; the successor path described here is closed and every non-v1 version is refused.**

| Element | Frozen value |
|---|---|
| Dataset eligibility | data class `exchange` or `local_import` (synthetic never); latest coverage report `pass` and its data snapshot hash equal to the current candles; rights entitlement approved for the series' purpose |
| Isolation | each venue × product × instrument × timeframe evaluated alone; no pooling; cross-venue comparison only after independent results exist; Binance Vision archives only in private historical research |
| Warm-up | 360 candles (≥ longest Donchian lookback) before the first evaluable candle |
| Training window | history start (after warm-up) → 2022-12-31 (≥ 365 candles after warm-up) |
| Validation window | 2023-01-01 → 2023-12-31 (≥ 330 candles) |
| Out-of-sample window | 2024-01-01 → 2026-11-30 (≥ 700 candles); **one-shot**, recorded in `vie.protocol_oos_evaluations` |
| Strategy | S05 Donchian ensemble, `defaultS05Config("1d")`, config hash in the run manifest |
| Pre-registered grid | 6 variants (base; entry 0.75; entry 1; exit 0.25; low-60 trailing stop; entry 0.75 + low-60 trailing stop) |
| Selection | walk-forward, train-only choice per fold (730-day train, 182-day test, ≥ 5 training trades), objective net expectancy under `stress-25bps-round-trip`, tie → lowest grid index; selection windows must end by the validation end |
| Fill model | `next-open-v1`, 60 s latency |
| Costs | primary net requires an owner-approved venue fee schedule (not available); sensitivity scenarios 10 / 25 / 50 bps round trip, labelled assumptions |
| Metrics | metric definitions version of the research engine: completed trades, win rate, net expectancy, net profit factor, gross expectancy, max drawdown, streaks, average R, exit reasons, costs, sample adequacy |
| Missing data | never filled; a series with missing candles, conflicts or unaligned/unordered timestamps fails integrity and is not evaluated |
| Perpetuals | funding unavailable → net unavailable; margin unsupported → portfolio-ineligible |

## Enforcement

- `research:s05` / `research:walk-forward` on any non-fixture series require `--protocol`; `--config`, `--split`, `--grid`, `--train-days` and `--fee-bps` are refused with a protocol (its values are used).
- `assertProtocolWindow` refuses selection/validation windows ending after 2023-12-31 and any final-OOS window other than exactly the protocol's.
- `--final-oos true` first claims the one-shot slot (database primary key on protocol hash + series); a second attempt is refused.
- `s05:readiness --series-id ... --protocol ...` prints eligibility, candle counts per window, the evaluable start and the reasons for refusal.

Changing any frozen element means a new protocol version and hash; results under different protocols are not comparable.

## Experiment framework (2 December 2026, PR #17, merged as `ab740a0`)

The pre-registered experiment matrix, overfitting diagnostics and readiness report are in [S05-RESEARCH-READINESS.md](S05-RESEARCH-READINESS.md). They use this protocol **unchanged**: same hash `9d8951922091a989156e8d9bdd004a0fa85673d116c6b256fea7938bf4ba6d76`, windows, grid, minimums, selection rule and cost scenarios.

Additions are outside the protocol and labelled as research diagnostics:

- single-lookback components;
- robustness stresses, including the optional entry delay (absent in the protocol fill model);
- negative controls.

The final OOS experiment uses this protocol's base configuration and is one-shot.
