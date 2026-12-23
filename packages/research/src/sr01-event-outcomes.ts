import {
  decAdd,
  decCmp,
  decDiv,
  decMax,
  decMul,
  decSub,
  isTradeTimeframe,
  seriesKeyString,
  TIMEFRAME_MS,
  validateCandle,
  type Candle
} from "@vie-mavi/domain";
import type { Sr01TouchEpisode } from "./sr01-approaches.js";

const ONE_HOUR_MS = TIMEFRAME_MS["1h"];
const DIVISION_SCALE = 12;

export type Sr01BarrierFirst =
  | "favourable_first"
  | "adverse_first"
  | "ambiguous_same_bar"
  | "neither"
  | "unknown";

export type Sr01OutcomeCompleteness = "complete" | "right_censored" | "data_gap" | "entry_missing" | "excluded";

export interface Sr01EventHorizonOutcome {
  readonly episodeId: string;
  readonly seriesKey: string;
  readonly zoneType: "support" | "resistance";
  readonly classification: Sr01TouchEpisode["classification"];
  readonly observationKind: "zone_event" | "matched_no_zone_control";
  readonly matchedEpisodeId: string | null;
  readonly interactionGroupId: string;
  readonly dependenceClusterId: string;
  readonly confirmedRejection: boolean;
  readonly confirmationReason: Sr01TouchEpisode["confirmationReason"];
  readonly horizonHours: 6 | 12 | 24 | 48;
  readonly entryCandleOpenTimeMs: number;
  readonly horizonEndTimeMs: number;
  readonly entryPrice: string | null;
  readonly atrAtApproach: string;
  readonly observedBars: number;
  readonly completeness: Sr01OutcomeCompleteness;
  readonly maxFavourableExcursionAtr: string | null;
  readonly maxAdverseExcursionAtr: string | null;
  readonly barrierFirst: Sr01BarrierFirst;
  /** Ambiguous same-bar hits are treated as adverse-first for conservative simulation. */
  readonly conservativeBarrierFirst: "favourable_first" | "adverse_first" | "neither" | "unknown";
  readonly barrierFirstAtMs: number | null;
  readonly favourableBarrierPrice: string | null;
  readonly adverseBarrierPrice: string | null;
  readonly exclusionReason: string | null;
}

/**
 * Event-study outcomes, not a trade simulator. Entry reference is the next 1h
 * candle open after the touch candle has completed. Excursions are denominated
 * in the context-timeframe ATR known at the touch time. No fees, slippage, funding or fill
 * assumptions are applied here.
 */
export function evaluateSr01EventOutcomes(
  episodes: readonly Sr01TouchEpisode[],
  reaction: readonly Candle[],
  horizons: readonly (6 | 12 | 24 | 48)[] = [6, 12, 24, 48]
): readonly Sr01EventHorizonOutcome[] {
  if (reaction.length === 0) throw new RangeError("SR01 event outcomes require reaction candles.");
  const first = reaction[0] as Candle;
  if (!isTradeTimeframe(first.series.timeframe)) {
    throw new RangeError("SR01 event outcomes accept only trade-timeframe (5m–1h) reaction candles; 4h and daily are prohibited.");
  }
  // Horizons are evaluation windows in hours, measured on the reaction bars; they are not candle intervals.
  const stepMs = TIMEFRAME_MS[first.series.timeframe];
  const seriesKey = seriesKeyString(first.series);
  let previousOpen = -1;
  const indexByOpenTime = new Map<number, number>();
  for (let index = 0; index < reaction.length; index += 1) {
    const candle = reaction[index] as Candle;
    validateCandle(candle);
    if (seriesKeyString(candle.series) !== seriesKey) throw new RangeError("SR01 outcome candles must contain exactly one series.");
    if (candle.openTimeMs <= previousOpen) throw new RangeError("SR01 outcome candles must be strictly increasing and unique.");
    previousOpen = candle.openTimeMs;
    indexByOpenTime.set(candle.openTimeMs, index);
  }

  const requestedHorizons = [...new Set(horizons)];
  if (requestedHorizons.length === 0 || requestedHorizons.some(h => ![6, 12, 24, 48].includes(h))) {
    throw new RangeError("SR01 horizons must be a non-empty subset of 6, 12, 24 and 48 hours.");
  }
  const orderedHorizons = requestedHorizons.sort((a, b) => a - b);
  const outcomes: Sr01EventHorizonOutcome[] = [];

  for (const episode of episodes) {
    if (episode.seriesKey !== seriesKey) throw new RangeError("SR01 episode and outcome candles belong to different series.");
    if (episode.knownAtMs !== episode.approachCandleOpenTimeMs + stepMs) {
      throw new RangeError("SR01 episode knowledge time must equal the approach candle close.");
    }
    const entryCandleOpenTimeMs = episode.knownAtMs;
    const entryIndex = indexByOpenTime.get(entryCandleOpenTimeMs);
    const halfAtr = decMul(episode.atrAtApproach, "0.5");

    for (const horizonHours of orderedHorizons) {
      const horizonEndTimeMs = entryCandleOpenTimeMs + horizonHours * ONE_HOUR_MS;
      const base = {
        episodeId: episode.episodeId,
        seriesKey,
        zoneType: episode.zoneType,
        classification: episode.classification,
        observationKind: episode.controlType === "matched_no_zone" ? "matched_no_zone_control" : "zone_event",
        matchedEpisodeId: episode.matchedEpisodeId ?? null,
        interactionGroupId: episode.interactionGroupId ?? episode.episodeId,
        dependenceClusterId: episode.dependenceClusterId ?? episode.episodeId,
        confirmedRejection: episode.confirmation,
        confirmationReason: episode.confirmationReason,
        horizonHours,
        entryCandleOpenTimeMs,
        horizonEndTimeMs,
        atrAtApproach: episode.atrAtApproach
      } as const;

      if (episode.classification !== "touch") {
        outcomes.push(Object.freeze({
          ...base, entryPrice: null, observedBars: 0, completeness: "excluded",
          maxFavourableExcursionAtr: null, maxAdverseExcursionAtr: null,
          barrierFirst: "unknown", conservativeBarrierFirst: "unknown", barrierFirstAtMs: null,
          favourableBarrierPrice: null, adverseBarrierPrice: null,
          exclusionReason: episode.classification
        }));
        continue;
      }

      if (entryIndex === undefined) {
        outcomes.push(Object.freeze({
          ...base, entryPrice: null, observedBars: 0, completeness: "entry_missing",
          maxFavourableExcursionAtr: null, maxAdverseExcursionAtr: null,
          barrierFirst: "unknown", conservativeBarrierFirst: "unknown", barrierFirstAtMs: null,
          favourableBarrierPrice: null, adverseBarrierPrice: null,
          exclusionReason: "next_reaction_entry_candle_missing"
        }));
        continue;
      }

      if (decCmp(episode.atrAtApproach, "0") <= 0) {
        outcomes.push(Object.freeze({
          ...base, entryPrice: null, observedBars: 0, completeness: "excluded",
          maxFavourableExcursionAtr: null, maxAdverseExcursionAtr: null,
          barrierFirst: "unknown", conservativeBarrierFirst: "unknown", barrierFirstAtMs: null,
          favourableBarrierPrice: null, adverseBarrierPrice: null,
          exclusionReason: "non_positive_atr_snapshot"
        }));
        continue;
      }

      const entryPrice = (reaction[entryIndex] as Candle).open;
      const favourableBarrierPrice = episode.zoneType === "support"
        ? decAdd(entryPrice, halfAtr)
        : decSub(entryPrice, halfAtr);
      const adverseBarrierPrice = episode.zoneType === "support"
        ? decSub(entryPrice, halfAtr)
        : decAdd(entryPrice, halfAtr);

      let maxFavourable = "0";
      let maxAdverse = "0";
      let barrierFirst: Sr01BarrierFirst = "neither";
      let barrierFirstAtMs: number | null = null;
      let observedBars = 0;
      let completeness: Sr01OutcomeCompleteness = "complete";

      const horizonBars = (horizonHours * ONE_HOUR_MS) / stepMs;
      for (let offset = 0; offset < horizonBars; offset += 1) {
        const candleIndex = entryIndex + offset;
        const candle = reaction[candleIndex];
        const expectedOpenTime = entryCandleOpenTimeMs + offset * stepMs;
        if (candle === undefined) {
          completeness = "right_censored";
          break;
        }
        if (candle.openTimeMs !== expectedOpenTime) {
          completeness = "data_gap";
          break;
        }

        observedBars += 1;
        const favourableMove = episode.zoneType === "support"
          ? decMax(decSub(candle.high, entryPrice), "0")
          : decMax(decSub(entryPrice, candle.low), "0");
        const adverseMove = episode.zoneType === "support"
          ? decMax(decSub(entryPrice, candle.low), "0")
          : decMax(decSub(candle.high, entryPrice), "0");
        maxFavourable = decMax(maxFavourable, decDiv(favourableMove, episode.atrAtApproach, DIVISION_SCALE, "half_even"));
        maxAdverse = decMax(maxAdverse, decDiv(adverseMove, episode.atrAtApproach, DIVISION_SCALE, "half_even"));

        if (barrierFirst === "neither") {
          const favourableHit = episode.zoneType === "support"
            ? decCmp(candle.high, favourableBarrierPrice) >= 0
            : decCmp(candle.low, favourableBarrierPrice) <= 0;
          const adverseHit = episode.zoneType === "support"
            ? decCmp(candle.low, adverseBarrierPrice) <= 0
            : decCmp(candle.high, adverseBarrierPrice) >= 0;
          if (favourableHit && adverseHit) {
            barrierFirst = "ambiguous_same_bar";
            barrierFirstAtMs = candle.openTimeMs;
          } else if (favourableHit) {
            barrierFirst = "favourable_first";
            barrierFirstAtMs = candle.openTimeMs;
          } else if (adverseHit) {
            barrierFirst = "adverse_first";
            barrierFirstAtMs = candle.openTimeMs;
          }
        }
      }

      if (completeness !== "complete" && barrierFirst === "neither") barrierFirst = "unknown";

      outcomes.push(Object.freeze({
        ...base,
        entryPrice,
        observedBars,
        completeness,
        maxFavourableExcursionAtr: maxFavourable,
        maxAdverseExcursionAtr: maxAdverse,
        barrierFirst,
        conservativeBarrierFirst: barrierFirst === "ambiguous_same_bar" ? "adverse_first"
          : barrierFirst === "neither" || barrierFirst === "favourable_first" || barrierFirst === "adverse_first"
            ? barrierFirst : "unknown",
        barrierFirstAtMs,
        favourableBarrierPrice,
        adverseBarrierPrice,
        exclusionReason: null
      }));
    }
  }

  return Object.freeze(outcomes);
}
