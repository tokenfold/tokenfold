import {
  type Clock,
  raceAbort,
  randomId,
  requireInteger,
  requireNumber,
  requireOneOf,
  requireString,
  TokenfoldError,
} from '@tokenfold/util';
import type {
  MemoryInput,
  MemoryPolicy,
  MemoryQuery,
  MemoryRecord,
  MemoryReference,
  MemoryStore,
  VersionedMemoryFeedback,
} from './types.ts';

function terms(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}
function key(scope: string, id: string): string {
  return JSON.stringify([scope, requireString(id, 'id', { maxLength: 256 })]);
}
export interface MemoryRecordOptions {
  readonly clock?: Clock;
  readonly policy?: MemoryPolicy;
  readonly maxItems?: number;
  readonly maxChars?: number;
  readonly maxResults?: number;
  readonly ttlMs?: number;
}
export class MemoryRecordStore implements MemoryStore, VersionedMemoryFeedback {
  readonly #items = new Map<string, { scope: string; record: MemoryRecord }>();
  readonly #clock: Pick<Clock, 'now'>;
  readonly #policy: MemoryPolicy | undefined;
  readonly #maxItems: number;
  readonly #maxChars: number;
  readonly #maxResults: number;
  readonly #ttl: number;
  #closed = false;
  constructor(options: MemoryRecordOptions = {}) {
    this.#clock = options.clock ?? Date;
    this.#policy = options.policy;
    if (
      typeof this.#clock.now !== 'function' ||
      (this.#policy !== undefined && typeof this.#policy?.allow !== 'function')
    )
      throw new TypeError('Invalid clock or policy.');
    this.#maxItems = requireInteger(options.maxItems ?? 1024, 'maxItems', { min: 1 });
    this.#maxChars = requireInteger(options.maxChars ?? 8192, 'maxChars', { min: 1 });
    this.#maxResults = requireInteger(options.maxResults ?? 32, 'maxResults', { min: 1 });
    this.#ttl = requireInteger(options.ttlMs ?? 2592000000, 'ttlMs', { min: 1 });
  }
  async #access(
    scope: string,
    op: Parameters<MemoryPolicy['allow']>[1],
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    requireString(scope, 'scope', { maxLength: 256 });
    if (this.#policy) {
      let allowed = false;
      try {
        allowed = (await raceAbort(this.#policy.allow(scope, op, signal), signal)) === true;
      } catch {
        signal.throwIfAborted();
      }
      if (!allowed) throw new TokenfoldError('denied', 'Memory access denied.');
    }
  }
  #purge(signal: AbortSignal): number {
    signal.throwIfAborted();
    if (this.#closed) throw new TokenfoldError('closed', 'Memory store closed.');
    const now = requireInteger(this.#clock.now(), 'now');
    for (const [k, v] of this.#items) if (v.record.expiresAt <= now) this.#items.delete(k);
    return now;
  }
  async put(scope: string, value: MemoryInput, signal: AbortSignal, ttlMs?: number): Promise<void> {
    const { id, kind, text } = value;
    const k = key(scope, id);
    requireOneOf(kind, 'kind', ['knowledge', 'entity', 'workflow']);
    requireString(text, 'text', { maxLength: this.#maxChars });
    const ttl = requireInteger(ttlMs ?? this.#ttl, 'ttlMs', { min: 1, max: this.#ttl });
    await this.#access(scope, 'write', signal);
    const now = this.#purge(signal);
    if (!this.#items.has(k) && this.#items.size >= this.#maxItems)
      throw new TokenfoldError('store_full', 'Memory capacity reached.');
    this.#items.set(k, {
      scope,
      record: { id, kind, text, version: randomId(), expiresAt: now + ttl, feedback: 0 },
    });
  }
  async get(scope: string, id: string, signal: AbortSignal): Promise<MemoryRecord | undefined> {
    await this.#access(scope, 'read', signal);
    this.#purge(signal);
    const item = this.#items.get(key(scope, id));
    return item && { ...item.record };
  }
  async forget(scope: string, id: string, signal: AbortSignal): Promise<boolean> {
    await this.#access(scope, 'forget', signal);
    this.#purge(signal);
    return this.#items.delete(key(scope, id));
  }
  async rate(scope: string, id: string, useful: boolean, signal: AbortSignal): Promise<boolean> {
    return this.#rate(scope, id, useful, signal);
  }

  async rateIfCurrent(
    scope: string,
    reference: MemoryReference,
    useful: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { id, version } = reference;
    return this.#rate(
      scope,
      id,
      useful,
      signal,
      requireString(version, 'version', { maxLength: 256 }),
    );
  }

  async #rate(
    scope: string,
    id: string,
    useful: boolean,
    signal: AbortSignal,
    version?: string,
  ): Promise<boolean> {
    if (typeof useful !== 'boolean') throw new TypeError('Expected a boolean rating.');
    await this.#access(scope, 'rate', signal);
    this.#purge(signal);
    const item = this.#items.get(key(scope, id));
    if (!item || (version !== undefined && version !== item.record.version)) return false;
    item.record = {
      ...item.record,
      feedback: Math.min(100, Math.max(-100, item.record.feedback + (useful ? 1 : -1))),
    };
    return true;
  }
  async search(scope: string, query: MemoryQuery, signal: AbortSignal): Promise<MemoryRecord[]> {
    const q = terms(requireString(query.text, 'text', { maxLength: this.#maxChars }));
    const limit = requireInteger(query.limit ?? Math.min(5, this.#maxResults), 'limit', {
      min: 1,
      max: this.#maxResults,
    });
    const threshold = requireNumber(query.minScore ?? 0, 'minScore', { min: 0, max: 1 });
    const kind = query.kind;
    await this.#access(scope, 'read', signal);
    this.#purge(signal);
    const matches: { record: MemoryRecord; score: number }[] = [];
    for (const item of this.#items.values()) {
      const { record } = item;
      if (item.scope !== scope || (kind !== undefined && record.kind !== kind)) continue;
      const words = terms(record.text);
      let hits = 0;
      for (const word of q) if (words.has(word)) hits++;
      if (hits && hits / q.size >= threshold) matches.push({ record, score: hits / q.size });
    }
    return matches
      .sort((a, b) => b.score - a.score || b.record.feedback - a.record.feedback)
      .slice(0, limit)
      .map(({ record }) => ({ ...record }));
  }
  close(): void {
    this.#items.clear();
    this.#closed = true;
  }
  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
