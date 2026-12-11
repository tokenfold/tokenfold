import { Agent, awaitCheckpoint, PendingCheckpointError, type RunResult } from '@tokenfold/agent';
import type { Message, ToolMessage, UserMessage } from '@tokenfold/ai';
import {
  type Clock,
  canonicalJson,
  isJsonObject,
  type Json,
  raceAbort,
  requireInteger,
  requireOneOf,
  requireString,
  SystemClock,
  TokenfoldError,
} from '@tokenfold/util';
import { TransientStepError } from './errors.ts';
import { integerOptions, requireMethods } from './options.ts';

export interface StepOptions {
  /** Attempts after the first, and the wait between them. */
  readonly retries?: {
    readonly limit: number;
    readonly delayMs: number;
    readonly backoff?: 'constant' | 'linear' | 'exponential';
  };
  /** Longest callers wait for one attempt. */
  readonly timeoutMs?: number;
}

/**
 * Durable execution. Each step runs to completion once: its result is recorded under its name, and
 * when the surrounding work is replayed after a crash, a completed step returns its recorded result
 * instead of running again. Names must be deterministic (never derived from the time).
 *
 * A durable-execution engine with `do`, `sleepUntil` and `waitForEvent` satisfies this;
 * `MemoryStep` is the in-memory version. Every implementation should pass `durableStepConformance`
 * from `@tokenfold/runtime/testing`.
 */
export interface DurableStep {
  do<T extends Json>(
    name: string,
    fn: (ctx: { attempt: number }) => Promise<T>,
    options?: StepOptions,
  ): Promise<T>;
  sleepUntil(name: string, at: number): Promise<void>;
  waitForEvent<T extends Json>(
    name: string,
    options: { type: string; timeoutMs: number },
  ): Promise<T>;
}

/**
 * Steps in memory. `snapshot()` returns the recorded results, and a new `MemoryStep` built from it
 * replays them, which is how tests simulate a crash and restart.
 */
export class MemoryStep implements DurableStep {
  readonly #completed = new Map<string, Json>();
  readonly #pending = new Map<string, Promise<Json>>();
  readonly #clock: Clock;
  readonly #events = new Map<string, Json[]>();
  readonly #waiters = new Map<string, ((payload: Json) => void)[]>();
  readonly #maxSteps: number;
  readonly #maxQueuedEvents: number;
  #queuedEvents = 0;
  readonly #runs = new Map<string, number>();

  constructor(
    options: {
      completed?: Readonly<Record<string, Json>>;
      clock?: Clock;
      maxSteps?: number;
      maxQueuedEvents?: number;
    } = {},
  ) {
    this.#clock = options.clock ?? new SystemClock();
    const limit = integerOptions(options);
    this.#maxSteps = limit('maxSteps', 10_000);
    this.#maxQueuedEvents = limit('maxQueuedEvents', 10_000);
    const { completed = {} } = options;
    if (
      !isJsonObject(completed) ||
      Object.getPrototypeOf(Object.getPrototypeOf(completed) ?? Object.prototype) !== null
    )
      throw new TypeError('completed must be a plain object.');
    const names = Object.keys(completed);
    if (names.length > this.#maxSteps) throw new RangeError('completed exceeds maxSteps.');
    for (const name of names) {
      requireString(name, 'name', { maxLength: 256 });
      this.#completed.set(name, copyRecord(completed[name]!));
    }
  }

  /** Recorded results by step name. */
  snapshot(): Record<string, Json> {
    return structuredClone(Object.fromEntries(this.#completed));
  }

  /** Attempt count for a retained name. At most maxSteps names are kept for diagnostics. */
  runs(name: string): number {
    return this.#runs.get(name) ?? 0;
  }

  async do<T extends Json>(
    name: string,
    fn: (ctx: { attempt: number }) => Promise<T>,
    options: StepOptions = {},
  ): Promise<T> {
    requireString(name, 'name', { maxLength: 256 });
    const recorded = this.#completed.get(name);
    if (recorded !== undefined) return structuredClone(recorded) as T;
    const active = this.#pending.get(name);
    if (active !== undefined) return structuredClone(await active) as T;
    if (this.#completed.size + this.#pending.size >= this.#maxSteps)
      throw new TokenfoldError('too_many_steps', `A run holds at most ${this.#maxSteps} steps.`);
    const { promise, resolve, reject } = Promise.withResolvers<Json>();
    this.#pending.set(name, promise);
    this.#run(name, fn, options, reject).then(
      (recorded) => {
        this.#completed.set(name, recorded);
        this.#pending.delete(name);
        resolve(recorded);
      },
      (error: unknown) => {
        this.#pending.delete(name);
        reject(error);
      },
    );
    return structuredClone(await promise) as T;
  }

  async #run<T extends Json>(
    name: string,
    fn: (ctx: { attempt: number }) => Promise<T>,
    options: StepOptions,
    onTimeout: (error: unknown) => void,
  ): Promise<Json> {
    const { retries, timeoutMs } = checkedStepOptions(options);
    const { limit = 0, delayMs = 0, backoff } = retries ?? {};
    let base = delayMs;
    for (let attempt = 1; ; attempt++) {
      const runs = this.#runs.get(name) ?? 0;
      if (runs === 0 && this.#runs.size >= this.#maxSteps)
        this.#runs.delete(this.#runs.keys().next().value!);
      this.#runs.set(name, runs + 1);
      let timedOut = false;
      const cancelTimeout =
        timeoutMs === undefined
          ? undefined
          : startTimeout(this.#clock, timeoutMs, (error) => {
              timedOut = true;
              onTimeout(error);
            });
      let value: Json;
      try {
        value = await fn({ attempt });
      } catch (error) {
        cancelTimeout?.();
        if (timedOut || attempt > limit) throw error;
        const hint = error instanceof TransientStepError ? error.retryAfterMs : undefined;
        const delay = Math.max(base, hint ?? 0);
        if (backoff === 'exponential') base = Math.min(base * 2, Number.MAX_VALUE);
        if (backoff === 'linear') base = delayMs * (attempt + 1);
        await this.#clock.sleep(delay);
        continue;
      }
      cancelTimeout?.();
      return copyRecord(value ?? null);
    }
  }

  async sleepUntil(name: string, at: number): Promise<void> {
    await this.do(name, async () => {
      if (!Number.isFinite(at)) throw new RangeError('Expected a finite timestamp.');
      const wait = at - this.#clock.now();
      if (wait > 0) await this.#clock.sleep(wait);
      return null;
    });
  }

  async waitForEvent<T extends Json>(
    name: string,
    options: { type: string; timeoutMs: number },
  ): Promise<T> {
    return this.do(name, () => {
      const type = requireString(options.type, 'type', { maxLength: 256 });
      const timeoutMs = checkTimeout(options.timeoutMs);
      const queued = this.#events.get(type);
      if (queued?.length) {
        const value = queued.shift() as T;
        this.#queuedEvents--;
        if (queued.length === 0) this.#events.delete(type);
        return Promise.resolve(value);
      }
      const { promise, resolve, reject } = Promise.withResolvers<Json>();
      const list = this.#waiters.get(type) ?? [];
      list.push(resolve);
      this.#waiters.set(type, list);
      const fail = (error: unknown): void => {
        const index = list.indexOf(resolve);
        if (index >= 0) list.splice(index, 1);
        if (list.length === 0 && this.#waiters.get(type) === list) this.#waiters.delete(type);
        reject(error);
      };
      try {
        const cancelTimeout = startTimeout(this.#clock, timeoutMs, fail);
        return promise.finally(cancelTimeout) as Promise<T>;
      } catch (error) {
        fail(error);
        return promise as Promise<T>;
      }
    });
  }

  /** Delivers an event to the first waiting step of its type, or queues it for the next one. */
  send(type: string, payload: Json): void {
    requireString(type, 'type', { maxLength: 256 });
    const value = copyRecord(payload);
    const waiters = this.#waiters.get(type);
    if (waiters?.length) {
      waiters.shift()!(value);
      if (waiters.length === 0) this.#waiters.delete(type);
      return;
    }
    if (this.#queuedEvents >= this.#maxQueuedEvents)
      throw new TokenfoldError(
        'event_queue_full',
        `A run holds at most ${this.#maxQueuedEvents} queued events.`,
      );
    const queue = this.#events.get(type) ?? [];
    queue.push(value);
    this.#events.set(type, queue);
    this.#queuedEvents++;
  }
}

function copyRecord(value: Json): Json {
  let copy: Json;
  try {
    copy = structuredClone(value);
  } catch {
    throw new TokenfoldError('invalid_json', 'Expected a JSON value.');
  }
  canonicalJson(copy);
  return copy;
}

function checkedStepOptions(options: StepOptions = {}): StepOptions {
  const { retries, timeoutMs } = options;
  if (!isJsonObject(options)) throw new TypeError('Expected stepOptions object.');
  const checked: { retries?: NonNullable<StepOptions['retries']>; timeoutMs?: number } = {};
  if (timeoutMs !== undefined) checked.timeoutMs = checkTimeout(timeoutMs);
  if (retries !== undefined) {
    const { backoff } = retries;
    const integer = integerOptions(retries);
    checked.retries = {
      limit: integer('limit', undefined, 0),
      delayMs: integer('delayMs', undefined, 0),
      ...(backoff === undefined
        ? {}
        : {
            backoff: requireOneOf(backoff, 'backoff', ['constant', 'linear', 'exponential']),
          }),
    };
  }
  return checked;
}

function checkTimeout(ms: number): number {
  return requireInteger(ms, 'timeoutMs', { max: 2_147_483_647 });
}

function startTimeout(clock: Clock, ms: number, reject: (error: unknown) => void): () => void {
  const controller = new AbortController();
  const fail = (error: unknown): void => {
    if (!controller.signal.aborted) reject(error);
  };
  void clock
    .sleep(ms, controller.signal)
    .then(() => fail(new TokenfoldError('step_timeout', `Step took longer than ${ms} ms.`)), fail);
  return () => controller.abort();
}

/** Ownership of one transcript across durable attempts. Persistent stores share this across workers. */
export interface PromptLock {
  /** Atomically reserve the name and run exclusively. Retain the name after work settles. */
  run<T>(name: string, work: () => Promise<T>, signal: AbortSignal): Promise<T>;
  /** Atomically clear a matching reservation after the step records success. Other names are untouched. */
  complete(name: string, signal: AbortSignal): Promise<void>;
}

/** Where a durable agent's conversation lives. The harness `MemorySessionStore` satisfies it. */
export interface DurableTranscript {
  readonly promptLock: PromptLock;
  /** Check the ID first. For a new user message, commit unknown-outcome results for outstanding
   * calls, the message, and its ID together. A repeated ID changes nothing. */
  appendOnce(operationId: string, message: Message, signal?: AbortSignal): Promise<void>;
  read(signal?: AbortSignal): Promise<readonly Message[]>;
  append(message: Message, signal?: AbortSignal): Promise<void>;
}

export interface DurableRunInput {
  /** The step name for this prompt. Must be unique in the conversation and deterministic, such as a prompt id. */
  readonly name: string;
  /** The new message, or none to continue the saved conversation. */
  readonly message?: UserMessage;
  readonly system?: string;
  readonly signal: AbortSignal;
  readonly operationScope?: string;
}

/** What a completed prompt step records. */
export interface DurableRunSummary {
  readonly end: RunResult['end'];
  readonly added: number;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
}

/**
 * Runs an agent prompt as a durable step. What it guarantees:
 *
 * - A completed prompt never runs again on replay; its recorded summary is returned.
 * - The new message is appended once, under its stable operation ID.
 * - Every message is saved to the transcript as it is produced, so a replay after a crash
 *   continues from what was saved instead of starting over.
 * - Tool calls a crash left unanswered are run again if their tool is replay-safe, and otherwise
 *   recorded as having an unknown outcome, so a call with side effects never runs twice silently.
 *
 * What it does not guarantee: a model turn that was in flight when the crash happened is asked
 * again, so its tokens are spent twice.
 */
export class DurableAgent {
  readonly #agent: Agent;
  readonly #step: DurableStep;
  readonly #transcript: DurableTranscript;
  readonly #options: StepOptions;

  constructor(options: {
    agent: Agent;
    step: DurableStep;
    transcript: DurableTranscript;
    stepOptions?: StepOptions;
  }) {
    const { agent, step, transcript } = options;
    if (!(agent instanceof Agent)) throw new TypeError('agent must be an Agent.');
    this.#agent = agent;
    this.#step = requireMethods(step, 'do');
    this.#transcript = requireMethods(transcript, 'read', 'append', 'appendOnce');
    requireMethods(transcript.promptLock, 'run', 'complete');
    this.#options = checkedStepOptions(options.stepOptions);
  }

  async run(input: DurableRunInput): Promise<DurableRunSummary> {
    const { name, signal, message } = input;
    requireString(name, 'name', { maxLength: 200 });
    signal.throwIfAborted();
    const runOptions: { signal: AbortSignal; system?: string; operationScope?: string } = {
      signal,
    };
    for (const key of ['system', 'operationScope'] as const) {
      const value = input[key];
      if (value !== undefined) runOptions[key] = value;
    }
    const submitted = structuredClone(message);
    const pending = Promise.withResolvers<never>();
    let previous: Promise<void> | undefined;
    const lock = this.#transcript.promptLock;
    const summary = this.#step
      .do(
        `${name}:run`,
        async () => {
          // A retry can start while the previous attempt still owns a checkpoint write.
          if (previous) await previous.catch(() => {});
          const failed = Promise.withResolvers<never>();
          let value: Json = null;
          const attempt: Promise<void> = lock.run(
            name,
            async () => {
              try {
                value = await this.#attempt(name, submitted, runOptions);
              } catch (error) {
                if (!(error instanceof PendingCheckpointError)) throw error;
                // Report the failure to the step and caller now. The lock stays held until
                // the write settles, so a retry can safely reload the transcript.
                const stopped = new PendingCheckpointError(attempt, error.cause);
                failed.reject(stopped);
                pending.reject(stopped);
                await error.settled;
              }
            },
            signal,
          );
          previous = attempt;
          return Promise.race([attempt.then(() => value), failed.promise]);
        },
        structuredClone(this.#options),
      )
      .then(async (result) => {
        await lock.complete(name, signal);
        return result as unknown as DurableRunSummary;
      });
    const outcome = Promise.race([summary, pending.promise]);
    try {
      return await raceAbort(outcome, signal);
    } catch (error) {
      // The owner must report any outstanding write. A joining caller can leave independently.
      if (previous) return outcome;
      throw error;
    }
  }

  async #attempt(
    name: string,
    message: UserMessage | undefined,
    runOptions: Pick<DurableRunInput, 'signal' | 'system' | 'operationScope'>,
  ): Promise<Json> {
    const { signal } = runOptions;
    if (message !== undefined)
      await awaitCheckpoint(
        this.#transcript.appendOnce(`${name}:message`, message, signal),
        signal,
      );
    signal.throwIfAborted();
    const messages = [...(await raceAbort(this.#transcript.read(signal), signal))];
    signal.throwIfAborted();
    const open = Agent.unresolvedCalls(messages);
    for (const call of open) {
      if (this.#agent.tools.get(call.name)?.traits?.replaySafe === true) continue;
      const result = unknownOutcome(call.id);
      signal.throwIfAborted();
      await awaitCheckpoint(this.#transcript.append(result, signal), signal);
      messages.push(result);
    }
    const last = messages.at(-1);
    const complete = last?.role === 'assistant' && open.length === 0 && last.interrupted !== true;
    if (complete)
      return {
        end: { type: 'end', reason: 'complete' },
        added: 0,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    const result = await this.#agent.run({
      ...runOptions,
      messages,
      checkpointer: { save: (message, s) => this.#transcript.append(message, s) },
      resume: open.length > 0,
    });
    return {
      end: result.end,
      added: result.added.length,
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
      },
    } as unknown as Json;
  }
}

function unknownOutcome(callId: string): ToolMessage {
  const text = 'The outcome is unknown. Check effects before retrying.';
  return { role: 'tool', callId, isError: true, content: [{ type: 'text', text }] };
}
