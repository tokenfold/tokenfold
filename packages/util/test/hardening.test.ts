import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  copyJson,
  Glob,
  globMatch,
  ManualClock,
  MemoryPromptLock,
  Semaphore,
  SystemClock,
  TokenfoldError,
} from '../src/index.ts';
import { clockConformance, conformanceCases } from '../src/testing.ts';

describe('Glob globstar segments', () => {
  it('lets **/ match zero or more whole directories', () => {
    assert.equal(globMatch('**/.env', '.env'), true);
    assert.equal(globMatch('**/.env', 'a/b/.env'), true);
    assert.equal(globMatch('**/.env', 'a/x.env'), false);
    assert.equal(globMatch('**/.env', 'x.env'), false);
    assert.equal(globMatch('**/secrets/**', 'secrets/key'), true);
    assert.equal(globMatch('**/secrets/**', 'a/secrets/b/key'), true);
    assert.equal(globMatch('**/secrets/**', 'mysecrets/key'), false);
    assert.equal(globMatch('src/**/*.ts', 'src/a.ts'), true);
    assert.equal(globMatch('src/**/*.ts', 'src/a/b/c.ts'), true);
    assert.equal(globMatch('src/**/*.ts', 'srca.ts'), false);
    assert.equal(globMatch('a/**/b', 'a/b'), true);
    assert.equal(globMatch('a/**/b', 'a/x/y/b'), true);
    assert.equal(globMatch('a/**/b', 'ab'), false);
    assert.equal(new Glob('**/.ENV', { ignoreCase: true }).matches('.env'), true);
  });

  it('keeps ** without a following slash as any run of characters', () => {
    assert.equal(globMatch('**', ''), true);
    assert.equal(globMatch('**', 'a/b/c'), true);
    assert.equal(globMatch('src/**.ts', 'src/deep/a.ts'), true);
    assert.equal(globMatch('a**/b', 'a/b'), true);
    assert.equal(globMatch('a**/b', 'ab'), false);
    assert.equal(globMatch('**/a*b?c', 'a/b/ab/c'), false);
  });

  it('matches long values in linear time', () => {
    const glob = new Glob('**/**/**/**/x');
    const started = performance.now();
    assert.equal(glob.matches(`${'a/'.repeat(50_000)}y`), false);
    assert.ok(performance.now() - started < 1000);
  });
});

describe('Semaphore.map worker pool', () => {
  it('never queues more than its limit, so a tiny maxWaiting cannot fail a long map', async () => {
    const semaphore = new Semaphore({ limit: 2, maxWaiting: 0 });
    let running = 0;
    let peak = 0;
    const results = await semaphore.map(
      Array.from({ length: 20 }, (_, i) => i),
      async (item) => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running--;
        return item * 2;
      },
    );
    assert.deepEqual(
      results,
      Array.from({ length: 20 }, (_, i) => i * 2),
    );
    assert.equal(peak, 2);
    assert.equal(semaphore.waiting, 0);
    assert.equal(semaphore.running, 0);
  });

  it('pulls lazily from the iterable and stops pulling after a failure', async () => {
    const semaphore = new Semaphore({ limit: 2 });
    let pulled = 0;
    function* items(): Generator<number> {
      for (let i = 0; i < 1000; i++) {
        pulled++;
        yield i;
      }
    }
    await assert.rejects(
      semaphore.map(items(), async (item) => {
        if (item === 3) throw new Error('boom');
        return item;
      }),
      /boom/,
    );
    assert.ok(pulled <= 6, `pulled ${pulled}`);
  });

  it('rejects with the abort reason while every worker is busy', async () => {
    const semaphore = new Semaphore({ limit: 2 });
    const controller = new AbortController();
    const reason = new Error('stop');
    const started: number[] = [];
    const work = semaphore.map(
      [1, 2, 3, 4],
      (item) => {
        started.push(item);
        return new Promise<number>(() => undefined);
      },
      controller.signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(reason);
    await assert.rejects(work, (error) => error === reason);
    assert.deepEqual(started, [1, 2]);
  });

  it('returns an empty list for no items and rejects an aborted signal up front', async () => {
    const semaphore = new Semaphore({ limit: 3 });
    assert.deepEqual(await semaphore.map([], async () => 1), []);
    const reason = new Error('early');
    await assert.rejects(
      semaphore.map([1], async () => 1, AbortSignal.abort(reason)),
      (error) => error === reason,
    );
  });

  it('rejects when the iterator throws', async () => {
    const semaphore = new Semaphore({ limit: 2 });
    function* broken(): Generator<number> {
      yield 1;
      throw new Error('iterator broke');
    }
    await assert.rejects(
      semaphore.map(broken(), async (n) => n),
      /iterator broke/,
    );
  });
});

describe('MemoryPromptLock lifecycle', () => {
  it('closes its semaphore and refuses work afterwards', async () => {
    const lock = new MemoryPromptLock();
    const signal = new AbortController().signal;
    assert.equal(await lock.run('a', async () => 1, signal), 1);
    lock.close();
    await assert.rejects(
      lock.run('a', async () => 1, signal),
      (error) => error instanceof TokenfoldError && error.code === 'closed',
    );
    const disposable = new MemoryPromptLock();
    await disposable[Symbol.asyncDispose]();
    await assert.rejects(
      disposable.run('b', async () => 1, signal),
      TokenfoldError,
    );
  });
});

describe('clock conformance', () => {
  for (const [name, create] of [
    ['SystemClock', () => new SystemClock()],
    ['ManualClock', () => new ManualClock(1000)],
  ] as const) {
    for (const probe of clockConformance(create)) {
      it(`${name}: ${probe.name}`, () => probe.run());
    }
  }
});

it('limits map results per invocation and closes a longer iterable', async () => {
  const pool = new Semaphore({ limit: 2, maxMapItems: 2 });
  assert.deepEqual(await pool.map([1, 2], async (n) => n), [1, 2]);
  let closed = false;
  let calls = 0;
  function* items(): Generator<number> {
    try {
      yield* [1, 2, 3, 4];
    } finally {
      closed = true;
    }
  }
  await assert.rejects(
    pool.map(items(), async () => ++calls),
    { code: 'map_limit' },
  );
  assert.equal(calls, 2);
  assert.equal(closed, true);
  assert.deepEqual(await pool.map([], async () => 1), []);
  assert.throws(() => new Semaphore({ limit: 1, maxMapItems: -1 }), RangeError);
});

it('copies bounded JSON in property order and preserves negative zero', () => {
  const value = { z: -0, a: ['界'] };
  const copy = copyJson(value);
  assert.deepEqual(Object.keys(copy), ['z', 'a']);
  assert.deepEqual(copy, value);
  assert.notEqual(copy.a, value.a);
  assert.throws(() => copyJson(value, { maxBytes: 8 }), { code: 'json_too_large' });
});

it('cancels clock conformance before opening a fixture', async () => {
  let opened = 0;
  const [probe] = clockConformance(() => {
    opened++;
    return new ManualClock();
  });
  const signal = AbortSignal.abort(new Error('stop probes'));
  await assert.rejects(probe!.run(signal), (error) => error === signal.reason);
  assert.equal(opened, 0);
});

it('bounds the number of conformance cases before accessing the fixtures', () => {
  const probe = { name: 'fixture', run: async () => {} };
  assert.throws(() => conformanceCases([probe, probe], { maxCases: 1 }), RangeError);
  assert.equal(conformanceCases([probe, probe], { maxCases: 2 }).length, 2);
});
