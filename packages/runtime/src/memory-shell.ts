import { requireInteger, safeCall } from '@tokenfold/util';
import { type ExecOptions, type ExecResult, type Shell, utf8Prefix } from './shell.ts';

export interface ShellFixture {
  readonly command: string | readonly string[];
  readonly output: string;
  readonly exitCode?: number;
}

function commandKey(command: ShellFixture['command'], limit: number): string {
  if (typeof command === 'string') {
    if (command.length > limit) throw new RangeError('Command is too large.');
  } else {
    if (!Array.isArray(command)) throw new TypeError('Expected a command string or argument list.');
    let chars = command.length;
    for (const arg of command) {
      if (typeof arg !== 'string') throw new TypeError('Arguments must be strings.');
      chars += arg.length;
      if (chars > limit) throw new RangeError('Command is too large.');
    }
  }
  return JSON.stringify(command);
}

/** Returns configured shell results for exact command strings or argument lists. */
export class MemoryShell implements Shell {
  readonly #rows = new Map<string, { output: string; exitCode: number }>();
  readonly #maxChars: number;

  constructor(
    fixtures: readonly ShellFixture[] = [],
    options: { maxEntries?: number; maxChars?: number } = {},
  ) {
    const limit = requireInteger(options.maxEntries ?? 1000, 'maxEntries');
    this.#maxChars = requireInteger(options.maxChars ?? 65_536, 'maxChars');
    if (fixtures.length > limit) throw new RangeError('Too many shell fixtures.');
    for (const { command, output, exitCode = 0 } of fixtures) {
      const key = commandKey(command, this.#maxChars);
      if (this.#rows.has(key)) throw new TypeError('Duplicate shell fixture.');
      if (typeof output !== 'string') throw new TypeError('Fixture output must be a string.');
      if (output.length > this.#maxChars) throw new RangeError('Fixture output is too large.');
      requireInteger(exitCode, 'exitCode', { min: Number.MIN_SAFE_INTEGER });
      this.#rows.set(key, { output, exitCode });
    }
  }

  async exec(command: ShellFixture['command'], options: ExecOptions): Promise<ExecResult> {
    const { signal, onOutput } = options;
    signal?.throwIfAborted();
    requireInteger(options.timeoutMs, 'timeoutMs', { min: 1 });
    const limit = requireInteger(options.maxOutputBytes, 'maxOutputBytes');
    const row = this.#rows.get(commandKey(command, this.#maxChars));
    if (!row) return { exitCode: 127, output: '', truncated: false, timedOut: false };
    const output = utf8Prefix(row.output, limit).text;
    if (output) safeCall(onOutput, [output, 'stdout']);
    signal?.throwIfAborted();
    return {
      exitCode: row.exitCode,
      output,
      truncated: output.length < row.output.length,
      timedOut: false,
    };
  }
}
