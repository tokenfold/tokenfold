import type { TextPart, ToolCallPart, ToolMessage } from '@tokenfold/ai';
import { clip, isJsonObject, type JsonObject, Semaphore } from '@tokenfold/util';
import { parseGateDecision } from './gate-decision.ts';
import { PendingCheckpointError } from './pending-checkpoint-error.ts';
import {
  type BudgetTracker,
  type EventDispatcher,
  limitText,
  raceSignal,
  settleAfterStop,
  type Transcript,
} from './support.ts';
import { ToolInputError } from './tool-input-error.ts';
import type { ToolRegistry } from './tools.ts';
import type {
  Tool,
  ToolCall,
  ToolContext,
  ToolGate,
  ToolResult,
  ToolResultFilter,
} from './types.ts';

export interface ToolExecutorOptions {
  readonly registry: ToolRegistry;
  readonly transcript: Transcript;
  readonly events: EventDispatcher;
  readonly budget: BudgetTracker;
  readonly signal: AbortSignal;
  readonly gate: ToolGate | undefined;
  readonly filter: ToolResultFilter | undefined;
  readonly parallel: boolean;
  readonly maxConcurrency: number;
  readonly maxResultChars: number;
  readonly stopGraceMs: number;
  readonly operationScope: string | undefined;
}

/** The outcome of one batch. */
export interface BatchOutcome {
  /** A gate or tool stopped the run. */
  readonly stopped: boolean;
  /** Every call succeeded and asked to end the run. */
  readonly endRun: boolean;
}

type Prepared =
  | {
      kind: 'done';
      call: ToolCallPart;
      result: ToolResult;
      blocked: boolean;
      decisionId?: string;
      reasonCode?: string;
    }
  | { kind: 'ready'; call: ToolCallPart; tool: Tool; invocation: ToolCall; decisionId?: string };

interface Executed {
  result: ToolResult;
  endRun: boolean;
  durationMs: number;
}

const MAX_PROGRESS = 4096;
const MAX_LISTED_TOOLS = 50;

/**
 * Runs one batch of tool calls: each is parsed, budget-checked, gated, run, filtered and saved, in
 * call order. In parallel mode every call is gated first (in order), then the allowed ones run
 * concurrently, and results are still saved in call order.
 */
export class ToolExecutor {
  readonly #o: ToolExecutorOptions;
  readonly #begun = new Set<string>();
  readonly #answered = new Set<string>();
  #stopping = false;

  constructor(options: ToolExecutorOptions) {
    this.#o = options;
  }

  async run(
    calls: readonly ToolCallPart[],
    active: ReadonlySet<string> | undefined,
  ): Promise<BatchOutcome> {
    this.#begun.clear();
    this.#answered.clear();
    let allEnd = calls.length > 0;
    const settle = async (prepared: Prepared, executed?: Executed): Promise<void> => {
      if (
        prepared.kind === 'done' ||
        executed === undefined ||
        !executed.endRun ||
        executed.result.isError
      ) {
        allEnd = false;
      }
      await this.#settle(prepared, executed);
    };
    try {
      const parallel =
        this.#o.parallel &&
        calls.length > 1 &&
        !calls.some((c) => this.#o.registry.get(c.name)?.traits?.sequential);
      if (!parallel) {
        for (const call of calls) {
          const prepared = await this.#prepare(call, active);
          await settle(
            prepared,
            prepared.kind === 'ready' ? await this.#execute(prepared) : undefined,
          );
        }
      } else {
        const prepared: Prepared[] = [];
        for (const call of calls) prepared.push(await this.#prepare(call, active));
        const pool = new Semaphore({ limit: this.#o.maxConcurrency });
        const queue = new AbortController();
        const signal = AbortSignal.any([queue.signal, this.#o.signal]);
        const running = prepared.map(
          async (entry): Promise<{ entry: Prepared; execution?: Executed }> => {
            if (entry.kind === 'done') return { entry };
            return pool.run(async () => {
              if (this.#stopping) return { entry: this.#notRun(entry.call) };
              return { entry, execution: await this.#execute(entry) };
            }, signal);
          },
        );
        const drained = Promise.allSettled(running);
        try {
          for (const task of running) {
            const { entry, execution } = await task;
            await settle(entry, execution);
          }
        } catch (error) {
          queue.abort(error);
          await drained;
          throw error;
        }
      }
    } catch (error) {
      if (this.#o.signal.aborted && !(error instanceof PendingCheckpointError))
        await this.closeStopped(calls);
      throw error;
    }
    return { stopped: this.#stopping, endRun: allEnd && !this.#stopping };
  }

  /**
   * After a stop, gives every unanswered call an honest result: one that never began certainly did
   * not run; one that was running may have taken effect. Best effort; a failure here is ignored.
   */
  async closeStopped(calls: readonly ToolCallPart[]): Promise<void> {
    // The run's signal has aborted; recording what happened gets a short window of its own.
    const signal = AbortSignal.timeout(Math.max(this.#o.stopGraceMs, 1000));
    for (const call of calls) {
      if (this.#answered.has(call.id)) continue;
      const text = this.#begun.has(call.id)
        ? 'Stopped: the run was stopped while this call was running. It may have partly taken effect; check before repeating it.'
        : 'Not run: the run was stopped before this call started.';
      try {
        await this.#save(call, { content: [{ type: 'text', text }], isError: true }, signal);
      } catch (error) {
        if (error instanceof PendingCheckpointError) throw error;
        return;
      }
    }
  }

  /** Results for calls that will not run because no turn remains to read them. */
  async refuseAll(calls: readonly ToolCallPart[], text: string): Promise<void> {
    for (const call of calls) {
      await this.#start(call);
      await this.#settle(this.#error(call, text, true));
    }
  }

  #start(call: ToolCallPart): Promise<void> {
    return this.#o.events.emit({
      type: 'tool_start',
      callId: call.id,
      name: call.name,
      input: call.arguments,
    });
  }

  #notRun(call: ToolCallPart): Prepared {
    return this.#error(call, 'Not run: the run was stopped before this call.', true);
  }

  #error(
    call: ToolCallPart,
    text: string,
    blocked = false,
    extra: Partial<Prepared> = {},
  ): Prepared {
    return {
      kind: 'done',
      call,
      blocked,
      result: { content: [{ type: 'text', text }], isError: true },
      ...extra,
    } as Prepared;
  }

  async #prepare(call: ToolCallPart, active: ReadonlySet<string> | undefined): Promise<Prepared> {
    const { signal, registry, gate, budget } = this.#o;
    signal.throwIfAborted();
    await this.#start(call);
    if (this.#stopping) return this.#notRun(call);
    if (call.argumentsError !== undefined) return this.#error(call, call.argumentsError);
    const tool = registry.get(call.name);
    if (tool === undefined) {
      const names = registry.names;
      const listed = names.slice(0, MAX_LISTED_TOOLS).join(', ') || 'none';
      const more =
        names.length > MAX_LISTED_TOOLS ? `, and ${names.length - MAX_LISTED_TOOLS} more` : '';
      return this.#error(call, `Unknown tool: ${call.name}. Available tools: ${listed}${more}.`);
    }
    if (active !== undefined && !active.has(tool.name)) {
      return this.#error(
        call,
        `${tool.name} is not available in this turn. Load it first, then call it.`,
      );
    }
    const parse = (args: JsonObject): JsonObject => {
      const copy = structuredClone(args);
      return tool.parse ? tool.parse(copy) : copy;
    };
    let input: JsonObject;
    try {
      input = parse(call.arguments);
    } catch (error) {
      signal.throwIfAborted();
      return this.#error(call, ToolInputError.diagnostic(error, 'Invalid tool input.'));
    }
    const spent = budget.toolLimit();
    if (spent !== undefined) return this.#error(call, limitText(spent));
    let invocation: ToolCall = { callId: call.id, name: call.name, input };
    let decisionId: string | undefined;
    if (gate !== undefined) {
      // Fails closed: a gate that throws stops the run, and the call stays unanswered.
      const decision = parseGateDecision(
        await raceSignal(gate.check(structuredClone(invocation), signal), signal),
      );
      signal.throwIfAborted();
      decisionId = decision.decisionId;
      if (!decision.allow) {
        if (decision.stop === true) this.#stopping = true;
        return this.#error(call, decision.reason, true, {
          ...(decisionId === undefined ? {} : { decisionId }),
          ...(decision.reasonCode === undefined ? {} : { reasonCode: decision.reasonCode }),
        });
      }
      if (decision.input !== undefined) {
        try {
          invocation = { ...invocation, input: parse(decision.input) };
        } catch (error) {
          return this.#error(call, ToolInputError.diagnostic(error, 'Invalid replacement input.'));
        }
      }
    }
    budget.countExecution();
    return {
      kind: 'ready',
      call,
      tool,
      invocation,
      ...(decisionId === undefined ? {} : { decisionId }),
    };
  }

  async #execute(prepared: Extract<Prepared, { kind: 'ready' }>): Promise<Executed> {
    const { signal, budget, events, filter, stopGraceMs } = this.#o;
    const { tool, invocation } = prepared;
    signal.throwIfAborted();
    const spent = budget.runLimit();
    if (spent !== undefined) {
      return {
        result: { content: [{ type: 'text', text: limitText(spent) }], isError: true },
        endRun: false,
        durationMs: 0,
      };
    }
    this.#begun.add(invocation.callId);
    let open = true;
    let endRun = false;
    const context: ToolContext = {
      callId: invocation.callId,
      operationId:
        this.#o.operationScope === undefined
          ? invocation.callId
          : `${this.#o.operationScope}:${invocation.callId}`,
      signal,
      progress: (text) => {
        if (!open || signal.aborted || typeof text !== 'string') return;
        events.emitSoon({
          type: 'tool_progress',
          callId: invocation.callId,
          name: invocation.name,
          text: clip(text, MAX_PROGRESS),
        });
      },
      endRun: () => {
        if (open) endRun = true;
      },
      stopRun: () => {
        if (open) this.#stopping = true;
      },
    };
    const started = performance.now();
    let result: ToolResult;
    try {
      const output = await settleAfterStop(
        Promise.resolve(tool.execute(structuredClone(invocation.input), context)),
        signal,
        stopGraceMs,
      );
      result = normalize(output);
    } catch {
      signal.throwIfAborted();
      result = {
        content: [{ type: 'text', text: 'The tool failed.' }],
        isError: true,
      };
    } finally {
      open = false;
    }
    const durationMs = Math.max(0, performance.now() - started);
    if (filter !== undefined) {
      result = normalize(
        await settleAfterStop(filter.filter(invocation, result, signal), signal, stopGraceMs),
      );
    }
    return { result: this.#bounded(result), endRun: endRun && result.isError !== true, durationMs };
  }

  async #settle(prepared: Prepared, executed?: Executed): Promise<void> {
    const result = prepared.kind === 'done' ? this.#bounded(prepared.result) : executed!.result;
    const signal = this.#o.signal.aborted
      ? AbortSignal.timeout(Math.max(this.#o.stopGraceMs, 1000))
      : this.#o.signal;
    await this.#save(prepared.call, result, signal);
    await this.#o.events.emit({
      type: 'tool_end',
      callId: prepared.call.id,
      name: prepared.call.name,
      isError: result.isError === true,
      blocked: prepared.kind === 'done' && prepared.blocked,
      ...(executed === undefined ? {} : { durationMs: executed.durationMs }),
      ...(prepared.decisionId === undefined ? {} : { decisionId: prepared.decisionId }),
      ...(prepared.kind === 'done' && prepared.reasonCode !== undefined
        ? { reasonCode: prepared.reasonCode }
        : {}),
    });
  }

  async #save(call: ToolCallPart, result: ToolResult, signal?: AbortSignal): Promise<void> {
    const message: ToolMessage = {
      role: 'tool',
      callId: call.id,
      content: result.content.length > 0 ? result.content : [{ type: 'text', text: '' }],
      ...(result.isError === true ? { isError: true } : {}),
      ...(result.structured === undefined ? {} : { structured: result.structured }),
    };
    await this.#o.transcript.save(message, signal);
    this.#answered.add(call.id);
  }

  /** Text beyond the limit is cut with a note, so one result cannot fill the context. */
  #bounded(result: ToolResult): ToolResult {
    const max = this.#o.maxResultChars;
    let remaining = max;
    let cut = false;
    const content = result.content.map((part) => {
      if (part.type !== 'text') return part;
      if (part.text.length <= remaining) {
        remaining -= part.text.length;
        return part;
      }
      cut = true;
      const kept = clip(part.text, Math.max(remaining, 0), '');
      remaining = 0;
      return { type: 'text', text: kept } as TextPart;
    });
    if (!cut) return result;
    content.push({ type: 'text', text: `\n[Output cut at ${max} characters.]` });
    return { ...result, content };
  }
}

function normalize(output: ToolResult | string): ToolResult {
  if (typeof output === 'string') return { content: [{ type: 'text', text: output }] };
  if (!isJsonObject(output as unknown) || !Array.isArray(output.content)) {
    throw new TypeError('A tool must return text or { content: [...] }.');
  }
  for (const part of output.content as readonly unknown[]) {
    if (isJsonObject(part)) {
      if (part.type === 'text' && typeof part.text === 'string') continue;
      if (
        part.type === 'image' &&
        typeof part.mimeType === 'string' &&
        typeof part.data === 'string'
      )
        continue;
    }
    throw new TypeError('Invalid text or image part in tool result.');
  }
  return output;
}
