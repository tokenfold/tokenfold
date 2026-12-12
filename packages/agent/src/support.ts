import type { Message, Usage } from '@tokenfold/ai';
import type { Clock } from '@tokenfold/util';
import { PendingCheckpointError } from './pending-checkpoint-error.ts';
import type { AgentEvent, AgentObserver, Checkpointer, LimitKind, RunLimits } from './types.ts';

/** Delivers events to every observer in order. An observer that throws or rejects is ignored. */
export class EventDispatcher {
  readonly #observers: readonly AgentObserver[];
  readonly #signal: AbortSignal;

  constructor(observers: readonly AgentObserver[], signal: AbortSignal) {
    this.#observers = observers;
    this.#signal = signal;
  }

  /** Awaits each observer, so a slow one applies backpressure; a stop never waits on one. */
  async emit(event: AgentEvent): Promise<void> {
    for (const observer of this.#observers) {
      try {
        const pending = observer.onEvent(structuredClone(event));
        if (pending !== undefined) await raceSignal(Promise.resolve(pending), this.#signal);
      } catch {
        // Observers watch; they cannot change the run.
      }
    }
  }

  /** Delivers without waiting, for progress that must not hold up a tool. */
  emitSoon(event: AgentEvent): void {
    void this.emit(event);
  }
}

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

/**
 * The conversation as the run builds it. Every message is saved through the checkpointer before it
 * is added, so storage never lags what the run has acted on.
 */
export class Transcript {
  readonly messages: Message[];
  readonly added: Message[] = [];
  readonly #checkpointer: Checkpointer;
  readonly #events: EventDispatcher;
  readonly #signal: AbortSignal;

  constructor(
    messages: readonly Message[],
    checkpointer: Checkpointer,
    events: EventDispatcher,
    signal: AbortSignal,
  ) {
    this.messages = structuredClone([...messages]);
    this.#checkpointer = checkpointer;
    this.#events = events;
    this.#signal = signal;
  }

  /** Saves, then records and announces. `signal` defaults to the run's; close-out after a stop passes its own. */
  async save(message: Message, signal: AbortSignal = this.#signal): Promise<void> {
    signal.throwIfAborted();
    const write = this.#checkpointer.save(message, signal);
    await awaitCheckpoint(write, signal);
    this.messages.push(message);
    this.added.push(message);
    await this.#events.emit({ type: 'message', message });
  }
}

/** Waits for an in-flight write. On cancellation, a still-pending write raises PendingCheckpointError. */
export function awaitCheckpoint(write: Promise<void>, signal: AbortSignal): Promise<void> {
  return settleAfterStop(write, signal, 0, () => new PendingCheckpointError(write, signal.reason));
}

const LIMIT_TEXT: Readonly<Record<LimitKind, string>> = {
  turns: 'turn limit',
  toolCalls: 'tool-call budget',
  inputTokens: 'input-token budget',
  outputTokens: 'output-token budget',
  deadline: 'time budget',
};

export function limitText(limit: LimitKind): string {
  return `Not run: the run's ${LIMIT_TEXT[limit]} is spent. Answer with what you have.`;
}

/** What a tool or parser threw, as text for the model. */
export function failureText(error: unknown, fallback: string): string {
  const text = error instanceof Error ? error.message : error;
  return typeof text === 'string' && text.trim() !== '' ? text : fallback;
}

/** Resolves with `work`, or rejects with the signal's reason if it aborts first. */
export function raceSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return settleAfterStop(work, signal, 0);
}

/**
 * `work`, unless `signal` aborts and it still has not settled `graceMs` later: then the abort's
 * reason. Whatever `work` does after that is ignored.
 */
export function settleAfterStop<T>(
  work: Promise<T>,
  signal: AbortSignal,
  graceMs: number,
  stopReason: () => unknown = () => signal.reason,
): Promise<T> {
  const stopped = Promise.withResolvers<never>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onStop = (): void => {
    timer = setTimeout(() => stopped.reject(stopReason()), graceMs);
  };
  if (signal.aborted) onStop();
  else signal.addEventListener('abort', onStop, { once: true });
  return Promise.race([work, stopped.promise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener('abort', onStop);
  });
}
