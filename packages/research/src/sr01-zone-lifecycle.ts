import type { Sr01ZoneSnapshot } from "./sr01-zone-detector.js";
import type { ResearchBar } from "./intraday-strategies.js";

/**
 * Build 25: SR01 zone lifecycle on top of the v2 intraday detector (sr01-zone-detector.ts, unchanged).
 *
 * For each causal zone revision (a snapshot is usable only from its knownAtMs, until expiresAtMs), the
 * reaction-timeframe bars are walked in order and classified into touch → reaction | breakout,
 * breakout → retest_held | retest_failed, and expiry. Strength is computed point in time from pivot
 * members and the reactions observed so far, decaying with age. This is an event-study layer: it emits
 * no entries and makes no performance claim.
 */
export const SR01_LIFECYCLE_VERSION = "vie-sr01-lifecycle-v1" as const;

export interface Sr01LifecycleConfig {
  /** A reaction succeeds when price moves this many zone half-widths away from the zone in the zone's direction. */
  readonly reactionHalfWidths: number;
  readonly reactionWindowBars: number;
  /** A breakout is a close beyond the far edge by this many half-widths. */
  readonly breakoutHalfWidths: number;
  readonly retestWindowBars: number;
  /** Strength half-life in days (age decay). */
  readonly strengthHalfLifeDays: number;
}

export const DEFAULT_SR01_LIFECYCLE_CONFIG: Sr01LifecycleConfig = Object.freeze({
  reactionHalfWidths: 2, reactionWindowBars: 8, breakoutHalfWidths: 1, retestWindowBars: 16, strengthHalfLifeDays: 10,
});

export type Sr01LifecycleEventType = "touch" | "reaction" | "reaction_failed" | "breakout" | "retest_held" | "retest_failed" | "expired";

export interface Sr01LifecycleEvent {
  readonly zoneId: string;
  readonly revision: number;
  readonly type: Sr01LifecycleEventType;
  /** Close time of the bar whose close establishes the event (the earliest time it is known). */
  readonly knownAtMs: number;
  readonly price: number;
  readonly strengthAfter: number;
}

interface ZoneState {
  snap: Sr01ZoneSnapshot;
  lower: number; upper: number; half: number; center: number;
  phase: "idle" | "touched" | "broken";
  phaseStartIndex: number;
  reactions: number; failedReactions: number; touches: number;
  done: boolean;
}

export function sr01Strength(memberCount: number, reactions: number, failedReactions: number, ageMs: number, halfLifeDays: number): number {
  if (!(halfLifeDays > 0)) throw new RangeError("halfLifeDays must be positive.");
  const raw = Math.log1p(Math.max(0, memberCount)) + 0.5 * reactions - 0.5 * failedReactions;
  return Math.max(0, raw) * Math.pow(0.5, Math.max(0, ageMs) / (halfLifeDays * 86_400_000));
}

function validate(c: Sr01LifecycleConfig): void {
  for (const [k, v] of Object.entries(c)) if (!(typeof v === "number" && v > 0)) throw new RangeError(k + " must be positive.");
  if (!Number.isInteger(c.reactionWindowBars) || !Number.isInteger(c.retestWindowBars)) throw new RangeError("windows must be whole bars.");
}

/**
 * Classify lifecycle events. `bars` are reaction-timeframe bars (e.g. 15m under a 1h context), strictly
 * chronological; `barMs` is their duration. Only the latest eligible revision known at a bar's close is used.
 */
export function sr01ZoneLifecycle(snapshots: readonly Sr01ZoneSnapshot[], bars: readonly ResearchBar[], barMs: number,
  config: Sr01LifecycleConfig = DEFAULT_SR01_LIFECYCLE_CONFIG): readonly Sr01LifecycleEvent[] {
  validate(config);
  for (let k = 1; k < bars.length; k++) if (!(bars[k]!.openTimeMs > bars[k - 1]!.openTimeMs)) throw new RangeError("bars must be strictly chronological.");
  const byZone = new Map<string, Sr01ZoneSnapshot[]>();
  for (const s of snapshots) { const l = byZone.get(s.zoneId) ?? []; l.push(s); byZone.set(s.zoneId, l); }
  for (const l of byZone.values()) l.sort((a, b) => a.knownAtMs - b.knownAtMs || a.revision - b.revision);
  const states = new Map<string, ZoneState>();
  const events: Sr01LifecycleEvent[] = [];
  const emit = (z: ZoneState, type: Sr01LifecycleEventType, knownAtMs: number, price: number): void => {
    if (type === "reaction") z.reactions++;
    if (type === "reaction_failed") z.failedReactions++;
    const strength = sr01Strength(z.snap.pivotMemberCount, z.reactions, z.failedReactions, knownAtMs - z.snap.createdKnownAtMs, config.strengthHalfLifeDays);
    events.push({ zoneId: z.snap.zoneId, revision: z.snap.revision, type, knownAtMs, price, strengthAfter: strength });
  };
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!, closeMs = b.openTimeMs + barMs;
    // Refresh to the latest revision known by this bar's close (never a later one).
    for (const [zoneId, list] of byZone) {
      let latest: Sr01ZoneSnapshot | undefined;
      for (const s of list) if (s.knownAtMs <= closeMs) latest = s; else break;
      if (latest === undefined) continue;
      const cur = states.get(zoneId);
      if (cur !== undefined && (cur.done || cur.snap.revision === latest.revision)) continue;
      const lower = Number(latest.lower), upper = Number(latest.upper), half = Number(latest.halfWidth), center = Number(latest.center);
      if (cur === undefined) {
        if (!latest.eligible) continue;
        states.set(zoneId, { snap: latest, lower, upper, half, center, phase: "idle", phaseStartIndex: i, reactions: 0, failedReactions: 0, touches: 0, done: false });
      } else { cur.snap = latest; cur.lower = lower; cur.upper = upper; cur.half = half; cur.center = center; if (!latest.eligible) cur.done = true; }
    }
    for (const z of states.values()) {
      if (z.done) continue;
      if (closeMs > z.snap.expiresAtMs) { emit(z, "expired", z.snap.expiresAtMs, b.open); z.done = true; continue; }
      const support = z.snap.type === "support";
      const away = support ? b.close - z.upper : z.lower - b.close;
      const beyond = support ? z.lower - b.close : b.close - z.upper;
      if (z.phase === "idle") {
        if (b.low <= z.upper && b.high >= z.lower) { z.touches++; emit(z, "touch", closeMs, b.close); z.phase = "touched"; z.phaseStartIndex = i; }
        continue;
      }
      if (z.phase === "touched") {
        if (beyond >= config.breakoutHalfWidths * z.half) { emit(z, "reaction_failed", closeMs, b.close); emit(z, "breakout", closeMs, b.close); z.phase = "broken"; z.phaseStartIndex = i; continue; }
        if (away >= config.reactionHalfWidths * z.half) { emit(z, "reaction", closeMs, b.close); z.phase = "idle"; continue; }
        if (i - z.phaseStartIndex >= config.reactionWindowBars) { emit(z, "reaction_failed", closeMs, b.close); z.phase = "idle"; }
        continue;
      }
      // broken: the zone has flipped; a retest is a return to the zone that closes back on the broken side.
      const touchesZone = b.low <= z.upper && b.high >= z.lower;
      if (touchesZone) {
        const holds = support ? b.close < z.lower : b.close > z.upper;
        emit(z, holds ? "retest_held" : "retest_failed", closeMs, b.close);
        z.done = true;
      } else if (i - z.phaseStartIndex >= config.retestWindowBars) {
        z.done = true; // no retest within the window; no event
      }
    }
  }
  return events.sort((a, b) => a.knownAtMs - b.knownAtMs || a.zoneId.localeCompare(b.zoneId));
}
