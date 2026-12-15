import { TokenfoldError } from './error.ts';

export interface BoundedQueueOptions<T> {
  /** Most items held at once. */
  maxItems: number;
  /** Most total size held at once, measured by `sizeOf`. Defaults to no size limit. */
  maxSize?: number;
  /** Size of one item, in whatever unit `maxSize` uses. Required when `maxSize` is set. */
  sizeOf?: (item: T) => number;
}

interface Entry<T> {
  readonly item: T;
  readonly size: number;
  total: number;
}

/**
 * A first-in, first-out buffer that never grows past its limits. When a push would exceed them,
 * the oldest items are dropped to make room, and `dropped` counts every item lost. An item that
 * is larger than `maxSize` on its own is dropped instead of stored.
 */
export class BoundedQueue<T> {
  readonly maxItems: number;
  readonly maxSize: number;
  readonly #sizeOf: (item: T) => number;
  readonly #back: Entry<T>[] = [];
  readonly #front: Entry<T>[] = [];
  #dropped = 0;
  #closed = false;

  constructor(options: BoundedQueueOptions<T>) {
    const { maxItems, maxSize = Number.POSITIVE_INFINITY, sizeOf } = options;
    if (!Number.isSafeInteger(maxItems) || maxItems < 1) {
      throw new RangeError('maxItems must be an integer of at least 1.');
    }
    if (typeof maxSize !== 'number' || !(maxSize > 0))
      throw new RangeError('maxSize must be a positive number.');
    if (sizeOf !== undefined && typeof sizeOf !== 'function')
      throw new TypeError('sizeOf must be a function.');
    if (Number.isFinite(maxSize) && !sizeOf)
      throw new TypeError('sizeOf is required with maxSize.');
    this.maxItems = maxItems;
    this.maxSize = maxSize;
    this.#sizeOf = sizeOf ?? (() => 0);
  }

  /** Adds an item, dropping the oldest items if needed to stay within the limits. */
  push(item: T): void {
    this.#checkOpen();
    let size: number;
    try {
      size = this.#sizeOf(item);
    } catch (cause) {
      throw new TokenfoldError('size_failed', 'The queue could not measure the item.', { cause });
    }
    this.#checkOpen();
    if (!Number.isFinite(size) || size < 0)
      throw new RangeError('sizeOf must return a non-negative number.');
    if (size > this.maxSize) {
      this.#dropped++;
      return;
    }
    while (
      this.length >= this.maxItems ||
      this.size > this.maxSize - size ||
      size > this.maxSize - this.size
    ) {
      this.#dropOldest();
    }
    this.#back.push({ item, size, total: (this.#back.at(-1)?.total ?? 0) + size });
  }

  #dropOldest(): void {
    // Each stack keeps prefix totals. Popping reveals the retained size without subtracting
    // nearly equal numbers or subtracting from an overflowing total.
    if (this.#front.length === 0) {
      let total = 0;
      while (this.#back.length > 0) {
        const entry = this.#back.pop()!;
        total += entry.size;
        entry.total = total;
        this.#front.push(entry);
      }
    }
    this.#front.pop();
    this.#dropped++;
  }

  #checkOpen(): void {
    if (this.#closed) throw new TokenfoldError('closed', 'The queue is closed.');
  }

  close(): void {
    this.#closed = true;
    this.#dropped += this.length;
    this.#front.length = 0;
    this.#back.length = 0;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  /** Returns a new array of the retained items in FIFO order. */
  toArray(): T[] {
    const items: T[] = [];
    for (let i = this.#front.length - 1; i >= 0; i--) items.push(this.#front[i]!.item);
    for (const entry of this.#back) items.push(entry.item);
    return items;
  }

  /** Removes and returns every item, oldest first. */
  drain(): T[] {
    const items = this.toArray();
    this.#front.length = 0;
    this.#back.length = 0;
    return items;
  }

  /** Items held now. */
  get length(): number {
    return this.#front.length + this.#back.length;
  }

  /** Total size held now. */
  get size(): number {
    return (this.#front.at(-1)?.total ?? 0) + (this.#back.at(-1)?.total ?? 0);
  }

  /** Items dropped since the queue was created. */
  get dropped(): number {
    return this.#dropped;
  }
}
