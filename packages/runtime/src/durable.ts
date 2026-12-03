import { Agent, type RunResult } from '@tokenfold/agent';
import { type Message, type ToolMessage, toolCalls, type UserMessage } from '@tokenfold/ai';
import {
  type Clock,
  type Json,
  requireInteger,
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
  /** Longest one attempt may run. */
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
  readonly #clock: Clock;
  readonly #events = new Map<string, Json[]>();
  readonly #waiters = new Map<string, ((payload: Json) => void)[]>();
  readonly #maxSteps: number;
  readonly #runs = new Map<string, number>();

  constructor(
    options: { completed?: Readonly<Record<string, Json>>; clock?: Clock; maxSteps?: number } = {},
  ) {
    this.#completed = new Map(Object.entries(structuredClone(options.completed ?? {})));
    this.#clock = options.clock ?? new SystemClock();
    this.#maxSteps = requireInteger(options.maxSteps ?? 10_000, 'maxSteps', { min: 1 });
  }

  /** Recorded results by step name. */
  snapshot(): Record<string, Json> {
    return structuredClone(Object.fromEntries(this.#completed));
  }

  /** How many times a step's function actually ran in this instance (for tests). */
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
    if (this.#completed.size >= this.#maxSteps)
      throw new TokenfoldError(
        'too_many_steps',
        `A run may record at most ${this.#maxSteps} steps.`,
      );
    const limit = options.retries?.limit ?? 0;
    for (let attempt = 1; ; attempt++) {
      this.#runs.set(name, (this.#runs.get(name) ?? 0) + 1);
      try {
        const work = fn({ attempt });
        const value =
          options.timeoutMs === undefined
            ? await work
            : await withTimeout(work, options.timeoutMs, name);
        const recorded = structuredClone(value ?? null) as Json;
        this.#completed.set(name, recorded);
        return structuredClone(recorded) as T;
      } catch (error) {
        if (attempt > limit) throw error;
        const retry = options.retries!;
        const base =
          retry.backoff === 'exponential'
            ? retry.delayMs * 2 ** (attempt - 1)
            : retry.backoff === 'linear'
              ? retry.delayMs * attempt
              : retry.delayMs;
        const delay =
          error instanceof TransientStepError && error.retryAfterMs !== undefined
            ? Math.max(base, error.retryAfterMs)
            : base;
        await this.#clock.sleep(delay);
      }
    }
  }

  async sleepUntil(name: string, at: number): Promise<void> {
    await this.do(name, async () => {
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
      const queued = this.#events.get(options.type);
      if (queued !== undefined && queued.length > 0) return Promise.resolve(queued.shift() as T);
      const { promise, resolve } = Promise.withResolvers<Json>();
      const list = this.#waiters.get(options.type) ?? [];
      list.push(resolve);
      this.#waiters.set(options.type, list);
      return withTimeout(promise, options.timeoutMs, name) as Promise<T>;
    });
  }

  /** Delivers an event to the first waiting step of its type, or queues it for the next one. */
  send(type: string, payload: Json): void {
    const waiter = this.#waiters.get(type)?.shift();
    if (waiter !== undefined) waiter(structuredClone(payload));
    else this.#events.set(type, [...(this.#events.get(type) ?? []), structuredClone(payload)]);
  }
}

function withTimeout<T>(work: Promise<T>, ms: number, name: string): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(
    () => reject(new TokenfoldError('step_timeout', `Step ${name} took longer than ${ms} ms.`)),
    ms,
  );
  work.then(
    (value) => {
      clearTimeout(timer);
      resolve(value);
    },
    (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    },
  );
  return promise;
}

/** Where a durable agent's conversation lives. A harness `SessionStore` satisfies it. */
export interface DurableTranscript {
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
 * - The new message is appended once, in a step of its own.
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
    if (typeof options.transcript?.read !== 'function')
      throw new TypeError('transcript must be a DurableTranscript.');
    this.#agent = options.agent;
    this.#step = options.step;
    this.#transcript = options.transcript;
    this.#options = options.stepOptions ?? {};
  }

  async run(input: DurableRunInput): Promise<DurableRunSummary> {
    requireString(input.name, 'name', { maxLength: 200 });
    const { signal } = input;
    if (input.message !== undefined) {
      const message = input.message;
      await this.#step.do(`${input.name}:message`, async () => {
        await this.#transcript.append(message, signal);
        return null;
      });
    }
    const summary = await this.#step.do(
      `${input.name}:run`,
      async () => {
        const messages = [...(await this.#transcript.read(signal))];
        const open = Agent.unresolvedCalls(messages);
        const replaySafe = open.every(
          (call) => this.#agent.tools.get(call.name)?.traits?.replaySafe === true,
        );
        if (open.length > 0 && !replaySafe) {
          for (const call of open) {
            const result = unknownOutcome(call.id);
            await this.#transcript.append(result, signal);
            messages.push(result);
          }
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
          resume: open.length > 0 && replaySafe,
          ...(input.operationScope === undefined ? {} : { operationScope: input.operationScope }),
        });
        return {
          end: result.end,
          added: result.added.length,
          usage: { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens },
        } as unknown as Json;
      },
      this.#options,
    );
    return summary as unknown as DurableRunSummary;
  }
}

function unknownOutcome(callId: string): ToolMessage {
  const text =
    "Interrupted: the run stopped before this call's result was recorded. Its outcome is unknown; check its effects before repeating it.";
  return { role: 'tool', callId, isError: true, content: [{ type: 'text', text }] };
}
