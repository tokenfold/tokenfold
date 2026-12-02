import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { FunctionTool, type ToolContext } from '@tokenfold/agent';
import { CodemodeTool, type ScriptHost } from '@tokenfold/runtime';
import { s } from '@tokenfold/schema';
import type { Json } from '@tokenfold/util';
import { QuickJsEngine, ScriptError } from '../src/index.ts';

const wasmPath = new URL('../node_modules/quickjs-wasi/quickjs.wasm', import.meta.url);
const engine = new QuickJsEngine({ wasm: () => readFile(wasmPath) });

function host(
  tools: Record<string, (input: Json) => Promise<Json>> = {},
): ScriptHost & { printed: unknown[] } {
  const printed: unknown[] = [];
  return {
    printed,
    tools: Object.keys(tools),
    print: (value) => void printed.push(value),
    call: async (name, input) => {
      const tool = tools[name];
      if (tool === undefined) throw new Error(`Unknown tool: ${name}`);
      return tool(input);
    },
  };
}

const run = (
  script: string,
  h: ScriptHost = host(),
  extra: { seed?: number; startedAt?: number; ms?: number; signal?: AbortSignal } = {},
) =>
  engine.run(script, h, {
    deadline: Date.now() + (extra.ms ?? 2000),
    signal: extra.signal ?? new AbortController().signal,
    ...(extra.seed === undefined ? {} : { seed: extra.seed }),
    ...(extra.startedAt === undefined ? {} : { startedAt: extra.startedAt }),
  });

describe('QuickJsEngine', () => {
  it('returns a JSON value and prints', async () => {
    const h = host();
    const result = await run(
      'print("hi"); console.log("a", 1, { b: 2 }); return { sum: 1 + 2, list: [1, "x"], gone: undefined };',
      h,
    );
    assert.deepEqual(result, { sum: 3, list: [1, 'x'] });
    assert.deepEqual(h.printed, ['hi', 'a 1 {"b":2}']);
    assert.equal(await run('return undefined;'), null);
  });

  it('calls tools through the host, as tools.<name> and call(name)', async () => {
    const h = host({
      add: async (input) =>
        (input as { a: number; b: number }).a + (input as { a: number; b: number }).b,
      fail: async () => {
        throw new Error('the tool broke');
      },
    });
    const result = await run(
      `const x = await tools.add({ a: 2, b: 3 });
       const [y, z] = await Promise.all([call('add', { a: x, b: 1 }), tools.add({ a: 10, b: 10 })]);
       let caught = '';
       try { await tools.fail(); } catch (e) { caught = e.message; }
       return { x, y, z, caught };`,
      h,
    );
    assert.deepEqual(result, { x: 5, y: 6, z: 20, caught: 'the tool broke' });
  });

  it('reports syntax and runtime errors with script line numbers', async () => {
    await assert.rejects(
      run('return 1 +;'),
      (e: unknown) => e instanceof ScriptError && /SyntaxError/.test(e.message),
    );
    await assert.rejects(
      run('const a = 1;\nnull.x;'),
      (e: unknown) => e instanceof ScriptError && /TypeError.*\(line 2:\d+\)/.test(e.message),
    );
    await assert.rejects(run('throw new RangeError("bad value");'), /RangeError: bad value/);
  });

  it('interrupts a script that runs past its deadline', async () => {
    const started = Date.now();
    await assert.rejects(
      run('while (true) {}', host(), { ms: 100 }),
      (e: unknown) => e instanceof ScriptError,
    );
    assert.ok(Date.now() - started < 2000);
  });

  it('abandons a script waiting on a tool when the signal aborts', async () => {
    const controller = new AbortController();
    const h = host({ wait: () => new Promise(() => undefined) });
    const pending = run('await tools.wait(); return 1;', h, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error('user stop')), 20);
    await assert.rejects(pending, /user stop/);
  });

  it('fails at once on a promise nothing can settle', async () => {
    const started = Date.now();
    await assert.rejects(
      run('await new Promise(() => {}); return 1;', host(), { ms: 5000 }),
      /can never finish/,
    );
    assert.ok(Date.now() - started < 1000);
  });

  it('replays the same randomness and time for the same seed', async () => {
    const script = 'return { r: [Math.random(), Math.random()], now: Date.now() };';
    const a = (await run(script, host(), { seed: 42, startedAt: 1_700_000_000_000 })) as {
      r: number[];
      now: number;
    };
    const b = (await run(script, host(), { seed: 42, startedAt: 1_700_000_000_000 })) as {
      r: number[];
      now: number;
    };
    const c = (await run(script, host(), { seed: 43, startedAt: 1_700_000_000_000 })) as {
      r: number[];
      now: number;
    };
    assert.deepEqual(a, b);
    assert.notDeepEqual(a.r, c.r);
    assert.equal(a.now, 1_700_000_000_000);
  });

  it('has no I/O of its own and caps memory and printing', async () => {
    assert.deepEqual(
      await run('return [typeof fetch, typeof require, typeof process, typeof setTimeout];'),
      ['undefined', 'undefined', 'undefined', 'undefined'],
    );
    const small = new QuickJsEngine({
      wasm: () => readFile(wasmPath),
      memoryLimitBytes: 2 * 1024 * 1024,
    });
    await assert.rejects(
      small.run('const a = []; for (;;) a.push("x".repeat(10000));', host(), {
        deadline: Date.now() + 5000,
        signal: new AbortController().signal,
      }),
      /memory/i,
    );
    const quiet = new QuickJsEngine({ wasm: () => readFile(wasmPath), maxPrints: 2 });
    const h = host();
    await assert.rejects(
      quiet.run('print(1); print(2); print(3);', h, {
        deadline: Date.now() + 2000,
        signal: new AbortController().signal,
      }),
      /printed more than 2/,
    );
  });

  it('validates its options', () => {
    assert.throws(() => new QuickJsEngine({} as never), /wasm is required/);
    assert.throws(
      () => new QuickJsEngine({ wasm: new Uint8Array(), maxStackBytes: 1 }),
      /maxStackBytes/,
    );
  });
});

describe('with CodemodeTool', () => {
  it('runs a model-written script that calls tools through the gate', async () => {
    const add = new FunctionTool({
      name: 'add',
      description: 'Add two numbers',
      input: s.object({ a: s.number(), b: s.number() }),
      run: async ({ a, b }) => ({
        content: [{ type: 'text', text: String(a + b) }],
        structured: a + b,
      }),
    });
    const secret = new FunctionTool({
      name: 'secret',
      description: 'Secret',
      input: s.object({}),
      run: async () => 'classified',
    });
    const tool = new CodemodeTool({
      engine,
      tools: [add, secret],
      gate: {
        check: async (call) =>
          call.name === 'secret' ? { allow: false, reason: 'Not for scripts.' } : { allow: true },
      },
    });
    const ctx: ToolContext = {
      callId: 'c1',
      operationId: 'thread:c1',
      signal: new AbortController().signal,
      progress: () => undefined,
      endRun: () => undefined,
      stopRun: () => undefined,
    };
    const script = `
      const total = await tools.add({ a: 20, b: 22 });
      let refused = '';
      try { await tools.secret({}); } catch (e) { refused = e.message; }
      print('total', total);
      return { total, refused };`;
    const result = await tool.execute(tool.parse({ script }), ctx);
    assert.deepEqual(result.structured, { total: 42, refused: 'Not for scripts.' });
    const first = result.content[0];
    assert.match(first?.type === 'text' ? first.text : '', /total 42/);
  });
});
