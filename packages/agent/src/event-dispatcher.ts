import { settleAfterStop } from './support.ts';
import type { AgentEvent, AgentObserver } from './types.ts';

interface ProgressSlot {
  /** The newest event that arrived while one was being delivered; older ones are dropped. */
  next: AgentEvent | undefined;
  running: Promise<void>;
}

/**
 * Delivers events to every observer in order. An observer that throws or rejects is ignored, and
 * one that takes longer than `timeoutMs` is left behind so the run moves on.
 */
export class EventDispatcher {
  readonly #observers: readonly AgentObserver[];
  readonly #signal: AbortSignal;
  readonly #timeoutMs: number;
  readonly #progress = new Map<string, ProgressSlot>();

  constructor(observers: readonly AgentObserver[], signal: AbortSignal, timeoutMs: number) {
    this.#observers = observers;
    this.#signal = signal;
    this.#timeoutMs = timeoutMs;
  }

  /**
   * Awaits each observer, so a slow one applies backpressure up to `timeoutMs`; a stop never waits
   * on one.
   */
  async emit(event: AgentEvent): Promise<void> {
    for (const observer of this.#observers) {
      try {
        const pending = observer.onEvent(structuredClone(event));
        if (pending !== undefined) await this.#bounded(Promise.resolve(pending));
      } catch {
        // Observers watch; they cannot change the run.
      }
    }
  }

  /**
   * Delivers progress for `key` without waiting. At most one delivery per key is in flight; events
   * that arrive meanwhile are coalesced, so only the newest of them is delivered next.
   */
  progress(key: string, event: AgentEvent): void {
    const slot = this.#progress.get(key);
    if (slot !== undefined) {
      slot.next = event;
      return;
    }
    const entry: ProgressSlot = { next: undefined, running: Promise.resolve() };
    this.#progress.set(key, entry);
    entry.running = (async () => {
      let current: AgentEvent | undefined = event;
      while (current !== undefined) {
        await this.emit(current);
        current = entry.next;
        entry.next = undefined;
      }
      this.#progress.delete(key);
    })();
  }

  /** Resolves once every progress event for `key` has been delivered. */
  async flushProgress(key: string): Promise<void> {
    await this.#progress.get(key)?.running;
  }

  #bounded(work: Promise<unknown>): Promise<unknown> {
    const timer = new AbortController();
    const expired = AbortSignal.any([this.#signal, timer.signal]);
    const handle = setTimeout(() => timer.abort(), this.#timeoutMs);
    return settleAfterStop(work, expired, 0).finally(() => clearTimeout(handle));
  }
}
