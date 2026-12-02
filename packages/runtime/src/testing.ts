// Test helpers: a script engine that runs functions, and conformance checks for `Workspace`.

import type { Json } from '@tokenfold/util';
import { WorkspaceError } from './errors.ts';
import type { ScriptEngine, ScriptHost, ScriptRunOptions } from './script-engine.ts';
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

  constructor(scripts: Readonly<Record<string, FakeScript>>) {
    this.#scripts = new Map(Object.entries(scripts));
  }

  async run(script: string, host: ScriptHost, options: ScriptRunOptions): Promise<Json> {
    options.signal.throwIfAborted();
    this.runs.push({ script, options });
    const fn = this.#scripts.get(script);
    if (fn === undefined)
      throw new Error(
        `SyntaxError: FakeScriptEngine has no script ${JSON.stringify(script.slice(0, 40))}.`,
      );
    const { promise: stopped, reject } = Promise.withResolvers<never>();
    const onAbort = (): void => reject(options.signal.reason);
    options.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(
      () => reject(new Error('The script ran past its deadline.')),
      Math.max(0, options.deadline - Date.now()),
    );
    try {
      return await Promise.race([fn(host, options), stopped]);
    } finally {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
    }
  }
}

/** One conformance check: throws when an implementation breaks its contract. */
export interface ConformanceCase {
  readonly name: string;
  run(): Promise<void>;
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
