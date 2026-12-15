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
  type JsonObject,
  raceAbort,
  Semaphore,
  SystemClock,
  safeCall,
} from '@tokenfold/util';
import { CodemodeError } from './codemode-error.ts';
import { integerOptions, requireMethods } from './options.ts';
import type { ScriptEngine, ScriptHost } from './script-engine.ts';
import { ScriptToolDenialError } from './script-tool-denial-error.ts';
import { renderToolDeclarations } from './tool-declarations.ts';

export interface CodemodeToolOptions {
  readonly engine: ScriptEngine;
  /** The tools a script may call. The code-mode tool itself is never among them. */
  readonly tools: ToolRegistry | readonly Tool[];
  /** Registry capacity. Defaults to the supplied registry limit, or 10,000 for an array. */
  readonly maxTools?: number;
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
  /**
   * Most characters of printed output kept. The returned value's text and an error's text are
   * each cut to this length too. Defaults to 20,000.
   */
  readonly maxOutputChars?: number;
  /**
   * Largest returned value, as UTF-8 JSON, attached as the result's `structured` output. A larger
   * one is left out, and only its cut text is shown. Defaults to 1 MiB.
   */
  readonly maxStructuredBytes?: number;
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
  readonly #maxStructuredBytes: number;
  readonly #timeoutSeconds: number;
  readonly #maxTimeoutSeconds: number;
  readonly #clock: Clock;

  constructor(options: CodemodeToolOptions) {
    const name = options.name ?? 'run_script';
    const registry =
      options.tools instanceof ToolRegistry
        ? options.tools
        : new ToolRegistry(options.tools, options);
    const callable = registry.list().filter((tool) => tool.name !== name);
    const scriptTools = new ToolRegistry(callable, {
      maxTools: options.maxTools ?? registry.maxTools,
    });
    super({
      name,
      description: [
        'Run a JavaScript async function body.',
        'Await tools.<name>(input) or call(name, input). Use print(value) for output or return a value.',
        'Tool errors reject. Tools are the only I/O.',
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
    this.#engine = requireMethods(options.engine, 'run');
    this.#registry = scriptTools;
    const { gate } = options;
    if (gate === undefined) throw new TypeError('gate is required. Pass a ToolGate or null.');
    this.#gate = gate === null ? null : requireMethods(gate, 'check');
    const limit = integerOptions(options);
    this.#maxCalls = limit('maxCalls', 50);
    this.#maxParallel = limit('maxParallel', 4, 1, 64);
    this.#maxOutputChars = limit('maxOutputChars', 20_000, 100);
    this.#maxStructuredBytes = limit('maxStructuredBytes', 1024 * 1024);
    this.#maxTimeoutSeconds = limit('maxTimeoutSeconds', 300);
    this.#timeoutSeconds = limit('timeoutSeconds', 30, 1, this.#maxTimeoutSeconds);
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
    const timeout = new CodemodeError('script_timeout', `The script ran past ${seconds} seconds.`);
    const checkActive = (active: AbortSignal): void => {
      if (this.#clock.now() >= deadline) lifetime.abort(timeout);
      active.throwIfAborted();
    };
    const pool = new Semaphore({ limit: this.#maxParallel, maxWaiting: this.#maxCalls });
    let drained: Promise<void> = Promise.resolve();
    let lastSequential = drained;
    const printed: string[] = [];
    let printedChars = 0;
    let cut = false;
    let calls = 0;
    // Once a gate stops the run, the script may catch the error, but it calls nothing further.
    const stopped = new AbortController();
    const stop = (): void => {
      if (stopped.signal.aborted || signal.aborted) return;
      stopped.abort(
        new CodemodeError('run_stopping', 'The run is stopping; no further tools run.'),
      );
      ctx.stopRun();
    };
    const host: ScriptHost = {
      tools: this.#registry.names,
      print: (value) => {
        if (cut || signal.aborted) return;
        const text = typeof value === 'string' ? value : safeJson(value, this.#maxOutputChars);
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
          return Promise.reject(
            new CodemodeError(
              'too_many_calls',
              `This script may call at most ${this.#maxCalls} tools.`,
            ),
          );
        const index = calls;
        const active = AbortSignal.any([signal, callSignal, stopped.signal]);
        const sequential = this.#registry.get(name)?.traits?.sequential;
        const ready = sequential ? drained : lastSequential;
        const task = raceAbort(ready, active).then(() =>
          pool.run(() => this.#call(name, args, index, ctx, active, stop, checkActive), active),
        );
        drained = Promise.allSettled([drained, task]).then(() => undefined);
        if (sequential) lastSequential = drained;
        return task;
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
      const message = clip(`Error: ${reason}`, this.#maxOutputChars);
      return {
        content: [{ type: 'text', text: this.#report(printed, cut, message) }],
        isError: true,
      };
    } finally {
      lifetime.abort();
    }
    let structured = returned !== undefined;
    let result = '';
    if (returned !== undefined && returned !== null) {
      let json: string | undefined;
      try {
        json = JSON.stringify(returned);
      } catch {
        json = undefined;
      }
      result = clip(`Returned: ${json ?? String(returned)}`, this.#maxOutputChars);
      if (json === undefined || new TextEncoder().encode(json).length > this.#maxStructuredBytes) {
        structured = false;
        result += `\n[The returned value is larger than ${this.#maxStructuredBytes} bytes or not JSON; only its text is shown.]`;
      }
    }
    return {
      content: [{ type: 'text', text: this.#report(printed, cut, result) }],
      ...(structured ? { structured: returned } : {}),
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
      throw new CodemodeError(
        'unknown_tool',
        clip(
          `Unknown tool: ${name}. Available: ${this.#registry.names.join(', ') || 'none'}.`,
          this.#maxOutputChars,
        ),
      );
    if (!isJsonObject(args))
      throw new CodemodeError('invalid_input', `${name} takes an object as input.`);
    const parse = (value: JsonObject): JsonObject => {
      const copy = structuredClone(value);
      return tool.parse ? tool.parse(copy) : copy;
    };
    let input = parse(args);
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
        throw new CodemodeError(
          'approval_failed',
          `Tool approval failed for ${name}; the run is stopping.`,
          { cause: error },
        );
      }
      checkActive(signal);
      if (!decision.allow) {
        if (decision.stop === true) stop();
        throw new ScriptToolDenialError(decision.reason);
      }
      if (decision.input !== undefined) input = parse(decision.input);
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
    if (typeof output === 'string') return output;
    const text = output.content
      .map((part) => (part.type === 'text' ? part.text : `[image ${part.mimeType}]`))
      .join('');
    if (output.isError === true)
      throw new CodemodeError('tool_failed', clip(text || `${name} failed.`, this.#maxOutputChars));
    return output.structured ?? text;
  }

  #report(printed: string[], cut: boolean, tail: string): string {
    if (cut) printed.push(`[Output cut at ${this.#maxOutputChars} characters.]`);
    if (tail) printed.push(tail);
    return printed.join('\n') || '(no output)';
  }
}

function safeJson(value: unknown, max: number): string {
  try {
    return clip(JSON.stringify(value) ?? String(value), max);
  } catch {
    return clip(String(value), max);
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
