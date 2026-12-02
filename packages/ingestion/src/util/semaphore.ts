/** Bounded concurrency for outbound public REST requests. */
export class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  public constructor(permits: number) {
    if (!Number.isSafeInteger(permits) || permits <= 0) throw new RangeError("permits must be positive.");
    this.available = permits;
  }

  public async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.available > 0) {
      this.available -= 1;
    } else {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = this.waiters.shift();
      if (next !== undefined) next();
      else this.available += 1;
    }
  }
}
