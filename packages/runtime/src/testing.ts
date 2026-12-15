import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';
// Test helpers: a script engine that runs functions, and conformance checks for `Workspace` and
// `DurableStep`.

import {
  type Clock,
  type Json,
  ManualClock,
  raceAbort,
  requireInteger,
  SystemClock,
  TokenfoldError,
} from '@tokenfold/util';
import type { DurableTranscript, PromptLock } from './durable-agent.ts';
import type { DurableStep } from './durable-step.ts';
import type { ScriptEngine, ScriptHost, ScriptRunOptions } from './script-engine.ts';
import type { Shell } from './shell.ts';
import type { WebSearchProvider } from './web-search.ts';
import type { Workspace } from './workspace.ts';
import { WorkspaceError } from './workspace-error.ts';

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
    const overdue = new TokenfoldError('script_timeout', 'The script ran past its deadline.');
    if (!Number.isFinite(remaining) || remaining <= 0) throw overdue;
    if (this.runs.length >= this.#maxRuns) this.runs.shift();
    this.runs.push({ script, options });
    const fn = this.#scripts.get(script);
    if (fn === undefined)
      throw new TokenfoldError(
        'unknown_script',
        'SyntaxError: FakeScriptEngine has no matching script.',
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
export type { ConformanceCase } from '@tokenfold/util/testing';

/**
 * Supply a script that returns [virtual start time, a seeded random number], and one that
 * awaits host.call("wait", {}). Engines may use any script language.
 *
 * `busy`, when given, is a script that prints once and then computes forever without yielding,
 * such as `print(1); while (true) {}`. It checks that the engine interrupts running code at its
 * deadline and when the signal aborts. Leave it out only for an engine that never runs code
 * synchronously, such as `FakeScriptEngine`.
 */
export function scriptEngineConformance(
  create: (signal?: AbortSignal) => ScriptEngine | Promise<ScriptEngine>,
  scripts: { replay: string; wait: string; busy?: string },
): ConformanceCase[] {
  const host: ScriptHost = {
    tools: ['wait'],
    print: () => undefined,
    call: async () => {
      throw new Error('Unexpected tool call.');
    },
  };
  return conformanceCases([
    {
      name: 'replays time and randomness with a seed',
      async run(signal) {
        const engine = await create(signal);
        const clock = new ManualClock();
        const options = { clock, deadline: 10_000, signal, seed: 42 };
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
          throw new TokenfoldError(
            'conformance_failed',
            'Seeded runs must reproduce the virtual time and random value.',
          );
      },
    },
    ...(['abort', 'deadline'] as const).map((stop) => ({
      name: `stops a pending tool call on ${stop}`,
      async run(signal: AbortSignal): Promise<void> {
        const engine = await create(signal);
        const clock = new ManualClock();
        const controller = new AbortController();
        const entered = Promise.withResolvers<AbortSignal>();
        const release = Promise.withResolvers<Json>();
        const watchdog = new AbortController();
        const timeout = new SystemClock().sleep(5_000, watchdog.signal).then(() => {
          throw new TokenfoldError(
            'conformance_failed',
            'ScriptEngine conformance case timed out.',
          );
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
            { clock, deadline: 10_000, signal: AbortSignal.any([signal, controller.signal]) },
          );
          const settled = work.then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
          );
          const callSignal = await Promise.race([
            entered.promise,
            timeout,
            settled.then(() => {
              throw new TokenfoldError(
                'conformance_failed',
                'Script ended before its pending tool call could be stopped.',
              );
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
            throw new TokenfoldError(
              'conformance_failed',
              `Engine must reject and cancel pending host calls on ${stop}.`,
            );
        } finally {
          watchdog.abort();
          controller.abort();
          release.resolve(null);
        }
      },
    })),
    ...(scripts.busy === undefined
      ? []
      : (['abort', 'deadline'] as const).map((stop) => ({
          name: `interrupts a busy script on ${stop}`,
          async run(signal: AbortSignal): Promise<void> {
            const busy = scripts.busy!;
            const engine = await create(signal);
            const controller = new AbortController();
            const reason = new Error('busy script cancelled');
            const started = performance.now();
            let outcome: { ok: true } | { ok: false; error: unknown };
            try {
              await engine.run(
                busy,
                {
                  ...host,
                  print: () => {
                    if (stop === 'abort') controller.abort(reason);
                  },
                },
                {
                  deadline: Date.now() + (stop === 'abort' ? 60_000 : 100),
                  signal: AbortSignal.any([signal, controller.signal]),
                },
              );
              outcome = { ok: true };
            } catch (error) {
              outcome = { ok: false, error };
            }
            const elapsed = performance.now() - started;
            if (outcome.ok || (stop === 'abort' && outcome.error !== reason))
              throw new TokenfoldError(
                'conformance_failed',
                `Engine must reject a busy script on ${stop}.`,
              );
            if (elapsed > 5_000)
              throw new TokenfoldError(
                'conformance_failed',
                `Engine took ${Math.round(elapsed)} ms to stop a busy script.`,
              );
          },
        }))),
  ]);
}

/** Checks prompt deduplication and tool-result ordering on a fresh durable transcript. */
export function durableTranscriptConformance(
  create: (signal?: AbortSignal) => DurableTranscript | Promise<DurableTranscript>,
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'closes unanswered calls only when appending a new prompt',
      async run(signal) {
        const store = await create(signal);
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
          throw new TokenfoldError('conformance_failed', 'A retry changed its unfinished turn.');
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
          throw new TokenfoldError(
            'conformance_failed',
            'A new prompt must follow a result for every outstanding tool call.',
          );
      },
    },
  ]);
}

/** Checks retry ownership and acknowledgement ordering on a fresh transcript lock. */
export function promptLockConformance(
  create: (signal?: AbortSignal) => PromptLock | Promise<PromptLock>,
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'retains an interrupted prompt until its matching completion',
      async run(signal) {
        const lock = await create(signal);
        const interrupted = new Error('interrupted');
        try {
          await lock.run(
            'first',
            async () => {
              throw interrupted;
            },
            signal,
          );
          throw new TokenfoldError(
            'conformance_failed',
            'The lock must propagate callback failure.',
          );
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
        if (!refused || entered)
          throw new TokenfoldError(
            'conformance_failed',
            'A different prompt entered before recovery.',
          );
        await lock.run('first', async () => undefined, signal);
        await lock.complete('first', signal);
        const value = await lock.run('second', async () => 2, signal);
        if (value !== 2)
          throw new TokenfoldError(
            'conformance_failed',
            'The next prompt must run after completion.',
          );
        await lock.complete('second', signal);
      },
    },
  ]);
}

/** Checks every `Workspace` should pass. `create` returns an empty workspace with room for at least 100 files and 1 MiB. */
export function workspaceConformance(
  create: (signal?: AbortSignal) => Workspace | Promise<Workspace>,
): ConformanceCase[] {
  const fail = (message: string): never => {
    throw new TokenfoldError('conformance_failed', `Workspace contract: ${message}`);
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
  return conformanceCases([
    {
      name: 'writes and reads text and bytes',
      async run(signal) {
        const ws = await create(signal);
        await ws.write('a/b.txt', 'héllo', { signal });
        if ((await ws.read('a/b.txt', { signal })) !== 'héllo') fail('text must round-trip');
        await ws.write('bin', new Uint8Array([0, 255]), { signal });
        const bytes = await ws.readBytes('bin', { signal });
        if (bytes.length !== 2 || bytes[1] !== 255) fail('bytes must round-trip');
      },
    },
    {
      name: 'normalizes paths and refuses escapes',
      async run(signal) {
        const ws = await create(signal);
        await ws.write('./x//y.txt', '1', { signal });
        if ((await ws.read('x/y.txt', { signal })) !== '1')
          fail('equivalent paths must name the same file');
        await rejectsWith(ws.read('../etc/passwd', { signal }), 'invalid_path', 'a .. path');
        await rejectsWith(ws.write('/abs', 'x', { signal }), 'invalid_path', 'an absolute path');
        await rejectsWith(ws.write('a\u0000b', 'x', { signal }), 'invalid_path', 'a path with NUL');
      },
    },
    {
      name: 'enforces expected versions',
      async run(signal) {
        const ws = await create(signal);
        const { version } = await ws.write('f', 'one', { signal });
        await rejectsWith(
          ws.write('f', 'x', { signal, expectedVersion: null }),
          'conflict',
          'creating an existing file',
        );
        await ws.write('f', 'two', { signal, expectedVersion: version });
        await rejectsWith(
          ws.write('f', 'three', { signal, expectedVersion: version }),
          'conflict',
          'writing a stale version',
        );
        const stat = await ws.stat('f', signal);
        if (stat?.type !== 'file' || stat.version === version)
          fail('a write must change the version');
      },
    },
    {
      name: 'lists, stats, removes and renames',
      async run(signal) {
        const ws = await create(signal);
        await ws.write('d/one', '1', { signal });
        await ws.write('d/sub/two', '22', { signal });
        const top = (await ws.list('d', { signal })).map((e) => `${e.type}:${e.path}`).sort();
        if (JSON.stringify(top) !== JSON.stringify(['dir:d/sub', 'file:d/one']))
          fail(`list must show direct children, got ${top}`);
        const all = (await ws.list('', { signal, recursive: true }))
          .filter((e) => e.type === 'file')
          .map((e) => e.path)
          .sort();
        if (JSON.stringify(all) !== JSON.stringify(['d/one', 'd/sub/two']))
          fail('a recursive list must show every file');
        if ((await ws.stat('d', signal))?.type !== 'dir')
          fail('a directory with files must stat as a directory');
        if ((await ws.stat('missing', signal)) !== null) fail('a missing path must stat as null');
        await ws.rename('d/one', 'e/one', signal);
        if (
          (await ws.read('e/one', { signal })) !== '1' ||
          (await ws.stat('d/one', signal)) !== null
        )
          fail('rename must move the file');
        await ws.remove('d', signal);
        if ((await ws.stat('d/sub/two', signal)) !== null)
          fail('removing a directory must remove what is below it');
        await rejectsWith(ws.remove('nothing', signal), 'not_found', 'removing a missing path');
      },
    },
    {
      name: 'lists min(limit, total) entries',
      async run(signal) {
        const ws = await create(signal);
        for (const path of ['a/1', 'a/2', 'a/sub/3', 'b', 'c/4'])
          await ws.write(path, 'x', { signal });
        const count = async (path: string, recursive: boolean): Promise<number> =>
          (await ws.list(path, { signal, recursive })).length;
        for (const [path, recursive] of [
          ['', true],
          ['', false],
          ['a', true],
        ] as const) {
          const total = await count(path, recursive);
          for (let limit = 1; limit <= total + 1; limit++) {
            const entries = await ws.list(path, { signal, recursive, limit });
            if (entries.length !== Math.min(limit, total))
              fail(
                `list(${JSON.stringify(path)}, { recursive: ${recursive}, limit: ${limit} }) must return ${Math.min(limit, total)} entries, got ${entries.length}`,
              );
          }
        }
        if ((await count('', true)) !== 8) fail('a recursive list must include every file and dir');
      },
    },
    {
      name: 'preserves files when stat, remove or rename is cancelled',
      async run(signal) {
        const ws = await create(signal);
        const { version } = await ws.write('d/f', 'keep', { signal });
        const reason = new Error('cancelled');
        const aborted = AbortSignal.abort(reason);
        for (const operation of [
          () => ws.stat('d/f', aborted),
          () => ws.rename('d/f', 'moved', aborted),
          () => ws.remove('d', aborted),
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
          (await ws.stat('d/f', signal))?.version !== version ||
          (await ws.read('d/f', { signal })) !== 'keep' ||
          (await ws.stat('moved', signal)) !== null
        )
          fail('cancelled operations must preserve the original path, version and contents');
      },
    },
    {
      name: 'bounds reads',
      async run(signal) {
        const ws = await create(signal);
        await ws.write('big', 'x'.repeat(100), { signal });
        await rejectsWith(
          ws.read('big', { signal, maxBytes: 10 }),
          'too_large',
          'reading past maxBytes',
        );
        await rejectsWith(ws.read('nope', { signal }), 'not_found', 'reading a missing file');
      },
    },
  ]);
}

/** A durable run as `durableStepConformance` drives it. */
export interface DurableStepSubject {
  /** The step for the run. */
  readonly step: DurableStep;
  /**
   * A step for the same run after a simulated crash and restart: it keeps what was recorded and
   * nothing else. Each call restarts from the step returned last.
   */
  restart(signal?: AbortSignal): DurableStep | Promise<DurableStep>;
  /** Delivers an event to the run, as the engine's own event API would. */
  send(type: string, payload: Json, signal?: AbortSignal): void | Promise<void>;
}

/**
 * Checks every `DurableStep` should pass. `create` returns a new, empty run each time. The checks
 * use short real timeouts (tens of milliseconds) and never wait on a sleep in the future.
 */
export function durableStepConformance(
  create: (signal?: AbortSignal) => DurableStepSubject | Promise<DurableStepSubject>,
): ConformanceCase[] {
  const fail = (message: string): never => {
    throw new TokenfoldError('conformance_failed', `DurableStep contract: ${message}`);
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
  return conformanceCases([
    {
      name: 'runs a step once and returns its recorded result after a restart',
      async run(signal) {
        const subject = await create(signal);
        const runs = counter();
        const first = await subject.step.do('charge', runs.fn({ id: 'ch_1', amount: 5 }), {
          signal,
        });
        if (JSON.stringify(first) !== '{"id":"ch_1","amount":5}') fail('do must return the result');
        const again = await subject.step.do('charge', runs.fn({ id: 'ch_2', amount: 9 }), {
          signal,
        });
        if ((again as { id: string }).id !== 'ch_1') fail('a completed step must not run again');
        const replay = await subject.restart(signal);
        const replayed = await replay.do('charge', runs.fn({ id: 'ch_3', amount: 1 }), { signal });
        if ((replayed as { id: string }).id !== 'ch_1')
          fail('a completed step must return its recorded result after a restart');
        if (runs.count() !== 1) fail(`the step ran ${runs.count()} times, not once`);
      },
    },
    {
      name: 'keeps steps with different names apart',
      async run(signal) {
        const subject = await create(signal);
        const a = await subject.step.do('a', async () => 'A', { signal });
        const b = await subject.step.do('b', async () => 'B', { signal });
        if (a !== 'A' || b !== 'B') fail('each name must record its own result');
      },
    },
    {
      name: 'records null results',
      async run(signal) {
        const subject = await create(signal);
        const runs = counter();
        await subject.step.do('nothing', runs.fn(null), { signal });
        const replay = await subject.restart(signal);
        if ((await replay.do('nothing', runs.fn(null), { signal })) !== null)
          fail('null must round-trip');
        if (runs.count() !== 1) fail('a step that returned null must count as completed');
      },
    },
    {
      name: 'returns copies, so changing a result does not change the record',
      async run(signal) {
        const subject = await create(signal);
        const value = (await subject.step.do('list', async () => [1, 2], { signal })) as number[];
        value.push(3);
        const again = (await subject.step.do('list', async () => [9], { signal })) as number[];
        if (again.length !== 2) fail('the recorded result must not share memory with the caller');
      },
    },
    {
      name: 'does not record a step that failed, so it runs again after a restart',
      async run(signal) {
        const subject = await create(signal);
        await rejects(
          subject.step.do(
            'flaky',
            async () => {
              throw new Error('down');
            },
            { signal },
          ),
          'a step whose function throws',
        );
        const replay = await subject.restart(signal);
        if ((await replay.do('flaky', async () => 'up', { signal })) !== 'up')
          fail('a failed step must run again');
      },
    },
    {
      name: 'retries with increasing attempt numbers, starting at 1',
      async run(signal) {
        const subject = await create(signal);
        const attempts: number[] = [];
        const value = await subject.step.do(
          'retry',
          async ({ attempt }) => {
            attempts.push(attempt);
            if (attempt < 3) throw new Error(`attempt ${attempt} failed`);
            return 'ok';
          },
          { retries: { limit: 2, delayMs: 1 }, signal },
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
            { retries: { limit: 1, delayMs: 1 }, signal },
          ),
          'a step that fails past its retry limit',
        );
      },
    },
    {
      name: 'fails an attempt that runs past timeoutMs',
      async run(signal) {
        const subject = await create(signal);
        await rejects(
          subject.step.do('hang', () => new Promise<Json>(() => undefined), {
            timeoutMs: 20,
            signal,
          }),
          'an attempt past its timeout',
        );
      },
    },
    {
      name: 'returns from sleepUntil a time already past, once',
      async run(signal) {
        const subject = await create(signal);
        await subject.step.sleepUntil('nap', 0, signal);
        const replay = await subject.restart(signal);
        await replay.sleepUntil('nap', 0, signal);
      },
    },
    {
      name: 'delivers an event sent before or after the wait, and records it',
      async run(signal) {
        const subject = await create(signal);
        const waiting = subject.step.waitForEvent<Json>('approval', {
          type: 'approved',
          timeoutMs: 5_000,
          signal,
        });
        await subject.send('approved', { by: 'ada' }, signal);
        if (((await waiting) as { by: string }).by !== 'ada')
          fail('the waiting step must get the event');
        await subject.send('early', 1, signal);
        if (
          (await subject.step.waitForEvent('later', {
            type: 'early',
            timeoutMs: 5_000,
            signal,
          })) !== 1
        )
          fail('an event sent before the wait must be kept for it');
        const replay = await subject.restart(signal);
        const replayed = await replay.waitForEvent<Json>('approval', {
          type: 'approved',
          timeoutMs: 20,
          signal,
        });
        if ((replayed as { by: string }).by !== 'ada')
          fail('a received event must be returned after a restart without waiting');
      },
    },
    {
      name: 'delivers the next event to a live waiter after a timeout',
      async run(signal) {
        const subject = await create(signal);
        await rejects(
          subject.step.waitForEvent('expired', { type: 'ready', timeoutMs: 10, signal }),
          'an expired wait',
        );
        const live = subject.step.waitForEvent('live', { type: 'ready', timeoutMs: 2_000, signal });
        await subject.send('ready', 42, signal);
        if ((await live) !== 42) fail('the expired waiter must not consume the event');
      },
    },
    {
      name: 'fails a wait for an event that never comes',
      async run(signal) {
        const subject = await create(signal);
        await rejects(
          subject.step.waitForEvent('never', { type: 'nothing', timeoutMs: 20, signal }),
          'a wait past its timeout',
        );
      },
    },
    {
      name: 'rejects a cancelled step with the signal reason and runs it again later',
      async run(signal) {
        const subject = await create(signal);
        const controller = new AbortController();
        const reason = new Error('cancelled');
        let seen: AbortSignal | undefined;
        const work = subject.step.do(
          'cancel',
          ({ signal: active }) => {
            seen = active;
            return new Promise<Json>((_resolve, reject) =>
              active.addEventListener('abort', () => reject(active.reason), { once: true }),
            );
          },
          { signal: AbortSignal.any([signal, controller.signal]) },
        );
        controller.abort(reason);
        try {
          await work;
          fail('a cancelled step must reject');
        } catch (error) {
          if (error !== reason) fail('a cancelled step must reject with the signal reason');
        }
        if (seen?.aborted !== true) fail('the callback signal must abort with the caller');
        const wait = subject.step.waitForEvent('cancelled-wait', {
          type: 'never',
          timeoutMs: 5_000,
          signal: AbortSignal.abort(reason),
        });
        try {
          await wait;
          fail('a cancelled wait must reject');
        } catch (error) {
          if (error !== reason) fail('a cancelled wait must reject with the signal reason');
        }
        const replay = await subject.restart(signal);
        if ((await replay.do('cancel', async () => 'again', { signal })) !== 'again')
          fail('a cancelled step must not be recorded');
      },
    },
  ]);
}

/** The fixture query must match at least two entries in the supplied provider. */
export function webSearchProviderConformance(
  create: (signal?: AbortSignal) => WebSearchProvider | Promise<WebSearchProvider>,
  query: string,
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'returns matching result fields within the requested limit',
      async run(signal) {
        const provider = await create(signal);
        for (const limit of [1, 2]) {
          const rows = await provider.search(query, { limit, signal });
          if (!Array.isArray(rows) || rows.length !== limit)
            throw new TokenfoldError(
              'conformance_failed',
              'Provider must honor the requested result limit.',
            );
          for (const row of rows) {
            if (
              typeof row?.title !== 'string' ||
              typeof row.snippet !== 'string' ||
              typeof row.url !== 'string'
            )
              throw new TokenfoldError('conformance_failed', 'Invalid provider result fields.');
            const url = URL.parse(row.url);
            if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
              throw new TokenfoldError('conformance_failed', 'Invalid provider result URL.');
          }
        }
      },
    },
    {
      name: 'rejects an already aborted search',
      async run(signal) {
        const provider = await create(signal);
        try {
          await provider.search(query, { limit: 1, signal: AbortSignal.abort() });
        } catch {
          return;
        }
        throw new TokenfoldError('conformance_failed', 'Provider ignored an aborted signal.');
      },
    },
  ]);
}

/** Supply a successful command whose output starts with four ASCII bytes. */
export function shellConformance(
  create: (signal?: AbortSignal) => Shell,
  command: string | readonly string[],
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'caps combined output even when the progress observer throws',
      async run(signal) {
        const result = await create(signal).exec(command, {
          timeoutMs: 5000,
          signal,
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
          throw new TokenfoldError(
            'conformance_failed',
            'Shell did not cap output at three bytes.',
          );
      },
    },
    {
      name: 'rejects a cancelled command with the abort reason',
      async run(signal) {
        const aborted = AbortSignal.abort(new Error('cancelled'));
        try {
          await create(signal).exec(command, {
            timeoutMs: 5000,
            maxOutputBytes: 4,
            signal: aborted,
          });
        } catch (error) {
          if (error === aborted.reason) return;
          throw error;
        }
        throw new TokenfoldError('conformance_failed', 'Shell ignored cancellation.');
      },
    },
  ]);
}
