import { requireInteger } from '@tokenfold/util';

/** Where an OAuth client keeps its tokens, client registration and pending authorization. */
export interface TokenStore {
  get(key: string, signal?: AbortSignal): Promise<string | undefined>;
  set(key: string, value: string, signal?: AbortSignal): Promise<void>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
}

/** A `TokenStore` in memory. Tokens are lost when the process ends. */
export class MemoryTokenStore implements TokenStore {
  readonly #values = new Map<string, string>();

  readonly #maxEntries: number;

  constructor(options: { maxEntries?: number } = {}) {
    this.#maxEntries = requireInteger(options.maxEntries ?? 1000, 'maxEntries', { min: 1 });
  }

  async get(key: string, signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted();
    return this.#values.get(key);
  }

  async set(key: string, value: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#values.size >= this.#maxEntries && !this.#values.has(key))
      throw new RangeError('The token store is full.');
    this.#values.set(key, value);
  }

  async delete(key: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#values.delete(key);
  }
}
