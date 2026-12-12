import {
  dec,
  decAbs,
  decAdd,
  decCmp,
  decDiv,
  decMax,
  decMul,
  decSub,
  seriesKeyString,
  TIMEFRAME_MS,
  validateCandle,
  type Candle
} from "@vie-mavi/domain";
import { hashObject } from "./hash.js";

export const SR01_ZONE_DETECTOR_VERSION = "vie-sr01-pivot-zone-v1";
const FOUR_HOURS_MS = TIMEFRAME_MS["4h"];
const DAY_MS = TIMEFRAME_MS["1d"];
const DIVISION_SCALE = 12;

export interface Sr01ZoneConfig {
  readonly leftStrength: number;
  readonly rightStrength: number;
  readonly atrPeriod: number;
  readonly atrWidthMultiplier: string;
  readonly minimumWidthFraction: string;
  readonly minimumPivotMembers: number;
  readonly zoneExpiryDays: number;
}

export const DEFAULT_SR01_ZONE_CONFIG: Sr01ZoneConfig = Object.freeze({
  leftStrength: 3,
  rightStrength: 3,
  atrPeriod: 14,
  atrWidthMultiplier: "0.25",
  minimumWidthFraction: "0.001",
  minimumPivotMembers: 2,
  zoneExpiryDays: 90
});

export type Sr01ZoneType = "support" | "resistance";

export interface Sr01Pivot {
  readonly pivotId: string;
  readonly type: Sr01ZoneType;
  readonly pivotOpenTimeMs: number;
  readonly knownAtMs: number;
  readonly price: string;
  readonly atrAtConfirmation: string;
  readonly halfWidth: string;
  readonly confirmationCandleOpenTimeMs: number;
}

export interface Sr01ZoneSnapshot {
  readonly zoneId: string;
  readonly revision: number;
  readonly type: Sr01ZoneType;
  readonly seriesKey: string;
  readonly configHash: string;
  readonly firstPivotOpenTimeMs: number;
  readonly createdKnownAtMs: number;
  readonly knownAtMs: number;
  readonly lastMemberKnownAtMs: number;
  readonly expiresAtMs: number;
  readonly center: string;
  readonly halfWidth: string;
  readonly lower: string;
  readonly upper: string;
  readonly pivotMemberCount: number;
  readonly eligible: boolean;
  readonly members: readonly Sr01Pivot[];
}

export interface Sr01ZoneDetectionResult {
  readonly detectorVersion: string;
  readonly seriesKey: string;
  readonly config: Sr01ZoneConfig;
  readonly configHash: string;
  readonly candleCount: number;
  readonly firstCandleOpenTimeMs: number;
  readonly lastCandleOpenTimeMs: number;
  readonly pivots: readonly Sr01Pivot[];
  /** Immutable point-in-time revisions, ordered by knownAt, then zoneId, then revision. */
  readonly snapshots: readonly Sr01ZoneSnapshot[];
}

interface AtrState {
  readonly atrByIndex: readonly (string | null)[];
  readonly segmentStartByIndex: readonly number[];
}

interface MutableZone {
  readonly zoneId: string;
  readonly type: Sr01ZoneType;
  readonly seriesKey: string;
  readonly configHash: string;
  readonly firstPivotOpenTimeMs: number;
  readonly createdKnownAtMs: number;
  members: Sr01Pivot[];
  lastMemberKnownAtMs: number;
  revision: number;
  invalidated: boolean;
  consecutiveInvalidCloses: number;
  lastProcessed4hIndex: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateSr01ZoneConfig(candidate: unknown): Sr01ZoneConfig {
  if (!isRecord(candidate)) throw new TypeError("SR01 zone config must be an object.");
  const expected = Object.keys(DEFAULT_SR01_ZONE_CONFIG).sort();
  const actual = Object.keys(candidate).sort();
  if (expected.length !== actual.length || expected.some((key, index) => key !== actual[index])) {
    throw new TypeError("SR01 zone config must contain exactly the declared versioned fields.");
  }
  const leftStrength = candidate.leftStrength;
  const rightStrength = candidate.rightStrength;
  const atrPeriod = candidate.atrPeriod;
  const minMembers = candidate.minimumPivotMembers;
  const expiryDays = candidate.zoneExpiryDays;
  if (!Number.isSafeInteger(leftStrength) || (leftStrength as number) < 1 || (leftStrength as number) > 20) {
    throw new RangeError("leftStrength must be an integer from 1 to 20.");
  }
  if (!Number.isSafeInteger(rightStrength) || (rightStrength as number) < 1 || (rightStrength as number) > 20) {
    throw new RangeError("rightStrength must be an integer from 1 to 20.");
  }
  if (!Number.isSafeInteger(atrPeriod) || (atrPeriod as number) < 2 || (atrPeriod as number) > 200) {
    throw new RangeError("atrPeriod must be an integer from 2 to 200.");
  }
  if (!Number.isSafeInteger(minMembers) || (minMembers as number) < 2 || (minMembers as number) > 20) {
    throw new RangeError("minimumPivotMembers must be an integer from 2 to 20.");
  }
  if (!Number.isSafeInteger(expiryDays) || (expiryDays as number) < 1 || (expiryDays as number) > 3650) {
    throw new RangeError("zoneExpiryDays must be an integer from 1 to 3650.");
  }
  if (typeof candidate.atrWidthMultiplier !== "string" || decCmp(candidate.atrWidthMultiplier, "0") <= 0) {
    throw new TypeError("atrWidthMultiplier must be a positive plain decimal string.");
  }
  if (typeof candidate.minimumWidthFraction !== "string" || decCmp(candidate.minimumWidthFraction, "0") <= 0) {
    throw new TypeError("minimumWidthFraction must be a positive plain decimal string.");
  }
  if (decCmp(candidate.atrWidthMultiplier as string, "10") > 0) {
    throw new RangeError("atrWidthMultiplier cannot exceed 10.");
  }
  if (decCmp(candidate.minimumWidthFraction as string, "0.1") > 0) {
    throw new RangeError("minimumWidthFraction cannot exceed 0.1.");
  }
  return Object.freeze({
    leftStrength: leftStrength as number,
    rightStrength: rightStrength as number,
    atrPeriod: atrPeriod as number,
    atrWidthMultiplier: dec(candidate.atrWidthMultiplier),
    minimumWidthFraction: dec(candidate.minimumWidthFraction),
    minimumPivotMembers: minMembers as number,
    zoneExpiryDays: expiryDays as number
  });
}

export function sr01ZoneConfigHash(config: Sr01ZoneConfig = DEFAULT_SR01_ZONE_CONFIG): string {
  const validated = validateSr01ZoneConfig(config);
  return hashObject({ detectorVersion: SR01_ZONE_DETECTOR_VERSION, config: validated });
}

function median(values: readonly string[]): string {
  if (values.length === 0) throw new RangeError("Median requires at least one value.");
  const sorted = [...values].sort(decCmp);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] as string;
  return decDiv(decAdd(sorted[middle - 1] as string, sorted[middle] as string), "2", DIVISION_SCALE, "half_even");
}

function trueRange(candle: Candle, previousClose: string | null): string {
  const intrabar = decSub(candle.high, candle.low);
  if (previousClose === null) return intrabar;
  return decMax(
    intrabar,
    decMax(decAbs(decSub(candle.high, previousClose)), decAbs(decSub(candle.low, previousClose)))
  );
}

function calculateAtr(candles: readonly Candle[], period: number): AtrState {
  const atrByIndex: (string | null)[] = Array(candles.length).fill(null) as (string | null)[];
  const segmentStartByIndex: number[] = [];
  let segmentStart = 0;
  let previousClose: string | null = null;
  let previousAtr: string | null = null;
  let initialRanges: string[] = [];

  for (let index = 0; index < candles.length; index += 1) {
    const candle = candles[index] as Candle;
    const previous = index === 0 ? null : candles[index - 1] as Candle;
    if (previous !== null && candle.openTimeMs !== previous.openTimeMs + FOUR_HOURS_MS) {
      segmentStart = index;
      previousClose = null;
      previousAtr = null;
      initialRanges = [];
    }
    segmentStartByIndex.push(segmentStart);
    const range = trueRange(candle, previousClose);
    previousClose = candle.close;

    if (previousAtr === null) {
      initialRanges.push(range);
      if (initialRanges.length === period) {
        previousAtr = decDiv(
          initialRanges.reduce((sum, value) => decAdd(sum, value), "0"),
          String(period),
          DIVISION_SCALE,
          "half_even"
        );
        atrByIndex[index] = previousAtr;
      }
      continue;
    }

    const numerator = decAdd(decMul(previousAtr, String(period - 1)), range);
    previousAtr = decDiv(numerator, String(period), DIVISION_SCALE, "half_even");
    atrByIndex[index] = previousAtr;
  }
  return { atrByIndex, segmentStartByIndex };
}

export interface Sr01AtrPoint {
  readonly candleOpenTimeMs: number;
  readonly knownAtMs: number;
  readonly atr: string;
}

/** Completed-candle Wilder ATR points for one validated 4h series. */
export function buildSr01AtrSeries(input: readonly Candle[], period = DEFAULT_SR01_ZONE_CONFIG.atrPeriod): readonly Sr01AtrPoint[] {
  if (!Number.isSafeInteger(period) || period < 2 || period > 200) throw new RangeError("ATR period must be an integer from 2 to 200.");
  if (input.length === 0) return Object.freeze([]);
  const candles = [...input];
  const first = candles[0] as Candle;
  if (first.series.timeframe !== "4h") throw new RangeError("SR01 ATR context accepts only 4h candles.");
  const seriesKey = seriesKeyString(first.series);
  let previousOpen = -1;
  for (const candle of candles) {
    validateCandle(candle);
    if (seriesKeyString(candle.series) !== seriesKey) throw new RangeError("SR01 ATR context must contain exactly one candle series.");
    if (candle.openTimeMs <= previousOpen) throw new RangeError("SR01 ATR candles must be strictly increasing and unique.");
    previousOpen = candle.openTimeMs;
  }
  const state = calculateAtr(candles, period);
  return Object.freeze(state.atrByIndex.flatMap((atr, index) => atr === null ? [] : [Object.freeze({
    candleOpenTimeMs: (candles[index] as Candle).openTimeMs,
    knownAtMs: (candles[index] as Candle).closeTimeMs,
    atr
  })]));
}

function isPivotHigh(candles: readonly Candle[], index: number, left: number, right: number): boolean {
  const candidate = candles[index] as Candle;
  for (let offset = 1; offset <= left; offset += 1) {
    if (decCmp(candidate.high, (candles[index - offset] as Candle).high) <= 0) return false;
  }
  for (let offset = 1; offset <= right; offset += 1) {
    if (decCmp(candidate.high, (candles[index + offset] as Candle).high) < 0) return false;
  }
  return true;
}

function isPivotLow(candles: readonly Candle[], index: number, left: number, right: number): boolean {
  const candidate = candles[index] as Candle;
  for (let offset = 1; offset <= left; offset += 1) {
    if (decCmp(candidate.low, (candles[index - offset] as Candle).low) >= 0) return false;
  }
  for (let offset = 1; offset <= right; offset += 1) {
    if (decCmp(candidate.low, (candles[index + offset] as Candle).low) > 0) return false;
  }
  return true;
}

function detectPivots(candles: readonly Candle[], config: Sr01ZoneConfig, configHash: string, atr: AtrState): readonly Sr01Pivot[] {
  const pivots: Sr01Pivot[] = [];
  for (let pivotIndex = config.leftStrength; pivotIndex + config.rightStrength < candles.length; pivotIndex += 1) {
    const confirmationIndex = pivotIndex + config.rightStrength;
    const segment = atr.segmentStartByIndex[pivotIndex];
    if (segment === undefined || atr.segmentStartByIndex[confirmationIndex] !== segment) continue;
    if (pivotIndex - config.leftStrength < segment) continue;
    const atrAtConfirmation = atr.atrByIndex[confirmationIndex];
    if (atrAtConfirmation === null || atrAtConfirmation === undefined) continue;
    const candle = candles[pivotIndex] as Candle;
    const confirmationCandle = candles[confirmationIndex] as Candle;
    const candidates: { type: Sr01ZoneType; price: string }[] = [];
    if (isPivotLow(candles, pivotIndex, config.leftStrength, config.rightStrength)) {
      candidates.push({ type: "support", price: candle.low });
    }
    if (isPivotHigh(candles, pivotIndex, config.leftStrength, config.rightStrength)) {
      candidates.push({ type: "resistance", price: candle.high });
    }
    for (const candidate of candidates) {
      const atrWidth = decMul(atrAtConfirmation, config.atrWidthMultiplier);
      const priceFloor = decMul(candidate.price, config.minimumWidthFraction);
      const halfWidth = decMax(atrWidth, priceFloor);
      const identity = {
        detectorVersion: SR01_ZONE_DETECTOR_VERSION,
        seriesKey: seriesKeyString(candle.series),
        configHash,
        type: candidate.type,
        pivotOpenTimeMs: candle.openTimeMs,
        knownAtMs: confirmationCandle.closeTimeMs
      };
      pivots.push(Object.freeze({
        pivotId: hashObject(identity),
        type: candidate.type,
        pivotOpenTimeMs: candle.openTimeMs,
        knownAtMs: confirmationCandle.closeTimeMs,
        price: candidate.price,
        atrAtConfirmation,
        halfWidth,
        confirmationCandleOpenTimeMs: confirmationCandle.openTimeMs
      }));
    }
  }
  return pivots.sort((a, b) => a.knownAtMs - b.knownAtMs || a.pivotOpenTimeMs - b.pivotOpenTimeMs || (a.type === b.type ? 0 : a.type === "support" ? -1 : 1));
}

function firstFourHourIndexAtOrAfter(candles: readonly Candle[], timestamp: number): number {
  let low = 0;
  let high = candles.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((candles[middle] as Candle).openTimeMs < timestamp) low = middle + 1;
    else high = middle;
  }
  return low;
}

function advanceMutableZoneInvalidation(
  zone: MutableZone,
  candles: readonly Candle[],
  atr: AtrState,
  throughMs: number
): void {
  for (let index = zone.lastProcessed4hIndex + 1; index < candles.length; index += 1) {
    const candle = candles[index] as Candle;
    if (candle.closeTimeMs > throughMs) break;
    const previous = index > 0 ? candles[index - 1] as Candle : null;
    if (previous !== null && candle.openTimeMs !== previous.openTimeMs + FOUR_HOURS_MS) {
      zone.consecutiveInvalidCloses = 0;
    }
    const violated = zone.type === "support"
      ? decCmp(candle.close, snapshot(zone, DEFAULT_SR01_ZONE_CONFIG).lower) < 0
      : decCmp(candle.close, snapshot(zone, DEFAULT_SR01_ZONE_CONFIG).upper) > 0;
    if (!violated) {
      zone.consecutiveInvalidCloses = 0;
      zone.lastProcessed4hIndex = index;
      continue;
    }
    zone.consecutiveInvalidCloses += 1;
    const candleAtr = atr.atrByIndex[index];
    const currentSnapshot = snapshot(zone, DEFAULT_SR01_ZONE_CONFIG);
    const oneAtrBreak = candleAtr !== null && candleAtr !== undefined && (zone.type === "support"
      ? decCmp(candle.close, decSub(currentSnapshot.lower, candleAtr)) <= 0
      : decCmp(candle.close, decAdd(currentSnapshot.upper, candleAtr)) >= 0);
    if (oneAtrBreak || zone.consecutiveInvalidCloses >= 2) zone.invalidated = true;
    zone.lastProcessed4hIndex = index;
    if (zone.invalidated) return;
  }
}

function snapshot(zone: MutableZone, config: Sr01ZoneConfig): Sr01ZoneSnapshot {
  const center = median(zone.members.map(member => member.price));
  const medianWidth = median(zone.members.map(member => member.halfWidth));
  const latestMemberWidth = zone.members[zone.members.length - 1]?.halfWidth as string;
  const halfWidth = decMax(medianWidth, latestMemberWidth);
  return Object.freeze({
    zoneId: zone.zoneId,
    revision: zone.revision,
    type: zone.type,
    seriesKey: zone.seriesKey,
    configHash: zone.configHash,
    firstPivotOpenTimeMs: zone.firstPivotOpenTimeMs,
    createdKnownAtMs: zone.createdKnownAtMs,
    knownAtMs: zone.lastMemberKnownAtMs,
    lastMemberKnownAtMs: zone.lastMemberKnownAtMs,
    expiresAtMs: zone.lastMemberKnownAtMs + config.zoneExpiryDays * DAY_MS,
    center,
    halfWidth,
    lower: decSub(center, halfWidth),
    upper: decAdd(center, halfWidth),
    pivotMemberCount: zone.members.length,
    eligible: zone.members.length >= config.minimumPivotMembers,
    members: Object.freeze([...zone.members])
  });
}

/**
 * Point-in-time, deterministic 4h pivot clustering. A pivot is only emitted
 * after its right-confirmation candles have closed. ATR is calculated at that
 * confirmation close; gaps reset ATR warm-up and cannot be crossed by a pivot.
 * This phase builds immutable zone revisions only. The separate 1h approach,
 * re-arm, invalidation and executable trade lifecycle are not implemented here.
 */
export function buildSr01Zones(
  input: readonly Candle[],
  candidateConfig: Sr01ZoneConfig = DEFAULT_SR01_ZONE_CONFIG
): Sr01ZoneDetectionResult {
  if (input.length === 0) throw new RangeError("SR01 zone detection requires at least one candle.");
  const config = validateSr01ZoneConfig(candidateConfig);
  const candles = [...input];
  const series = candles[0]?.series;
  if (series === undefined) throw new RangeError("SR01 zone detection has no series identity.");
  if (series.timeframe !== "4h") throw new RangeError("SR01 zone detector accepts only 4h context candles.");
  const seriesKey = seriesKeyString(series);
  let previousOpenTimeMs = -1;
  for (const candle of candles) {
    validateCandle(candle);
    if (seriesKeyString(candle.series) !== seriesKey) throw new RangeError("SR01 zone detection must receive exactly one candle series.");
    if (candle.openTimeMs <= previousOpenTimeMs) throw new RangeError("SR01 candles must be strictly increasing and unique.");
    previousOpenTimeMs = candle.openTimeMs;
  }

  const configHash = sr01ZoneConfigHash(config);
  const atrState = calculateAtr(candles, config.atrPeriod);
  const pivots = detectPivots(candles, config, configHash, atrState);
  const zones: MutableZone[] = [];
  const snapshots: Sr01ZoneSnapshot[] = [];

  for (const pivot of pivots) {
    // Retire each zone under the geometry known before this pivot's confirmation
    // timestamp. A pivot confirmed at the same close cannot retroactively save
    // a zone that has already met its invalidation rule.
    for (const zone of zones) {
      if (!zone.invalidated) {
        advanceMutableZoneInvalidation(zone, candles, atrState, pivot.knownAtMs);
      }
    }
    const eligibleZones = zones.filter(zone => {
      if (zone.invalidated || zone.type !== pivot.type) return false;
      if (pivot.knownAtMs - zone.lastMemberKnownAtMs >= config.zoneExpiryDays * DAY_MS) return false;
      const current = snapshot(zone, config);
      const expandedHalfWidth = decAdd(current.halfWidth, pivot.halfWidth);
      const distance = decAbs(decSub(pivot.price, current.center));
      return decCmp(distance, expandedHalfWidth) <= 0;
    });
    const matching = eligibleZones
      .map(zone => ({ zone, distance: decAbs(decSub(pivot.price, snapshot(zone, config).center)) }))
      .sort((a, b) => decCmp(a.distance, b.distance) || a.zone.createdKnownAtMs - b.zone.createdKnownAtMs || a.zone.zoneId.localeCompare(b.zone.zoneId));
    const selected = matching[0]?.zone;

    if (selected === undefined) {
      const zoneIdentity = {
        detectorVersion: SR01_ZONE_DETECTOR_VERSION,
        seriesKey,
        configHash,
        type: pivot.type,
        firstPivotOpenTimeMs: pivot.pivotOpenTimeMs
      };
      const zone: MutableZone = {
        zoneId: hashObject(zoneIdentity),
        type: pivot.type,
        seriesKey,
        configHash,
        firstPivotOpenTimeMs: pivot.pivotOpenTimeMs,
        createdKnownAtMs: pivot.knownAtMs,
        members: [pivot],
        lastMemberKnownAtMs: pivot.knownAtMs,
        revision: 1,
        invalidated: false,
        consecutiveInvalidCloses: 0,
        lastProcessed4hIndex: firstFourHourIndexAtOrAfter(candles, pivot.knownAtMs) - 1
      };
      zones.push(zone);
      snapshots.push(snapshot(zone, config));
      continue;
    }

    if (selected.members.some(member => member.pivotId === pivot.pivotId)) {
      throw new Error("SR01 pivot was assigned to a zone more than once.");
    }
    selected.members = [...selected.members, pivot];
    selected.lastMemberKnownAtMs = pivot.knownAtMs;
    selected.revision += 1;
    selected.consecutiveInvalidCloses = 0;
    selected.lastProcessed4hIndex = firstFourHourIndexAtOrAfter(candles, pivot.knownAtMs) - 1;
    snapshots.push(snapshot(selected, config));
  }

  snapshots.sort((a, b) => a.knownAtMs - b.knownAtMs || a.zoneId.localeCompare(b.zoneId) || a.revision - b.revision);
  return Object.freeze({
    detectorVersion: SR01_ZONE_DETECTOR_VERSION,
    seriesKey,
    config,
    configHash,
    candleCount: candles.length,
    firstCandleOpenTimeMs: candles[0]?.openTimeMs as number,
    lastCandleOpenTimeMs: candles[candles.length - 1]?.openTimeMs as number,
    pivots: Object.freeze([...pivots]),
    snapshots: Object.freeze(snapshots)
  });
}
