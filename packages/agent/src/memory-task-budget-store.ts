import type { Usage } from '@tokenfold/ai';
import { requireInteger } from '@tokenfold/util';
import type { TaskBudgetStore, TaskLimits, TaskUsage } from './task-budget.ts';
export class MemoryTaskBudgetStore implements TaskBudgetStore {
  #usage: TaskUsage;
  constructor(snapshot: TaskUsage = { requests: 0, inputTokens: 0, outputTokens: 0 }) {
    this.#usage = {
      requests: requireInteger(snapshot.requests, 'requests'),
      inputTokens: requireInteger(snapshot.inputTokens, 'inputTokens'),
      outputTokens: requireInteger(snapshot.outputTokens, 'outputTokens'),
    };
  }
  async read(signal: AbortSignal): Promise<TaskUsage> {
    signal.throwIfAborted();
    return { ...this.#usage };
  }
  async reserve(limits: TaskLimits, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const u = this.#usage;
    if (
      u.requests >= (limits.maxRequests ?? Number.MAX_SAFE_INTEGER) ||
      u.inputTokens >= (limits.maxInputTokens ?? Infinity) ||
      u.outputTokens >= (limits.maxOutputTokens ?? Infinity)
    )
      return false;
    this.#usage = { ...u, requests: u.requests + 1 };
    return true;
  }
  async add(usage: Usage, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const { requests, inputTokens, outputTokens } = this.#usage;
    this.#usage = {
      requests,
      inputTokens: requireInteger(
        inputTokens + requireInteger(usage.inputTokens, 'inputTokens'),
        'inputTokens',
      ),
      outputTokens: requireInteger(
        outputTokens + requireInteger(usage.outputTokens, 'outputTokens'),
        'outputTokens',
      ),
    };
  }
}
