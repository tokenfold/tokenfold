import { TokenfoldError } from './error.ts';
import { requireString } from './options.ts';
import { Semaphore } from './semaphore.ts';

/** Keeps one transcript reserved for its durable prompt between attempts. */
export class MemoryPromptLock {
  readonly #lock = new Semaphore({ limit: 1, maxWaiting: 0 });
  #pending: string | undefined;

  async run<T>(name: string, work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    requireString(name, 'name', { maxLength: 200 });
    return this.#lock.run(() => {
      if (this.#pending !== undefined && this.#pending !== name)
        throw new TokenfoldError(
          'prompt_pending',
          'Retry the unfinished prompt before starting another.',
        );
      this.#pending = name;
      return work();
    }, signal);
  }

  async complete(name: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.#pending === name) this.#pending = undefined;
  }

  /** Rejects waiting and later runs with `TokenfoldError` (`closed`). Running work finishes. */
  close(): void {
    this.#lock.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
