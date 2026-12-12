import { type Clock, requireInteger, SystemClock } from '@tokenfold/util';
import type { Principal } from './policy.ts';

function grantKey(tool: string, principal?: Principal): string | undefined {
  const identity = [principal?.subject, principal?.tenant, principal?.onBehalfOf];
  for (const value of identity) {
    if (value !== undefined && (typeof value !== 'string' || value.length > 256)) return undefined;
  }
  return JSON.stringify([tool, ...identity]);
}

/** Time-limited approvals by tool and principal. */
export class GrantCache {
  readonly maxGrants: number;
  readonly #clock: Clock;
  readonly #grants = new Map<string, number>();

  constructor(options: { clock?: Clock; maxGrants?: number } = {}) {
    this.#clock = options.clock ?? new SystemClock();
    this.maxGrants = requireInteger(options.maxGrants ?? 256, 'maxGrants', { min: 1 });
  }

  grant(tool: string, ttlMs: number, principal?: Principal): void {
    requireInteger(ttlMs, 'ttlMs', { min: 1 });
    const key = grantKey(tool, principal);
    if (key === undefined) return;
    const until = this.#clock.now() + ttlMs;
    if (!Number.isFinite(until)) throw new RangeError('grant expiry must be finite');
    this.#grants.delete(key);
    if (this.#grants.size >= this.maxGrants) this.#grants.delete(this.#grants.keys().next().value!);
    this.#grants.set(key, until);
  }

  has(tool: string, principal?: Principal): boolean {
    const key = grantKey(tool, principal);
    if (key === undefined) return false;
    const until = this.#grants.get(key);
    if (until === undefined) return false;
    const now = this.#clock.now();
    if (!Number.isFinite(now)) return false;
    if (until > now) return true;
    this.#grants.delete(key);
    return false;
  }

  clear(): void {
    this.#grants.clear();
  }
}
