import {
  Agent,
  type AgentOptions,
  awaitCheckpoint,
  type Checkpointer,
  type ContextPreparer,
  inspectTurn,
  PendingCheckpointError,
  type RunResult,
  type TaskBudget,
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
import { checkPromptSize, type PromptLimits, promptLimits } from './prompt-limits.ts';
import { DEFAULT_MAX_RESTORED_MESSAGES, restoreTranscript } from './restore-transcript.ts';
import { MemorySessionStore, type SessionStore } from './session-store.ts';
import { SteerQueue } from './steer-queue.ts';
import type { SystemPromptBuilder } from './system-prompt.ts';

const DEFAULT_STOP_GRACE_MS = 5_000;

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
  /** How long an approver may take to answer before the call is denied with `approval_timeout`. Defaults to 600,000 ms. */
  readonly approvalTimeoutMs?: number;
  /** Who runs act for. Set by the application's authentication, never by the model. */
  readonly principal?: Principal;
  readonly grants?: GrantCache;
  /** Keeps the conversation within the context window. */
  readonly compactor?: Compactor;
  /** Follow-ups and steering messages that may wait at once. Defaults to 8 each. */
  readonly maxPending?: number;
  /** Most historical messages accepted from one store read. Defaults to the memory store capacity or 100,000. */
  readonly maxRestoredMessages?: number;
  /** Most characters of text in one prompt, follow-up or steering message. Defaults to 1,000,000. */
  readonly maxPromptChars?: number;
  /** Most decoded bytes of images in one prompt, follow-up or steering message. Defaults to 20 MiB. */
  readonly maxPromptImageBytes?: number;
  readonly steeringMode?: 'one-at-a-time' | 'all';
  /** Names the conversation in each call's `operationId`, such as a thread id. */
  readonly operationScope?: string;
  readonly taskBudget?: TaskBudget;
  readonly context?: ContextPreparer;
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
  readonly #limits: PromptLimits;
  readonly #stopGraceMs: number;
  readonly #pending: Task[] = [];
  #active: AbortController | undefined;
  /** Settles once the latest run, and any checkpoint write it left pending, has finished. */
  #settled: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(options: HarnessOptions) {
    for (const method of ['read', 'append', 'readCompaction', 'writeCompaction'] as const)
      if (typeof options?.store?.[method] !== 'function')
        throw new TypeError('store must be a SessionStore.');
    if (options.approver !== undefined && typeof options.approver?.approve !== 'function')
      throw new TypeError('approver must be an Approver.');
    if (
      options.grants !== undefined &&
      (typeof options.grants?.has !== 'function' || typeof options.grants.grant !== 'function')
    )
      throw new TypeError('grants must be a GrantCache.');
    if (options.approver !== undefined && options.policy === undefined) {
      throw new TypeError('An approver needs a policy to ask it.');
    }
    if (
      options.clock !== undefined &&
      (typeof options.clock?.now !== 'function' || typeof options.clock.sleep !== 'function')
    )
      throw new TypeError('clock must be a Clock.');
    this.#o = { ...options };
    this.#clock = options.clock ?? new SystemClock();
    this.#maxPending = requireInteger(options.maxPending ?? 8, 'maxPending', { min: 1, max: 1000 });
    this.#maxRestoredMessages = requireInteger(
      options.maxRestoredMessages ??
        (this.#o.store instanceof MemorySessionStore
          ? this.#o.store.maxMessages
          : DEFAULT_MAX_RESTORED_MESSAGES),
      'maxRestoredMessages',
      { min: 1 },
    );
    this.#limits = promptLimits(options);
    this.#stopGraceMs = requireInteger(
      options.agent?.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
      'stopGraceMs',
    );
    this.#steers = new SteerQueue({
      maxQueued: this.#maxPending,
      maxPromptChars: this.#limits.maxChars,
      maxPromptImageBytes: this.#limits.maxImageBytes,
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
          ...(options.approvalTimeoutMs === undefined
            ? {}
            : { approvalTimeoutMs: options.approvalTimeoutMs }),
          ...(options.clock === undefined ? {} : { clock: options.clock }),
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
      ...contextPorts(options),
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
    let message: UserMessage;
    try {
      message = this.#toUser(typeof input === 'string' ? input : copyMessage(() => input));
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#steers.push(message, signal);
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

  /**
   * Closes the harness, then waits for the running prompt, and any transcript write it left
   * pending, to settle: at most the agent's `stopGraceMs` (5,000 ms by default).
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
    const settled = this.#settled;
    const timer = new AbortController();
    try {
      await Promise.race([
        settled,
        this.#clock.sleep(this.#stopGraceMs, timer.signal).catch(() => {}),
      ]);
    } finally {
      timer.abort();
    }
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
    let message: UserMessage | undefined;
    try {
      message =
        input === undefined
          ? undefined
          : this.#toUser(typeof input === 'string' ? input : copyMessage(() => input));
    } catch (error) {
      return Promise.reject(error);
    }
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
    const done = Promise.withResolvers<void>();
    this.#settled = done.promise;
    const signal =
      task.signal === undefined
        ? controller.signal
        : AbortSignal.any([controller.signal, task.signal]);
    this.#steers.open();
    const release = (): void => {
      done.resolve();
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
    const messages = restoreTranscript(saved, this.#maxRestoredMessages, signal);
    const { open, incomplete } = inspectTurn(messages);
    const refused =
      incomplete !== undefined &&
      input === undefined &&
      (open.length > 0 || messages.at(-1)?.role === 'tool');
    let resume = refused;
    const replayInterrupted = this.#o.replayInterrupted === true && input === undefined;
    for (const call of refused ? [] : open) {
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
      ...(this.#o.taskBudget ? { taskBudget: this.#o.taskBudget } : {}),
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

  /** Throws for an empty, oversized or malformed prompt. */
  #toUser(input: Input): UserMessage {
    if (typeof input === 'string') {
      if (input.trim() === '') throw new TypeError('A prompt must not be empty.');
      return checkPromptSize(userMessage(input), this.#limits);
    }
    if (input?.role !== 'user' || !Array.isArray(input.content))
      throw new TypeError('A prompt must be text or a user message.');
    return checkPromptSize(input, this.#limits);
  }
}

/** Apply the same context policy to the initial request and its single overflow retry. */
function contextPorts({
  context,
  compactor,
}: HarnessOptions): Pick<AgentOptions, 'context' | 'overflow'> {
  if (!compactor) return context ? { context } : {};
  if (!context) return { context: compactor, overflow: compactor };
  const latest = (messages: readonly Message[]) =>
    messages.findLast((m) => m.role === 'user') ?? null;
  return {
    context: {
      async prepare(messages, signal, meter) {
        const visible = await compactor.prepare(messages, signal, meter);
        signal.throwIfAborted();
        return context.prepare(visible, signal, meter, latest(messages));
      },
    },
    overflow: {
      async recover(messages, signal, meter) {
        const visible = await compactor.recover(messages, signal, meter);
        signal.throwIfAborted();
        if (visible === undefined) return undefined;
        return context.prepare(visible, signal, meter, latest(messages));
      },
    },
  };
}
