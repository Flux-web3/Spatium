import {
  decAbs,
  decAdd,
  decCmp,
  decDiv,
  decSub,
  seriesKeyString,
  TIMEFRAME_MS,
  validateCandle,
  type Candle
} from "@vie-mavi/domain";
import { hashObject } from "./hash.js";
import {
  annotateSr01EpisodeDependence,
  type Sr01TouchEpisode
} from "./sr01-approaches.js";
import {
  buildSr01AtrSeries,
  type Sr01ZoneDetectionResult,
  type Sr01ZoneSnapshot
} from "./sr01-zone-detector.js";

const ONE_HOUR_MS = TIMEFRAME_MS["1h"];
const DAY_MS = TIMEFRAME_MS["1d"];
const DIVISION_SCALE = 12;

export interface Sr01PlaceboConfig {
  /** Candidate must be within this many calendar days of its real event. */
  readonly matchingWindowDays: number;
  /** Maximum absolute relative mismatch in ATR / close (0.25 = 25%). */
  readonly maximumAtrPercentRelativeDifference: string;
  /** Exclude candidates this close to any real event or previously selected control. */
  readonly minimumSeparationHours: number;
}

export const DEFAULT_SR01_PLACEBO_CONFIG: Sr01PlaceboConfig = Object.freeze({
  matchingWindowDays: 30,
  maximumAtrPercentRelativeDifference: "0.25",
  minimumSeparationHours: 48
});

export interface Sr01MatchedPlacebo {
  readonly placeboId: string;
  readonly matchedEpisodeId: string;
  readonly candidateOpenTimeMs: number;
  readonly candidateKnownAtMs: number;
  readonly atrPercent: string;
  readonly atrKnownAtMs: number;
  readonly relativeAtrPercentDifference: string;
  readonly controlEpisode: Sr01TouchEpisode;
}

export interface Sr01UnmatchedPlacebo {
  readonly episodeId: string;
  readonly reason: "not_a_touch_event" | "no_candidate_in_time_window" | "no_candidate_within_match_tolerance";
}

export interface Sr01PlaceboMatchResult {
  readonly config: Sr01PlaceboConfig;
  readonly configHash: string;
  readonly matched: readonly Sr01MatchedPlacebo[];
  readonly unmatched: readonly Sr01UnmatchedPlacebo[];
  readonly eligibleNoZoneCandidateCount: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateSr01PlaceboConfig(candidate: unknown): Sr01PlaceboConfig {
  if (!isRecord(candidate)) throw new TypeError("SR01 placebo config must be an object.");
  const expected = Object.keys(DEFAULT_SR01_PLACEBO_CONFIG).sort();
  const actual = Object.keys(candidate).sort();
  if (expected.length !== actual.length || expected.some((key, index) => key !== actual[index])) {
    throw new TypeError("SR01 placebo config must contain exactly its versioned fields.");
  }
  if (!Number.isSafeInteger(candidate.matchingWindowDays) ||
      (candidate.matchingWindowDays as number) < 1 ||
      (candidate.matchingWindowDays as number) > 365) {
    throw new RangeError("matchingWindowDays must be an integer from 1 to 365.");
  }
  if (typeof candidate.maximumAtrPercentRelativeDifference !== "string" ||
      decCmp(candidate.maximumAtrPercentRelativeDifference, "0") < 0 ||
      decCmp(candidate.maximumAtrPercentRelativeDifference, "2") > 0) {
    throw new RangeError("maximumAtrPercentRelativeDifference must be a decimal from 0 to 2.");
  }
  if (!Number.isSafeInteger(candidate.minimumSeparationHours) ||
      (candidate.minimumSeparationHours as number) < 1 ||
      (candidate.minimumSeparationHours as number) > 720) {
    throw new RangeError("minimumSeparationHours must be an integer from 1 to 720.");
  }
  return Object.freeze({
    matchingWindowDays: candidate.matchingWindowDays as number,
    maximumAtrPercentRelativeDifference: candidate.maximumAtrPercentRelativeDifference,
    minimumSeparationHours: candidate.minimumSeparationHours as number
  });
}

/**
 * Exact UTC slot-of-week (minute resolution). For 1h reaction bars this equals the
 * former hour-of-week match; for sub-hourly bars it prevents a control drifting to a
 * different intra-hour slot (e.g. :45 matched to a :00 event).
 */
function minuteOfWeek(timestamp: number): number {
  const date = new Date(timestamp);
  return date.getUTCDay() * 1440 + date.getUTCHours() * 60 + date.getUTCMinutes();
}

function candleOverlapsZone(candle: Candle, zones: readonly Sr01ZoneSnapshot[]): boolean {
  return zones.some(zone =>
    decCmp(candle.low, zone.upper) <= 0 && decCmp(candle.high, zone.lower) >= 0);
}

function withinSeparation(timestamp: number, others: readonly number[], minimumDistanceMs: number): boolean {
  return others.some(other => Math.abs(timestamp - other) < minimumDistanceMs);
}

function firstContextIndexAtOrAfter(context: readonly Candle[], knownAtMs: number): number {
  let low = 0;
  let high = context.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((context[middle] as Candle).openTimeMs < knownAtMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

function advancePlaceboZoneInvalidation(
  state: {
    zone: Sr01ZoneSnapshot;
    invalidated: boolean;
    consecutiveInvalidCloses: number;
    lastProcessedContextIndex: number;
  },
  context: readonly Candle[],
  atrByCloseTime: ReadonlyMap<number, string>,
  throughMs: number,
  contextStepMs: number
): void {
  for (let index = state.lastProcessedContextIndex + 1; index < context.length; index += 1) {
    const candle = context[index] as Candle;
    if (candle.closeTimeMs > throughMs) break;
    if (candle.openTimeMs < state.zone.knownAtMs) {
      state.lastProcessedContextIndex = index;
      continue;
    }
    const previous = index > 0 ? context[index - 1] as Candle : null;
    if (previous !== null && candle.openTimeMs !== previous.openTimeMs + contextStepMs) {
      state.consecutiveInvalidCloses = 0;
    }
    const atr = atrByCloseTime.get(candle.closeTimeMs);
    const violated = state.zone.type === "support"
      ? decCmp(candle.close, state.zone.lower) < 0
      : decCmp(candle.close, state.zone.upper) > 0;
    if (!violated) {
      state.consecutiveInvalidCloses = 0;
      state.lastProcessedContextIndex = index;
      continue;
    }
    state.consecutiveInvalidCloses += 1;
    const oneAtrBreak = atr !== undefined && (state.zone.type === "support"
      ? decCmp(candle.close, decSub(state.zone.lower, atr)) <= 0
      : decCmp(candle.close, decAdd(state.zone.upper, atr)) >= 0);
    if (oneAtrBreak || state.consecutiveInvalidCloses >= 2) state.invalidated = true;
    state.lastProcessedContextIndex = index;
    if (state.invalidated) return;
  }
}

/**
 * Retrospective matched no-zone controls. Matching uses only event-time features:
 * same UTC slot-of-week (minute resolution), same market series, ATR/close within a fixed tolerance,
 * within a finite calendar window, and no active eligible zone intersecting the
 * candidate candle. It never reads post-entry outcomes to choose controls.
 *
 * This function is a control generator, not evidence of causality by itself.
 */
export function buildSr01MatchedPlacebos(
  events: readonly Sr01TouchEpisode[],
  zones: Sr01ZoneDetectionResult,
  context: readonly Candle[],
  reaction: readonly Candle[],
  candidateConfig: Sr01PlaceboConfig = DEFAULT_SR01_PLACEBO_CONFIG
): Sr01PlaceboMatchResult {
  if (events.length === 0) throw new RangeError("SR01 placebo matching requires at least one real event.");
  const zoneConfig = zones.config;
  if (context.length === 0 || reaction.length === 0) {
    throw new RangeError("SR01 placebo matching requires " + zoneConfig.contextTimeframe + " context and " + zoneConfig.reactionTimeframe + " reaction candles.");
  }
  const config = validateSr01PlaceboConfig(candidateConfig);
  const firstContext = context[0] as Candle;
  const firstReaction = reaction[0] as Candle;
  if (firstContext.series.timeframe !== zoneConfig.contextTimeframe || firstReaction.series.timeframe !== zoneConfig.reactionTimeframe) {
    throw new RangeError("SR01 placebo matching requires " + zoneConfig.contextTimeframe + " context and " +
      zoneConfig.reactionTimeframe + " reactions; 4h and daily inputs are prohibited.");
  }
  const contextStepMs = TIMEFRAME_MS[zoneConfig.contextTimeframe];
  const reactionStepMs = TIMEFRAME_MS[zoneConfig.reactionTimeframe];
  const contextKey = seriesKeyString(firstContext.series);
  const reactionKey = seriesKeyString(firstReaction.series);
  if (zones.seriesKey !== contextKey) throw new RangeError("SR01 placebo zone result and context series do not match.");
  if (events.some(event => event.seriesKey !== reactionKey)) throw new RangeError("SR01 placebo events and reaction candles do not match.");
  if (events.some(event => event.controlType === "matched_no_zone")) {
    throw new RangeError("SR01 placebo controls cannot be recursively reused as real events.");
  }
  if (events.some(event => event.knownAtMs !== event.approachCandleOpenTimeMs + reactionStepMs)) {
    throw new RangeError("SR01 placebo event knowledge time must equal its reaction approach-candle close.");
  }
  if (firstContext.series.venue !== firstReaction.series.venue ||
      firstContext.series.productType !== firstReaction.series.productType ||
      firstContext.series.symbol !== firstReaction.series.symbol) {
    throw new RangeError("SR01 placebo context and reaction series must describe the same market.");
  }

  let previousContextOpen = -1;
  for (const candle of context) {
    validateCandle(candle);
    if (seriesKeyString(candle.series) !== contextKey || candle.openTimeMs <= previousContextOpen) {
      throw new RangeError("SR01 placebo context candles must be a unique chronological series.");
    }
    previousContextOpen = candle.openTimeMs;
  }
  let previousReactionOpen = -1;
  const candleIndexByOpen = new Map<number, number>();
  for (let index = 0; index < reaction.length; index += 1) {
    const candle = reaction[index] as Candle;
    validateCandle(candle);
    if (seriesKeyString(candle.series) !== reactionKey || candle.openTimeMs <= previousReactionOpen) {
      throw new RangeError("SR01 placebo reaction candles must be a unique chronological series.");
    }
    previousReactionOpen = candle.openTimeMs;
    candleIndexByOpen.set(candle.openTimeMs, index);
  }

  const atrPoints = buildSr01AtrSeries(context, zoneConfig.atrPeriod, zoneConfig.contextTimeframe);
  const snapshots = [...zones.snapshots].sort((a, b) =>
    a.knownAtMs - b.knownAtMs || a.zoneId.localeCompare(b.zoneId) || a.revision - b.revision);
  const candidateFeatures = new Map<number, { atr: string; atrPercent: string; atrKnownAtMs: number }>();
  const candidateNoZone = new Set<number>();
  const zoneStates = new Map<string, {
    zone: Sr01ZoneSnapshot;
    invalidated: boolean;
    consecutiveInvalidCloses: number;
    lastProcessedContextIndex: number;
  }>();
  const atrByCloseTime = new Map(atrPoints.map(point => [point.knownAtMs, point.atr]));
  let snapshotCursor = 0;
  let atrCursor = -1;

  // Precompute each reaction candle's point-in-time zone/ATR state exactly once in
  // chronological order. Every event match then reads this frozen candidate
  // feature row; no later candidate can move a shared cursor backwards/forwards.
  for (const candle of reaction) {
    // Apply each completed zone revision only after it is known. Before the
    // geometry changes, run the prior revision's invalidation rule through the
    // new revision's knowledge time. Invalidated zones stay invalidated; a
    // later pivot does not revive an already-broken zone.
    while (snapshotCursor < snapshots.length && snapshots[snapshotCursor]!.knownAtMs <= candle.openTimeMs) {
      const update = snapshots[snapshotCursor] as Sr01ZoneSnapshot;
      const existing = zoneStates.get(update.zoneId);
      if (existing !== undefined && !existing.invalidated) {
        advancePlaceboZoneInvalidation(existing, context, atrByCloseTime, update.knownAtMs, contextStepMs);
      }
      if (update.eligible) {
        if (existing === undefined) {
          zoneStates.set(update.zoneId, {
            zone: update,
            invalidated: false,
            consecutiveInvalidCloses: 0,
            lastProcessedContextIndex: firstContextIndexAtOrAfter(context, update.knownAtMs) - 1
          });
        } else {
          existing.zone = update;
          if (!existing.invalidated) {
            existing.consecutiveInvalidCloses = 0;
            existing.lastProcessedContextIndex = firstContextIndexAtOrAfter(context, update.knownAtMs) - 1;
          }
        }
      }
      snapshotCursor += 1;
    }

    // Zone invalidation must continue across reaction data gaps and stale-ATR periods.
    for (const state of zoneStates.values()) {
      if (!state.invalidated) {
        advancePlaceboZoneInvalidation(state, context, atrByCloseTime, candle.openTimeMs, contextStepMs);
      }
    }

    while (atrCursor + 1 < atrPoints.length && atrPoints[atrCursor + 1]!.knownAtMs <= candle.openTimeMs) {
      atrCursor += 1;
    }
    const atr = atrPoints[atrCursor];
    if (atr === undefined || candle.openTimeMs < atr.knownAtMs ||
        candle.openTimeMs - atr.knownAtMs >= contextStepMs || decCmp(candle.close, "0") <= 0) continue;
    const activeZones = [...zoneStates.values()]
      .filter(state => !state.invalidated && state.zone.eligible && state.zone.expiresAtMs > candle.openTimeMs)
      .map(state => state.zone);
    if (candleOverlapsZone(candle, activeZones)) continue;
    candidateNoZone.add(candle.openTimeMs);
    candidateFeatures.set(candle.openTimeMs, {
      atr: atr.atr,
      atrPercent: decDiv(atr.atr, candle.close, DIVISION_SCALE, "half_even"),
      atrKnownAtMs: atr.knownAtMs
    });
  }

  const minimumDistanceMs = config.minimumSeparationHours * ONE_HOUR_MS;
  const matchingWindowMs = config.matchingWindowDays * DAY_MS;
  const configHash = hashObject({ version: "sr01-matched-no-zone-v2-slot-of-week", config });
  const actualTimes = events.map(event => event.approachCandleOpenTimeMs);
  const selectedControlTimes: number[] = [];
  const matched: Sr01MatchedPlacebo[] = [];
  const unmatched: Sr01UnmatchedPlacebo[] = [];

  for (const event of [...events].sort((a, b) =>
    a.approachCandleOpenTimeMs - b.approachCandleOpenTimeMs || a.episodeId.localeCompare(b.episodeId))) {
    if (event.classification !== "touch") {
      unmatched.push({ episodeId: event.episodeId, reason: "not_a_touch_event" });
      continue;
    }
    const eventCandleIndex = candleIndexByOpen.get(event.approachCandleOpenTimeMs);
    const eventCandle = eventCandleIndex === undefined ? undefined : reaction[eventCandleIndex];
    if (eventCandle === undefined || decCmp(event.atrAtApproach, "0") <= 0 || decCmp(event.approachClose, "0") <= 0) {
      unmatched.push({ episodeId: event.episodeId, reason: "no_candidate_in_time_window" });
      continue;
    }
    const eventAtrPercent = decDiv(event.atrAtApproach, event.approachClose, DIVISION_SCALE, "half_even");
    const eventSlotOfWeek = minuteOfWeek(event.approachCandleOpenTimeMs);
    const candidateRows: { candle: Candle; index: number; atr: string; atrPercent: string; atrKnownAtMs: number; difference: string }[] = [];
    const candidatesExistInWindow = reaction.some(candle =>
      Math.abs(candle.openTimeMs - event.approachCandleOpenTimeMs) <= matchingWindowMs &&
      minuteOfWeek(candle.openTimeMs) === eventSlotOfWeek &&
      candidateNoZone.has(candle.openTimeMs) &&
      candleIndexByOpen.has(candle.closeTimeMs) &&
      !withinSeparation(candle.openTimeMs, actualTimes, minimumDistanceMs) &&
      !withinSeparation(candle.openTimeMs, selectedControlTimes, minimumDistanceMs));

    for (let index = 0; index < reaction.length; index += 1) {
      const candle = reaction[index] as Candle;
      if (Math.abs(candle.openTimeMs - event.approachCandleOpenTimeMs) > matchingWindowMs) continue;
      if (minuteOfWeek(candle.openTimeMs) !== eventSlotOfWeek) continue;
      if (withinSeparation(candle.openTimeMs, actualTimes, minimumDistanceMs) ||
          withinSeparation(candle.openTimeMs, selectedControlTimes, minimumDistanceMs)) continue;
      if (!candidateNoZone.has(candle.openTimeMs)) continue;
      const nextIndex = candleIndexByOpen.get(candle.closeTimeMs);
      if (nextIndex === undefined) continue;

      const feature = candidateFeatures.get(candle.openTimeMs);
      if (feature === undefined) continue;
      const relativeDifference = decDiv(
        decAbs(decSub(feature.atrPercent, eventAtrPercent)),
        eventAtrPercent,
        DIVISION_SCALE,
        "half_even"
      );
      if (decCmp(relativeDifference, config.maximumAtrPercentRelativeDifference) > 0) continue;
      candidateRows.push({
        candle,
        index,
        atr: feature.atr,
        atrPercent: feature.atrPercent,
        atrKnownAtMs: feature.atrKnownAtMs,
        difference: relativeDifference
      });
    }

    if (candidateRows.length === 0) {
      unmatched.push({
        episodeId: event.episodeId,
        reason: candidatesExistInWindow ? "no_candidate_within_match_tolerance" : "no_candidate_in_time_window"
      });
      continue;
    }

    candidateRows.sort((a, b) =>
      decCmp(a.difference, b.difference) ||
      Math.abs(a.candle.openTimeMs - event.approachCandleOpenTimeMs) - Math.abs(b.candle.openTimeMs - event.approachCandleOpenTimeMs) ||
      a.candle.openTimeMs - b.candle.openTimeMs
    );
    const selected = candidateRows[0]!;
    selectedControlTimes.push(selected.candle.openTimeMs);
    const previousIndex = selected.index - 1;
    const previousClose = previousIndex >= 0
      ? (reaction[previousIndex] as Candle).close
      : selected.candle.open;
    const placeboId = hashObject({
      strategy: "VIE-SR01",
      controlVersion: "matched-no-zone-v2-slot-of-week",
      configHash,
      matchedEpisodeId: event.episodeId,
      seriesKey: reactionKey,
      candidateOpenTimeMs: selected.candle.openTimeMs
    });
    const controlEpisode: Sr01TouchEpisode = Object.freeze({
      episodeId: placeboId,
      zoneId: "NO_ACTIVE_ZONE_CONTROL",
      zoneRevision: 0,
      seriesKey: reactionKey,
      zoneType: event.zoneType,
      classification: "touch",
      approachCandleOpenTimeMs: selected.candle.openTimeMs,
      knownAtMs: selected.candle.closeTimeMs,
      sourceContextAtrKnownAtMs: selected.atrKnownAtMs,
      atrAtApproach: selected.atr,
      zoneCenter: selected.candle.close,
      zoneLower: selected.candle.close,
      zoneUpper: selected.candle.close,
      zoneHalfWidth: "0",
      previousOutsideClose: previousClose,
      approachOpen: selected.candle.open,
      approachHigh: selected.candle.high,
      approachLow: selected.candle.low,
      approachClose: selected.candle.close,
      confirmation: false,
      confirmationReason: "none",
      controlType: "matched_no_zone",
      matchedEpisodeId: event.episodeId
    });
    matched.push(Object.freeze({
      placeboId,
      matchedEpisodeId: event.episodeId,
      candidateOpenTimeMs: selected.candle.openTimeMs,
      candidateKnownAtMs: selected.candle.closeTimeMs,
      atrPercent: selected.atrPercent,
      atrKnownAtMs: selected.atrKnownAtMs,
      relativeAtrPercentDifference: selected.difference,
      controlEpisode
    }));
  }

  const annotatedControls = annotateSr01EpisodeDependence(matched.map(item => item.controlEpisode));
  const controlsById = new Map(annotatedControls.map(control => [control.episodeId, control]));
  const finalMatches = matched.map(item => Object.freeze({
    ...item,
    controlEpisode: controlsById.get(item.placeboId) as Sr01TouchEpisode
  }));
  return Object.freeze({
    config,
    configHash,
    matched: Object.freeze(finalMatches),
    unmatched: Object.freeze(unmatched),
    eligibleNoZoneCandidateCount: candidateNoZone.size
  });
}
