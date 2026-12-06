import { canonicalJson, hashObject } from "@vie-mavi/research";
import type { FeatureTimeframe } from "./bars.js";

/**
 * Canonical VIE feature registry (vie-feature-registry-v1).
 *
 * Every feature is a definition document; its SHA-256 over canonical JSON
 * (sorted keys) is its identity. Any semantic change (formula, parameter,
 * window, eligibility) is a new version and therefore a new hash; stored
 * observations of an older version are never rewritten. Parameter VALUES
 * introduced here are engineering proposals: parameterStatus "provisional".
 * Nothing in this registry is owner-approved.
 */
export const FEATURE_REGISTRY_SCHEMA = "vie-feature-registry-v1" as const;
export const FEATURE_ENGINE_VERSION = "vie-feature-engine-v1" as const;

export type FeatureGroup = "baseline_activity" | "volume_dynamics" | "trade_flow" | "price_activity" | "classification_diagnostics" | "data_quality" | "cross_market";
export type InputKind = "trade_aggregate" | "candle";

export interface FeatureDefinition {
  readonly schema: typeof FEATURE_REGISTRY_SCHEMA;
  readonly featureId: string;
  readonly version: string;
  readonly name: string;
  readonly group: FeatureGroup;
  readonly interpretation: string;
  readonly formula: string;
  readonly outputs: Readonly<Record<string, string>>;
  readonly units: string;
  readonly precision: string;
  readonly inputKinds: readonly InputKind[];
  readonly requiredFields: readonly string[];
  readonly provenance: string;
  readonly applicability: { readonly venues: readonly string[]; readonly products: readonly string[]; readonly instruments: "any_eligible_mapping" | "allowlist_btc_eth_sol" };
  readonly timeframes: readonly FeatureTimeframe[];
  readonly window: string;
  readonly warmup: string;
  readonly eligibility: readonly string[];
  readonly missingData: string;
  readonly zeroDenominator: string;
  readonly suppressionReasons: readonly string[];
  readonly parameters: Readonly<Record<string, string | number>>;
  readonly parameterStatus: "provisional" | "approved";
  /** research: may be reported as a research observation; alerting: never in this build. */
  readonly use: "research" | "diagnostic";
  readonly evidenceClass: "software_behaviour_on_fixtures_until_real_data";
  readonly tests: readonly string[];
}

const ALL_TF: readonly FeatureTimeframe[] = ["1m", "5m", "15m", "1h", "4h"];
const VENUES = ["binance", "bybit"];
const PRODUCTS = ["spot", "linear_perpetual"];
const BASE = {
  schema: FEATURE_REGISTRY_SCHEMA,
  parameterStatus: "provisional" as const,
  evidenceClass: "software_behaviour_on_fixtures_until_real_data" as const,
  precision: "exact decimal strings; ratios 12 fractional digits, round-half-even (vie-division-v1)"
};
const COMMON_SUPPRESSION = ["missing_input", "incomplete_input", "stale_input", "sequence_gap", "unverified_mapping", "degraded_input", "unsupported_timeframe", "invalid_provenance"];
const QUALITY = "the evaluated bar must be complete (every constituent minute present and volume-complete); stale, gap, unverified-mapping, incomplete and degraded bars are never measured";

function def(d: Omit<FeatureDefinition, keyof typeof BASE | "schema">): FeatureDefinition {
  return { ...BASE, ...d };
}

export const FEATURE_DEFINITIONS: readonly FeatureDefinition[] = [
  def({
    featureId: "vie.rvol", version: "1", name: "Relative volume (VIE-001 baseline)", group: "baseline_activity",
    interpretation: "Current window quote turnover relative to the seven-calendar-day arithmetic mean of like-for-like eligible windows (VIE-001 policy engine). Activity state high/normal/low.",
    formula: "rvol_t = Q_t / mean(Q_{t-k*24h}, k=1..7 eligible) computed by computeBaselineV2 under the stated policy; activityState = high if rvol >= highRvol, low if rvol <= lowRvol, else normal",
    outputs: { rvol: "decimal", currentTurnover: "decimal quote", baselineMean: "decimal quote", sampleCount: "integer", requiredSamples: "integer", tradeCount: "integer|null (current window)", activityState: "high|normal|low" },
    units: "rvol: dimensionless; turnover: quote asset", inputKinds: ["trade_aggregate", "candle"], requiredFields: ["quoteTurnover"],
    provenance: "trade_aggregate -> policy provenance trade_derived; candle -> policy provenance candle (never substituted)",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF,
    window: "current window + 7 aligned prior windows (t - k*24h)", warmup: "policy minimumEligibleSamples aligned windows (proposal: 5)",
    eligibility: ["VIE-001 baseline status 'ready'"], missingData: "baseline excludes missing windows (never zero); current window missing -> missing_input",
    zeroDenominator: "zero_baseline -> availability zero_denominator, no rvol", suppressionReasons: [...COMMON_SUPPRESSION, "insufficient_history", "zero_denominator", "below_floor", "not_reported"],
    parameters: { highRvol: "2", lowRvol: "0.5" }, use: "research", tests: ["test/features/features.test.mjs#rvol"]
  }),
  def({
    featureId: "vie.volume_dynamics", version: "1", name: "Activity regime, expansion/contraction, acceleration and decay", group: "volume_dynamics",
    interpretation: "Regime of the current window (quiet/contracting/normal/expanding by rvol), consecutive expansion/contraction run, single-window spike vs sustained expansion, turnover change vs the previous window, acceleration while expanding and decay after a surge.",
    formula: "regime: rvol >= expansionRvol -> expanding; rvol <= quietRvol -> quiet; rvol <= contractionRvol -> contracting; else normal. run = consecutive prior windows (incl. t) with the same expanding/contracting regime, stopping at the first unavailable window (runTruncated=true); previousExpansionRun = the expansion run ending at t-1 (null if t-1 unavailable). expansionKind: none | single_window_spike (run=1) | developing (1<run<sustainedRuns) | sustained (run>=sustainedRuns). turnoverChange = Q_t/Q_{t-1}; abrupt up if >= abruptUpRatio, down if <= abruptDownRatio. acceleration (expanding only): rvol_t vs rvol_{t-1}. decayAfterSurge: regime not expanding and a surge (run>=sustainedRuns or rvol>=spikeRvol) ended within decayLookback windows",
    outputs: { regime: "quiet|contracting|normal|expanding", previousRegime: "regime|null", previousRvol: "decimal|null", previousExpansionRun: "integer|null", transition: "boolean", consecutiveExpansion: "integer", consecutiveContraction: "integer", runTruncated: "boolean", expansionKind: "none|single_window_spike|developing|sustained", turnoverChange: "decimal|null", abruptChange: "up|down|none|null", acceleration: "accelerating|decelerating|steady|null", decayAfterSurge: "boolean" },
    units: "dimensionless", inputKinds: ["trade_aggregate", "candle"], requiredFields: ["quoteTurnover"], provenance: "same as vie.rvol",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF,
    window: "current window plus up to maxRunLookback prior windows", warmup: "vie.rvol available at t",
    eligibility: ["vie.rvol available at t"], missingData: "an unavailable prior window ends the run (runTruncated) and is never counted as quiet",
    zeroDenominator: "Q_{t-1} = 0 -> turnoverChange null (reason previous_turnover_zero)", suppressionReasons: [...COMMON_SUPPRESSION, "insufficient_history", "zero_denominator"],
    parameters: { expansionRvol: "1.5", contractionRvol: "0.67", quietRvol: "0.33", sustainedRuns: 3, spikeRvol: "3", abruptUpRatio: "3", abruptDownRatio: "0.33", decayLookback: 3, maxRunLookback: 24 },
    use: "research", tests: ["test/features/features.test.mjs#volume_dynamics"]
  }),
  def({
    featureId: "vie.volume_persistence", version: "1", name: "Persistence and recurrence of high relative activity", group: "volume_dynamics",
    interpretation: "Over a fixed trailing window, how many eligible windows had high relative activity and in what pattern: isolated, recurring, sustained or repeated failed bursts.",
    formula: "window = last persistenceWindow windows ending at t. eligible = windows with vie.rvol available; high = rvol >= expansionRvol. runs = maximal consecutive high runs (an unavailable window breaks a run and is not 'quiet'). failedBurst = run of length <= failedBurstMaxRun followed by an eligible non-high window. class: sustained if a run >= sustainedRuns ends at t; repeated_failed_bursts if failedBursts >= repeatedBurstMin; recurring if runs >= 2; isolated if runs = 1; none otherwise",
    outputs: { eligibleWindows: "integer", unavailableWindows: "integer", highWindows: "integer", runs: "integer", longestRun: "integer", failedBursts: "integer", pattern: "none|isolated|recurring|sustained|repeated_failed_bursts" },
    units: "counts", inputKinds: ["trade_aggregate", "candle"], requiredFields: ["quoteTurnover"], provenance: "same as vie.rvol",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF,
    window: "persistenceWindow trailing windows", warmup: "persistenceWindow windows of history",
    eligibility: ["eligibleWindows / persistenceWindow >= minEligibleFraction"], missingData: "unavailable windows are counted separately; insufficient continuity -> incomplete_input",
    zeroDenominator: "not applicable", suppressionReasons: [...COMMON_SUPPRESSION, "insufficient_history"],
    parameters: { persistenceWindow: 12, expansionRvol: "1.5", sustainedRuns: 3, failedBurstMaxRun: 2, repeatedBurstMin: 2, minEligibleFraction: "0.75" },
    use: "research", tests: ["test/features/features.test.mjs#volume_persistence"]
  }),
  def({
    featureId: "vie.trade_activity", version: "1", name: "Turnover vs trade-count change", group: "volume_dynamics",
    interpretation: "Separates a turnover increase from a trade-count (frequency) increase: larger trades vs more trades. Never treats them as equivalent.",
    formula: "turnoverChange = Q_t/Q_{t-1}; tradeCountChange = N_t/N_{t-1}; avgTradeNotional = Q_t/N_t; driver: turnover_led if turnoverChange >= changeRatio and tradeCountChange < changeRatio; trade_count_led if the reverse; both; neither",
    outputs: { tradeCount: "integer", tradeCountChange: "decimal|null", turnoverChange: "decimal|null", avgTradeNotional: "decimal|null", previousAvgTradeNotional: "decimal|null", driver: "turnover_led|trade_count_led|both|neither|null" },
    units: "counts; quote asset", inputKinds: ["trade_aggregate", "candle"], requiredFields: ["quoteTurnover", "tradeCount"], provenance: "series-native trade count (candle trade count where reported)",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF,
    window: "current and previous window", warmup: "previous window measured", eligibility: [QUALITY, "previous window complete"],
    missingData: "previous window unavailable -> insufficient_history", zeroDenominator: "N_t = 0 or previous zero -> ratio null with reason",
    suppressionReasons: [...COMMON_SUPPRESSION, "insufficient_history", "not_reported"], parameters: { changeRatio: "1.5" }, use: "research",
    tests: ["test/features/features.test.mjs#trade_activity"]
  }),
  def({
    featureId: "vie.aggressor_flow", version: "1", name: "Aggressor (taker-side) turnover and classification coverage", group: "trade_flow",
    interpretation: "Observable taker-side quote turnover by side from source-correct classifications (Binance buyer-is-maker inverted; Bybit taker side). Unknown turnover is reported separately and never allocated.",
    formula: "buy = sum buyer-aggressor quote turnover; sell = sum seller-aggressor; unknown = sum unclassified; total = buy+sell+unknown = Q; coverage = (buy+sell)/total; buyShareOfKnown = buy/(buy+sell); unknownShare = unknown/total",
    outputs: { buyTurnover: "decimal", sellTurnover: "decimal", unknownTurnover: "decimal", buyTrades: "integer", sellTrades: "integer", unknownTrades: "integer", coverage: "decimal|null", unknownShare: "decimal|null", buyShareOfKnown: "decimal|null", sellShareOfKnown: "decimal|null", classificationStatus: "complete|partial" },
    units: "quote asset; shares dimensionless", inputKinds: ["trade_aggregate"], requiredFields: ["aggressor breakdown (migration 011)"],
    provenance: "trade-derived one-minute aggregates only; candle data never carries aggressor flow", applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" },
    timeframes: ALL_TF, window: "current window", warmup: "none", eligibility: [QUALITY, "aggressor breakdown reported for every constituent minute"],
    missingData: "breakdown not reported -> not_reported", zeroDenominator: "zero turnover or zero known turnover -> shares null (reason zero_turnover / no_classified_turnover)",
    suppressionReasons: [...COMMON_SUPPRESSION, "not_reported"], parameters: {}, use: "research", tests: ["test/features/features.test.mjs#aggressor_flow"]
  }),
  def({
    featureId: "vie.volume_delta", version: "1", name: "Volume delta and normalised delta", group: "trade_flow",
    interpretation: "Directional taker-flow balance. Directional conclusions require adequate classification coverage and a minimum number of trades.",
    formula: "delta = buy - sell; deltaRatio = (buy - sell)/(buy + sell); dominance: buy_dominant if deltaRatio >= dominanceRatio, sell_dominant if <= -dominanceRatio, else balanced",
    outputs: { delta: "signed decimal", deltaRatio: "signed decimal", knownTurnover: "decimal", coverage: "decimal", dominance: "buy_dominant|sell_dominant|balanced", trades: "integer" },
    units: "quote asset; ratio dimensionless", inputKinds: ["trade_aggregate"], requiredFields: ["aggressor breakdown"], provenance: "as vie.aggressor_flow",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF, window: "current window", warmup: "none",
    eligibility: [QUALITY, "coverage >= minClassificationCoverage", "tradeCount >= minTrades"], missingData: "breakdown not reported -> not_reported",
    zeroDenominator: "buy + sell = 0 -> zero_denominator (no ratio, no dominance)", suppressionReasons: [...COMMON_SUPPRESSION, "not_reported", "classification_insufficient", "insufficient_trades", "zero_denominator"],
    parameters: { minClassificationCoverage: "0.95", minTrades: 20, dominanceRatio: "0.2" }, use: "research", tests: ["test/features/features.test.mjs#volume_delta"]
  }),
  def({
    featureId: "vie.cvd_session", version: "1", name: "Cumulative volume delta (UTC-day session)", group: "trade_flow",
    interpretation: "Sum of window deltas from the UTC day start (00:00) through t, one series and one definition only. Never carried through an ineligible window.",
    formula: "cvd_t = sum_{w in [dayStart, t]} (buy_w - sell_w); requires every window in scope eligible (state complete, breakdown reported, coverage >= minClassificationCoverage). cvdNormalised = cvd / sum(buy+sell). scopeReturn = close_t / open_dayStart - 1",
    outputs: { cvd: "signed decimal", cvdNormalised: "signed decimal|null", windowsInScope: "integer", scopeStart: "ISO time", scopeReturn: "signed decimal|null" },
    units: "quote asset", inputKinds: ["trade_aggregate"], requiredFields: ["aggressor breakdown", "prices"], provenance: "as vie.aggressor_flow",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ["1m", "5m", "15m", "1h", "4h"],
    window: "reset at each 00:00 UTC; maximum one day", warmup: "none (starts at the session boundary)",
    eligibility: ["every window from the session start to t eligible"], missingData: "any ineligible window in scope -> the CVD is unavailable until the next session (brokenAt reported); never zero-filled",
    zeroDenominator: "zero known turnover in scope -> cvdNormalised null", suppressionReasons: [...COMMON_SUPPRESSION, "classification_insufficient", "not_reported"],
    parameters: { minClassificationCoverage: "0.95", resetBoundary: "utc_day" }, use: "research", tests: ["test/features/features.test.mjs#cvd"]
  }),
  def({
    featureId: "vie.cvd_rolling", version: "1", name: "Cumulative volume delta (rolling windows)", group: "trade_flow",
    interpretation: "Sum of window deltas over the last rollingWindows windows ending at t; unavailable if any window in scope is ineligible.",
    formula: "cvd_t = sum_{w = t-(n-1)..t} (buy_w - sell_w), n = rollingWindows; same eligibility as vie.cvd_session; scopeReturn = close_t / open_{t-(n-1)} - 1",
    outputs: { cvd: "signed decimal", cvdNormalised: "signed decimal|null", windowsInScope: "integer", scopeStart: "ISO time", scopeReturn: "signed decimal|null" },
    units: "quote asset", inputKinds: ["trade_aggregate"], requiredFields: ["aggressor breakdown", "prices"], provenance: "as vie.aggressor_flow",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF, window: "rollingWindows trailing windows",
    warmup: "rollingWindows windows", eligibility: ["every window in scope eligible"], missingData: "any ineligible window in scope -> unavailable (never zero-filled)",
    zeroDenominator: "zero known turnover -> cvdNormalised null", suppressionReasons: [...COMMON_SUPPRESSION, "classification_insufficient", "not_reported", "insufficient_history"],
    parameters: { minClassificationCoverage: "0.95", rollingWindows: 24 }, use: "research", tests: ["test/features/features.test.mjs#cvd"]
  }),
  def({
    featureId: "vie.price_activity", version: "1", name: "Price movement in activity context", group: "price_activity",
    interpretation: "Observed combination of window price return and relative activity. Describes conditions; does not claim that activity confirms or causes price movement.",
    formula: "r = close_t/open_t - 1; move = up if r >= minMove, down if r <= -minMove, else flat. Flags: rise_high_activity, fall_high_activity (rvol >= expansionRvol), rise_low_activity, fall_low_activity (rvol <= contractionRvol), high_activity_limited_progress (rvol >= expansionRvol and |r| < minMove)",
    outputs: { priceReturn: "signed decimal", move: "up|down|flat", rvol: "decimal", flags: "string[]" },
    units: "return dimensionless", inputKinds: ["trade_aggregate", "candle"], requiredFields: ["open", "close", "quoteTurnover"], provenance: "as vie.rvol",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF, window: "current window", warmup: "vie.rvol available",
    eligibility: [QUALITY, "vie.rvol available"], missingData: "as vie.rvol", zeroDenominator: "open price is positive by validation",
    suppressionReasons: [...COMMON_SUPPRESSION, "insufficient_history"], parameters: { minMove: "0.002", expansionRvol: "1.5", contractionRvol: "0.67" }, use: "research",
    tests: ["test/features/features.test.mjs#price_activity"]
  }),
  def({
    featureId: "vie.flow_price", version: "1", name: "Taker flow vs price (window and cumulative)", group: "price_activity",
    interpretation: "Compares window price return with eligible normalised delta, and session CVD with the session return. Observed conditions only: no accumulation/distribution or institutional claims.",
    formula: "r = close_t/open_t - 1; flags: price_up_sell_flow (r >= minMove and deltaRatio <= -strongDeltaRatio), price_down_buy_flow (r <= -minMove and deltaRatio >= strongDeltaRatio), buy_flow_limited_progress (deltaRatio >= strongDeltaRatio and |r| < minMove), sell_flow_limited_progress, flow_price_aligned (sign(r) = sign(deltaRatio), |r| >= minMove). cvdDivergence: positive_cvd_falling_session (cvdNormalised >= strongDeltaRatio and scopeReturn <= -minMove) | negative_cvd_rising_session | none | unavailable",
    outputs: { priceReturn: "signed decimal", deltaRatio: "signed decimal", flags: "string[]", cvdDivergence: "string" },
    units: "dimensionless", inputKinds: ["trade_aggregate"], requiredFields: ["prices", "aggressor breakdown"], provenance: "as vie.volume_delta",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF, window: "current window; session scope for CVD",
    warmup: "none", eligibility: ["vie.volume_delta available"], missingData: "delta unavailable -> this feature unavailable with the delta's reason; CVD unavailable -> cvdDivergence 'unavailable'",
    zeroDenominator: "inherits vie.volume_delta", suppressionReasons: [...COMMON_SUPPRESSION, "classification_insufficient", "insufficient_trades", "zero_denominator", "not_reported"],
    parameters: { minMove: "0.002", strongDeltaRatio: "0.3" }, use: "research", tests: ["test/features/features.test.mjs#flow_price"]
  }),
  def({
    featureId: "vie.rpi_composition", version: "1", name: "RPI turnover composition", group: "classification_diagnostics",
    interpretation: "Share of turnover executed as retail price improvement (RPI), non-RPI and unclassified, where the source reports RPI. No inference about intent or direction. Aggregates do not split RPI by aggressor side, so a with/without-RPI flow comparison is not computed.",
    formula: "rpiShare = rpi/Q; nonRpiShare = nonRpi/Q; unclassifiedShare = unclassified/Q; shift = rpiShare_t - rpiShare_{t-1}; unusualShift if |shift| >= shiftThreshold and both windows complete",
    outputs: { status: "complete|partial", rpiTurnover: "decimal", nonRpiTurnover: "decimal", unclassifiedTurnover: "decimal", rpiShare: "decimal|null", unclassifiedShare: "decimal|null", shift: "signed decimal|null", unusualShift: "boolean" },
    units: "quote asset; shares", inputKinds: ["trade_aggregate"], requiredFields: ["RPI breakdown"], provenance: "source RPI classification (Bybit per-trade flag; Binance USD-M nq breakdown)",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF, window: "current and previous window", warmup: "none",
    eligibility: [QUALITY, "RPI reported for every constituent minute"], missingData: "not reported (e.g. Binance Spot) -> not_reported, never zero RPI",
    zeroDenominator: "Q = 0 -> shares null", suppressionReasons: [...COMMON_SUPPRESSION, "not_reported"], parameters: { shiftThreshold: "0.2" }, use: "diagnostic",
    tests: ["test/features/features.test.mjs#rpi"]
  }),
  def({
    featureId: "vie.block_activity", version: "1", name: "Block-trade turnover composition", group: "classification_diagnostics",
    interpretation: "Share of turnover flagged as block trades where the source reports it (Bybit BT flag). Block-trade counts are not recorded by the aggregates (turnover only). No inference about participant identity or intent.",
    formula: "blockShare = block/Q; unclassifiedShare = unclassified/Q; shift = blockShare_t - blockShare_{t-1}; unusualShift if |shift| >= shiftThreshold",
    outputs: { status: "complete|partial", blockTurnover: "decimal", nonBlockTurnover: "decimal", unclassifiedTurnover: "decimal", blockShare: "decimal|null", shift: "signed decimal|null", unusualShift: "boolean", blockTradeCount: "not_recorded" },
    units: "quote asset; shares", inputKinds: ["trade_aggregate"], requiredFields: ["block breakdown"], provenance: "source block-trade flag",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF, window: "current and previous window", warmup: "none",
    eligibility: [QUALITY, "block flag reported for every constituent minute"], missingData: "not reported -> not_reported, never zero", zeroDenominator: "Q = 0 -> shares null",
    suppressionReasons: [...COMMON_SUPPRESSION, "not_reported"], parameters: { shiftThreshold: "0.1" }, use: "diagnostic", tests: ["test/features/features.test.mjs#block"]
  }),
  def({
    featureId: "vie.data_quality", version: "1", name: "Input integrity of the window", group: "data_quality",
    interpretation: "Integrity of the source data behind the window: state, missing/incomplete constituents, sequence gaps, staleness, unverified mapping, unknown aggressor share, duplicates. Always computed; never a market measurement.",
    formula: "state = bar state; constituents present/expected; unknownAggressorShare = unknown/Q where reported; duplicates = sum of discarded duplicate events",
    outputs: { state: "bar state", reasons: "string[]", constituentsPresent: "integer", constituentsExpected: "integer", unknownAggressorShare: "decimal|null", duplicateEvents: "integer|null", integrityWarning: "boolean" },
    units: "counts", inputKinds: ["trade_aggregate", "candle"], requiredFields: [], provenance: "series-native",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "any_eligible_mapping" }, timeframes: ALL_TF, window: "current window", warmup: "none",
    eligibility: ["always available (diagnostic)"], missingData: "reported as state", zeroDenominator: "Q = 0 -> unknownAggressorShare null",
    suppressionReasons: [], parameters: { maxUnknownAggressorShare: "0.05" }, use: "diagnostic", tests: ["test/features/features.test.mjs#data_quality"]
  }),
  def({
    featureId: "vie.xm_activity", version: "1", name: "Cross-market relative-activity comparison (pair)", group: "cross_market",
    interpretation: "Compares SERIES-NORMALISED activity (each series' own vie.rvol) of two compatible series at the same window: spot vs perpetual (same venue and instrument), venue vs venue (same product and instrument), asset vs asset (same venue, product and quote asset). Raw turnover is never pooled or compared.",
    formula: "regimes from each series' rvol (expansionRvol/contractionRvol/quietRvol); agreement: both_expanding | both_contracting | a_only_expanding | b_only_expanding | neither; rvolDifference = rvol_a - rvol_b; divergence = exactly one series expanding AND |rvolDifference| >= minRvolGap",
    outputs: { pairKind: "spot_vs_perpetual|venue_vs_venue|asset_vs_asset", agreement: "string", divergence: "boolean", rvolA: "decimal", rvolB: "decimal", rvolDifference: "signed decimal", minTradeCount: "integer|null (smaller current-window trade count of the two series; null if either is unknown)" },
    units: "dimensionless", inputKinds: ["trade_aggregate", "candle"], requiredFields: ["vie.rvol of both series"], provenance: "inputs are feature observations; each keeps its own provenance; both must have the same data class",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "allowlist_btc_eth_sol" }, timeframes: ALL_TF, window: "identical window open time on the shared UTC grid (tolerance 0)",
    warmup: "vie.rvol available for both", eligibility: ["compatible pair", "same timeframe and vie.rvol definition", "both vie.rvol available", "same data class"],
    missingData: "a missing or unavailable counterpart -> unavailable (missing_counterpart), never divergence", zeroDenominator: "inherits vie.rvol",
    suppressionReasons: ["missing_counterpart", "incompatible_pair", "mixed_data_class", "not_in_allowlist"], parameters: { expansionRvol: "1.5", contractionRvol: "0.67", quietRvol: "0.33", minRvolGap: "1" },
    use: "research", tests: ["test/features/cross-market.test.mjs#xm_activity"]
  }),
  def({
    featureId: "vie.xm_flow", version: "1", name: "Cross-market flow and price direction comparison (pair)", group: "cross_market",
    interpretation: "Compares the sign of eligible normalised delta and of window price return between two compatible trade-aggregate series.",
    formula: "flowAgreement: same sign of deltaRatio (|deltaRatio| >= strongDeltaRatio on both) | opposite | weak; priceAgreement: same sign of window return (|r| >= minMove) | opposite | flat",
    outputs: { pairKind: "string", flowAgreement: "same|opposite|weak", priceAgreement: "same|opposite|flat", deltaRatioA: "signed decimal", deltaRatioB: "signed decimal", returnA: "signed decimal", returnB: "signed decimal" },
    units: "dimensionless", inputKinds: ["trade_aggregate"], requiredFields: ["vie.volume_delta and returns of both"], provenance: "as vie.xm_activity",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "allowlist_btc_eth_sol" }, timeframes: ALL_TF, window: "identical window open time",
    warmup: "none", eligibility: ["compatible pair", "both vie.volume_delta available"], missingData: "missing counterpart -> unavailable", zeroDenominator: "inherits vie.volume_delta",
    suppressionReasons: ["missing_counterpart", "incompatible_pair", "mixed_data_class", "not_in_allowlist"], parameters: { strongDeltaRatio: "0.3", minMove: "0.002" },
    use: "research", tests: ["test/features/cross-market.test.mjs#xm_flow"]
  }),
  def({
    featureId: "vie.xm_synchronized", version: "1", name: "Synchronised vs isolated activity across series", group: "cross_market",
    interpretation: "Across a set of separately computed series at one window: how many qualified series are expanding; synchronised (market-wide) vs isolated (single series). Lists qualified and excluded series with reasons. Raw turnover is never pooled.",
    formula: "qualified = series with vie.rvol available; expanding = rvol >= expansionRvol; synchronised if qualified >= minQualified and expanding/qualified >= syncFraction; isolated if expanding = 1 and qualified >= minQualified; none otherwise",
    outputs: { qualified: "integer", expanding: "integer", pattern: "synchronised|isolated|none", expandingSeries: "string[]", excluded: "{series, reason}[]", minTradeCount: "integer|null (smallest current-window trade count among all qualified (contributing) series; null if any is unknown)" },
    units: "counts", inputKinds: ["trade_aggregate", "candle"], requiredFields: ["vie.rvol per series"], provenance: "as vie.xm_activity",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "allowlist_btc_eth_sol" }, timeframes: ALL_TF, window: "identical window open time",
    warmup: "vie.rvol per series", eligibility: ["qualified >= minQualified", "single data class"], missingData: "unavailable series are excluded with their reason, never counted as quiet",
    zeroDenominator: "qualified = 0 -> unavailable", suppressionReasons: ["insufficient_qualified_series", "mixed_data_class"], parameters: { expansionRvol: "1.5", minQualified: 3, syncFraction: "0.67" },
    use: "research", tests: ["test/features/cross-market.test.mjs#xm_synchronized"]
  }),
  def({
    featureId: "vie.xm_lead_lag", version: "1", name: "Lead/lag diagnostic (synchronised returns)", group: "cross_market",
    interpretation: "Lagged correlation of window returns between a leader candidate (BTC) and another series. Diagnostic only: correlation and ordering are not causation; no leading relationship is claimed below minAlignedObservations or without a lag analysis.",
    formula: "Pearson correlation (IEEE double, 6 dp, diagnostic only) of r_A(t) and r_B(t+lag) for lag in [-maxLag, maxLag] windows over aligned windows where both are complete",
    outputs: { alignedObservations: "integer", alignedFirstOpenTimeMs: "integer|null", alignedLastOpenTimeMs: "integer|null", correlations: "{lag, observations, corr}[]", bestLag: "integer|null", claim: "none" },
    units: "dimensionless", inputKinds: ["trade_aggregate", "candle"], requiredFields: ["returns of both series"], provenance: "as vie.xm_activity",
    applicability: { venues: VENUES, products: PRODUCTS, instruments: "allowlist_btc_eth_sol" }, timeframes: ALL_TF, window: "lookbackWindows windows ending at t",
    warmup: "minAlignedObservations aligned windows", eligibility: ["alignedObservations >= minAlignedObservations"], missingData: "only windows complete in BOTH series are aligned",
    zeroDenominator: "zero variance -> correlation null", suppressionReasons: ["insufficient_aligned_observations", "incompatible_pair", "mixed_data_class"],
    parameters: { maxLag: 3, lookbackWindows: 500, minAlignedObservations: 200 }, use: "diagnostic", tests: ["test/features/cross-market.test.mjs#xm_lead_lag"]
  })
];

export function featureDefinitionHash(d: FeatureDefinition): string {
  return hashObject(d);
}

export function getFeature(featureId: string, version = "1"): FeatureDefinition {
  const d = FEATURE_DEFINITIONS.find(x => x.featureId === featureId && x.version === version);
  if (d === undefined) throw new RangeError("Unknown feature " + featureId + "@" + version);
  return d;
}

/** Registry identity: hash of every definition hash in ID/version order. */
export function featureRegistryHash(defs: readonly FeatureDefinition[] = FEATURE_DEFINITIONS): string {
  return hashObject([...defs].sort((a, b) => (a.featureId + "@" + a.version).localeCompare(b.featureId + "@" + b.version)).map(featureDefinitionHash));
}

export function validateRegistry(defs: readonly FeatureDefinition[] = FEATURE_DEFINITIONS): void {
  const seen = new Set<string>();
  for (const d of defs) {
    const key = d.featureId + "@" + d.version;
    if (seen.has(key)) throw new RangeError("Duplicate feature " + key);
    seen.add(key);
    if (!/^vie\.[a-z0-9_]+$/u.test(d.featureId)) throw new RangeError("Invalid feature id " + d.featureId);
    if (d.timeframes.some(t => (t as string) === "1d")) throw new RangeError(key + ": 1d is not a VIE feature timeframe.");
    if (d.parameterStatus === "approved") throw new RangeError(key + ": no feature parameter is owner-approved in this build.");
    canonicalJson(d);
  }
}
