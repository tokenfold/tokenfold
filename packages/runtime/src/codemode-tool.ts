import {
  BaseTool,
  parseGateDecision,
  type Tool,
  type ToolContext,
  type ToolGate,
  ToolRegistry,
  type ToolResult,
} from '@tokenfold/agent';
import { s } from '@tokenfold/schema';
import {
  type Clock,
  clip,
  isJsonObject,
  type Json,
  requireInteger,
  Semaphore,
  SystemClock,
  safeCall,
} from '@tokenfold/util';
import type { ScriptEngine, ScriptHost } from './script-engine.ts';
import { renderToolDeclarations } from './tool-declarations.ts';

export interface CodemodeToolOptions {
  readonly engine: ScriptEngine;
  /** The tools a script may call. The code-mode tool itself is never among them. */
  readonly tools: ToolRegistry | readonly Tool[];
  /**
   * Checks every call a script makes, as the agent checks the model's. Fails closed. Required: pass
   * the same gate the agent uses, or `null` to run script calls ungated on purpose. A missing gate
   * would let a script call every tool past the policy that governs the model's own calls.
   */
  readonly gate: ToolGate | null;
  /** Most tool calls one script may make. Defaults to 50. */
  readonly maxCalls?: number;
  /** Most tool calls running at once. Defaults to 4. */
  readonly maxParallel?: number;
  /** Most characters of printed output kept. Defaults to 20,000. */
  readonly maxOutputChars?: number;
  /** Seconds a script may run when it does not say. Defaults to 30. */
  readonly timeoutSeconds?: number;
  /** Most seconds a script may ask for. Defaults to 300. */
  readonly maxTimeoutSeconds?: number;
  readonly name?: string;
  readonly clock?: Clock;
}

type Input = { script: string; timeout_seconds?: number };

/**
 * Code mode: the model writes one script that calls several tools, instead of one call per turn.
 * Every call the script makes goes through the same `ToolGate` as the model's own calls, is parsed
 * by the tool, and counts against the limits. A gate that throws stops the run. Scripts get a seed
 * and start time derived from the call, so a replayed script sees the same values.
 */
export class CodemodeTool extends BaseTool<Input> {
  readonly #engine: ScriptEngine;
  readonly #registry: ToolRegistry;
  readonly #gate: ToolGate | null;
  readonly #maxCalls: number;
  readonly #maxParallel: number;
  readonly #maxOutputChars: number;
  readonly #timeoutSeconds: number;
  readonly #maxTimeoutSeconds: number;
  readonly #clock: Clock;

  constructor(options: CodemodeToolOptions) {
    const name = options.name ?? 'run_script';
    const registry =
      options.tools instanceof ToolRegistry ? options.tools : new ToolRegistry(options.tools);
    const callable = registry.list().filter((tool) => tool.name !== name);
    super({
      name,
      description: [
        'Run a JavaScript async function body that calls tools, to do several steps in one turn.',
        'Use `await tools.<name>(input)` or `await call(name, input)`; print(value) adds to the output; the return value is reported.',
        'A tool error rejects its promise. The script has no other I/O.',
        'Available tools:',
        renderToolDeclarations(callable),
      ].join('\n'),
      input: s.object({
        script: s.string({
          minLength: 1,
          maxLength: 100_000,
          description: 'The body of an async function.',
        }),
        timeout_seconds: s.optional(s.integer({ minimum: 1 })),
      }),
    });
    if (typeof options.engine?.run !== 'function')
      throw new TypeError('engine must be a ScriptEngine.');
    this.#engine = options.engine;
    this.#registry = new ToolRegistry(callable);
    if (options.gate === undefined) {
      throw new TypeError(
        "gate is required: pass the agent's ToolGate, or null to run script calls ungated on purpose.",
      );
    }
    if (options.gate !== null && typeof options.gate.check !== 'function') {
      throw new TypeError('gate must be a ToolGate or null.');
    }
    this.#gate = options.gate;
    this.#maxCalls = requireInteger(options.maxCalls ?? 50, 'maxCalls', { min: 1 });
    this.#maxParallel = requireInteger(options.maxParallel ?? 4, 'maxParallel', {
      min: 1,
      max: 64,
    });
    this.#maxOutputChars = requireInteger(options.maxOutputChars ?? 20_000, 'maxOutputChars', {
      min: 100,
    });
    this.#maxTimeoutSeconds = requireInteger(
      options.maxTimeoutSeconds ?? 300,
      'maxTimeoutSeconds',
      { min: 1 },
    );
    this.#timeoutSeconds = requireInteger(options.timeoutSeconds ?? 30, 'timeoutSeconds', {
      min: 1,
      max: this.#maxTimeoutSeconds,
    });
    this.#clock = options.clock ?? new SystemClock();
  }

  protected async run(input: Input, ctx: ToolContext): Promise<ToolResult> {
    const seconds = Math.min(
      input.timeout_seconds ?? this.#timeoutSeconds,
      this.#maxTimeoutSeconds,
    );
    ctx.signal.throwIfAborted();
    const duration = seconds * 1000;
    const deadline = this.#clock.now() + duration;
    const seed = seedOf(ctx.operationId);
    const lifetime = new AbortController();
    const signal = AbortSignal.any([ctx.signal, lifetime.signal]);
    const timeout = new Error(`The script ran past ${seconds} seconds.`);
    const checkActive = (active: AbortSignal): void => {
      if (this.#clock.now() >= deadline) lifetime.abort(timeout);
      active.throwIfAborted();
    };
    const pool = new Semaphore({ limit: this.#maxParallel, maxWaiting: this.#maxCalls });
    const printed: string[] = [];
    let printedChars = 0;
    let cut = false;
    let calls = 0;
    // Once a gate stops the run, the script may catch the error, but it calls nothing further.
    const stopped = new AbortController();
    const stop = (): void => {
      if (stopped.signal.aborted || signal.aborted) return;
      stopped.abort(new Error('The run is stopping; no further tools run.'));
      ctx.stopRun();
    };
    const host: ScriptHost = {
      tools: this.#registry.names,
      print: (value) => {
        if (cut || signal.aborted) return;
        const text = typeof value === 'string' ? value : safeJson(value);
        if (text.length === 0) return;
        const separator = printed.length === 0 ? 0 : 1;
        const remaining = Math.max(0, this.#maxOutputChars - printedChars - separator);
        const line = clip(text, remaining, '');
        if (line.length > 0) {
          printed.push(line);
          printedChars += separator + line.length;
        }
        cut = line.length < text.length;
      },
      call: (name, args, callSignal) => {
        if (signal.aborted) return Promise.reject(signal.reason);
        if (stopped.signal.aborted) return Promise.reject(stopped.signal.reason);
        if (++calls > this.#maxCalls)
          return Promise.reject(new Error(`This script may call at most ${this.#maxCalls} tools.`));
        const index = calls;
        const active = AbortSignal.any([signal, callSignal, stopped.signal]);
        return pool.run(
          () => this.#call(name, args, index, ctx, active, stop, checkActive),
          active,
        );
      },
    };
    let returned: Json;
    try {
      const timer = this.#clock.sleep(duration, signal).then(() => {
        lifetime.abort(timeout);
        throw timeout;
      });
      const work = Promise.resolve().then(() => {
        checkActive(signal);
        return this.#engine.run(input.script, host, {
          deadline,
          signal,
          clock: this.#clock,
          seed,
          startedAt: seed,
        });
      });
      returned = await Promise.race([work, timer]);
      checkActive(signal);
    } catch (error) {
      ctx.signal.throwIfAborted();
      // The engine may enforce its own deadline before the host timer fires.
      const reason =
        error === timeout || this.#clock.now() >= deadline
          ? timeout.message
          : error instanceof Error
            ? error.message
            : String(error);
      return {
        content: [{ type: 'text', text: this.#report(printed, cut, `Error: ${reason}`) }],
        isError: true,
      };
    } finally {
      lifetime.abort();
    }
    const result =
      returned === undefined || returned === null ? '' : `Returned: ${safeJson(returned)}`;
    return {
      content: [{ type: 'text', text: this.#report(printed, cut, result) }],
      ...(returned === undefined ? {} : { structured: returned }),
    };
  }

  async #call(
    name: string,
    args: Json,
    index: number,
    ctx: ToolContext,
    signal: AbortSignal,
    stop: () => void,
    checkActive: (signal: AbortSignal) => void,
  ): Promise<Json> {
    checkActive(signal);
    const tool = this.#registry.get(name);
    if (tool === undefined)
      throw new Error(
        `Unknown tool: ${name}. Available: ${this.#registry.names.join(', ') || 'none'}.`,
      );
    if (!isJsonObject(args)) throw new Error(`${name} takes an object as input.`);
    let input = tool.parse ? tool.parse(structuredClone(args)) : structuredClone(args);
    const callId = `${ctx.callId}.${index}`;
    if (this.#gate !== null) {
      let decision: Awaited<ReturnType<ToolGate['check']>>;
      try {
        decision = parseGateDecision(
          await this.#gate.check({ callId, name, input: structuredClone(input) }, signal),
        );
      } catch (error) {
        checkActive(signal);
        // Fails closed: a gate that cannot decide stops the whole run, not only this script.
        stop();
        throw new Error(`Tool approval failed for ${name}; the run is stopping.`, { cause: error });
      }
      checkActive(signal);
      if (!decision.allow) {
        if (decision.stop === true) stop();
        throw new Error(decision.reason);
      }
      if (decision.input !== undefined)
        input = tool.parse
          ? tool.parse(structuredClone(decision.input))
          : structuredClone(decision.input);
    }
    checkActive(signal);
    const output = await tool.execute(input, {
      callId,
      operationId: `${ctx.operationId}.${index}`,
      signal,
      progress: (text) => {
        if (!signal.aborted) safeCall(() => ctx.progress(`${name}: ${text}`), []);
      },
      endRun: () => undefined,
      stopRun: () => {
        if (!signal.aborted) stop();
      },
    });
    const result: ToolResult =
      typeof output === 'string' ? { content: [{ type: 'text', text: output }] } : output;
    const text = result.content
      .map((part) => (part.type === 'text' ? part.text : `[image ${part.mimeType}]`))
      .join('');
    if (result.isError === true) throw new Error(text || `${name} failed.`);
    return result.structured ?? text;
  }

  #report(printed: readonly string[], cut: boolean, tail: string): string {
    return (
      [...printed, ...(cut ? [`[Output cut at ${this.#maxOutputChars} characters.]`] : []), tail]
        .filter((line) => line !== '')
        .join('\n') || '(no output)'
    );
  }
}

function safeJson(value: unknown): string {
  try {
    return clip(JSON.stringify(value) ?? String(value), 100_000);
  } catch {
    return String(value);
  }
}

/** A 32-bit seed from the call's operation id: the same call gets the same seed when replayed. */
function seedOf(operationId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < operationId.length; i++) {
    hash ^= operationId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}
