import {
  Agent,
  type AgentOptions,
  awaitCheckpoint,
  type Checkpointer,
  PendingCheckpointError,
  type RunResult,
  type ToolGate,
} from '@tokenfold/agent';
import { type Message, toolCalls, type UserMessage, userMessage } from '@tokenfold/ai';
import {
  type Clock,
  type Json,
  raceAbort,
  requireInteger,
  SystemClock,
  TokenfoldError,
} from '@tokenfold/util';
import type { Compactor } from './compactor.ts';
import { copyMessage } from './copy-message.ts';
import { GateChain } from './gate-chain.ts';
import type { GrantCache } from './grant-cache.ts';
import { interruptedResult } from './interrupted-result.ts';
import type { Approver, Principal, ToolPolicy } from './policy.ts';
import { PolicyGate } from './policy-gate.ts';
import { MemorySessionStore, type SessionStore } from './session-store.ts';
import { SteerQueue } from './steer-queue.ts';
import { SystemPromptBuilder } from './system-prompt.ts';

export interface HarnessOptions {
  /** The agent's configuration. Its `steering`, `context` and `overflow` ports are the harness's. */
  readonly agent: Omit<AgentOptions, 'steering' | 'context' | 'overflow'>;
  readonly store: SessionStore;
  /** Fixed text, or sections built before each prompt. */
  readonly system?: string | SystemPromptBuilder;
  /** Application data for prompt sections. */
  readonly promptData?: Readonly<Record<string, Json>>;
  /** Decides each call. Runs before `agent.gate`, if both are set. */
  readonly policy?: ToolPolicy;
  /** Answers a policy's `ask`. Without one, `ask` is a denial. */
  readonly approver?: Approver;
  /** Who runs act for. Set by the application's authentication, never by the model. */
  readonly principal?: Principal;
  readonly grants?: GrantCache;
  /** Keeps the conversation within the context window. */
  readonly compactor?: Compactor;
  /** Follow-ups and steering messages that may wait at once. Defaults to 8 each. */
  readonly maxPending?: number;
  /** Most historical messages accepted from one store read. Defaults to the memory store capacity or 100,000. */
  readonly maxRestoredMessages?: number;
  readonly steeringMode?: 'one-at-a-time' | 'all';
  /** Names the conversation in each call's `operationId`, such as a thread id. */
  readonly operationScope?: string;
  /**
   * When a previous run was lost with calls unanswered, run the replay-safe ones again instead of
   * recording their outcome as unknown. Use only when resumes are bounded: the harness keeps no
   * count of them. For crash-safe runs with bounded retries and deduplicated prompts, use
   * `DurableAgent` from `@tokenfold/runtime`.
   */
  readonly replayInterrupted?: boolean;
  readonly clock?: Clock;
}

type Input = string | UserMessage;

interface Task {
  readonly onAbort: () => void;
  readonly input: UserMessage | undefined;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (result: RunResult) => void;
  readonly reject: (reason: unknown) => void;
}

/**
 * A conversation around the agent loop. Messages persist in a `SessionStore`; each prompt reads
 * the conversation, adds the new message, and runs the agent with compaction, policy and steering
 * wired in. One prompt runs at a time: `prompt` refuses while busy, `followUp` queues, and `steer`
 * talks to the running prompt between its turns.
 */
export class Harness {
  readonly #o: HarnessOptions;
  readonly #agent: Agent;
  readonly #steers: SteerQueue;
  readonly #clock: Clock;
  readonly #maxPending: number;
  readonly #maxRestoredMessages: number;
  readonly #pending: Task[] = [];
  #active: AbortController | undefined;
  #closed = false;

  constructor(options: HarnessOptions) {
    if (typeof options?.store?.read !== 'function')
      throw new TypeError('store must be a SessionStore.');
    if (options.approver !== undefined && options.policy === undefined) {
      throw new TypeError('An approver needs a policy to ask it.');
    }
    this.#o = { ...options };
    this.#clock = options.clock ?? new SystemClock();
    this.#maxPending = requireInteger(options.maxPending ?? 8, 'maxPending', { min: 1, max: 1000 });
    this.#maxRestoredMessages = requireInteger(
      options.maxRestoredMessages ??
        (this.#o.store instanceof MemorySessionStore ? this.#o.store.maxMessages : 100_000),
      'maxRestoredMessages',
    );
    this.#steers = new SteerQueue({
      maxQueued: this.#maxPending,
      ...(options.steeringMode === undefined ? {} : { mode: options.steeringMode }),
    });
    const gates: ToolGate[] = [];
    if (options.policy !== undefined) {
      gates.push(
        new PolicyGate({
          policy: options.policy,
          ...(options.approver === undefined ? {} : { approver: options.approver }),
          ...(options.principal === undefined ? {} : { principal: options.principal }),
          ...(options.grants === undefined ? {} : { grants: options.grants }),
        }),
      );
    }
    if (options.agent.gate !== undefined) gates.push(options.agent.gate);
    this.#agent = new Agent({
      ...options.agent,
      ...(gates.length === 0
        ? {}
        : { gate: gates.length === 1 ? gates[0]! : new GateChain(gates) }),
      steering: this.#steers,
      ...(options.compactor === undefined
        ? {}
        : { context: options.compactor, overflow: options.compactor }),
    });
  }

  /** Whether a prompt is running. */
  get running(): boolean {
    return this.#active !== undefined;
  }

  /** Follow-ups waiting to run. */
  get pending(): number {
    return this.#pending.length;
  }

  /** Runs a prompt now. Refuses while another prompt is running or queued. */
  prompt(input: Input, signal?: AbortSignal): Promise<RunResult> {
    return this.#enqueue(input, signal, true);
  }

  /** Runs a prompt after the running one (and any queued before it) finishes. */
  followUp(input: Input, signal?: AbortSignal): Promise<RunResult> {
    return this.#enqueue(input, signal);
  }

  /**
   * Runs the agent again on the saved conversation without a new message: for a turn that failed
   * and left the conversation ending with the user's message or tool results.
   */
  resume(signal?: AbortSignal): Promise<RunResult> {
    return this.#enqueue(undefined, signal);
  }

  /** Delivers a message to the running prompt at its next turn. Resolves when delivered. */
  steer(input: Input, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.#closed) return Promise.reject(new TokenfoldError('closed', 'The harness is closed.'));
    return this.#steers.push(typeof input === 'string' ? toUser(input) : input, signal);
  }

  /** Stops the running prompt and cancels queued follow-ups. */
  stop(reason: unknown = new TokenfoldError('stopped', 'Stopped.')): void {
    this.#rejectPending(reason);
    this.#active?.abort(reason);
  }

  /** Stops everything and refuses further prompts. */
  close(reason: unknown = new TokenfoldError('closed', 'The harness is closed.')): void {
    this.#closed = true;
    this.stop(reason);
    this.#steers.close(reason);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  #enqueue(
    input: Input | undefined,
    signal: AbortSignal | undefined,
    exclusive = false,
  ): Promise<RunResult> {
    const refused = (): Promise<never> | undefined => {
      if (this.#closed)
        return Promise.reject(new TokenfoldError('closed', 'The harness is closed.'));
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (exclusive && (this.#active !== undefined || this.#pending.length > 0))
        return Promise.reject(
          new TokenfoldError(
            'busy',
            'A prompt is already running. Use followUp to queue one, or steer to talk to it.',
          ),
        );
      if (this.#active !== undefined && this.#pending.length >= this.#maxPending)
        return Promise.reject(new TokenfoldError('queue_full', 'Too many prompts are waiting.'));
      return undefined;
    };
    const before = refused();
    if (before) return before;
    const { promise, resolve, reject } = Promise.withResolvers<RunResult>();
    const onAbort = (): void => {
      const index = this.#pending.indexOf(task);
      if (index < 0) return;
      this.#pending.splice(index, 1);
      reject(signal?.reason);
    };
    const message =
      input === undefined
        ? undefined
        : typeof input === 'string'
          ? toUser(input)
          : toUser(copyMessage(() => input));
    const after = refused();
    if (after) return after;
    const task: Task = { input: message, signal, resolve, reject, onAbort };
    this.#pending.push(task);
    signal?.addEventListener('abort', onAbort, { once: true });
    this.#drain();
    return promise;
  }

  #rejectPending(reason: unknown): void {
    for (const task of this.#pending.splice(0)) {
      task.signal?.removeEventListener('abort', task.onAbort);
      task.reject(reason);
    }
  }

  #drain(): void {
    if (this.#active !== undefined || this.#closed) return;
    const task = this.#pending.shift();
    if (task === undefined) return;
    task.signal?.removeEventListener('abort', task.onAbort);
    if (task.signal?.aborted) {
      task.reject(task.signal.reason);
      this.#drain();
      return;
    }
    const controller = new AbortController();
    this.#active = controller;
    const signal =
      task.signal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, task.signal]);
    this.#steers.open();
    const release = (): void => {
      this.#active = undefined;
      this.#drain();
    };
    this.#run(task.input, signal).then(
      (result) => {
        this.#steers.close();
        task.resolve(result);
        release();
      },
      (error: unknown) => {
        this.#steers.close();
        this.#rejectPending(error);
        task.reject(error);
        if (error instanceof PendingCheckpointError) void error.settled.then(release, release);
        else release();
      },
    );
  }

  async #run(input: UserMessage | undefined, signal: AbortSignal): Promise<RunResult> {
    const { store } = this.#o;
    const saved = await raceAbort(store.read(signal), signal);
    signal.throwIfAborted();
    if (!Array.isArray(saved))
      throw new TokenfoldError(
        'invalid_session',
        'The session store must return an array of messages.',
      );
    const count = saved.length;
    if (!Number.isSafeInteger(count) || count < 0 || count > this.#maxRestoredMessages)
      throw new TokenfoldError(
        'session_full',
        `The transcript exceeds the restoration limit of ${this.#maxRestoredMessages} messages.`,
      );
    const messages: Message[] = [];
    for (let i = 0; i < count; i++) {
      messages.push(copyMessage(() => saved[i]!));
      signal.throwIfAborted();
    }
    const open = Agent.unresolvedCalls(messages);
    let resume = false;
    const replayInterrupted = this.#o.replayInterrupted === true && input === undefined;
    for (const call of open) {
      const safe = this.#agent.tools.get(call.name)?.traits?.replaySafe === true;
      if (safe && replayInterrupted) {
        resume = true;
        continue;
      }
      const result = interruptedResult(call.id, safe);
      await awaitCheckpoint(store.append(result, signal), signal);
      signal.throwIfAborted();
      messages.push(result);
    }
    if (input !== undefined) {
      await awaitCheckpoint(store.append(input, signal), signal);
      signal.throwIfAborted();
      messages.push(input);
    } else if (!resume) {
      const last = messages.at(-1);
      if (
        last === undefined ||
        (last.role === 'assistant' && toolCalls(last).length === 0 && last.interrupted !== true)
      ) {
        throw new TokenfoldError(
          'nothing_to_resume',
          'The last turn finished with a reply; there is nothing to resume.',
        );
      }
    }
    const system = await this.#system(signal);
    const checkpointer: Checkpointer = {
      save: (message: Message, s: AbortSignal) => store.append(message, s),
    };
    return this.#agent.run({
      ...(system === undefined ? {} : { system }),
      messages,
      checkpointer,
      signal,
      resume,
      ...(this.#o.operationScope === undefined ? {} : { operationScope: this.#o.operationScope }),
    });
  }

  async #system(signal: AbortSignal): Promise<string | undefined> {
    const system = this.#o.system;
    if (system === undefined || typeof system === 'string') return system;
    return system.build(
      {
        now: this.#clock.now(),
        principal: this.#o.principal,
        tools: this.#agent.tools.list(),
        data: this.#o.promptData ?? {},
      },
      signal,
    );
  }
}

function toUser(input: Input): UserMessage {
  if (typeof input === 'string') {
    if (input.trim() === '' || input.length > 1_000_000)
      throw new TypeError('A prompt must be 1 to 1,000,000 characters.');
    return userMessage(input);
  }
  if (input?.role !== 'user' || !Array.isArray(input.content))
    throw new TypeError('A prompt must be text or a user message.');
  return input;
}

export { SystemPromptBuilder };
