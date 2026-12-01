/**
 * FIFO with a hard capacity. offer() refuses instead of growing, so the
 * caller must apply backpressure (pause ingestion) rather than buffer without
 * limit.
 */
export class BoundedQueue<T> {
  private readonly items: T[] = [];
  public readonly capacity: number;

  public constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) throw new RangeError("capacity must be positive.");
    this.capacity = capacity;
  }

  public get size(): number {
    return this.items.length;
  }

  public get isFull(): boolean {
    return this.items.length >= this.capacity;
  }

  public offer(item: T): boolean {
    if (this.isFull) return false;
    this.items.push(item);
    return true;
  }

  public peek(): T | undefined {
    return this.items[0];
  }

  public shift(): T | undefined {
    return this.items.shift();
  }
}
