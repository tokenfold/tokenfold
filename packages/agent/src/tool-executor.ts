import type { ImagePart, TextPart, ToolCallPart, ToolMessage } from '@tokenfold/ai';
import { clip, isJsonObject, type JsonObject, Semaphore } from '@tokenfold/util';
import {
  type BudgetTracker,
  type EventDispatcher,
  failureText,
  limitText,
  raceSignal,
  settleAfterStop,
  type Transcript,
} from './support.ts';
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
        const running = prepared.map((entry) => {
          const ready = entry.kind === 'ready' && this.#stopping ? this.#notRun(entry.call) : entry;
          const execution =
            ready.kind === 'ready' ? pool.run(() => this.#execute(ready)) : undefined;
          execution?.catch(() => undefined);
          return { entry: ready, execution };
        });
        try {
          for (const { entry, execution } of running) await settle(entry, await execution);
        } catch (error) {
          await Promise.allSettled(running.map((r) => r.execution));
          throw error;
        }
      }
    } catch (error) {
      if (this.#o.signal.aborted) await this.closeStopped(calls);
      throw error;
    }
    return { stopped: this.#stopping, endRun: allEnd && !this.#stopping };
  }

  /** Whether a gate or tool asked the run to stop. */
  get stopping(): boolean {
    return this.#stopping;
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
      } catch {
        return;
      }
    }
  }

  /** Results for calls that will not run because no turn remains to read them. */
  async refuseAll(calls: readonly ToolCallPart[], text: string): Promise<void> {
    for (const call of calls) {
      await this.#o.events.emit({
        type: 'tool_start',
        callId: call.id,
        name: call.name,
        input: call.arguments,
      });
      await this.#settle({
        kind: 'done',
        call,
        blocked: true,
        result: { content: [{ type: 'text', text }], isError: true },
      });
    }
  }

  #notRun(call: ToolCallPart): Prepared {
    return {
      kind: 'done',
      call,
      blocked: true,
      result: {
        content: [{ type: 'text', text: 'Not run: the run was stopped before this call.' }],
        isError: true,
      },
    };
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
    await this.#o.events.emit({
      type: 'tool_start',
      callId: call.id,
      name: call.name,
      input: call.arguments,
    });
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
    let input: JsonObject;
    try {
      // A copy, so a tool that edits its input never edits the recorded call.
      input = tool.parse
        ? tool.parse(structuredClone(call.arguments))
        : structuredClone(call.arguments);
    } catch (error) {
      signal.throwIfAborted();
      return this.#error(call, failureText(error, 'Invalid tool input.'));
    }
    const spent = budget.toolLimit();
    if (spent !== undefined) return this.#error(call, limitText(spent));
    let invocation: ToolCall = { callId: call.id, name: call.name, input };
    let decisionId: string | undefined;
    if (gate !== undefined) {
      // Fails closed: a gate that throws stops the run, and the call stays unanswered.
      const decision = await raceSignal(gate.check(structuredClone(invocation), signal), signal);
      signal.throwIfAborted();
      if (!isJsonObject(decision as unknown) || typeof decision.allow !== 'boolean') {
        throw new TypeError(
          'ToolGate.check must return { allow: true } or { allow: false, reason }.',
        );
      }
      decisionId = decision.decisionId;
      if (!decision.allow) {
        if (typeof decision.reason !== 'string' || decision.reason.trim() === '') {
          throw new TypeError('A denying gate decision needs a reason.');
        }
        if (decision.stop === true) this.#stopping = true;
        return this.#error(call, decision.reason, true, {
          ...(decisionId === undefined ? {} : { decisionId }),
          ...(decision.reasonCode === undefined ? {} : { reasonCode: decision.reasonCode }),
        });
      }
      if (decision.input !== undefined) {
        try {
          const edited = tool.parse
            ? tool.parse(structuredClone(decision.input))
            : structuredClone(decision.input);
          invocation = { ...invocation, input: edited };
        } catch (error) {
          return this.#error(call, failureText(error, 'Invalid replacement input.'));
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
    } catch (error) {
      signal.throwIfAborted();
      result = {
        content: [{ type: 'text', text: failureText(error, 'The tool failed.') }],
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
    const result = prepared.kind === 'done' ? prepared.result : executed!.result;
    await this.#save(prepared.call, result);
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
    this.#answered.add(call.id);
    const message: ToolMessage = {
      role: 'tool',
      callId: call.id,
      content: result.content.length > 0 ? result.content : [{ type: 'text', text: '' }],
      ...(result.isError === true ? { isError: true } : {}),
      ...(result.structured === undefined ? {} : { structured: result.structured }),
    };
    await this.#o.transcript.save(message, signal);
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
  for (const part of output.content as readonly (TextPart | ImagePart)[]) {
    if (part.type !== 'text' && part.type !== 'image')
      throw new TypeError('Tool content parts must be text or image.');
  }
  return output;
}
