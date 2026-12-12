import {
  SIGNAL_LIFECYCLE_VERSION,
  TIMEFRAME_MS,
  applySignalEvent,
  decCmp,
  decMul,
  decSub,
  issueSignal,
  seriesKeyString,
  type Candle,
  type SignalEvent,
  type SignalLifecycleView
} from "@vie-mavi/domain";
import { simulateFill, fundingSourceFor, validateCostModel, type CostModel, type FillModel, type FundingEvidence, type FundingSource } from "./costs.js";
import { candleSnapshot, hashObject, type DataSnapshot } from "./hash.js";
import { buildSimulatedTrade, reconcileTrade, type SimulatedTrade } from "./ledger.js";
import { decideS05, evaluateS05, s05ConfigHash, validateS05Config, type S05Config, type S05Decision, type S05Evaluation } from "./s05.js";

export const REPLAY_ENGINE_VERSION = "vie-replay-v2";

export interface ReplayWindow {
  /** Source candles opening in [startMs, endMs) may produce signals. */
  readonly startMs: number;
  readonly endMs: number;
  readonly label: string;
}

export interface ReplayInput {
  readonly runId: string;
  /** One series, sorted, validated, final candles only (may include warm-up history before the window). */
  readonly candles: readonly Candle[];
  readonly config: S05Config;
  readonly costs: CostModel | null;
  readonly fill: FillModel;
  readonly funding: FundingSource;
  readonly window: ReplayWindow;
  readonly quantity?: string;
  /** Forward-only mode may issue at the latest completed candle while its next-open fill remains pending. */
  readonly allowPendingFinalSignal?: boolean;
}

export interface ReplayManifest {
  readonly runId: string;
  readonly engineVersion: string;
  readonly lifecycleVersion: string;
  readonly strategyId: string;
  readonly strategyVersion: string;
  readonly configHash: string;
  readonly config: S05Config;
  readonly dataSnapshot: DataSnapshot;
  readonly costModel: CostModel | null;
  readonly fillModel: FillModel;
  readonly fundingStatus: FundingSource["status"];
  readonly fundingEvidence: FundingEvidence | null;
  readonly fundingUnavailableReason: string | null;
  readonly allowPendingFinalSignal: boolean;
  readonly window: ReplayWindow;
  readonly manifestHash: string;
}

export interface EvaluationRecord {
  readonly evaluation: S05Evaluation;
  readonly decision: S05Decision | { readonly action: "outside_window" };
  readonly activeSignalId: string | null;
}

export interface ReplaySignal {
  readonly view: SignalLifecycleView;
  readonly events: readonly SignalEvent[];
}

export interface ReplayResult {
  readonly manifest: ReplayManifest;
  readonly evaluations: readonly EvaluationRecord[];
  readonly signals: readonly ReplaySignal[];
  readonly trades: readonly SimulatedTrade[];
  readonly diagnostics: {
    readonly candlesInWindow: number;
    readonly gapsInWindow: number;
    readonly blockedEntries: number;
    readonly expiredSignals: number;
  };
}

interface Pending {
  readonly kind: "entry" | "rule_exit" | "partial_exit";
  readonly decidedAtIndex: number;
  readonly reason: string;
  readonly quantity: string | null;
}

/**
 * Deterministic chronological replay of S05 over one series.
 *
 * Timing (no look-ahead): the strategy is evaluated at each completed
 * candle's close; a decision is observable at close + latency and executes
 * at the NEXT candle's open (fill model next-open-v1). Stops apply from the
 * candle after they are set; a stop touched within a candle fills at
 * min(open, stop). An entry requires the next candle to exist and be
 * contiguous; otherwise the signal expires (data gap). Stop monitoring across
 * missing candles is flagged because hits inside missing data cannot be
 * known. Lifecycle events go through the domain reducer, so every invalid
 * transition throws instead of producing a misleading result.
 */
export function runS05Replay(input: ReplayInput): ReplayResult {
  const config = validateS05Config(input.config);
  const costs = input.costs === null ? null : validateCostModel(input.costs);
  const candles = input.candles;
  if (candles.length === 0) throw new RangeError("Replay needs candles.");
  const series = candles[0]!.series;
  if (series.timeframe !== config.timeframe) throw new RangeError("Series timeframe does not match the strategy configuration.");
  const funding = fundingSourceFor(series.productType, input.funding);
  const tf = TIMEFRAME_MS[config.timeframe];
  const quantity = input.quantity ?? "1";
  const entryDelay = input.fill.entryDelayCandles ?? 0;
  if (!Number.isSafeInteger(entryDelay) || entryDelay < 0 || entryDelay > 10) throw new RangeError("fill.entryDelayCandles must be an integer 0..10.");
  const configHash = s05ConfigHash(config);
  const dataSnapshot = candleSnapshot(seriesKeyString(series), candles);
  const manifestCore = {
    runId: input.runId,
    engineVersion: REPLAY_ENGINE_VERSION,
    lifecycleVersion: SIGNAL_LIFECYCLE_VERSION,
    strategyId: config.strategyId,
    strategyVersion: config.version,
    configHash,
    config,
    dataSnapshot,
    costModel: costs,
    fillModel: input.fill,
    fundingStatus: funding.status,
    fundingEvidence: funding.status === "available" ? funding.evidence : null,
    fundingUnavailableReason: funding.status === "unavailable" ? funding.reason : null,
    allowPendingFinalSignal: input.allowPendingFinalSignal === true,
    window: input.window
  };
  const manifest: ReplayManifest = { ...manifestCore, manifestHash: hashObject(manifestCore) };

  const evaluations = evaluateS05(candles, config);
  const records: EvaluationRecord[] = [];
  const signals: ReplaySignal[] = [];
  let active: { view: SignalLifecycleView; events: SignalEvent[]; entryIndex: number | null; partialLevelsTaken: number; flags: Set<string> } | null = null;
  let pending: Pending | null = null;
  let blockedEntries = 0;
  let expired = 0;
  let gapsInWindow = 0;
  const finished: { view: SignalLifecycleView; events: SignalEvent[]; flags: Set<string> }[] = [];

  const push = (event: SignalEvent): void => {
    if (active === null) throw new Error("No active signal.");
    active.view = applySignalEvent(active.view, event).view;
    active.events.push(event);
  };
  const nextSeq = (): number => (active as { view: SignalLifecycleView }).view.lastSequence + 1;
  const eventId = (type: string, index: number): string => (active as { view: SignalLifecycleView }).view.issuance.signalId + ":" + type + ":" + candles[index]!.openTimeMs;
  const closeActive = (): void => {
    if (active !== null) finished.push({ view: active.view, events: active.events, flags: active.flags });
    active = null;
  };

  for (let i = 0; i < candles.length; i += 1) {
    const candle = candles[i]!;
    if (candle.openTimeMs >= input.window.endMs) break;
    const inWindow = candle.openTimeMs >= input.window.startMs;
    const contiguous = i > 0 && candle.openTimeMs === candles[i - 1]!.openTimeMs + tf;
    if (inWindow && i > 0 && !contiguous) gapsInWindow += 1;

    // ---- open phase: execute decisions made at the previous close ----
    if (pending !== null && active !== null) {
      const decidedClose = candles[pending.decidedAtIndex]!.closeTimeMs;
      const observableAt = decidedClose + input.fill.latencyMs;
      const occurredAt = Math.max(observableAt, active.view.lastEventAtMs);
      const dueIndex: number = (pending as Pending).decidedAtIndex + 1 + entryDelay;
      if (pending.kind === "entry" && contiguous && i < dueIndex) {
        // Delayed-entry stress: still waiting for the due candle (prices keep moving).
      } else if (pending.kind === "entry") {
        if (contiguous && i === dueIndex && candle.openTimeMs <= active.view.issuance.entryDeadlineMs) {
          const fill = simulateFill(candle.open, quantity, "buy", costs);
          push({ type: "entry_filled", eventId: eventId("entry", i), sequence: nextSeq(), occurredAtMs: entryDelay === 0 ? occurredAt : Math.max(occurredAt, candle.openTimeMs), sourceCandleOpenTimeMs: candle.openTimeMs, referencePrice: fill.referencePrice, fillPrice: fill.fillPrice });
          active.entryIndex = i;
        } else {
          push({ type: "expired", eventId: eventId("expired", i), sequence: nextSeq(), occurredAtMs: Math.max(occurredAt, active.view.issuance.entryDeadlineMs), sourceCandleOpenTimeMs: null, reason: "entry_candle_unavailable_data_gap" });
          expired += 1;
          closeActive();
        }
        pending = null;
      } else {
        if (!contiguous) active.flags.add("exit_delayed_by_data_gap");
        const view = active.view;
        const qty = pending.kind === "rule_exit" ? view.remainingQuantity : (pending.quantity as string);
        const fill = simulateFill(candle.open, qty, "sell", costs);
        if (pending.kind === "rule_exit") {
          push({ type: "rule_exit", eventId: eventId("rule_exit", i), sequence: nextSeq(), occurredAtMs: occurredAt, sourceCandleOpenTimeMs: candles[pending.decidedAtIndex]!.openTimeMs, reason: pending.reason, referencePrice: fill.referencePrice, fillPrice: fill.fillPrice, quantity: qty });
          closeActive();
        } else {
          const remaining = view.remainingQuantity;
          if (decCmp(qty, remaining) < 0) {
            push({ type: "partial_exit", eventId: eventId("partial_exit", i), sequence: nextSeq(), occurredAtMs: occurredAt, sourceCandleOpenTimeMs: candles[pending.decidedAtIndex]!.openTimeMs, quantity: qty, remainingQuantity: decSub(remaining, qty), referencePrice: fill.referencePrice, fillPrice: fill.fillPrice, reason: pending.reason });
          } else {
            active.flags.add("partial_exit_skipped_would_close_position");
          }
        }
        pending = null;
      }
    }

    // ---- intrabar: stop monitoring for an active position ----
    if (active !== null && active.view.state === "active") {
      if (!contiguous && active.entryIndex !== i) active.flags.add("stop_monitoring_gap_unknown_hits");
      const stop = active.view.currentStop;
      if (decCmp(candle.low, stop) <= 0) {
        const reference = decCmp(candle.open, stop) < 0 ? candle.open : stop;
        const qty = active.view.remainingQuantity;
        const fill = simulateFill(reference, qty, "sell", costs);
        const kind = active.view.stopAdjustments.length === 0 ? "initial" : "trailing";
        if (decCmp(candle.open, stop) < 0) active.flags.add("stop_gap_fill_at_open");
        // Gap through the stop: record the open as the execution reference (the stop was not achievable).
        const gapReference = decCmp(candle.open, stop) < 0 ? { referencePrice: fill.referencePrice } : {};
        push({ type: "stop_hit", eventId: eventId("stop_hit", i), sequence: nextSeq(), occurredAtMs: Math.max(candle.openTimeMs, active.view.lastEventAtMs), sourceCandleOpenTimeMs: candle.openTimeMs, stopKind: kind, stopPrice: stop, fillPrice: fill.fillPrice, quantity: qty, ...gapReference });
        closeActive();
      }
    }

    // ---- close phase: evaluate the completed candle ----
    const evaluation = evaluations[i]!;
    const hasNext = i + 1 < candles.length && candles[i + 1]!.openTimeMs < input.window.endMs;
    if (active !== null && active.view.state === "active") {
      const holding = i - (active.entryIndex as number) + 1;
      const decision = decideS05(evaluation, config, { currentStop: active.view.currentStop, holdingCandles: holding, partialLevelsTaken: active.partialLevelsTaken });
      records.push({ evaluation, decision, activeSignalId: active.view.issuance.signalId });
      const newStop = decision.action === "hold" || decision.action === "partial_exit" ? decision.newStop : null;
      if (newStop !== null) {
        push({ type: "stop_adjusted", eventId: eventId("stop_adjusted", i), sequence: nextSeq(), occurredAtMs: Math.max(candle.closeTimeMs + input.fill.latencyMs, active.view.lastEventAtMs), sourceCandleOpenTimeMs: candle.openTimeMs, previousStop: active.view.currentStop, newStop, reason: "trailing_channel_low", rule: config.version + ":stop:" + config.stop.source + ":" + config.stop.lookback, referencePrice: evaluation.close });
      }
      if (hasNext) {
        if (decision.action === "exit") pending = { kind: "rule_exit", decidedAtIndex: i, reason: decision.reason, quantity: null };
        if (decision.action === "partial_exit") {
          pending = { kind: "partial_exit", decidedAtIndex: i, reason: "ensemble_score_at_or_below_" + decision.level, quantity: decMul(decision.fraction, active.view.issuance.quantity) };
          active.partialLevelsTaken += 1;
        }
      }
      continue;
    }
    if (active !== null) continue; // qualified, awaiting entry at next open
    if (!inWindow) {
      records.push({ evaluation, decision: { action: "outside_window" }, activeSignalId: null });
      continue;
    }
    const decision = decideS05(evaluation, config, null);
    records.push({ evaluation, decision, activeSignalId: null });
    if (decision.action === "blocked") blockedEntries += 1;
    if (decision.action !== "enter") continue;
    const signalId = "sig_" + hashObject({ runId: input.runId, configHash, series: seriesKeyString(series), sourceCandleOpenTimeMs: candle.openTimeMs }).slice(0, 32);
    const issuedAt = candle.closeTimeMs + input.fill.latencyMs;
    const view = issueSignal({
      signalId,
      strategyId: config.strategyId,
      strategyVersion: config.version,
      configHash,
      venue: series.venue,
      productType: series.productType,
      symbol: series.symbol,
      timeframe: series.timeframe,
      direction: "long",
      issuedAtMs: issuedAt,
      sourceCandleOpenTimeMs: candle.openTimeMs,
      entryReferencePrice: decision.referencePrice,
      initialStopPrice: decision.initialStop,
      quantity,
      entryDeadlineMs: candle.closeTimeMs + tf * (1 + entryDelay),
      // Exactly the candles available at the decision (prefix up to the source candle).
      dataSnapshotRef: "candles:" + candleSnapshot(seriesKeyString(series), candles.slice(0, i + 1)).contentHash
    });
    active = { view, events: [], entryIndex: null, partialLevelsTaken: 0, flags: new Set() };
    pending = { kind: "entry", decidedAtIndex: i, reason: "s05_entry", quantity };
  }
  if (active !== null) closeActive();

  const lastInWindow = [...candles].reverse().find(candle => candle.openTimeMs < input.window.endMs);
  const cutoffMs = lastInWindow?.closeTimeMs ?? input.window.endMs;
  const trades = finished.map(item => {
    const trade = buildSimulatedTrade({
      runId: input.runId,
      view: item.view,
      costs,
      funding,
      fillModelVersion: input.fill.version,
      candles,
      cutoffMs,
      flags: [...item.flags]
    });
    reconcileTrade(trade);
    return trade;
  });
  for (const item of finished) signals.push({ view: item.view, events: item.events });

  return {
    manifest,
    evaluations: records,
    signals,
    trades,
    diagnostics: {
      candlesInWindow: candles.filter(c => c.openTimeMs >= input.window.startMs && c.openTimeMs < input.window.endMs).length,
      gapsInWindow,
      blockedEntries,
      expiredSignals: expired
    }
  };
}
