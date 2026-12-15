import { BaseTool, type ToolContext, type ToolResult } from '@tokenfold/agent';
import { s } from '@tokenfold/schema';
import { type Clock, raceAbort, SystemClock, safeCall } from '@tokenfold/util';
import { integerOptions, requireMethods } from './options.ts';

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** Most bytes of combined output kept; the rest is dropped and `truncated` is set. */
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
  /** Output as it arrives, for progress. */
  readonly onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly output: string;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

/**
 * Runs commands. MemoryShell supplies fixtures. For real execution an app supplies a shell
 * over its sandbox, container or `child_process`. It must honor `timeoutMs`, `maxOutputBytes` and
 * the signal.
 */
export interface Shell {
  exec(command: string | readonly string[], options: ExecOptions): Promise<ExecResult>;
}

const SHELL_INPUT = s.object({
  command: s.string({ minLength: 1, maxLength: 10_000, description: 'The command line to run.' }),
  timeout_ms: s.optional(s.integer({ minimum: 1, description: 'Longest the command may run.' })),
});

/** The `shell` tool: runs a command through a `Shell` with bounded time and output. */
export class ShellTool extends BaseTool<{ command: string; timeout_ms?: number }> {
  readonly timeoutMs: number;
  readonly maxTimeoutMs: number;
  readonly maxOutputBytes: number;
  readonly #shell: Shell;
  readonly #clock: Clock;
  readonly #cwd: string | undefined;

  constructor(
    shell: Shell,
    options: {
      timeoutMs?: number;
      maxTimeoutMs?: number;
      maxOutputBytes?: number;
      cwd?: string;
      clock?: Clock;
    } = {},
  ) {
    super({
      name: 'shell',
      description: 'Run a shell command and return its exit code and combined output.',
      input: SHELL_INPUT,
    });
    this.#shell = requireMethods(shell, 'exec');
    this.#clock = options.clock ?? new SystemClock();
    this.#cwd = options.cwd;
    const limit = integerOptions(options);
    this.timeoutMs = limit('timeoutMs', 120_000);
    this.maxTimeoutMs = limit('maxTimeoutMs', 600_000, this.timeoutMs);
    this.maxOutputBytes = limit('maxOutputBytes', 64 * 1024);
  }

  protected async run(
    input: { command: string; timeout_ms?: number },
    ctx: ToolContext,
  ): Promise<ToolResult> {
    ctx.signal.throwIfAborted();
    const timeoutMs = Math.min(input.timeout_ms ?? this.timeoutMs, this.maxTimeoutMs);
    const lifetime = new AbortController();
    const signal = AbortSignal.any([ctx.signal, lifetime.signal]);
    let timedOut = false;
    void this.#clock.sleep(timeoutMs, signal).then(
      () => {
        timedOut = true;
        lifetime.abort();
      },
      (reason: unknown) => lifetime.abort(reason),
    );
    let remaining = this.maxOutputBytes;
    let result: ExecResult;
    try {
      const pending = this.#shell.exec(input.command, {
        timeoutMs,
        maxOutputBytes: this.maxOutputBytes,
        signal,
        ...(this.#cwd === undefined ? {} : { cwd: this.#cwd }),
        onOutput: (chunk) => {
          if (remaining === 0 || signal.aborted || typeof chunk !== 'string') return;
          const prefix = utf8Prefix(chunk, remaining);
          remaining = prefix.text.length < chunk.length ? 0 : remaining - prefix.bytes;
          if (prefix.text) safeCall(() => ctx.progress(prefix.text), []);
        },
      });
      result = await raceAbort(pending, signal);
      signal.throwIfAborted();
    } catch (cause) {
      ctx.signal.throwIfAborted();
      if (!timedOut) throw cause;
      return { content: [{ type: 'text', text: '[The command timed out.]' }], isError: true };
    } finally {
      remaining = 0;
      lifetime.abort();
    }
    if (
      !Number.isSafeInteger(result?.exitCode) ||
      typeof result.output !== 'string' ||
      typeof result.truncated !== 'boolean' ||
      typeof result.timedOut !== 'boolean'
    )
      throw new TypeError('Shell.exec returned an invalid result.');
    const output =
      result.output.length * 3 <= this.maxOutputBytes
        ? result.output
        : utf8Prefix(result.output, this.maxOutputBytes).text;
    const lines = [`exit code ${result.exitCode}`];
    if (output) lines.push(output);
    if (result.truncated || output.length < result.output.length)
      lines.push(`[Output cut at ${this.maxOutputBytes} bytes.]`);
    if (result.timedOut) lines.push('[The command timed out.]');
    const text = lines.join('\n');
    return { content: [{ type: 'text', text }], isError: result.exitCode !== 0 || result.timedOut };
  }
}

export function utf8Prefix(value: string, limit: number): { text: string; bytes: number } {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const point = char.codePointAt(0)!;
    const width = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (bytes + width > limit) break;
    bytes += width;
    end += char.length;
  }
  return { text: value.slice(0, end), bytes };
}
