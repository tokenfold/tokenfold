import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { FunctionTool, type ToolContext } from '@tokenfold/agent';
import { CodemodeTool, type ScriptHost } from '@tokenfold/runtime';
import { scriptEngineConformance } from '@tokenfold/runtime/testing';
import { s } from '@tokenfold/schema';
import { type Json, ManualClock } from '@tokenfold/util';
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
  for (const probe of scriptEngineConformance(() => engine, {
    replay: 'return [Date.now(), Math.random()]',
    wait: 'return await tools.wait({})',
    busy: 'print(1); while (true) {}',
  }))
    it(probe.name, probe.run);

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
    assert.deepEqual(result, { x: 5, y: 6, z: 20, caught: 'The tool call failed.' });
  });

  it('continues when the host print observer throws', async () => {
    const h = host();
    h.print = () => {
      throw new Error('private observer failure');
    };
    assert.equal(await run('print(1); return 2', h), 2);
  });

  it('keeps tools named call and print separate from the script helpers', async () => {
    const h = host({ call: async () => 1, print: async () => 2 });
    const result = await run(
      "print('hello'); return [await tools.call(), await tools.print(), await call('print')];",
      h,
    );
    assert.deepEqual(result, [1, 2, 2]);
    assert.deepEqual(h.printed, ['hello']);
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
    await assert.rejects(run('throw new RangeError("bad value");'), {
      message: /^RangeError(?: \(line 1:\d+\))?$/,
    });
  });

  it('skips loading when the deadline has already passed', async () => {
    let loads = 0;
    const cold = new QuickJsEngine({
      wasm: () => {
        loads++;
        return readFile(wasmPath);
      },
    });
    await assert.rejects(
      cold.run('return 1;', host(), {
        deadline: Date.now() - 1,
        signal: new AbortController().signal,
      }),
      /deadline/,
    );
    assert.equal(loads, 0);
  });

  for (const stop of ['abort', 'deadline']) {
    it(`honors ${stop} while a concurrent run waits for the same binary`, async () => {
      const module = await WebAssembly.compile(await readFile(wasmPath));
      const loading = Promise.withResolvers<WebAssembly.Module>();
      let loads = 0;
      const cold = new QuickJsEngine({
        wasm: () => {
          loads++;
          return loading.promise;
        },
      });
      const controller = new AbortController();
      const h = host();
      const run = cold.run('print(1);', h, {
        deadline: Date.now() + (stop === 'abort' ? 5000 : 20),
        signal: controller.signal,
      });
      const concurrent = cold.run('return 42;', host(), {
        deadline: Date.now() + 5000,
        signal: new AbortController().signal,
      });
      if (stop === 'abort') controller.abort(new Error('user stop'));
      const fallback = setTimeout(
        () => loading.reject(new Error('still waiting for the binary')),
        500,
      );
      try {
        await assert.rejects(run, stop === 'abort' ? /user stop/ : /deadline/);
      } finally {
        clearTimeout(fallback);
        loading.resolve(module);
        await concurrent.catch(() => undefined);
      }
      assert.equal(await concurrent, 42);
      assert.deepEqual(h.printed, []);
      assert.equal(loads, 1);
    });
  }

  it('rechecks the deadline after an early timer wake during startup', async () => {
    const clock = new ManualClock();
    let sleeps = 0;
    const result = await engine.run('return 7;', host(), {
      deadline: 10_000,
      signal: new AbortController().signal,
      clock: {
        now: () => clock.now(),
        sleep: (ms, signal) => (++sleeps === 1 ? Promise.resolve() : clock.sleep(ms, signal)),
      },
    });
    assert.equal(result, 7);
    assert.equal(sleeps, 2);
    assert.equal(clock.pending, 0);
  });

  it('aborts a cold load even when its clock has not settled the sleep', async () => {
    const loading = Promise.withResolvers<WebAssembly.Module>();
    const sleeping = Promise.withResolvers<void>();
    const cold = new QuickJsEngine({ wasm: () => loading.promise });
    const controller = new AbortController();
    const pending = cold.run('return 7;', host(), {
      deadline: 10_000,
      signal: controller.signal,
      clock: { now: () => 0, sleep: () => sleeping.promise },
    });
    controller.abort(new Error('caller cancelled'));
    const fallback = setTimeout(() => loading.reject(new Error('late loader failure')), 50);
    try {
      await assert.rejects(pending, (error) => error === controller.signal.reason);
    } finally {
      clearTimeout(fallback);
      loading.reject(new Error('loader stopped'));
      sleeping.resolve();
    }
  });

  it('waits for a tool when the deadline exceeds the maximum timer delay', async () => {
    const h = host({ wait: () => new Promise((resolve) => setTimeout(() => resolve(42), 20)) });
    assert.equal(await run('return await tools.wait();', h, { ms: 3_000_000_000 }), 42);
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

  it('honors an abort delivered by the final print', async () => {
    const controller = new AbortController();
    const h = host();
    h.print = () => controller.abort(new Error('user stop'));
    await assert.rejects(
      run('print(42); return 1;', h, { signal: controller.signal }),
      /user stop/,
    );
  });

  it('stops dispatching host callbacks when a print cancels the run', async () => {
    let calls = 0;
    const h = host({ count: async () => ++calls });
    const controller = new AbortController();
    h.print = (value) => {
      h.printed.push(value);
      controller.abort(new Error('stopped'));
    };
    await assert.rejects(
      run('print(1); tools.count(); print(2);', h, { signal: controller.signal }),
      /stopped/,
    );
    assert.deepEqual(h.printed, [1]);
    assert.equal(calls, 0);
  });

  it('refuses non-finite deadlines before loading the binary', async () => {
    let loads = 0;
    const cold = new QuickJsEngine({
      wasm: async () => {
        loads++;
        return readFile(wasmPath);
      },
    });
    for (const deadline of [NaN, Infinity]) {
      await assert.rejects(
        cold.run('return 1;', host(), { deadline, signal: new AbortController().signal }),
        RangeError,
      );
    }
    assert.equal(loads, 0);
  });

  it('reports a host result that fails to serialize', async () => {
    const h = host({
      result: async () => ({
        get value(): Json {
          throw new Error('value unavailable');
        },
      }),
    });
    await assert.rejects(
      run('return await tools.result();', h),
      /The tool result could not be serialized/,
    );
  });

  it('recognizes an idle script after a host call throws synchronously', async () => {
    const h = host();
    h.call = () => {
      throw new Error('tool unavailable');
    };
    await assert.rejects(
      run("try { await call('tool', {}); } catch {} await new Promise(() => {});", h),
      /can never finish/,
    );
  });

  for (const completion of ['return', 'deadline']) {
    it(`aborts an outstanding host call on script ${completion}`, async () => {
      let callSignal: AbortSignal | undefined;
      const h = host();
      h.call = (_name, _input, signal) => {
        callSignal = signal;
        return new Promise(() => undefined);
      };
      if (completion === 'return') assert.equal(await run("call('wait'); return 1;", h), 1);
      else await assert.rejects(run("await call('wait');", h, { ms: 200 }), /deadline/);
      assert.equal(callSignal?.aborted, true);
    });
  }

  it('fails at once on a promise nothing can settle', async () => {
    const started = Date.now();
    await assert.rejects(
      run('await new Promise(() => {}); return 1;', host(), { ms: 5000 }),
      /can never finish/,
    );
    assert.ok(Date.now() - started < 1000);
  });

  it('defaults the virtual start time to the unsigned seed', async () => {
    assert.equal(await run('return Date.now()', host(), { seed: -1 }), 0xffff_ffff);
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
      ScriptError,
    );
    const quiet = new QuickJsEngine({ wasm: () => readFile(wasmPath), maxPrints: 2 });
    const h = host();
    await assert.rejects(
      quiet.run('print(1); print(2); print(3);', h, {
        deadline: Date.now() + 2000,
        signal: new AbortController().signal,
      }),
      ScriptError,
    );
  });

  for (const [what, script] of [
    ['a returned sparse array', 'const a = []; a.length = 3e7; return a;'],
    ['a returned maximal sparse array', 'const a = []; a.length = 2 ** 32 - 1; return a;'],
    ['a returned typed array', 'return new Uint8Array(4e7);'],
    ['a sparse tool input', 'const a = []; a.length = 3e7; return await tools.echo(a);'],
    ['a typed-array tool input', 'return await tools.echo({ big: new Uint8Array(4e7) });'],
    ['a printed sparse array', 'const a = []; a.length = 3e7; print(a); return 1;'],
    ['a printed typed array', 'print("x", new Uint8Array(4e7)); return 1;'],
    ['a sparse array as a tool name', 'const a = []; a.length = 3e7; return await call(a, {});'],
  ] as const) {
    it(`rejects ${what} inside the VM, within its limits`, async () => {
      let called = false;
      const h = host({
        echo: async (input) => {
          called = true;
          return input;
        },
      });
      const started = performance.now();
      await assert.rejects(run(script, h, { ms: 1000 }), ScriptError);
      assert.ok(performance.now() - started < 3000, `${what} took too long`);
      assert.equal(called, false);
      assert.deepEqual(h.printed, []);
    });
  }

  it('rejects an oversized nested array before visiting its elements', async () => {
    const small = new QuickJsEngine({ wasm: () => readFile(wasmPath), maxTransferBytes: 64 });
    const h = host();
    const options = () => ({ deadline: Date.now() + 2000, signal: new AbortController().signal });
    await assert.rejects(
      small.run(
        `
      const items = new Array(32);
      Object.defineProperty(items, 0, { get() { print('visited'); return 0; } });
      return { items };
    `,
        h,
        options(),
      ),
      /64 bytes/,
    );
    assert.deepEqual(h.printed, []);
    assert.equal(
      await small.run(
        'return Object.assign(new Array(32), { toJSON() { return 1; } });',
        h,
        options(),
      ),
      1,
    );
  });

  it('caps the size of values crossing the VM boundary', async () => {
    const small = new QuickJsEngine({ wasm: () => readFile(wasmPath), maxTransferBytes: 1024 });
    const options = () => ({ deadline: Date.now() + 2000, signal: new AbortController().signal });
    await assert.rejects(small.run('return "x".repeat(2000);', host(), options()), /1024 bytes/);
    assert.equal(await small.run('return "x".repeat(1000);', host(), options()), 'x'.repeat(1000));
    const h = host({ big: async () => 'y'.repeat(2000), echo: async (input) => input });
    assert.equal(
      await small.run('try { await tools.big(); } catch (e) { return e.message; }', h, options()),
      'The tool result is larger than 1024 bytes.',
    );
    assert.equal(
      await small.run(
        'try { await tools.echo({ s: "z".repeat(2000) }); } catch (e) { return e.message; }',
        h,
        options(),
      ),
      'The tool call failed.',
    );
    await assert.rejects(small.run('print("p".repeat(2000));', host(), options()), ScriptError);
    assert.throws(
      () => new QuickJsEngine({ wasm: new Uint8Array(), maxTransferBytes: 0 }),
      /maxTransferBytes/,
    );
  });

  it('omits guest-controlled text and invalid locations from public errors', async () => {
    for (const script of [
      'throw "private tool output";',
      'throw { name: "private token", message: "private message", stack: "script.js:0:2" };',
      'throw { name: "private token", stack: "script.js:1:9999999999999999999999" };',
      'throw new Error("private".repeat(100000));',
    ]) {
      await assert.rejects(run(script), (e: unknown) => {
        assert.ok(e instanceof ScriptError);
        assert.match(e.message, /^Error(?: \(line [1-9]\d*:[1-9]\d*\))?$/);
        assert.equal(e.cause, undefined);
        return true;
      });
    }
    await assert.rejects(
      run('const a = []; a.length = 3e7; throw { name: "Odd", message: a };', host(), { ms: 1000 }),
      ScriptError,
    );
    await assert.rejects(
      run('throw { get message() { throw new Error("no"); } };'),
      (e: unknown) => e instanceof ScriptError,
    );
  });

  it('refuses a non-integer seed and a non-finite start time before loading', async () => {
    let loads = 0;
    const cold = new QuickJsEngine({
      wasm: async () => {
        loads++;
        return readFile(wasmPath);
      },
    });
    const base = { deadline: Date.now() + 2000, signal: new AbortController().signal };
    for (const extra of [
      { seed: 1.5 },
      { seed: NaN },
      { seed: Infinity },
      { seed: 1, startedAt: NaN },
      { seed: 1, startedAt: Infinity },
      { seed: 1, startedAt: -1 },
    ]) {
      await assert.rejects(cold.run('return 1;', host(), { ...base, ...extra }), RangeError);
    }
    assert.equal(loads, 0);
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
      clock: new ManualClock(),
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

it('checks script source length before loading the VM', async () => {
  let loads = 0;
  const small = new QuickJsEngine({
    maxScriptChars: 9,
    wasm: () => {
      loads++;
      return readFile(wasmPath);
    },
  });
  const options = { deadline: Date.now() + 5000, signal: new AbortController().signal };
  await assert.rejects(small.run('return 42;', host(), options), RangeError);
  assert.equal(loads, 0);
  assert.equal(await small.run('return 1;', host(), options), 1);
});

it('disposes an engine during a pending module load and refuses subsequent runs', async () => {
  const started = Promise.withResolvers<void>();
  const source = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
  let loaderSignal: AbortSignal | undefined;
  const cold = new QuickJsEngine({
    wasm: (signal?: AbortSignal) => {
      loaderSignal = signal;
      started.resolve();
      return source.promise;
    },
  });
  const options = { deadline: Date.now() + 5000, signal: new AbortController().signal };
  const running = cold.run('return 1', host(), options);
  try {
    await started.promise;
    await cold[Symbol.asyncDispose]();
    await assert.rejects(running, { code: 'closed' });
    await assert.rejects(cold.run('return 1', host(), options), { code: 'closed' });
    assert.equal(loaderSignal?.aborted, true);
    cold.close();
  } finally {
    source.resolve(new Uint8Array());
    await running.catch(() => {});
  }
});
