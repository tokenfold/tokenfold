import { BaseTool, type ToolContext, type ToolResult } from '@tokenfold/agent';
import { s } from '@tokenfold/schema';
import { raceAbort, requireInteger, safeCall } from '@tokenfold/util';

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
 * Runs commands. Not every runtime can, so tokenfold ships no implementation: an app supplies one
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
  readonly #cwd: string | undefined;

  constructor(
    shell: Shell,
    options: {
      timeoutMs?: number;
      maxTimeoutMs?: number;
      maxOutputBytes?: number;
      cwd?: string;
    } = {},
  ) {
    super({
      name: 'shell',
      description: 'Run a shell command and return its exit code and combined output.',
      input: SHELL_INPUT,
    });
    if (typeof shell?.exec !== 'function') throw new TypeError('shell must be a Shell.');
    this.#shell = shell;
    this.#cwd = options.cwd;
    this.timeoutMs = requireInteger(options.timeoutMs ?? 120_000, 'timeoutMs', { min: 1 });
    this.maxTimeoutMs = requireInteger(options.maxTimeoutMs ?? 600_000, 'maxTimeoutMs', {
      min: this.timeoutMs,
    });
    this.maxOutputBytes = requireInteger(options.maxOutputBytes ?? 64 * 1024, 'maxOutputBytes', {
      min: 1,
    });
  }

  protected async run(
    input: { command: string; timeout_ms?: number },
    ctx: ToolContext,
  ): Promise<ToolResult> {
    ctx.signal.throwIfAborted();
    let remaining = this.maxOutputBytes;
    let result: ExecResult;
    try {
      const pending = this.#shell.exec(input.command, {
        timeoutMs: Math.min(input.timeout_ms ?? this.timeoutMs, this.maxTimeoutMs),
        maxOutputBytes: this.maxOutputBytes,
        signal: ctx.signal,
        ...(this.#cwd === undefined ? {} : { cwd: this.#cwd }),
        onOutput: (chunk) => {
          if (remaining === 0 || ctx.signal.aborted || typeof chunk !== 'string') return;
          const prefix = utf8Prefix(chunk, remaining);
          remaining = prefix.text.length < chunk.length ? 0 : remaining - prefix.bytes;
          if (prefix.text) safeCall(() => ctx.progress(prefix.text), []);
        },
      });
      result = await raceAbort(pending, ctx.signal);
      ctx.signal.throwIfAborted();
    } finally {
      remaining = 0;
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
    const notes = [
      ...(result.truncated || output.length < result.output.length
        ? [`[Output cut at ${this.maxOutputBytes} bytes.]`]
        : []),
      ...(result.timedOut ? ['[The command timed out.]'] : []),
    ];
    const text = [`exit code ${result.exitCode}`, output, ...notes]
      .filter((line) => line !== '')
      .join('\n');
    return { content: [{ type: 'text', text }], isError: result.exitCode !== 0 || result.timedOut };
  }
}

function utf8Prefix(value: string, limit: number): { text: string; bytes: number } {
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
