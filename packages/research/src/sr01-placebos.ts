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
const FOUR_HOURS_MS = TIMEFRAME_MS["4h"];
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

function hourOfWeek(timestamp: number): number {
  const date = new Date(timestamp);
  return date.getUTCDay() * 24 + date.getUTCHours();
}

function candleOverlapsZone(candle: Candle, zones: readonly Sr01ZoneSnapshot[]): boolean {
  return zones.some(zone =>
    decCmp(candle.low, zone.upper) <= 0 && decCmp(candle.high, zone.lower) >= 0);
}

function withinSeparation(timestamp: number, others: readonly number[], minimumDistanceMs: number): boolean {
  return others.some(other => Math.abs(timestamp - other) < minimumDistanceMs);
}

function firstFourHourIndexAtOrAfter(context: readonly Candle[], knownAtMs: number): number {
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
    lastProcessed4hIndex: number;
  },
  context: readonly Candle[],
  atrByCloseTime: ReadonlyMap<number, string>,
  throughMs: number
): void {
  for (let index = state.lastProcessed4hIndex + 1; index < context.length; index += 1) {
    const candle = context[index] as Candle;
    if (candle.closeTimeMs > throughMs) break;
    if (candle.openTimeMs < state.zone.knownAtMs) {
      state.lastProcessed4hIndex = index;
      continue;
    }
    const previous = index > 0 ? context[index - 1] as Candle : null;
    if (previous !== null && candle.openTimeMs !== previous.openTimeMs + FOUR_HOURS_MS) {
      state.consecutiveInvalidCloses = 0;
    }
    const atr = atrByCloseTime.get(candle.closeTimeMs);
    const violated = state.zone.type === "support"
      ? decCmp(candle.close, state.zone.lower) < 0
      : decCmp(candle.close, state.zone.upper) > 0;
    if (!violated) {
      state.consecutiveInvalidCloses = 0;
      state.lastProcessed4hIndex = index;
      continue;
    }
    state.consecutiveInvalidCloses += 1;
    const oneAtrBreak = atr !== undefined && (state.zone.type === "support"
      ? decCmp(candle.close, decSub(state.zone.lower, atr)) <= 0
      : decCmp(candle.close, decAdd(state.zone.upper, atr)) >= 0);
    if (oneAtrBreak || state.consecutiveInvalidCloses >= 2) state.invalidated = true;
    state.lastProcessed4hIndex = index;
    if (state.invalidated) return;
  }
}

/**
 * Retrospective matched no-zone controls. Matching uses only event-time features:
 * same UTC hour-of-week, same market series, ATR/close within a fixed tolerance,
 * within a finite calendar window, and no active eligible zone intersecting the
 * candidate candle. It never reads post-entry outcomes to choose controls.
 *
 * This function is a control generator, not evidence of causality by itself.
 */
export function buildSr01MatchedPlacebos(
  events: readonly Sr01TouchEpisode[],
  zones: Sr01ZoneDetectionResult,
  context4h: readonly Candle[],
  reaction1h: readonly Candle[],
  candidateConfig: Sr01PlaceboConfig = DEFAULT_SR01_PLACEBO_CONFIG
): Sr01PlaceboMatchResult {
  if (events.length === 0) throw new RangeError("SR01 placebo matching requires at least one real event.");
  if (context4h.length === 0 || reaction1h.length === 0) throw new RangeError("SR01 placebo matching requires 4h and 1h candles.");
  const config = validateSr01PlaceboConfig(candidateConfig);
  const first4h = context4h[0] as Candle;
  const first1h = reaction1h[0] as Candle;
  if (first4h.series.timeframe !== "4h" || first1h.series.timeframe !== "1h") {
    throw new RangeError("SR01 placebo matching requires 4h context and 1h reactions.");
  }
  const contextKey = seriesKeyString(first4h.series);
  const reactionKey = seriesKeyString(first1h.series);
  if (zones.seriesKey !== contextKey) throw new RangeError("SR01 placebo zone result and 4h context do not match.");
  if (events.some(event => event.seriesKey !== reactionKey)) throw new RangeError("SR01 placebo events and 1h candles do not match.");
  if (events.some(event => event.controlType === "matched_no_zone")) {
    throw new RangeError("SR01 placebo controls cannot be recursively reused as real events.");
  }
  if (events.some(event => event.knownAtMs !== event.approachCandleOpenTimeMs + ONE_HOUR_MS)) {
    throw new RangeError("SR01 placebo event knowledge time must equal its 1h approach-candle close.");
  }
  if (first4h.series.venue !== first1h.series.venue ||
      first4h.series.productType !== first1h.series.productType ||
      first4h.series.symbol !== first1h.series.symbol) {
    throw new RangeError("SR01 placebo 4h/1h context must describe the same market.");
  }

  let previous4hOpen = -1;
  for (const candle of context4h) {
    validateCandle(candle);
    if (seriesKeyString(candle.series) !== contextKey || candle.openTimeMs <= previous4hOpen) {
      throw new RangeError("SR01 placebo 4h candles must be a unique chronological series.");
    }
    previous4hOpen = candle.openTimeMs;
  }
  let previous1hOpen = -1;
  const candleIndexByOpen = new Map<number, number>();
  for (let index = 0; index < reaction1h.length; index += 1) {
    const candle = reaction1h[index] as Candle;
    validateCandle(candle);
    if (seriesKeyString(candle.series) !== reactionKey || candle.openTimeMs <= previous1hOpen) {
      throw new RangeError("SR01 placebo 1h candles must be a unique chronological series.");
    }
    previous1hOpen = candle.openTimeMs;
    candleIndexByOpen.set(candle.openTimeMs, index);
  }

  const atrPoints = buildSr01AtrSeries(context4h, zones.config.atrPeriod);
  const snapshots = [...zones.snapshots].sort((a, b) =>
    a.knownAtMs - b.knownAtMs || a.zoneId.localeCompare(b.zoneId) || a.revision - b.revision);
  const candidateFeatures = new Map<number, { atr: string; atrPercent: string; atrKnownAtMs: number }>();
  const candidateNoZone = new Set<number>();
  const zoneStates = new Map<string, {
    zone: Sr01ZoneSnapshot;
    invalidated: boolean;
    consecutiveInvalidCloses: number;
    lastProcessed4hIndex: number;
  }>();
  const atrByCloseTime = new Map(atrPoints.map(point => [point.knownAtMs, point.atr]));
  let snapshotCursor = 0;
  let atrCursor = -1;

  // Precompute each 1h candle's point-in-time zone/ATR state exactly once in
  // chronological order. Every event match then reads this frozen candidate
  // feature row; no later candidate can move a shared cursor backwards/forwards.
  for (const candle of reaction1h) {
    // Apply each completed zone revision only after it is known. Before the
    // geometry changes, run the prior revision's invalidation rule through the
    // new revision's knowledge time. Invalidated zones stay invalidated; a
    // later pivot does not revive an already-broken zone.
    while (snapshotCursor < snapshots.length && snapshots[snapshotCursor]!.knownAtMs <= candle.openTimeMs) {
      const update = snapshots[snapshotCursor] as Sr01ZoneSnapshot;
      const existing = zoneStates.get(update.zoneId);
      if (existing !== undefined && !existing.invalidated) {
        advancePlaceboZoneInvalidation(existing, context4h, atrByCloseTime, update.knownAtMs);
      }
      if (update.eligible) {
        if (existing === undefined) {
          zoneStates.set(update.zoneId, {
            zone: update,
            invalidated: false,
            consecutiveInvalidCloses: 0,
            lastProcessed4hIndex: firstFourHourIndexAtOrAfter(context4h, update.knownAtMs) - 1
          });
        } else {
          existing.zone = update;
          if (!existing.invalidated) {
            existing.consecutiveInvalidCloses = 0;
            existing.lastProcessed4hIndex = firstFourHourIndexAtOrAfter(context4h, update.knownAtMs) - 1;
          }
        }
      }
      snapshotCursor += 1;
    }

    // Zone invalidation must continue across 1h data gaps and stale-ATR periods.
    for (const state of zoneStates.values()) {
      if (!state.invalidated) {
        advancePlaceboZoneInvalidation(state, context4h, atrByCloseTime, candle.openTimeMs);
      }
    }

    while (atrCursor + 1 < atrPoints.length && atrPoints[atrCursor + 1]!.knownAtMs <= candle.openTimeMs) {
      atrCursor += 1;
    }
    const atr = atrPoints[atrCursor];
    if (atr === undefined || candle.openTimeMs < atr.knownAtMs ||
        candle.openTimeMs - atr.knownAtMs >= FOUR_HOURS_MS || decCmp(candle.close, "0") <= 0) continue;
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
  const configHash = hashObject({ version: "sr01-matched-no-zone-v1", config });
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
    const eventCandle = eventCandleIndex === undefined ? undefined : reaction1h[eventCandleIndex];
    if (eventCandle === undefined || decCmp(event.atrAtApproach, "0") <= 0 || decCmp(event.approachClose, "0") <= 0) {
      unmatched.push({ episodeId: event.episodeId, reason: "no_candidate_in_time_window" });
      continue;
    }
    const eventAtrPercent = decDiv(event.atrAtApproach, event.approachClose, DIVISION_SCALE, "half_even");
    const eventHourOfWeek = hourOfWeek(event.approachCandleOpenTimeMs);
    const candidateRows: { candle: Candle; index: number; atr: string; atrPercent: string; atrKnownAtMs: number; difference: string }[] = [];
    const candidatesExistInWindow = reaction1h.some(candle =>
      Math.abs(candle.openTimeMs - event.approachCandleOpenTimeMs) <= matchingWindowMs &&
      hourOfWeek(candle.openTimeMs) === eventHourOfWeek &&
      candidateNoZone.has(candle.openTimeMs) &&
      candleIndexByOpen.has(candle.closeTimeMs) &&
      !withinSeparation(candle.openTimeMs, actualTimes, minimumDistanceMs) &&
      !withinSeparation(candle.openTimeMs, selectedControlTimes, minimumDistanceMs));

    for (let index = 0; index < reaction1h.length; index += 1) {
      const candle = reaction1h[index] as Candle;
      if (Math.abs(candle.openTimeMs - event.approachCandleOpenTimeMs) > matchingWindowMs) continue;
      if (hourOfWeek(candle.openTimeMs) !== eventHourOfWeek) continue;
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
      ? (reaction1h[previousIndex] as Candle).close
      : selected.candle.open;
    const placeboId = hashObject({
      strategy: "VIE-SR01",
      controlVersion: "matched-no-zone-v1",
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
      sourceFourHourAtrKnownAtMs: selected.atrKnownAtMs,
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
