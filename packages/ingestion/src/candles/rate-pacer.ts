import type { RatePacer } from "./collector.js";

export interface WeightBudget {
  /** Milliseconds to wait before using the origin again (0 when within budget). */
  delayMs(origin: string, nowMs: number): number;
}

export interface SharedRatePacerOptions {
  /** Binance used-weight governor (or any per-origin budget). */
  readonly budget?: WeightBudget;
  /** Minimum spacing between requests to the same origin, applied to every provider. */
  readonly minIntervalMs: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * One pacer per process, shared by every collector, so concurrent backfills
 * cannot multiply the request rate. Requests to one origin are serialised and
 * spaced by at least `minIntervalMs`, and wait while the weight budget is
 * exhausted. It never rotates origins, hosts or IPs.
 */
export class SharedRatePacer implements RatePacer {
  private readonly options: SharedRatePacerOptions;
  private readonly next = new Map<string, number>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  public constructor(options: SharedRatePacerOptions) {
    if (!Number.isSafeInteger(options.minIntervalMs) || options.minIntervalMs < 0) throw new RangeError("minIntervalMs must be a non-negative integer");
    this.options = options;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  public beforeRequest(origin: string): Promise<void> {
    const previous = this.chains.get(origin) ?? Promise.resolve();
    const turn = previous.then(async () => {
      const now = this.now();
      const spacing = Math.max(0, (this.next.get(origin) ?? 0) - now);
      const budget = this.options.budget?.delayMs(origin, now) ?? 0;
      const wait = Math.max(spacing, budget);
      if (wait > 0) await this.sleep(wait);
      this.next.set(origin, this.now() + this.options.minIntervalMs);
    });
    this.chains.set(origin, turn.catch(() => undefined));
    return turn;
  }
}
