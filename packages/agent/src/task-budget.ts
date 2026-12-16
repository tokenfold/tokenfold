import type { Usage } from '@tokenfold/ai';
import { raceAbort, requireInteger } from '@tokenfold/util';
import { MemoryTaskBudgetStore } from './memory-task-budget-store.ts';

export interface TaskUsage {
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}
export interface TaskLimits {
  readonly maxRequests?: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
}
/** One store per task. Reserve must check limits and increment requests atomically. */
export interface TaskBudgetStore {
  reserve(limits: TaskLimits, signal: AbortSignal): Promise<boolean>;
  add(usage: Usage, signal: AbortSignal): Promise<void>;
  read(signal: AbortSignal): Promise<TaskUsage>;
}
export interface UsageMeter {
  begin(signal: AbortSignal): Promise<boolean>;
  record(usage: Usage, signal: AbortSignal): Promise<void>;
}
export class TaskBudget implements UsageMeter {
  readonly #limits: TaskLimits;
  readonly #store: TaskBudgetStore;
  constructor(limits: TaskLimits, store: TaskBudgetStore = new MemoryTaskBudgetStore()) {
    this.#limits = Object.freeze({ ...limits });
    for (const k of ['maxRequests', 'maxInputTokens', 'maxOutputTokens'] as const)
      if (limits[k] !== undefined) requireInteger(limits[k], k);
    if (
      typeof store?.reserve !== 'function' ||
      typeof store.add !== 'function' ||
      typeof store.read !== 'function'
    )
      throw new TypeError('Invalid task budget store.');
    this.#store = store;
  }
  async begin(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    return (await raceAbort(this.#store.reserve(this.#limits, signal), signal)) === true;
  }
  async record(usage: Usage, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await raceAbort(this.#store.add({ ...usage }, signal), signal);
  }
  /** A request slot pays for inference. Token limits also stop subsequent tool effects. */
  async tokensSpent(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const { maxInputTokens, maxOutputTokens } = this.#limits;
    if (maxInputTokens === undefined && maxOutputTokens === undefined) return false;
    const usage = await this.read(signal);
    return (
      usage.inputTokens >= (maxInputTokens ?? Infinity) ||
      usage.outputTokens >= (maxOutputTokens ?? Infinity)
    );
  }
  async read(signal: AbortSignal): Promise<TaskUsage> {
    signal.throwIfAborted();
    const u = await raceAbort(this.#store.read(signal), signal);
    return {
      requests: requireInteger(u.requests, 'requests'),
      inputTokens: requireInteger(u.inputTokens, 'inputTokens'),
      outputTokens: requireInteger(u.outputTokens, 'outputTokens'),
    };
  }
}
