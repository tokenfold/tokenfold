export interface BoundedQueueOptions<T> {
  /** Most items held at once. */
  maxItems: number;
  /** Most total size held at once, measured by `sizeOf`. Defaults to no size limit. */
  maxSize?: number;
  /** Size of one item, in whatever unit `maxSize` uses. Required when `maxSize` is set. */
  sizeOf?: (item: T) => number;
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
  #items: { item: T; size: number }[] = [];
  #size = 0;
  #dropped = 0;

  constructor(options: BoundedQueueOptions<T>) {
    const { maxItems, maxSize = Number.POSITIVE_INFINITY, sizeOf } = options;
    if (!Number.isInteger(maxItems) || maxItems < 1) {
      throw new RangeError('maxItems must be an integer of at least 1.');
    }
    if (!(maxSize > 0)) throw new RangeError('maxSize must be a positive number.');
    if (Number.isFinite(maxSize) && !sizeOf)
      throw new TypeError('sizeOf is required with maxSize.');
    this.maxItems = maxItems;
    this.maxSize = maxSize;
    this.#sizeOf = sizeOf ?? (() => 0);
  }

  /** Adds an item, dropping the oldest items if needed to stay within the limits. */
  push(item: T): void {
    const size = this.#sizeOf(item);
    if (!Number.isFinite(size) || size < 0)
      throw new RangeError('sizeOf must return a non-negative number.');
    if (size > this.maxSize) {
      this.#dropped++;
      return;
    }
    this.#items.push({ item, size });
    this.#size += size;
    while (this.#items.length > this.maxItems || this.#size > this.maxSize) {
      const oldest = this.#items.shift()!;
      this.#size -= oldest.size;
      this.#dropped++;
    }
  }

  /** Removes and returns every item, oldest first. */
  drain(): T[] {
    const items = this.#items.map((entry) => entry.item);
    this.#items = [];
    this.#size = 0;
    return items;
  }

  /** Items held now. */
  get length(): number {
    return this.#items.length;
  }

  /** Total size held now. */
  get size(): number {
    return this.#size;
  }

  /** Items dropped since the queue was created. */
  get dropped(): number {
    return this.#dropped;
  }
}
