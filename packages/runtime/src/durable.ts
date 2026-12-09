import { Agent, type RunResult } from '@tokenfold/agent';
import { type Message, type ToolMessage, toolCalls, type UserMessage } from '@tokenfold/ai';
import {
  type Clock,
  canonicalJson,
  type Json,
  requireInteger,
  requireOneOf,
  requireString,
  SystemClock,
  TokenfoldError,
} from '@tokenfold/util';
import { TransientStepError } from './errors.ts';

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
  readonly #completed: Map<string, Json>;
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
    this.#maxSteps = requireInteger(options.maxSteps ?? 10_000, 'maxSteps', { min: 1 });
    this.#maxQueuedEvents = requireInteger(options.maxQueuedEvents ?? 10_000, 'maxQueuedEvents', {
      min: 1,
    });
    const completed = options.completed ?? {};
    if (Object.keys(completed).length > this.#maxSteps)
      throw new RangeError('completed exceeds maxSteps.');
    this.#completed = new Map(
      Object.entries(completed).map(([name, value]) => [
        requireString(name, 'name', { maxLength: 256 }),
        copyRecord(value),
      ]),
    );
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
    if (this.#completed.has(name)) return structuredClone(this.#completed.get(name)) as T;
    const active = this.#pending.get(name);
    if (active !== undefined) return structuredClone(await active) as T;
    if (this.#completed.size + this.#pending.size >= this.#maxSteps)
      throw new TokenfoldError(
        'too_many_steps',
        `A run may record at most ${this.#maxSteps} steps.`,
      );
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
    const { retries, timeoutMs } = options;
    const limit = requireInteger(retries?.limit ?? 0, 'retries.limit');
    const delayMs = retries === undefined ? 0 : requireInteger(retries.delayMs, 'retries.delayMs');
    const backoff = requireOneOf(retries?.backoff ?? 'constant', 'backoff', [
      'constant',
      'linear',
      'exponential',
    ]);
    if (timeoutMs !== undefined) requireInteger(timeoutMs, 'timeoutMs', { max: 2_147_483_647 });
    for (let attempt = 1; ; attempt++) {
      if (!this.#runs.has(name) && this.#runs.size >= this.#maxSteps)
        this.#runs.delete(this.#runs.keys().next().value!);
      this.#runs.set(name, (this.#runs.get(name) ?? 0) + 1);
      let timedOut = false;
      const cancelTimeout =
        timeoutMs === undefined
          ? undefined
          : startTimeout(this.#clock, timeoutMs, name, (error) => {
              timedOut = true;
              onTimeout(error);
            });
      let delay: number | undefined;
      let value: Json = null;
      try {
        value = await fn({ attempt });
      } catch (error) {
        if (timedOut || attempt > limit) throw error;
        const base =
          backoff === 'exponential'
            ? delayMs * 2 ** (attempt - 1)
            : backoff === 'linear'
              ? delayMs * attempt
              : delayMs;
        delay =
          error instanceof TransientStepError && error.retryAfterMs !== undefined
            ? Math.max(base, error.retryAfterMs)
            : base;
      } finally {
        cancelTimeout?.();
      }
      if (delay === undefined) return copyRecord(value ?? null);
      await this.#clock.sleep(delay);
    }
  }

  async sleepUntil(name: string, at: number): Promise<void> {
    await this.do(name, async () => {
      if (!Number.isFinite(at)) throw new RangeError('at must be a finite timestamp.');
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
      requireInteger(options.timeoutMs, 'timeoutMs', { max: 2_147_483_647 });
      const queued = this.#events.get(type);
      if (queued !== undefined && queued.length > 0) {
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
        const cancelTimeout = startTimeout(this.#clock, options.timeoutMs, name, fail);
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
    const waiters = this.#waiters.get(type);
    if (waiters?.length) {
      const value = copyRecord(payload);
      waiters.shift()!(value);
      if (waiters.length === 0) this.#waiters.delete(type);
      return;
    }
    if (this.#queuedEvents >= this.#maxQueuedEvents)
      throw new TokenfoldError(
        'event_queue_full',
        `At most ${this.#maxQueuedEvents} queued events are allowed.`,
      );
    const queue = this.#events.get(type) ?? [];
    queue.push(copyRecord(payload));
    this.#events.set(type, queue);
    this.#queuedEvents++;
  }
}

function copyRecord(value: Json): Json {
  let copy: Json;
  try {
    copy = structuredClone(value);
  } catch {
    throw new TokenfoldError('invalid_json', 'A durable step requires a JSON value.');
  }
  canonicalJson(copy);
  return copy;
}

function startTimeout(
  clock: Clock,
  ms: number,
  name: string,
  reject: (error: unknown) => void,
): () => void {
  const controller = new AbortController();
  void clock.sleep(ms, controller.signal).then(
    () => {
      if (!controller.signal.aborted)
        reject(new TokenfoldError('step_timeout', `Step ${name} took longer than ${ms} ms.`));
    },
    (error: unknown) => {
      if (!controller.signal.aborted) reject(error);
    },
  );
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
  /** Atomically persist the message and ID. A repeated ID succeeds without appending. */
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
    if (!(options.agent instanceof Agent)) throw new TypeError('agent must be an Agent.');
    if (typeof options.step?.do !== 'function') throw new TypeError('step must be a DurableStep.');
    if (
      typeof options.transcript?.promptLock?.run !== 'function' ||
      typeof options.transcript.promptLock.complete !== 'function' ||
      typeof options.transcript.read !== 'function' ||
      typeof options.transcript.append !== 'function' ||
      typeof options.transcript.appendOnce !== 'function'
    )
      throw new TypeError('transcript must be a DurableTranscript.');
    this.#agent = options.agent;
    this.#step = options.step;
    this.#transcript = options.transcript;
    this.#options = options.stepOptions ?? {};
  }

  async run(input: DurableRunInput): Promise<DurableRunSummary> {
    requireString(input.name, 'name', { maxLength: 200 });
    const { signal } = input;
    signal.throwIfAborted();
    const summary = await this.#step.do(
      `${input.name}:run`,
      () =>
        this.#transcript.promptLock.run(
          input.name,
          async () => {
            if (input.message !== undefined)
              await this.#transcript.appendOnce(`${input.name}:message`, input.message, signal);
            const messages = [...(await this.#transcript.read(signal))];
            const open = Agent.unresolvedCalls(messages);
            for (const call of open) {
              if (this.#agent.tools.get(call.name)?.traits?.replaySafe === true) continue;
              const result = unknownOutcome(call.id);
              await this.#transcript.append(result, signal);
              messages.push(result);
            }
            const last = messages.at(-1);
            if (
              last?.role === 'assistant' &&
              toolCalls(last).length === 0 &&
              last.interrupted !== true
            ) {
              return {
                end: { type: 'end', reason: 'complete' },
                added: 0,
                usage: { inputTokens: 0, outputTokens: 0 },
              } as Json;
            }
            const result = await this.#agent.run({
              ...(input.system === undefined ? {} : { system: input.system }),
              messages,
              checkpointer: { save: (message, s) => this.#transcript.append(message, s) },
              signal,
              resume: open.length > 0,
              ...(input.operationScope === undefined
                ? {}
                : { operationScope: input.operationScope }),
            });
            return {
              end: result.end,
              added: result.added.length,
              usage: {
                inputTokens: result.usage.inputTokens,
                outputTokens: result.usage.outputTokens,
              },
            } as unknown as Json;
          },
          signal,
        ),
      this.#options,
    );
    await this.#transcript.promptLock.complete(input.name, signal);
    return summary as unknown as DurableRunSummary;
  }
}

function unknownOutcome(callId: string): ToolMessage {
  const text =
    "Interrupted: the run stopped before this call's result was recorded. Its outcome is unknown; check its effects before repeating it.";
  return { role: 'tool', callId, isError: true, content: [{ type: 'text', text }] };
}
