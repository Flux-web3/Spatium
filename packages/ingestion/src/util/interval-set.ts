/**
 * Union of half-open integer intervals [start, end) in milliseconds.
 * Used to represent event-time spans with proven source coverage.
 */
export class IntervalSet {
  private intervals: Array<[number, number]> = [];

  public add(start: number, end: number): void {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      throw new RangeError("Interval bounds must be safe integers.");
    }
    if (end <= start) return;
    const merged: Array<[number, number]> = [];
    let newStart = start;
    let newEnd = end;
    let inserted = false;
    for (const [s, e] of this.intervals) {
      if (e < newStart) {
        merged.push([s, e]);
      } else if (s > newEnd) {
        if (!inserted) {
          merged.push([newStart, newEnd]);
          inserted = true;
        }
        merged.push([s, e]);
      } else {
        newStart = Math.min(newStart, s);
        newEnd = Math.max(newEnd, e);
      }
    }
    if (!inserted) merged.push([newStart, newEnd]);
    this.intervals = merged;
  }

  /** True when every millisecond of [start, end) is covered. */
  public covers(start: number, end: number): boolean {
    if (end <= start) return true;
    return this.intervals.some(([s, e]) => s <= start && e >= end);
  }

  /** Exact number of covered milliseconds within [start, end). */
  public coveredDuration(start: number, end: number): number {
    let total = 0;
    for (const [s, e] of this.intervals) {
      const overlapStart = Math.max(s, start);
      const overlapEnd = Math.min(e, end);
      if (overlapEnd > overlapStart) total += overlapEnd - overlapStart;
    }
    return total;
  }

  /** Largest covered end reachable contiguously from `from`, or null. */
  public contiguousEndFrom(from: number): number | null {
    const hit = this.intervals.find(([s, e]) => s <= from && e > from);
    return hit === undefined ? null : hit[1];
  }

  /** Remove [start, end) from the set (used to withdraw unsafe coverage). */
  public remove(start: number, end: number): void {
    if (end <= start) return;
    const next: Array<[number, number]> = [];
    for (const [s, e] of this.intervals) {
      if (e <= start || s >= end) {
        next.push([s, e]);
        continue;
      }
      if (s < start) next.push([s, start]);
      if (e > end) next.push([end, e]);
    }
    this.intervals = next;
  }

  public overlaps(start: number, end: number): boolean {
    return this.intervals.some(([s, e]) => s < end && e > start);
  }

  /** Drop coverage before `before` to keep memory bounded. */
  public pruneBefore(before: number): void {
    this.intervals = this.intervals
      .filter(([, e]) => e > before)
      .map(([s, e]) => [Math.max(s, before), e] as [number, number]);
  }

  public toArray(): ReadonlyArray<readonly [number, number]> {
    return this.intervals.map(([s, e]) => [s, e] as const);
  }
}
