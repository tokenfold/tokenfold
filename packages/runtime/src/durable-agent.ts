import {
  type Agent,
  awaitCheckpoint,
  inspectTurn,
  PendingCheckpointError,
  type RunResult,
  type TaskBudget,
  type TaskUsage,
} from '@tokenfold/agent';
import type { Message, ToolMessage, UserMessage } from '@tokenfold/ai';
import { type Json, raceAbort, requireString } from '@tokenfold/util';
import { checkedStepOptions, type DurableStep, type StepOptions } from './durable-step.ts';
import { requireMethods } from './options.ts';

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
  readonly taskBudget?: TaskBudget;
}

/** What a completed prompt step records. */
export interface DurableRunSummary {
  readonly taskUsage?: TaskUsage;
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
    this.#agent = requireMethods(agent, 'run');
    requireMethods(agent.tools, 'get');
    this.#step = requireMethods(step, 'do');
    this.#transcript = requireMethods(transcript, 'read', 'append', 'appendOnce');
    requireMethods(transcript.promptLock, 'run', 'complete');
    this.#options = checkedStepOptions(options.stepOptions);
  }

  async run(input: DurableRunInput): Promise<DurableRunSummary> {
    const { name, signal, message } = input;
    requireString(name, 'name', { maxLength: 200 });
    signal.throwIfAborted();
    const runOptions: {
      signal: AbortSignal;
      system?: string;
      operationScope?: string;
      taskBudget?: TaskBudget;
    } = {
      signal,
      ...(input.taskBudget ? { taskBudget: input.taskBudget } : {}),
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
        { ...structuredClone(this.#options), signal },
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
    runOptions: Pick<DurableRunInput, 'signal' | 'system' | 'operationScope' | 'taskBudget'>,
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
    const { open, incomplete } = inspectTurn(messages);
    // Incomplete answers never authorized an action. The loop records those refusals.
    for (const call of incomplete ? [] : open) {
      if (this.#agent.tools.get(call.name)?.traits?.replaySafe === true) continue;
      const result = unknownOutcome(call.id);
      signal.throwIfAborted();
      await awaitCheckpoint(this.#transcript.append(result, signal), signal);
      messages.push(result);
    }
    const result = await this.#agent.run({
      ...runOptions,
      messages,
      checkpointer: { save: (message, s) => this.#transcript.append(message, s) },
      resume: open.length > 0,
      recoverAnswer: true,
    });
    return {
      end: result.end,
      ...(result.taskUsage ? { taskUsage: result.taskUsage } : {}),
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
