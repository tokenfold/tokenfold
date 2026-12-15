import type { Usage } from '@tokenfold/ai';
import type { Clock } from '@tokenfold/util';
import type { LimitKind, RunLimits } from './types.ts';

/** Tracks a run's budgets. */
export class BudgetTracker {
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

  constructor(limits: RunLimits, clock: Clock) {
    this.limits = limits;
    this.#clock = clock;
    this.#startedAt = clock.now();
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
