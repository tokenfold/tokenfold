// Test helpers: a script engine that runs functions, and conformance checks for `Workspace` and
// `DurableStep`.

import {
  type Clock,
  type Json,
  ManualClock,
  raceAbort,
  requireInteger,
  SystemClock,
} from '@tokenfold/util';
import type { DurableStep, DurableTranscript, PromptLock } from './durable.ts';
import { WorkspaceError } from './errors.ts';
import type { ScriptEngine, ScriptHost, ScriptRunOptions } from './script-engine.ts';
import type { Shell } from './shell.ts';
import type { WebSearchProvider } from './web-search.ts';
import type { Workspace } from './workspace.ts';

/** A script for `FakeScriptEngine`: a function given the host, as a real script would be. */
export type FakeScript = (host: ScriptHost, options: ScriptRunOptions) => Promise<Json>;

/**
 * A `ScriptEngine` for tests. Scripts are looked up by their text in a map of functions; nothing is
 * evaluated. It honors the deadline and the signal like a real engine.
 */
export class FakeScriptEngine implements ScriptEngine {
  readonly runs: { script: string; options: ScriptRunOptions }[] = [];
  readonly #scripts: ReadonlyMap<string, FakeScript>;

  readonly #clock: Clock;
  readonly #maxRuns: number;

  constructor(
    scripts: Readonly<Record<string, FakeScript>>,
    options: { clock?: Clock; maxRuns?: number } = {},
  ) {
    this.#clock = options.clock ?? new SystemClock();
    this.#maxRuns = requireInteger(options.maxRuns ?? 1000, 'maxRuns', { min: 1 });
    this.#scripts = new Map(Object.entries(scripts));
  }

  async run(script: string, host: ScriptHost, options: ScriptRunOptions): Promise<Json> {
    options.signal.throwIfAborted();
    const clock = options.clock ?? this.#clock;
    const remaining = options.deadline - clock.now();
    const overdue = new Error('The script ran past its deadline.');
    if (!Number.isFinite(remaining) || remaining <= 0) throw overdue;
    if (this.runs.length >= this.#maxRuns) this.runs.shift();
    this.runs.push({ script, options });
    const fn = this.#scripts.get(script);
    if (fn === undefined)
      throw new Error(
        `SyntaxError: FakeScriptEngine has no script ${JSON.stringify(script.slice(0, 40))}.`,
      );
    const lifetime = new AbortController();
    const signal = AbortSignal.any([options.signal, lifetime.signal]);
    const timer = (async () => {
      let delay = remaining;
      while (delay > 0) {
        await raceAbort(clock.sleep(delay, signal), signal);
        signal.throwIfAborted();
        delay = options.deadline - clock.now();
      }
      throw overdue;
    })();
    const work = Promise.resolve().then(() => {
      signal.throwIfAborted();
      if (clock.now() >= options.deadline) throw overdue;
      const start =
        options.startedAt ?? (options.seed === undefined ? undefined : options.seed >>> 0);
      return fn(host, { ...options, ...(start === undefined ? {} : { startedAt: start }), signal });
    });
    try {
      const result = await Promise.race([work, timer]);
      signal.throwIfAborted();
      if (clock.now() >= options.deadline) throw overdue;
      return result;
    } finally {
      lifetime.abort();
    }
  }
}

/** One conformance check: throws when an implementation breaks its contract. */
export interface ConformanceCase {
  readonly name: string;
  run(): Promise<void>;
}

/**
 * Supply a script that returns [virtual start time, a seeded random number], and one that
 * awaits host.call("wait", {}). Engines may use any script language.
 */
export function scriptEngineConformance(
  create: () => ScriptEngine | Promise<ScriptEngine>,
  scripts: { replay: string; wait: string },
): ConformanceCase[] {
  const host: ScriptHost = {
    tools: ['wait'],
    print: () => undefined,
    call: async () => {
      throw new Error('Unexpected tool call.');
    },
  };
  return [
    {
      name: 'replays time and randomness with a seed',
      async run() {
        const engine = await create();
        const clock = new ManualClock();
        const options = { clock, deadline: 10_000, signal: new AbortController().signal, seed: 42 };
        const first = await engine.run(scripts.replay, host, options);
        const again = await engine.run(scripts.replay, host, options);
        if (
          !Array.isArray(first) ||
          first.length !== 2 ||
          first[0] !== 42 ||
          typeof first[1] !== 'number' ||
          !Number.isFinite(first[1]) ||
          JSON.stringify(first) !== JSON.stringify(again)
        )
          throw new Error('Seeded runs must reproduce the virtual time and random value.');
      },
    },
    ...(['abort', 'deadline'] as const).map((stop) => ({
      name: `stops a pending tool call on ${stop}`,
      async run(): Promise<void> {
        const engine = await create();
        const clock = new ManualClock();
        const controller = new AbortController();
        const entered = Promise.withResolvers<AbortSignal>();
        const release = Promise.withResolvers<Json>();
        const watchdog = new AbortController();
        const timeout = new SystemClock().sleep(5_000, watchdog.signal).then(() => {
          throw new Error('ScriptEngine conformance case timed out.');
        });
        try {
          const work = engine.run(
            scripts.wait,
            {
              ...host,
              call: async (_name, _input, signal) => {
                entered.resolve(signal);
                return release.promise;
              },
            },
            { clock, deadline: 10_000, signal: controller.signal },
          );
          const settled = work.then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
          );
          const callSignal = await Promise.race([
            entered.promise,
            timeout,
            settled.then(() => {
              throw new Error('Script ended before its pending tool call could be stopped.');
            }),
          ]);
          if (stop === 'abort') controller.abort();
          else clock.advance(10_000);
          const result = await Promise.race([settled, timeout]);
          if (
            result.ok ||
            !callSignal.aborted ||
            (stop === 'abort' && result.error !== controller.signal.reason)
          )
            throw new Error(`Engine must reject and cancel pending host calls on ${stop}.`);
        } finally {
          watchdog.abort();
          controller.abort();
          release.resolve(null);
        }
      },
    })),
  ];
}

/** Checks prompt deduplication and tool-result ordering on a fresh durable transcript. */
export function durableTranscriptConformance(
  create: () => DurableTranscript | Promise<DurableTranscript>,
): ConformanceCase[] {
  return [
    {
      name: 'closes unanswered calls only when appending a new prompt',
      async run() {
        const store = await create();
        const signal = new AbortController().signal;
        const first = { role: 'user', content: [{ type: 'text', text: 'first' }] } as const;
        const next = { role: 'user', content: [{ type: 'text', text: 'next' }] } as const;
        await store.appendOnce('first', first, signal);
        await store.append(
          {
            role: 'assistant',
            content: ['answered', 'pending'].map((id) => ({
              type: 'tool_call',
              name: 'read',
              arguments: {},
              id,
            })),
          },
          signal,
        );
        await store.append(
          { role: 'tool', callId: 'answered', content: [{ type: 'text', text: 'ok' }] },
          signal,
        );
        await store.appendOnce('first', first, signal);
        if ((await store.read(signal)).length !== 3)
          throw new Error('A retry changed its unfinished turn.');
        await store.appendOnce('next', next, signal);
        await store.appendOnce('next', next, signal);
        const messages = await store.read(signal);
        const result = messages[3];
        if (
          messages.length !== 5 ||
          messages[4]?.role !== 'user' ||
          result?.role !== 'tool' ||
          result.callId !== 'pending' ||
          result.isError !== true
        )
          throw new Error('A new prompt must follow a result for every outstanding tool call.');
      },
    },
  ];
}

/** Checks retry ownership and acknowledgement ordering on a fresh transcript lock. */
export function promptLockConformance(
  create: () => PromptLock | Promise<PromptLock>,
): ConformanceCase[] {
  return [
    {
      name: 'retains an interrupted prompt until its matching completion',
      async run() {
        const lock = await create();
        const signal = new AbortController().signal;
        const interrupted = new Error('interrupted');
        try {
          await lock.run(
            'first',
            async () => {
              throw interrupted;
            },
            signal,
          );
          throw new Error('The lock must propagate callback failure.');
        } catch (error) {
          if (error !== interrupted) throw error;
        }
        await lock.complete('older', signal);
        let entered = false;
        const refused = await lock
          .run(
            'second',
            async () => {
              entered = true;
            },
            signal,
          )
          .then(
            () => false,
            () => true,
          );
        if (!refused || entered) throw new Error('A different prompt entered before recovery.');
        await lock.run('first', async () => undefined, signal);
        await lock.complete('first', signal);
        const value = await lock.run('second', async () => 2, signal);
        if (value !== 2) throw new Error('The next prompt must run after completion.');
        await lock.complete('second', signal);
      },
    },
  ];
}

/** Checks every `Workspace` should pass. `create` returns an empty workspace with room for at least 100 files and 1 MiB. */
export function workspaceConformance(
  create: () => Workspace | Promise<Workspace>,
): ConformanceCase[] {
  const fail = (message: string): never => {
    throw new Error(`Workspace contract: ${message}`);
  };
  const rejectsWith = async (work: Promise<unknown>, code: string, what: string): Promise<void> => {
    try {
      await work;
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === code) return;
      fail(
        `${what} must fail with ${code}, got ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    fail(`${what} must fail with ${code}`);
  };
  return [
    {
      name: 'writes and reads text and bytes',
      async run() {
        const ws = await create();
        await ws.write('a/b.txt', 'héllo');
        if ((await ws.read('a/b.txt')) !== 'héllo') fail('text must round-trip');
        await ws.write('bin', new Uint8Array([0, 255]));
        const bytes = await ws.readBytes('bin');
        if (bytes.length !== 2 || bytes[1] !== 255) fail('bytes must round-trip');
      },
    },
    {
      name: 'normalizes paths and refuses escapes',
      async run() {
        const ws = await create();
        await ws.write('./x//y.txt', '1');
        if ((await ws.read('x/y.txt')) !== '1') fail('equivalent paths must name the same file');
        await rejectsWith(ws.read('../etc/passwd'), 'invalid_path', 'a .. path');
        await rejectsWith(ws.write('/abs', 'x'), 'invalid_path', 'an absolute path');
        await rejectsWith(ws.write('a\u0000b', 'x'), 'invalid_path', 'a path with NUL');
      },
    },
    {
      name: 'enforces expected versions',
      async run() {
        const ws = await create();
        const { version } = await ws.write('f', 'one');
        await rejectsWith(
          ws.write('f', 'x', { expectedVersion: null }),
          'conflict',
          'creating an existing file',
        );
        await ws.write('f', 'two', { expectedVersion: version });
        await rejectsWith(
          ws.write('f', 'three', { expectedVersion: version }),
          'conflict',
          'writing a stale version',
        );
        const stat = await ws.stat('f');
        if (stat?.type !== 'file' || stat.version === version)
          fail('a write must change the version');
      },
    },
    {
      name: 'lists, stats, removes and renames',
      async run() {
        const ws = await create();
        await ws.write('d/one', '1');
        await ws.write('d/sub/two', '22');
        const top = (await ws.list('d')).map((e) => `${e.type}:${e.path}`).sort();
        if (JSON.stringify(top) !== JSON.stringify(['dir:d/sub', 'file:d/one']))
          fail(`list must show direct children, got ${top}`);
        const all = (await ws.list('', { recursive: true }))
          .filter((e) => e.type === 'file')
          .map((e) => e.path)
          .sort();
        if (JSON.stringify(all) !== JSON.stringify(['d/one', 'd/sub/two']))
          fail('a recursive list must show every file');
        if ((await ws.stat('d'))?.type !== 'dir')
          fail('a directory with files must stat as a directory');
        if ((await ws.stat('missing')) !== null) fail('a missing path must stat as null');
        await ws.rename('d/one', 'e/one');
        if ((await ws.read('e/one')) !== '1' || (await ws.stat('d/one')) !== null)
          fail('rename must move the file');
        await ws.remove('d');
        if ((await ws.stat('d/sub/two')) !== null)
          fail('removing a directory must remove what is below it');
        await rejectsWith(ws.remove('nothing'), 'not_found', 'removing a missing path');
      },
    },
    {
      name: 'preserves files when stat, remove or rename is cancelled',
      async run() {
        const ws = await create();
        const { version } = await ws.write('d/f', 'keep');
        const reason = new Error('cancelled');
        const signal = AbortSignal.abort(reason);
        for (const operation of [
          () => ws.stat('d/f', signal),
          () => ws.rename('d/f', 'moved', signal),
          () => ws.remove('d', signal),
        ]) {
          try {
            await operation();
          } catch (error) {
            if (error === reason) continue;
            throw error;
          }
          fail('a cancelled operation must reject with the signal reason');
        }
        if (
          (await ws.stat('d/f'))?.version !== version ||
          (await ws.read('d/f')) !== 'keep' ||
          (await ws.stat('moved')) !== null
        )
          fail('cancelled operations must preserve the original path, version and contents');
      },
    },
    {
      name: 'bounds reads',
      async run() {
        const ws = await create();
        await ws.write('big', 'x'.repeat(100));
        await rejectsWith(ws.read('big', { maxBytes: 10 }), 'too_large', 'reading past maxBytes');
        await rejectsWith(ws.read('nope'), 'not_found', 'reading a missing file');
      },
    },
  ];
}

/** A durable run as `durableStepConformance` drives it. */
export interface DurableStepSubject {
  /** The step for the run. */
  readonly step: DurableStep;
  /**
   * A step for the same run after a simulated crash and restart: it keeps what was recorded and
   * nothing else. Each call restarts from the step returned last.
   */
  restart(): DurableStep | Promise<DurableStep>;
  /** Delivers an event to the run, as the engine's own event API would. */
  send(type: string, payload: Json): void | Promise<void>;
}

/**
 * Checks every `DurableStep` should pass. `create` returns a new, empty run each time. The checks
 * use short real timeouts (tens of milliseconds) and never wait on a sleep in the future.
 */
export function durableStepConformance(
  create: () => DurableStepSubject | Promise<DurableStepSubject>,
): ConformanceCase[] {
  const fail = (message: string): never => {
    throw new Error(`DurableStep contract: ${message}`);
  };
  const rejects = async (work: Promise<unknown>, what: string): Promise<void> => {
    try {
      await work;
    } catch {
      return;
    }
    fail(`${what} must reject`);
  };
  const counter = (): { count: () => number; fn: <T>(value: T) => () => Promise<T> } => {
    let n = 0;
    return {
      count: () => n,
      fn: (value) => async () => {
        n++;
        return value;
      },
    };
  };
  return [
    {
      name: 'runs a step once and returns its recorded result after a restart',
      async run() {
        const subject = await create();
        const runs = counter();
        const first = await subject.step.do('charge', runs.fn({ id: 'ch_1', amount: 5 }));
        if (JSON.stringify(first) !== '{"id":"ch_1","amount":5}') fail('do must return the result');
        const again = await subject.step.do('charge', runs.fn({ id: 'ch_2', amount: 9 }));
        if ((again as { id: string }).id !== 'ch_1') fail('a completed step must not run again');
        const replay = await subject.restart();
        const replayed = await replay.do('charge', runs.fn({ id: 'ch_3', amount: 1 }));
        if ((replayed as { id: string }).id !== 'ch_1')
          fail('a completed step must return its recorded result after a restart');
        if (runs.count() !== 1) fail(`the step ran ${runs.count()} times, not once`);
      },
    },
    {
      name: 'keeps steps with different names apart',
      async run() {
        const subject = await create();
        const a = await subject.step.do('a', async () => 'A');
        const b = await subject.step.do('b', async () => 'B');
        if (a !== 'A' || b !== 'B') fail('each name must record its own result');
      },
    },
    {
      name: 'records null results',
      async run() {
        const subject = await create();
        const runs = counter();
        await subject.step.do('nothing', runs.fn(null));
        const replay = await subject.restart();
        if ((await replay.do('nothing', runs.fn(null))) !== null) fail('null must round-trip');
        if (runs.count() !== 1) fail('a step that returned null must count as completed');
      },
    },
    {
      name: 'returns copies, so changing a result does not change the record',
      async run() {
        const subject = await create();
        const value = (await subject.step.do('list', async () => [1, 2])) as number[];
        value.push(3);
        const again = (await subject.step.do('list', async () => [9])) as number[];
        if (again.length !== 2) fail('the recorded result must not share memory with the caller');
      },
    },
    {
      name: 'does not record a step that failed, so it runs again after a restart',
      async run() {
        const subject = await create();
        await rejects(
          subject.step.do('flaky', async () => {
            throw new Error('down');
          }),
          'a step whose function throws',
        );
        const replay = await subject.restart();
        if ((await replay.do('flaky', async () => 'up')) !== 'up')
          fail('a failed step must run again');
      },
    },
    {
      name: 'retries with increasing attempt numbers, starting at 1',
      async run() {
        const subject = await create();
        const attempts: number[] = [];
        const value = await subject.step.do(
          'retry',
          async ({ attempt }) => {
            attempts.push(attempt);
            if (attempt < 3) throw new Error(`attempt ${attempt} failed`);
            return 'ok';
          },
          { retries: { limit: 2, delayMs: 1 } },
        );
        if (value !== 'ok') fail('a retried step must return the successful result');
        if (attempts.join(',') !== '1,2,3')
          fail(`attempts must be 1,2,3, got ${attempts.join(',')}`);
        await rejects(
          subject.step.do(
            'exhausted',
            async () => {
              throw new Error('always');
            },
            { retries: { limit: 1, delayMs: 1 } },
          ),
          'a step that fails past its retry limit',
        );
      },
    },
    {
      name: 'fails an attempt that runs past timeoutMs',
      async run() {
        const subject = await create();
        await rejects(
          subject.step.do('hang', () => new Promise<Json>(() => undefined), { timeoutMs: 20 }),
          'an attempt past its timeout',
        );
      },
    },
    {
      name: 'returns from sleepUntil a time already past, once',
      async run() {
        const subject = await create();
        await subject.step.sleepUntil('nap', 0);
        const replay = await subject.restart();
        await replay.sleepUntil('nap', 0);
      },
    },
    {
      name: 'delivers an event sent before or after the wait, and records it',
      async run() {
        const subject = await create();
        const waiting = subject.step.waitForEvent<Json>('approval', {
          type: 'approved',
          timeoutMs: 5_000,
        });
        await subject.send('approved', { by: 'ada' });
        if (((await waiting) as { by: string }).by !== 'ada')
          fail('the waiting step must get the event');
        await subject.send('early', 1);
        if ((await subject.step.waitForEvent('later', { type: 'early', timeoutMs: 5_000 })) !== 1)
          fail('an event sent before the wait must be kept for it');
        const replay = await subject.restart();
        const replayed = await replay.waitForEvent<Json>('approval', {
          type: 'approved',
          timeoutMs: 20,
        });
        if ((replayed as { by: string }).by !== 'ada')
          fail('a received event must be returned after a restart without waiting');
      },
    },
    {
      name: 'delivers the next event to a live waiter after a timeout',
      async run() {
        const subject = await create();
        await rejects(
          subject.step.waitForEvent('expired', { type: 'ready', timeoutMs: 10 }),
          'an expired wait',
        );
        const live = subject.step.waitForEvent('live', { type: 'ready', timeoutMs: 2_000 });
        await subject.send('ready', 42);
        if ((await live) !== 42) fail('the expired waiter must not consume the event');
      },
    },
    {
      name: 'fails a wait for an event that never comes',
      async run() {
        const subject = await create();
        await rejects(
          subject.step.waitForEvent('never', { type: 'nothing', timeoutMs: 20 }),
          'a wait past its timeout',
        );
      },
    },
  ];
}

/** The fixture query must match at least two entries in the supplied provider. */
export function webSearchProviderConformance(
  create: () => WebSearchProvider | Promise<WebSearchProvider>,
  query: string,
): ConformanceCase[] {
  return [
    {
      name: 'returns matching result fields within the requested limit',
      async run() {
        const provider = await create();
        const signal = new AbortController().signal;
        for (const limit of [1, 2]) {
          const rows = await provider.search(query, { limit, signal });
          if (!Array.isArray(rows) || rows.length !== limit)
            throw new Error('Provider must honor the requested result limit.');
          for (const row of rows) {
            if (
              typeof row?.title !== 'string' ||
              typeof row.snippet !== 'string' ||
              typeof row.url !== 'string'
            )
              throw new Error('Invalid provider result fields.');
            const url = URL.parse(row.url);
            if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
              throw new Error('Invalid provider result URL.');
          }
        }
      },
    },
    {
      name: 'rejects an already aborted search',
      async run() {
        const provider = await create();
        try {
          await provider.search(query, { limit: 1, signal: AbortSignal.abort() });
        } catch {
          return;
        }
        throw new Error('Provider ignored an aborted signal.');
      },
    },
  ];
}

/** Supply a successful command whose output starts with four ASCII bytes. */
export function shellConformance(
  create: () => Shell,
  command: string | readonly string[],
): ConformanceCase[] {
  return [
    {
      name: 'caps combined output even when the progress observer throws',
      async run() {
        const result = await create().exec(command, {
          timeoutMs: 5000,
          maxOutputBytes: 3,
          onOutput() {
            throw new Error('observer failed');
          },
        });
        if (
          result.exitCode !== 0 ||
          result.timedOut ||
          !result.truncated ||
          new TextEncoder().encode(result.output).length !== 3
        )
          throw new Error('Shell did not cap output at three bytes.');
      },
    },
    {
      name: 'rejects a cancelled command with the abort reason',
      async run() {
        const signal = AbortSignal.abort(new Error('cancelled'));
        try {
          await create().exec(command, { timeoutMs: 5000, maxOutputBytes: 4, signal });
        } catch (error) {
          if (error === signal.reason) return;
          throw error;
        }
        throw new Error('Shell ignored cancellation.');
      },
    },
  ];
}
