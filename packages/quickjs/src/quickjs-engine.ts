// A `ScriptEngine` on QuickJS compiled to WebAssembly (quickjs-wasi). Adapted from the QuickJS
// engines of felix (the VM bridge) and pi (the seeded clock and randomness); see the README.

import {
  type ScriptEngine,
  type ScriptHost,
  type ScriptRunOptions,
  ScriptToolDenialError,
} from '@tokenfold/runtime';
import {
  type Json,
  raceAbort,
  requireInteger,
  SystemClock,
  safeCall,
  TokenfoldError,
} from '@tokenfold/util';
import { type JSValueHandle, QuickJS } from 'quickjs-wasi';

/** A script's own failure, as `Name: message (line L:C)`. */
export class ScriptError extends TokenfoldError {
  constructor(message: string, options?: ErrorOptions) {
    super('script_failed', message, options);
  }
}

export interface QuickJsEngineOptions {
  /**
   * The QuickJS binary (`quickjs-wasi/quickjs.wasm`), as bytes, a compiled module, or a function
   * that loads one. The app loads it the way its runtime loads files, so this package needs no
   * file-system or bundler-specific import. It is compiled once and shared by every script.
   */
  wasm: BufferSource | WebAssembly.Module | (() => Promise<BufferSource | WebAssembly.Module>);
  /** Memory one script may allocate. Defaults to 64 MiB. */
  memoryLimitBytes?: number;
  /**
   * Stack one script may use. QuickJS runs on the caller's stack; the default 256 KiB allows
   * recursion about a thousand calls deep and trips well before the host's own stack overflows.
   */
  maxStackBytes?: number;
  /** Times a script may print. Past it, `print` throws inside the script. Defaults to 10,000. */
  maxPrints?: number;
}

const PREFIX = '(async () => {';
const PROMISE_PENDING = 0;
const CONSOLE_LEVELS = ['log', 'info', 'warn', 'error', 'debug'];

/** mulberry32: a small seeded PRNG, one 32-bit draw per call. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return (value ^ (value >>> 14)) >>> 0;
  };
}

type Memory = { readonly buffer: ArrayBufferLike };

/** QuickJS writes its own diagnostics to fd 1 and 2; they are dropped, reported as written. */
function discardOutput(memory: Memory): Record<string, (...args: never[]) => number> {
  return {
    fd_write(_fd: number, iovs: number, count: number, written: number): number {
      const view = new DataView(memory.buffer);
      let total = 0;
      for (let i = 0; i < count; i++) total += view.getUint32(iovs + i * 8 + 4, true);
      view.setUint32(written, total, true);
      return 0;
    },
  };
}

interface VirtualClock {
  creating: boolean;
  readonly startedAt: number;
  readonly seed: number;
}

/**
 * Seeded clock and randomness: every clock reads `startedAt`, and `random_get` draws from a PRNG
 * over the seed. While the VM is created the realtime clock reads a seed-derived value instead,
 * because QuickJS seeds `Math.random()` from that first reading.
 */
function seededWasi(
  clock: VirtualClock,
): (memory: Memory) => Record<string, (...args: never[]) => number> {
  const random = prng(clock.seed ^ 0x9e3779b9);
  return (memory) => ({
    ...discardOutput(memory),
    clock_time_get(clockId: number, _precision: bigint, result: number): number {
      let nanoseconds: bigint;
      if (clock.creating) nanoseconds = clockId === 0 ? BigInt(clock.seed + 1) * 1000n : 0n;
      else nanoseconds = clockId === 0 ? BigInt(Math.round(clock.startedAt)) * 1_000_000n : 0n;
      new DataView(memory.buffer).setBigUint64(result, nanoseconds, true);
      return 0;
    },
    random_get(pointer: number, length: number): number {
      const bytes = new Uint8Array(memory.buffer, pointer, length);
      for (let i = 0; i < length; i += 4) {
        const value = random();
        for (let b = 0; b < 4 && i + b < length; b++) bytes[i + b] = value >>> (b * 8);
      }
      return 0;
    },
  });
}

/** ` (line L:C)` from the first stack frame in the script, in the script's own numbering. */
function where(stack: unknown): string {
  if (typeof stack !== 'string') return '';
  const frame = /script\.js:(\d+):(\d+)/.exec(stack);
  if (frame === null) return '';
  const line = Number(frame[1]);
  const column = Math.max(1, Number(frame[2]) - (line === 1 ? PREFIX.length : 0));
  return ` (line ${line}:${column})`;
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    const name = error.name === 'JSException' ? 'Error' : error.name;
    return `${name}: ${error.message}${where(error.stack)}`;
  }
  if (typeof error === 'object' && error !== null) {
    const e = error as { name?: unknown; message?: unknown; stack?: unknown };
    return `${typeof e.name === 'string' ? e.name : 'Error'}: ${typeof e.message === 'string' ? e.message : JSON.stringify(error)}${where(e.stack)}`;
  }
  return String(error);
}

/** A value as JSON: what `JSON.stringify` keeps, with `undefined` as null. */
function toJson(value: unknown): Json {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  return text === undefined ? null : (JSON.parse(text) as Json);
}

/**
 * Runs each script in a fresh QuickJS VM with `ScriptHost` as its only way out: `tools.<name>(input)`
 * and `call(name, input)` return promises of tool results, and `print(value)` and `console.*` add to
 * the output. Memory and stack are capped, and the VM has no I/O of its own. A script that computes
 * without yielding is interrupted at its deadline or when the signal aborts; one waiting on a tool
 * call is abandoned then. With a `seed`, the clock and randomness are fixed by the seed and
 * `startedAt`, so a replayed script behaves the same.
 *
 * The VM shares the caller's thread while it runs. A host that must stay responsive runs scripts on
 * a thread (a Worker) of its own.
 */
export class QuickJsEngine implements ScriptEngine {
  readonly memoryLimitBytes: number;
  readonly maxStackBytes: number;
  readonly maxPrints: number;
  readonly #wasm: QuickJsEngineOptions['wasm'];
  #compiled: Promise<WebAssembly.Module> | undefined;

  constructor(options: QuickJsEngineOptions) {
    if (options?.wasm === undefined)
      throw new TypeError('wasm is required: the quickjs-wasi binary or a loader for it.');
    this.#wasm = options.wasm;
    this.memoryLimitBytes = requireInteger(
      options.memoryLimitBytes ?? 64 * 1024 * 1024,
      'memoryLimitBytes',
      {
        min: 1024 * 1024,
      },
    );
    this.maxStackBytes = requireInteger(options.maxStackBytes ?? 256 * 1024, 'maxStackBytes', {
      min: 16 * 1024,
      max: 8 * 1024 * 1024,
    });
    this.maxPrints = requireInteger(options.maxPrints ?? 10_000, 'maxPrints', { min: 1 });
  }

  async run(script: string, host: ScriptHost, options: ScriptRunOptions): Promise<Json> {
    const { deadline } = options;
    if (!Number.isFinite(deadline)) throw new RangeError('deadline must be finite.');
    const finished = new AbortController();
    const signal = AbortSignal.any([options.signal, finished.signal]);
    const hostClock = options.clock ?? new SystemClock();
    const remaining = deadline - hostClock.now();
    // A synchronous VM cannot yield to advance a manual clock or service a timer.
    const cpuDeadline = performance.now() + remaining;
    const expired = (): boolean => hostClock.now() >= deadline || performance.now() >= cpuDeadline;
    const checkActive = (): void => {
      signal.throwIfAborted();
      if (expired()) throw new ScriptError('The script ran past its deadline.');
    };
    checkActive();
    const ended = (async (): Promise<never> => {
      let delay = remaining;
      while (true) {
        await raceAbort(hostClock.sleep(delay, signal), signal);
        checkActive();
        delay = Math.max(0, deadline - hostClock.now());
      }
    })();
    let closed = false;
    let vm: QuickJS | undefined;
    try {
      const module = await Promise.race([this.#module(), ended]);
      checkActive();
      const clock: VirtualClock | undefined =
        options.seed === undefined
          ? undefined
          : {
              creating: true,
              startedAt: options.startedAt ?? options.seed >>> 0,
              seed: options.seed >>> 0,
            };
      const creating = QuickJS.create({
        wasm: module,
        memoryLimit: this.memoryLimitBytes,
        maxStackSize: this.maxStackBytes,
        interruptHandler: () => signal.aborted || expired(),
        wasi: (clock === undefined ? discardOutput : seededWasi(clock)) as never,
      }).then((created) => {
        if (closed) created.dispose();
        else vm = created;
        return created;
      });
      const active = await Promise.race([creating, ended]);
      checkActive();
      if (clock !== undefined) clock.creating = false;
      const result = await this.#execute(active, script, host, signal, ended, checkActive, expired);
      checkActive();
      return result;
    } finally {
      closed = true;
      finished.abort();
      vm?.dispose();
    }
  }

  async #execute(
    vm: QuickJS,
    script: string,
    host: ScriptHost,
    signal: AbortSignal,
    ended: Promise<never>,
    checkActive: () => void,
    expired: () => boolean,
  ): Promise<Json> {
    let alive = true;
    let inFlight = 0;
    let running: JSValueHandle | undefined;
    let fail: (reason: unknown) => void = () => undefined;
    const broken = new Promise<never>((_resolve, reject) => {
      fail = reject;
    });
    broken.catch(() => undefined);

    /** Runs pending jobs; a script still pending with nothing in flight can never finish. */
    const drain = (): void => {
      try {
        vm.executePendingJobs();
      } catch (error) {
        fail(error);
        return;
      }
      if (running !== undefined && inFlight === 0 && running.promiseState === PROMISE_PENDING) {
        fail(new ScriptError('Error: the script is waiting on something that can never finish.'));
      }
    };

    const deferred = (work: () => Promise<unknown>): JSValueHandle => {
      const promise = vm.newPromise();
      inFlight++;
      work()
        .then(
          (value) => {
            inFlight--;
            if (!alive) return;
            checkActive();
            try {
              vm.hostToHandle(toJson(value)).consume((handle) => promise.resolve(handle));
            } catch (cause) {
              throw new ScriptError('The tool result could not be serialized.', { cause });
            }
            drain();
          },
          (error: unknown) => {
            inFlight--;
            if (!alive) return;
            checkActive();
            vm.newError(
              error instanceof ScriptToolDenialError ? error.message : 'The tool call failed.',
            ).consume((handle) => promise.reject(handle));
            drain();
          },
        )
        .catch(fail);
      return promise.handle;
    };
    const callTool = (name: string, argument: JSValueHandle | undefined): JSValueHandle =>
      deferred(async () => {
        const input = argument === undefined ? {} : toJson(vm.dump(argument));
        checkActive();
        return host.call(name, input, signal);
      });

    let prints = 0;
    const print = (values: readonly JSValueHandle[]): JSValueHandle => {
      if (++prints > this.maxPrints)
        throw new Error(`The script printed more than ${this.maxPrints} times.`);
      const dumped = values.map((v) => vm.dump(v));
      const output =
        dumped.length === 1
          ? dumped[0]
          : dumped.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' ');
      checkActive();
      safeCall(() => host.print(output), []);
      return vm.undefined;
    };

    try {
      const tools = vm.newObject();
      for (const [index, name] of host.tools.entries()) {
        const fn = vm.newFunction(`tool:${index}`, (argument?: JSValueHandle) =>
          callTool(name, argument),
        );
        vm.setProp(tools, name, fn);
        fn.dispose();
      }
      vm.setProp(vm.global, 'tools', tools);
      tools.dispose();
      const call = vm.newFunction('call', (name?: JSValueHandle, argument?: JSValueHandle) => {
        const tool = name === undefined ? undefined : vm.dump(name);
        if (typeof tool !== 'string') throw new Error('call(name, input) needs a tool name.');
        return callTool(tool, argument);
      });
      vm.setProp(vm.global, 'call', call);
      call.dispose();
      const printFn = vm.newFunction('print', (...values: JSValueHandle[]) => print(values));
      vm.setProp(vm.global, 'print', printFn);
      const consoleObject = vm.newObject();
      for (const level of CONSOLE_LEVELS) vm.setProp(consoleObject, level, printFn);
      vm.setProp(vm.global, 'console', consoleObject);
      consoleObject.dispose();
      printFn.dispose();

      const promise = vm.evalCode(`${PREFIX}${script}\n})()`, 'script.js');
      running = promise;
      drain();
      const result = await Promise.race([vm.resolvePromise(promise), broken, ended]);
      if ('error' in result)
        throw new ScriptError(describe(result.error.consume((h) => vm.dump(h))));
      return result.value.consume((h) => toJson(vm.dump(h)));
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof ScriptError) throw error;
      if (expired()) throw new ScriptError('The script ran past its deadline.', { cause: error });
      throw new ScriptError(describe(error), { cause: error });
    } finally {
      alive = false;
      running?.dispose();
    }
  }

  /** The binary, compiled once; a failed load is tried again by the next script. */
  #module(): Promise<WebAssembly.Module> {
    if (this.#compiled !== undefined) return this.#compiled;
    const given = this.#wasm;
    const loading = (async () => {
      const source = typeof given === 'function' ? await given() : given;
      return source instanceof WebAssembly.Module ? source : WebAssembly.compile(source);
    })();
    loading.catch(() => {
      if (this.#compiled === loading) this.#compiled = undefined;
    });
    this.#compiled = loading;
    return loading;
  }
}
