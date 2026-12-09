import type { Clock, Json } from '@tokenfold/util';

/** What a script can reach: tool calls and printing. Nothing else, unless an engine adds it. */
export interface ScriptHost {
  /** Calls a tool by name with JSON arguments; resolves with its result as JSON. */
  call(tool: string, args: Json, signal: AbortSignal): Promise<Json>;
  /** Adds a value to the script's printed output. */
  print(value: unknown): void;
  /** Names of the tools `call` accepts. */
  readonly tools: readonly string[];
}

export interface ScriptRunOptions {
  /** Clock defining the deadline. Defaults to the system clock. */
  readonly clock?: Clock;
  /** Epoch milliseconds when the script must stop. */
  readonly deadline: number;
  readonly signal: AbortSignal;
  /** Seed for the script's randomness, so a replayed script behaves the same. */
  readonly seed?: number;
  /** Time visible to a seeded script. Defaults to the unsigned 32-bit seed in epoch milliseconds. */
  readonly startedAt?: number;
}

/**
 * Runs a script with `host` as its only access to the outside, and returns what it returns, as
 * JSON. An engine must stop at the deadline and when the signal aborts, and must not give the script
 * any I/O of its own. `@tokenfold/quickjs` provides one; `FakeScriptEngine` in `/testing` runs
 * functions for tests.
 */
export interface ScriptEngine {
  run(script: string, host: ScriptHost, options: ScriptRunOptions): Promise<Json>;
}
