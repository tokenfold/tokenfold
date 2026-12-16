import { type AssistantMessage, type Message, type ToolCallPart, userMessage } from '@tokenfold/ai';
import { requireInteger, requireOneOf, SystemClock, TokenfoldError } from '@tokenfold/util';
import { BudgetTracker } from './budget-tracker.ts';
import { EventDispatcher } from './event-dispatcher.ts';
import { checkedCalls, inspectTurn } from './inspect-turn.ts';
import { PendingCheckpointError } from './pending-checkpoint-error.ts';
import { limitText, raceSignal } from './support.ts';
import { ToolExecutor } from './tool-executor.ts';
import { ToolRegistry } from './tools.ts';
import { Transcript } from './transcript.ts';
import { TurnRunner } from './turn-runner.ts';
import type {
  AgentEvent,
  AgentObserver,
  AgentOptions,
  Checkpointer,
  EndReason,
  LimitKind,
  RunInput,
  RunResult,
} from './types.ts';

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_RESULT_CHARS = 50_000;
const DEFAULT_STOP_GRACE_MS = 5_000;
const DEFAULT_STOP_SAVE_MS = 1_000;
const DEFAULT_OBSERVER_TIMEOUT_MS = 5_000;
const DEFAULT_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_RESULT_PARTS = 100;
const DEFAULT_STRUCTURED_BYTES = 1024 * 1024;
const DEFAULT_PROGRESS_CHARS = 4096;

/**
 * Runs the tool loop: ask the model, run the calls it makes, save every message, repeat until the
 * model answers without calls or a budget is spent. An `Agent` holds configuration and ports but no
 * conversation, so one instance serves many runs. Each `run` is independent.
 */
export class Agent {
  readonly #o: AgentOptions;
  readonly #pending = new WeakMap<Checkpointer, Set<PendingCheckpointError>>();
  readonly #registry: ToolRegistry;

  constructor(options: AgentOptions) {
    if (typeof options?.model?.stream !== 'function') throw new TypeError('model must be a Model.');
    if (typeof options.limits !== 'object' || options.limits === null)
      throw new TypeError('limits is required.');
    requireInteger(options.maxFeedbackChars ?? 4096, 'maxFeedbackChars', { min: 1 });
    if (options.progress !== undefined && typeof options.progress?.stalled !== 'function')
      throw new TypeError('Invalid progress detector.');
    if (options.completion !== undefined && typeof options.completion?.check !== 'function')
      throw new TypeError('Invalid completion check.');
    if (options.selector !== undefined && typeof options.selector?.active !== 'function')
      throw new TypeError('Invalid tool selector.');
    const limits = { ...options.limits };
    requireInteger(limits.maxTurns, 'limits.maxTurns', { min: 1, max: 10_000 });
    for (const key of [
      'maxToolCalls',
      'maxInputTokens',
      'maxOutputTokens',
      'deadlineMs',
    ] as const) {
      if (limits[key] !== undefined) requireInteger(limits[key], `limits.${key}`);
    }
    if (limits.maxConcurrency !== undefined)
      requireInteger(limits.maxConcurrency, 'limits.maxConcurrency', { min: 1, max: 64 });
    if (limits.maxToolResultChars !== undefined) {
      requireInteger(limits.maxToolResultChars, 'limits.maxToolResultChars', { min: 100 });
    }
    for (const key of [
      'maxToolResultImageBytes',
      'maxToolResultParts',
      'maxToolResultStructuredBytes',
      'maxProgressChars',
    ] as const) {
      if (limits[key] !== undefined) requireInteger(limits[key], `limits.${key}`, { min: 1 });
    }
    if (options.finalTurnNotePlacement !== undefined)
      requireOneOf(options.finalTurnNotePlacement, 'finalTurnNotePlacement', ['append', 'system']);
    if (options.toolExecution !== undefined)
      requireOneOf(options.toolExecution, 'toolExecution', ['sequential', 'parallel']);
    if (options.stopGraceMs !== undefined) requireInteger(options.stopGraceMs, 'stopGraceMs');
    if (options.stopSaveMs !== undefined)
      requireInteger(options.stopSaveMs, 'stopSaveMs', { min: 1 });
    if (options.observerTimeoutMs !== undefined)
      requireInteger(options.observerTimeoutMs, 'observerTimeoutMs');
    if (
      options.finalTurnNote !== undefined &&
      (typeof options.finalTurnNote !== 'string' || options.finalTurnNote.trim() === '')
    ) {
      throw new TypeError('finalTurnNote must be non-empty text.');
    }
    const { observers = [], ...config } = options;
    const maxObservers = requireInteger(config.maxObservers ?? 64, 'maxObservers');
    if (!Array.isArray(observers)) throw new TypeError('observers must be an array.');
    const count = observers.length;
    if (count > maxObservers) throw new RangeError('Too many agent observers.');
    const snapshot: AgentObserver[] = [];
    for (let index = 0; index < count; index++) {
      const observer: AgentObserver | undefined = observers[index];
      if (typeof observer?.onEvent !== 'function')
        throw new TypeError('Every observer needs an onEvent method.');
      snapshot.push(observer);
    }
    this.#o = { ...config, limits, observers: snapshot };
    this.#registry = new ToolRegistry(options.tools, options);
  }

  get tools(): ToolRegistry {
    return this.#registry;
  }

  async run(input: RunInput): Promise<RunResult> {
    const callerSignal = input?.signal;
    if (!(callerSignal instanceof AbortSignal)) throw new TypeError('input.signal is required.');
    const { checkpointer, system: systemPrompt } = input;
    if (typeof checkpointer?.save !== 'function')
      throw new TypeError('input.checkpointer is required.');
    if (!Array.isArray(input.messages)) throw new TypeError('input.messages must be an array.');
    callerSignal.throwIfAborted();
    const pending = this.#pending.get(checkpointer)?.values().next().value;
    if (pending) throw pending;
    const o = this.#o;
    const clock = o.clock ?? new SystemClock();
    const deadline =
      o.limits.deadlineMs === undefined
        ? undefined
        : {
            ms: o.limits.deadlineMs,
            timer: new AbortController(),
            stop: new AbortController(),
            reason: new TokenfoldError('deadline', 'The run reached its time budget.'),
          };
    const signal = deadline ? AbortSignal.any([callerSignal, deadline.stop.signal]) : callerSignal;
    const events = new EventDispatcher(
      o.observers ?? [],
      signal,
      o.observerTimeoutMs ?? DEFAULT_OBSERVER_TIMEOUT_MS,
    );
    const stopSaveMs = o.stopSaveMs ?? DEFAULT_STOP_SAVE_MS;
    const budget = new BudgetTracker(o.limits, clock, input.taskBudget);
    const transcript = new Transcript(input.messages, checkpointer, events, signal);
    const executor = new ToolExecutor({
      registry: this.#registry,
      transcript,
      events,
      budget,
      signal,
      gate: o.gate,
      filter: o.resultFilter,
      parallel: o.toolExecution === 'parallel',
      maxConcurrency: o.limits.maxConcurrency ?? DEFAULT_CONCURRENCY,
      maxResultChars: o.limits.maxToolResultChars ?? DEFAULT_RESULT_CHARS,
      maxImageBytes: o.limits.maxToolResultImageBytes ?? DEFAULT_IMAGE_BYTES,
      maxResultParts: o.limits.maxToolResultParts ?? DEFAULT_RESULT_PARTS,
      maxStructuredBytes: o.limits.maxToolResultStructuredBytes ?? DEFAULT_STRUCTURED_BYTES,
      maxProgressChars: o.limits.maxProgressChars ?? DEFAULT_PROGRESS_CHARS,
      stopGraceMs: o.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
      stopSaveMs,
      operationScope: input.operationScope,
    });
    const runner = new TurnRunner({
      model: o.model,
      transcript,
      events,
      budget,
      signal,
      context: o.context,
      overflow: o.overflow,
      request: o.request ?? {},
      stopSaveMs,
    });
    const finish = async (reason: EndReason, limit?: LimitKind): Promise<RunResult> => {
      if (limit !== 'deadline') signal.throwIfAborted();
      if (limit !== undefined) await events.emit({ type: 'limit', limit });
      const end: Extract<AgentEvent, { type: 'end' }> = {
        type: 'end',
        reason,
        ...(limit === undefined ? {} : { limit }),
      };
      const taskUsage =
        input.taskBudget && !signal.aborted ? await input.taskBudget.read(signal) : undefined;
      await events.emit(end);
      return {
        messages: transcript.messages,
        added: transcript.added,
        usage: budget.usage,
        ...(taskUsage ? { taskUsage } : {}),
        end,
      };
    };
    const assess = async (answer: AssistantMessage): Promise<EndReason | undefined> => {
      if (answer.stopReason === 'length' || answer.stopReason === 'refusal')
        return answer.stopReason;
      if (!o.completion) return 'complete';
      const verdict = await raceSignal(
        o.completion.check(structuredClone(transcript.messages), signal),
        signal,
      );
      if (verdict?.action === 'accept') return 'complete';
      if (verdict?.action === 'needs_input') return 'needs_input';
      if (
        verdict?.action !== 'continue' ||
        typeof verdict.feedback !== 'string' ||
        !verdict.feedback.trim() ||
        verdict.feedback.length > (o.maxFeedbackChars ?? 4096)
      )
        throw new TypeError('Invalid completion decision.');
      await transcript.save(userMessage(verdict.feedback));
      return undefined;
    };
    const steer = async (): Promise<boolean> => {
      if (o.steering === undefined) return false;
      const taken = await raceSignal(o.steering.take(signal), signal);
      signal.throwIfAborted();
      if (!Array.isArray(taken)) throw new TypeError('SteeringSource.take must return an array.');
      for (const message of taken) {
        if (message?.role !== 'user')
          throw new TypeError('Steering messages must be user messages.');
        await transcript.save(message);
      }
      if (taken.length > 0) await events.emit({ type: 'steer', count: taken.length });
      return taken.length > 0;
    };

    try {
      if (deadline) {
        void clock.sleep(deadline.ms, deadline.timer.signal).then(
          () => {
            if (!deadline.timer.signal.aborted) deadline.stop.abort(deadline.reason);
          },
          (error: unknown) => {
            if (!deadline.timer.signal.aborted) deadline.stop.abort(error);
          },
        );
      }
      const { open, incomplete } = inspectTurn(transcript.messages);
      if (incomplete && (input.resume || input.recoverAnswer)) {
        await executor.refuseAll(open, 'Not run because the model reply was incomplete.');
        return await finish(incomplete);
      }
      const last = transcript.messages.at(-1);
      if (
        input.recoverAnswer &&
        last?.role === 'assistant' &&
        !last.interrupted &&
        open.length === 0
      ) {
        const reason = await assess(last);
        if (reason) return await finish(reason);
      }
      if (open.length > 0) {
        if (input.resume !== true) {
          throw new TypeError(
            'The conversation ends with unanswered tool calls. Pass resume: true to run them, or answer them first.',
          );
        }
        const unsafe = open.filter(
          (call) => this.#registry.get(call.name)?.traits?.replaySafe !== true,
        );
        if (unsafe.length > 0) {
          throw new TypeError(
            `Cannot resume ${unsafe.map((c) => c.name).join(', ')}: only replay-safe tools run again.`,
          );
        }
        const outcome = await executor.run(open, undefined);
        if (outcome.stopped) return await finish('stopped');
        if (outcome.endRun && !(await steer())) return await finish('ended_by_tool');
      }
      if (
        transcript.messages.at(-1)?.role === 'tool' &&
        o.progress?.stalled(structuredClone(transcript.messages))
      )
        return await finish('stalled');
      let steered = false;
      const { maxTurns } = o.limits;
      for (let turn = 1; turn <= maxTurns; turn++) {
        signal.throwIfAborted();
        const spent = budget.runLimit();
        if (spent !== undefined) return await finish('limit', spent);
        await events.emit({ type: 'turn_start', turn });
        if (!steered) await steer();
        steered = false;
        const final = o.finalTurnNote !== undefined && turn === maxTurns;
        const system =
          final && o.finalTurnNotePlacement !== 'append'
            ? [systemPrompt, o.finalTurnNote].filter(Boolean).join('\n\n')
            : systemPrompt;
        const active =
          o.selector &&
          (await raceSignal(
            Promise.resolve(
              o.selector.active(
                structuredClone(transcript.messages),
                this.#registry.list(),
                signal,
              ),
            ),
            signal,
          ));
        if (o.selector && !isNameSet(active)) {
          throw new TypeError('ToolSelector.active must return a set of tool names.');
        }
        const completion = await runner.run(
          turn,
          system,
          this.#registry.specs(active),
          final && o.finalTurnNotePlacement === 'append' ? o.finalTurnNote : undefined,
        );
        if ('limit' in completion) return await finish('limit', completion.limit);
        if (completion.usage !== undefined) await budget.record(completion.usage, signal);
        const calls = checkedCalls(completion.message);
        await transcript.save(completion.message);
        if (completion.usage !== undefined) {
          await events.emit({ type: 'usage', turn, usage: completion.usage });
        }
        const stop = completion.message.stopReason;
        if (calls.length && (stop === 'refusal' || stop === 'length')) {
          await executor.refuseAll(calls, 'Not run because the model reply was incomplete.');
          await events.emit({ type: 'turn_end', turn });
          return await finish(stop);
        }
        if (calls.length === 0) {
          await events.emit({ type: 'turn_end', turn });
          const reason = await assess(completion.message);
          if (reason) return await finish(reason);
          continue;
        }
        if (final) {
          // No turn remains to read results; each call is recorded as not run.
          await executor.refuseAll(calls, limitText('turns'));
          await events.emit({ type: 'turn_end', turn });
          return await finish('limit', 'turns');
        }
        const outcome = await executor.run(calls, active);
        await events.emit({ type: 'turn_end', turn });
        if (outcome.stopped) return await finish('stopped');
        if (turn < maxTurns && budget.runLimit() === undefined) steered = await steer();
        if (outcome.endRun && !steered) return await finish('ended_by_tool');
        if (!steered && o.progress?.stalled(structuredClone(transcript.messages)))
          return await finish('stalled');
      }
      return await finish('limit', 'turns');
    } catch (error) {
      if (error instanceof PendingCheckpointError) {
        const writes = this.#pending.get(checkpointer) ?? new Set<PendingCheckpointError>();
        this.#pending.set(checkpointer, writes);
        writes.add(error);
        const release = (): void => {
          writes.delete(error);
        };
        void error.settled.then(release, release);
      } else if (callerSignal.aborted) {
        await events.emit({ type: 'end', reason: 'stopped' });
        throw callerSignal.reason;
      } else if (deadline && signal.reason === deadline.reason)
        return await finish('limit', 'deadline');
      await events.emit({
        type: 'end',
        reason: 'error',
        error: 'The agent run failed.',
      });
      throw error;
    } finally {
      deadline?.timer.abort();
    }
  }

  /** The calls of the last assistant message that have no result yet. */
  static unresolvedCalls(messages: readonly Message[]): ToolCallPart[] {
    return inspectTurn(messages).open;
  }
}

function isNameSet(value: unknown): value is ReadonlySet<string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { has?: unknown }).has === 'function'
  );
}
