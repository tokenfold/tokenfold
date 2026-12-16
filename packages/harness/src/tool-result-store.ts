import type { ToolResult } from '@tokenfold/agent';
import {
  type Clock,
  canonicalJson,
  type Json,
  randomId,
  requireInteger,
  requireString,
  SystemClock,
  TokenfoldError,
} from '@tokenfold/util';

/** Bind scope to an authenticated session. Never accept a model-provided scope. */
export interface ToolResultStore {
  put(scope: string, result: ToolResult, signal: AbortSignal): Promise<string>;
  get(scope: string, reference: string, signal: AbortSignal): Promise<ToolResult | undefined>;
}
export interface ResultAccess {
  readonly store: ToolResultStore;
  readonly scope: string;
}
export function resultAccess(options: ResultAccess): ResultAccess {
  if (typeof options.store?.put !== 'function' || typeof options.store.get !== 'function')
    throw new TypeError('Invalid result store.');
  return { store: options.store, scope: requireString(options.scope, 'scope', { maxLength: 512 }) };
}
export class MemoryToolResultStore implements ToolResultStore {
  readonly #entries = new Map<
    string,
    { scope: string; json: string; expires: number; bytes: number }
  >();
  readonly #clock: Clock;
  readonly #maxItems: number;
  readonly #maxBytes: number;
  readonly #ttl: number;
  #bytes = 0;
  #closed = false;
  constructor(
    options: { clock?: Clock; maxItems?: number; maxBytes?: number; ttlMs?: number } = {},
  ) {
    this.#clock = options.clock ?? new SystemClock();
    if (typeof this.#clock.now !== 'function') throw new TypeError('Invalid clock.');
    this.#maxItems = requireInteger(options.maxItems ?? 256, 'maxItems', { min: 1 });
    this.#maxBytes = requireInteger(options.maxBytes ?? 16777216, 'maxBytes', { min: 1 });
    this.#ttl = requireInteger(options.ttlMs ?? 3600000, 'ttlMs', { min: 1 });
  }
  #purge(signal: AbortSignal): number {
    signal.throwIfAborted();
    if (this.#closed) throw new TokenfoldError('closed', 'Result store closed.');
    const now = requireInteger(this.#clock.now(), 'now');
    for (const [key, entry] of this.#entries)
      if (entry.expires <= now) {
        this.#entries.delete(key);
        this.#bytes -= entry.bytes;
      }
    return now;
  }
  async put(scope: string, result: ToolResult, signal: AbortSignal): Promise<string> {
    const now = this.#purge(signal);
    requireString(scope, 'scope', { maxLength: 512 });
    const json = canonicalJson(result as unknown as Json, { maxBytes: this.#maxBytes });
    // Repeated reads must remain comparable after offloading. Never refresh the original TTL.
    for (const [key, entry] of this.#entries) {
      if (entry.scope === scope && entry.json === json) return key;
    }
    const bytes = new TextEncoder().encode(json).length;
    if (this.#entries.size >= this.#maxItems || this.#bytes + bytes > this.#maxBytes)
      throw new TokenfoldError('store_full', 'Result store full.');
    const key = randomId();
    this.#entries.set(key, {
      scope,
      json,
      expires: now + this.#ttl,
      bytes,
    });
    this.#bytes += bytes;
    return key;
  }
  async get(
    scope: string,
    reference: string,
    signal: AbortSignal,
  ): Promise<ToolResult | undefined> {
    this.#purge(signal);
    const entry = this.#entries.get(reference);
    return entry && entry.scope === scope ? (JSON.parse(entry.json) as ToolResult) : undefined;
  }
  close(): void {
    this.#closed = true;
    this.#entries.clear();
    this.#bytes = 0;
  }
  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
