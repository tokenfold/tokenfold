import { type Clock, requireInteger, SystemClock, TokenfoldError } from '@tokenfold/util';
import type { Principal } from './policy.ts';

function grantKey(tool: string, principal?: Principal): string | undefined {
  const identity = [principal?.subject, principal?.tenant, principal?.onBehalfOf];
  for (const value of identity) {
    if (value !== undefined && (typeof value !== 'string' || value.length > 256)) return undefined;
  }
  return JSON.stringify([tool, ...identity]);
}

export interface GrantCacheOptions {
  readonly clock?: Clock;
  /** Most grants held; the oldest is dropped first. Defaults to 256. */
  readonly maxGrants?: number;
  /** Longest a grant lasts. Longer requests are shortened to this. Defaults to 3,600,000 ms (1 hour). */
  readonly maxTtlMs?: number;
}

/** Time-limited approvals by tool and principal. */
export class GrantCache {
  readonly maxGrants: number;
  readonly maxTtlMs: number;
  readonly #clock: Clock;
  readonly #grants = new Map<string, { issued: number; until: number }>();

  #closed = false;

  constructor(options: GrantCacheOptions = {}) {
    if (options.clock !== undefined && typeof options.clock?.now !== 'function')
      throw new TypeError('clock must be a Clock.');
    this.#clock = options.clock ?? new SystemClock();
    this.maxGrants = requireInteger(options.maxGrants ?? 256, 'maxGrants', { min: 1 });
    this.maxTtlMs = requireInteger(options.maxTtlMs ?? 3_600_000, 'maxTtlMs', { min: 1 });
  }

  /** Approves `tool` for `principal` for `ttlMs`, shortened to at most `maxTtlMs`. */
  grant(tool: string, ttlMs: number, principal?: Principal, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    this.#checkOpen();
    requireInteger(ttlMs, 'ttlMs', { min: 1 });
    const key = grantKey(tool, principal);
    signal?.throwIfAborted();
    if (key === undefined) return;
    const issued = this.#clock.now();
    const until = issued + Math.min(ttlMs, this.maxTtlMs);
    signal?.throwIfAborted();
    if (!Number.isFinite(until)) throw new RangeError('grant expiry must be finite');
    this.#checkOpen();
    this.#grants.delete(key);
    if (this.#grants.size >= this.maxGrants) this.#grants.delete(this.#grants.keys().next().value!);
    this.#grants.set(key, { issued, until });
  }

  has(tool: string, principal?: Principal, signal?: AbortSignal): boolean {
    signal?.throwIfAborted();
    const key = grantKey(tool, principal);
    signal?.throwIfAborted();
    if (key === undefined) return false;
    if (!this.#grants.has(key)) return false;
    const now = this.#clock.now();
    signal?.throwIfAborted();
    const grant = this.#grants.get(key);
    if (grant === undefined) return false;
    if (!Number.isFinite(now)) return false;
    if (grant.issued <= now && now < grant.until) return true;
    this.#grants.delete(key);
    return false;
  }

  clear(): void {
    this.#grants.clear();
  }

  #checkOpen(): void {
    if (this.#closed) throw new TokenfoldError('closed', 'The grant cache is closed.');
  }

  close(): void {
    this.#closed = true;
    this.clear();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
