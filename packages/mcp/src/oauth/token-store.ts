import { requireInteger } from '@tokenfold/util';
import { OAuthError } from './oauth-error.ts';

/** Where an OAuth client keeps its tokens, client registration and pending authorization. */
export interface TokenStore {
  get(key: string, signal?: AbortSignal): Promise<string | undefined>;
  set(key: string, value: string, signal?: AbortSignal): Promise<void>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
}

/** A `TokenStore` in memory. Tokens are lost when the process ends. */
export class MemoryTokenStore implements TokenStore {
  /** Most entries held at once; a write of a new key beyond it throws `RangeError`. */
  readonly maxEntries: number;
  readonly #values = new Map<string, string>();

  #closed = false;

  constructor(options: { maxEntries?: number } = {}) {
    this.maxEntries = requireInteger(options.maxEntries ?? 1000, 'maxEntries', { min: 1 });
  }

  async get(key: string, signal?: AbortSignal): Promise<string | undefined> {
    this.#checkOpen(signal);
    return this.#values.get(key);
  }

  async set(key: string, value: string, signal?: AbortSignal): Promise<void> {
    this.#checkOpen(signal);
    if (this.#values.size >= this.maxEntries && !this.#values.has(key))
      throw new RangeError('The token store is full.');
    this.#values.set(key, value);
  }

  async delete(key: string, signal?: AbortSignal): Promise<void> {
    this.#checkOpen(signal);
    this.#values.delete(key);
  }

  #checkOpen(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.#closed) throw new OAuthError('closed', 'The token store is closed.');
  }

  close(): void {
    this.#closed = true;
    this.#values.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
