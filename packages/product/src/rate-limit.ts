/**
 * Fixed-window rate limiter keyed per class and caller (contract `rateLimits`):
 * auth by ip+telegram user, read/write/admin by user, webhook global. Memory
 * is bounded: expired windows are pruned and the key count is capped, beyond
 * which new keys are refused (fail closed) until windows roll over.
 */
export interface RateDecision { readonly allowed: boolean; readonly remaining: number; readonly retryAfterSeconds: number }

export class FixedWindowLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  public constructor(private readonly limits: Readonly<Record<string, { readonly perMinute: number }>>, private readonly maxKeys = 100_000, private readonly windowMs = 60_000) {}

  public check(limitClass: string, key: string, nowMs: number): RateDecision {
    const limit = this.limits[limitClass]?.perMinute;
    if (limit === undefined || limit <= 0) return { allowed: false, remaining: 0, retryAfterSeconds: 60 };
    const k = limitClass + "\u0000" + key;
    let w = this.windows.get(k);
    if (w === undefined || nowMs - w.start >= this.windowMs) {
      if (w === undefined && this.windows.size >= this.maxKeys) {
        this.prune(nowMs);
        if (this.windows.size >= this.maxKeys) return { allowed: false, remaining: 0, retryAfterSeconds: Math.ceil(this.windowMs / 1000) };
      }
      w = { start: nowMs, count: 0 };
      this.windows.set(k, w);
    }
    const retryAfterSeconds = Math.max(1, Math.ceil((w.start + this.windowMs - nowMs) / 1000));
    if (w.count >= limit) return { allowed: false, remaining: 0, retryAfterSeconds };
    w.count++;
    return { allowed: true, remaining: limit - w.count, retryAfterSeconds };
  }

  public prune(nowMs: number): void {
    for (const [k, w] of this.windows) if (nowMs - w.start >= this.windowMs) this.windows.delete(k);
  }

  public get size(): number {
    return this.windows.size;
  }
}
