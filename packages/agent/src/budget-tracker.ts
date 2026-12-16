import type { Usage } from '@tokenfold/ai';
import type { Clock } from '@tokenfold/util';
import type { TaskBudget, UsageMeter } from './task-budget.ts';
import type { LimitKind, RunLimits } from './types.ts';

/** Tracks a run's budgets. */
export class BudgetTracker implements UsageMeter {
  readonly #task: TaskBudget | undefined;
  #spent = false;
  readonly limits: RunLimits;
  readonly #clock: Clock;
  readonly #startedAt: number;
  #input = 0;
  #output = 0;
  #cachedInput = 0;
  #reasoning = 0;
  #cacheWrite = 0;
  #cacheWriteLong = 0;
  #executions = 0;

  constructor(limits: RunLimits, clock: Clock, task?: TaskBudget) {
    this.#task = task;
    this.limits = limits;
    this.#clock = clock;
    this.#startedAt = clock.now();
  }

  async checkTask(signal: AbortSignal): Promise<void> {
    if (this.#task && (await this.#task.tokensSpent(signal))) this.#spent = true;
  }

  async begin(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (this.runLimit()) return false;
    if (this.#task) {
      // Compaction may recover from a failed summary. Never proceed on a failed budget write.
      this.#spent = true;
      this.#spent = !(await this.#task.begin(signal));
    }
    return !this.#spent;
  }
  async record(usage: Usage, signal: AbortSignal): Promise<void> {
    this.add(usage);
    if (this.#task) {
      this.#spent = true;
      await this.#task.record(usage, signal);
      this.#spent = false;
    }
  }
  add(usage: Usage): void {
    this.#input += usage.inputTokens;
    this.#output += usage.outputTokens;
    this.#cachedInput += usage.cachedInputTokens ?? 0;
    this.#reasoning += usage.reasoningTokens ?? 0;
    this.#cacheWrite += usage.cacheWriteTokens ?? 0;
    this.#cacheWriteLong += usage.cacheWriteLongTokens ?? 0;
  }

  countExecution(): void {
    this.#executions++;
  }

  get usage(): Usage {
    return {
      inputTokens: this.#input,
      outputTokens: this.#output,
      ...(this.#cachedInput > 0 ? { cachedInputTokens: this.#cachedInput } : {}),
      ...(this.#cacheWrite > 0 ? { cacheWriteTokens: this.#cacheWrite } : {}),
      ...(this.#cacheWriteLong > 0 ? { cacheWriteLongTokens: this.#cacheWriteLong } : {}),
      ...(this.#reasoning > 0 ? { reasoningTokens: this.#reasoning } : {}),
    };
  }

  /** A budget that ends the run, if one is spent. */
  runLimit(): LimitKind | undefined {
    if (this.#spent) return 'task';
    const { deadlineMs, maxInputTokens, maxOutputTokens } = this.limits;
    if (deadlineMs !== undefined && this.#clock.now() - this.#startedAt >= deadlineMs)
      return 'deadline';
    if (maxInputTokens !== undefined && this.#input >= maxInputTokens) return 'inputTokens';
    if (maxOutputTokens !== undefined && this.#output >= maxOutputTokens) return 'outputTokens';
    return undefined;
  }

  /** A budget that stops further tool calls, if one is spent. */
  toolLimit(): LimitKind | undefined {
    const { maxToolCalls } = this.limits;
    if (maxToolCalls !== undefined && this.#executions >= maxToolCalls) return 'toolCalls';
    return this.runLimit();
  }
}
