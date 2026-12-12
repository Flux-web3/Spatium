import {
  decAdd,
  decCmp,
  decMul,
  decSub,
  seriesKeyString,
  TIMEFRAME_MS,
  validateCandle,
  type Candle
} from "@vie-mavi/domain";
import { hashObject } from "./hash.js";
import { buildSr01AtrSeries, type Sr01AtrPoint, type Sr01ZoneDetectionResult, type Sr01ZoneSnapshot } from "./sr01-zone-detector.js";

const ONE_HOUR_MS = TIMEFRAME_MS["1h"];
const FOUR_HOURS_MS = TIMEFRAME_MS["4h"];

export type Sr01ApproachClassification = "touch" | "gap_through" | "ambiguous_full_cross";

export interface Sr01TouchEpisode {
  readonly episodeId: string;
  readonly zoneId: string;
  readonly seriesKey: string;
  readonly interactionGroupId?: string;
  readonly dependenceClusterId?: string;
  readonly controlType?: "matched_no_zone";
  readonly matchedEpisodeId?: string;
  readonly zoneRevision: number;
  readonly zoneType: "support" | "resistance";
  readonly classification: Sr01ApproachClassification;
  readonly approachCandleOpenTimeMs: number;
  readonly knownAtMs: number;
  readonly sourceFourHourAtrKnownAtMs: number;
  readonly atrAtApproach: string;
  readonly zoneCenter: string;
  readonly zoneLower: string;
  readonly zoneUpper: string;
  readonly zoneHalfWidth: string;
  readonly previousOutsideClose: string;
  readonly approachOpen: string;
  readonly approachHigh: string;
  readonly approachLow: string;
  readonly approachClose: string;
  /** True only for an unambiguous completed-candle rejection at the zone midpoint. */
  readonly confirmation: boolean;
  readonly confirmationReason: "support_close_above_midpoint" | "resistance_close_below_midpoint" | "none";
}

interface ZoneEpisodeState {
  revision: number;
  zone: Sr01ZoneSnapshot;
  armed: boolean;
  lastOutsideClose: string | null;
  invalidated: boolean;
  consecutiveInvalidCloses: number;
  lastProcessed4hIndex: number;
}

function assertRelatedSeries(context: readonly Candle[], reaction: readonly Candle[]): void {
  if (context.length === 0 || reaction.length === 0) throw new RangeError("SR01 approach extraction requires both 4h and 1h candles.");
  const fourHour = context[0] as Candle;
  const oneHour = reaction[0] as Candle;
  if (fourHour.series.timeframe !== "4h" || oneHour.series.timeframe !== "1h") {
    throw new RangeError("SR01 approach extraction requires 4h context and 1h reaction candles.");
  }
  if (fourHour.series.venue !== oneHour.series.venue ||
      fourHour.series.productType !== oneHour.series.productType ||
      fourHour.series.symbol !== oneHour.series.symbol) {
    throw new RangeError("SR01 4h and 1h candles must represent the same venue, product and symbol.");
  }
}

function validateSeries(candles: readonly Candle[], timeframe: "1h" | "4h"): void {
  if (candles.length === 0) return;
  const expected = seriesKeyString(candles[0]!.series);
  let previous = -1;
  for (const candle of candles) {
    validateCandle(candle);
    if (candle.series.timeframe !== timeframe || seriesKeyString(candle.series) !== expected) {
      throw new RangeError("SR01 approach input must contain exactly one " + timeframe + " series.");
    }
    if (candle.openTimeMs <= previous) throw new RangeError("SR01 approach candles must be strictly increasing and unique.");
    previous = candle.openTimeMs;
  }
}

function latestAtrAtOrBefore(points: readonly Sr01AtrPoint[], cursor: { index: number }, timestamp: number): Sr01AtrPoint | null {
  while (cursor.index + 1 < points.length && points[cursor.index + 1]!.knownAtMs <= timestamp) cursor.index += 1;
  const point = points[cursor.index];
  return point !== undefined && point.knownAtMs <= timestamp ? point : null;
}

function zoneOutsideClose(type: "support" | "resistance", close: string, zone: Sr01ZoneSnapshot): boolean {
  return type === "support" ? decCmp(close, zone.upper) > 0 : decCmp(close, zone.lower) < 0;
}

function rearmClose(type: "support" | "resistance", close: string, zone: Sr01ZoneSnapshot, atr: string): boolean {
  const halfAtr = decMul(atr, "0.5");
  return type === "support"
    ? decCmp(close, decAdd(zone.upper, halfAtr)) >= 0
    : decCmp(close, decSub(zone.lower, halfAtr)) <= 0;
}

function firstFourHourIndexAfter(context: readonly Candle[], knownAtMs: number): number {
  let low = 0;
  let high = context.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((context[middle] as Candle).openTimeMs < knownAtMs) low = middle + 1;
    else high = middle;
  }
  return low;
}

function advanceZoneInvalidation(
  zone: Sr01ZoneSnapshot,
  state: ZoneEpisodeState,
  context: readonly Candle[],
  pointsByCloseTime: ReadonlyMap<number, Sr01AtrPoint>,
  throughMs: number
): void {
  for (let index = state.lastProcessed4hIndex + 1; index < context.length; index += 1) {
    const candle = context[index] as Candle;
    if (candle.closeTimeMs > throughMs) break;
    if (candle.openTimeMs < zone.knownAtMs) {
      state.lastProcessed4hIndex = index;
      continue;
    }
    const previous = index > 0 ? context[index - 1] as Candle : null;
    if (previous !== null && candle.openTimeMs !== previous.openTimeMs + FOUR_HOURS_MS) {
      state.consecutiveInvalidCloses = 0;
    }
    const atr = pointsByCloseTime.get(candle.closeTimeMs)?.atr;
    const violated = zone.type === "support"
      ? decCmp(candle.close, zone.lower) < 0
      : decCmp(candle.close, zone.upper) > 0;
    if (!violated) {
      state.consecutiveInvalidCloses = 0;
      state.lastProcessed4hIndex = index;
      continue;
    }
    state.consecutiveInvalidCloses += 1;
    const oneAtrBreak = atr !== undefined && (zone.type === "support"
      ? decCmp(candle.close, decSub(zone.lower, atr)) <= 0
      : decCmp(candle.close, decAdd(zone.upper, atr)) >= 0);
    if (oneAtrBreak || state.consecutiveInvalidCloses >= 2) state.invalidated = true;
    state.lastProcessed4hIndex = index;
    if (state.invalidated) return;
  }
}

function makeEpisode(
  zone: Sr01ZoneSnapshot,
  candle: Candle,
  atr: Sr01AtrPoint,
  previousOutsideClose: string,
  classification: Sr01ApproachClassification
): Sr01TouchEpisode {
  const confirmation = classification === "touch" && (zone.type === "support"
    ? decCmp(candle.close, zone.center) > 0
    : decCmp(candle.close, zone.center) < 0);
  const confirmationReason = !confirmation ? "none"
    : zone.type === "support" ? "support_close_above_midpoint" : "resistance_close_below_midpoint";
  const identity = {
    strategy: "VIE-SR01",
    episodeVersion: "sr01-touch-episode-v1",
    zoneId: zone.zoneId,
    seriesKey: seriesKeyString(candle.series),
    zoneRevision: zone.revision,
    candleOpenTimeMs: candle.openTimeMs,
    classification
  };
  return Object.freeze({
    episodeId: hashObject(identity),
    zoneId: zone.zoneId,
    seriesKey: seriesKeyString(candle.series),
    zoneRevision: zone.revision,
    zoneType: zone.type,
    classification,
    approachCandleOpenTimeMs: candle.openTimeMs,
    knownAtMs: candle.closeTimeMs,
    sourceFourHourAtrKnownAtMs: atr.knownAtMs,
    atrAtApproach: atr.atr,
    zoneCenter: zone.center,
    zoneLower: zone.lower,
    zoneUpper: zone.upper,
    zoneHalfWidth: zone.halfWidth,
    previousOutsideClose,
    approachOpen: candle.open,
    approachHigh: candle.high,
    approachLow: candle.low,
    approachClose: candle.close,
    confirmation,
    confirmationReason
  });
}

export function annotateSr01EpisodeDependence(
  input: readonly Sr01TouchEpisode[],
  maxHorizonHours = 48
): readonly Sr01TouchEpisode[] {
  if (!Number.isSafeInteger(maxHorizonHours) || maxHorizonHours < 1 || maxHorizonHours > 168) {
    throw new RangeError("SR01 dependence horizon must be an integer from 1 to 168 hours.");
  }
  const grouped = new Map<string, Sr01TouchEpisode[]>();
  for (const episode of input) {
    const group = grouped.get(episode.seriesKey) ?? [];
    group.push(episode);
    grouped.set(episode.seriesKey, group);
  }

  const annotated: Sr01TouchEpisode[] = [];
  const horizonMs = maxHorizonHours * ONE_HOUR_MS;
  for (const [seriesKey, episodes] of grouped) {
    const ordered = [...episodes].sort((a, b) =>
      a.knownAtMs - b.knownAtMs || a.zoneType.localeCompare(b.zoneType) || a.episodeId.localeCompare(b.episodeId));
    let clusterStart: number | null = null;
    let clusterEnd = Number.NEGATIVE_INFINITY;
    let clusterId = "";
    for (const episode of ordered) {
      if (clusterStart === null || episode.knownAtMs >= clusterEnd) {
        clusterStart = episode.knownAtMs;
        clusterEnd = episode.knownAtMs + horizonMs;
        clusterId = hashObject({
          strategy: "VIE-SR01",
          dependenceVersion: "overlapping-outcome-window-v1",
          seriesKey,
          startAtMs: clusterStart,
          horizonHours: maxHorizonHours
        });
      } else {
        clusterEnd = Math.max(clusterEnd, episode.knownAtMs + horizonMs);
      }
      const interactionGroupId = hashObject({
        strategy: "VIE-SR01",
        interactionVersion: "same-candle-zone-interaction-v1",
        seriesKey,
        zoneType: episode.zoneType,
        approachCandleOpenTimeMs: episode.approachCandleOpenTimeMs
      });
      annotated.push(Object.freeze({
        ...episode,
        interactionGroupId,
        dependenceClusterId: clusterId
      }));
    }
  }

  annotated.sort((a, b) =>
    a.knownAtMs - b.knownAtMs || a.seriesKey.localeCompare(b.seriesKey) || a.episodeId.localeCompare(b.episodeId));
  return Object.freeze(annotated);
}

/**
 * Extract first-approach episodes from 1h bars using only eligible zone snapshots
 * and 4h ATR values known before each 1h candle opens.
 *
 * This does not calculate post-event excursions, executable fills, fees or trades.
 * A full-cross or gap-through is retained as a non-confirmed event so that it cannot
 * be silently counted as a successful bounce.
 */
export function extractSr01TouchEpisodes(
  zones: Sr01ZoneDetectionResult,
  context4h: readonly Candle[],
  reaction1h: readonly Candle[]
): readonly Sr01TouchEpisode[] {
  assertRelatedSeries(context4h, reaction1h);
  validateSeries(context4h, "4h");
  validateSeries(reaction1h, "1h");
  const contextSeriesKey = seriesKeyString(context4h[0]!.series);
  if (zones.seriesKey !== contextSeriesKey) throw new RangeError("SR01 zone result does not match the supplied 4h context series.");

  const atrPoints = buildSr01AtrSeries(context4h, zones.config.atrPeriod);
  const atrByCloseTime = new Map<number, Sr01AtrPoint>();
  for (const point of atrPoints) atrByCloseTime.set(point.knownAtMs, point);
  const atrCursor = { index: -1 };
  const snapshots = [...zones.snapshots].sort((a, b) =>
    a.knownAtMs - b.knownAtMs || a.zoneId.localeCompare(b.zoneId) || a.revision - b.revision);
  const latestByZone = new Map<string, Sr01ZoneSnapshot>();
  const states = new Map<string, ZoneEpisodeState>();
  const episodes: Sr01TouchEpisode[] = [];
  let snapshotCursor = 0;

  for (let index = 0; index < reaction1h.length; index += 1) {
    const candle = reaction1h[index] as Candle;
    const previous = index > 0 ? reaction1h[index - 1] as Candle : null;
    const contiguousReaction = previous !== null && candle.openTimeMs === previous.openTimeMs + ONE_HOUR_MS;
    if (previous !== null && !contiguousReaction) {
      for (const state of states.values()) {
        state.armed = false;
        state.lastOutsideClose = null;
      }
    }

    // Consume every completed 4h zone revision in time order. Before a new
    // revision changes the geometry, finish invalidation under the previous
    // revision through the new revision's knowledge time. This also catches
    // invalidations during missing 1h periods instead of silently skipping them.
    while (snapshotCursor < snapshots.length && snapshots[snapshotCursor]!.knownAtMs <= candle.openTimeMs) {
      const update = snapshots[snapshotCursor] as Sr01ZoneSnapshot;
      const existing = states.get(update.zoneId);
      if (existing !== undefined && !existing.invalidated) {
        advanceZoneInvalidation(existing.zone, existing, context4h, atrByCloseTime, update.knownAtMs);
      }
      latestByZone.set(update.zoneId, update);
      if (update.eligible) {
        if (existing === undefined) {
          const firstIndex = firstFourHourIndexAfter(context4h, update.knownAtMs);
          states.set(update.zoneId, {
            revision: update.revision,
            zone: update,
            armed: false,
            lastOutsideClose: null,
            invalidated: false,
            consecutiveInvalidCloses: 0,
            lastProcessed4hIndex: firstIndex - 1
          });
        } else {
          existing.revision = update.revision;
          existing.zone = update;
          existing.armed = false;
          existing.lastOutsideClose = null;
          if (!existing.invalidated) {
            existing.consecutiveInvalidCloses = 0;
            existing.lastProcessed4hIndex = firstFourHourIndexAfter(context4h, update.knownAtMs) - 1;
          }
        }
      }
      snapshotCursor += 1;
    }

    const liveZones = [...latestByZone.values()]
      .filter(zone => zone.eligible && zone.expiresAtMs > candle.openTimeMs)
      .sort((a, b) => a.zoneId.localeCompare(b.zoneId));

    // Zone invalidation runs on the 4h series even when the 1h ATR is stale
    // or the reaction series has a gap. Those conditions suppress entries,
    // but they must not keep an already-broken zone alive.
    for (const zone of liveZones) {
      const state = states.get(zone.zoneId);
      if (state !== undefined && !state.invalidated) {
        advanceZoneInvalidation(state.zone, state, context4h, atrByCloseTime, candle.openTimeMs);
      }
    }

    // ATR uses only completed 4h candles whose close time is <= this 1h open.
    const atr = latestAtrAtOrBefore(atrPoints, atrCursor, candle.openTimeMs);
    if (atr === null || candle.openTimeMs - atr.knownAtMs < 0 || candle.openTimeMs - atr.knownAtMs >= FOUR_HOURS_MS) {
      for (const state of states.values()) {
        state.armed = false;
        state.lastOutsideClose = null;
      }
      continue;
    }

    for (const zone of liveZones) {
      const state = states.get(zone.zoneId);
      if (state === undefined || state.invalidated) continue;

      if (!state.armed && contiguousReaction && previous !== null && rearmClose(zone.type, previous.close, zone, atr.atr)) {
        state.armed = true;
        state.lastOutsideClose = previous.close;
      }

      const overlaps = decCmp(candle.low, zone.upper) <= 0 && decCmp(candle.high, zone.lower) >= 0;
      const gapThrough = contiguousReaction && previous !== null && (zone.type === "support"
        ? decCmp(previous.close, zone.upper) > 0 && decCmp(candle.open, zone.lower) < 0
        : decCmp(previous.close, zone.lower) < 0 && decCmp(candle.open, zone.upper) > 0);
      const fullCross = overlaps && decCmp(candle.low, zone.lower) <= 0 && decCmp(candle.high, zone.upper) >= 0;

      if (!state.armed) {
        if (rearmClose(zone.type, candle.close, zone, atr.atr)) {
          state.armed = true;
          state.lastOutsideClose = candle.close;
        }
        continue;
      }

      if (state.lastOutsideClose !== null && gapThrough) {
        episodes.push(makeEpisode(zone, candle, atr, state.lastOutsideClose, "gap_through"));
        state.armed = false;
        state.lastOutsideClose = null;
        continue;
      }

      if (state.lastOutsideClose !== null && overlaps) {
        const classification = fullCross ? "ambiguous_full_cross" : "touch";
        episodes.push(makeEpisode(zone, candle, atr, state.lastOutsideClose, classification));
        state.armed = false;
        state.lastOutsideClose = null;
        // A decisive close may re-arm for a later, distinct approach, but never
        // generates a second event on this same candle.
        if (rearmClose(zone.type, candle.close, zone, atr.atr)) {
          state.armed = true;
          state.lastOutsideClose = candle.close;
        }
        continue;
      }

      if (!overlaps && zoneOutsideClose(zone.type, candle.close, zone)) {
        state.lastOutsideClose = candle.close;
      }
    }
  }

  return annotateSr01EpisodeDependence(episodes);
}
