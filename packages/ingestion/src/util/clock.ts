export type TimerHandle = unknown;

/** Injectable time source so connection and finalization logic are testable. */
export interface Clock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => {
    const handle = setTimeout(callback, delayMs);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/** Exponential backoff with full jitter: uniform in [0, min(max, base * 2^attempt)]. */
export function fullJitterBackoffMs(
  attempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number
): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.floor(random() * (ceiling + 1));
}
