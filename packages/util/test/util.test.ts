import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BoundedQueue,
  base64Decode,
  base64Encode,
  canonicalJson,
  clip,
  type Digest,
  digestEquals,
  Glob,
  globMatch,
  isDigest,
  isJsonObject,
  type Json,
  ManualClock,
  parseDigest,
  randomId,
  requireInteger,
  requireOneOf,
  requireString,
  Semaphore,
  SystemClock,
  safeCall,
  sha256,
  TokenfoldError,
} from '../src/index.ts';

describe('TokenfoldError', () => {
  it('carries a code, a cause and the subclass name', () => {
    class ExampleError extends TokenfoldError {}
    const cause = new Error('root');
    const error = new ExampleError('example', 'Something failed.', { cause });
    assert.equal(error.code, 'example');
    assert.equal(error.name, 'ExampleError');
    assert.equal(error.cause, cause);
    assert.ok(error instanceof TokenfoldError);
  });
});

describe('canonicalJson', () => {
  it('sorts keys and removes whitespace', () => {
    assert.equal(
      canonicalJson({ b: 2, a: [1, 'x', null, true], c: {} }),
      '{"a":[1,"x",null,true],"b":2,"c":{}}',
    );
  });

  it('orders keys by UTF-16 code units, not code points (RFC 8785)', () => {
    // U+1F600 is a surrogate pair starting 0xD83D, which sorts before U+FB33 in UTF-16.
    assert.equal(canonicalJson({ דּ: 1, '\u{1F600}': 2 }), '{"\u{1F600}":2,"דּ":1}');
  });

  it('writes numbers in ECMAScript form', () => {
    assert.equal(canonicalJson([1e21, 0.1, -0, 1.5e-7, 100]), '[1e+21,0.1,0,1.5e-7,100]');
  });

  it('rejects values JSON cannot represent', () => {
    const cases: unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      { a: undefined },
      [() => 1],
      1n,
      new Date(),
    ];
    for (const value of cases) {
      assert.throws(
        () => canonicalJson(value as Json),
        (e: unknown) => e instanceof TokenfoldError && e.code === 'invalid_json',
      );
    }
  });

  it('rejects cycles and allows repeated non-cyclic references', () => {
    const shared = { x: 1 };
    assert.equal(canonicalJson({ a: shared, b: shared }), '{"a":{"x":1},"b":{"x":1}}');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    assert.throws(() => canonicalJson(cyclic as Json), /cycle/);
  });

  it('rejects nesting deeper than its limit', () => {
    let deep: Json = 1;
    for (let i = 0; i < 300; i++) deep = [deep];
    assert.throws(() => canonicalJson(deep), /nesting/);
  });

  it('narrows JSON objects', () => {
    assert.equal(isJsonObject({}), true);
    assert.equal(isJsonObject([]), false);
    assert.equal(isJsonObject(null), false);
  });
});

describe('sha256', () => {
  it('matches the standard test vector', async () => {
    assert.equal(
      await sha256('abc'),
      'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    assert.equal(await sha256(new TextEncoder().encode('abc')), await sha256('abc'));
  });

  it('parses and compares digests', async () => {
    const digest = await sha256('x');
    assert.equal(isDigest(digest), true);
    assert.equal(isDigest('sha256:XYZ'), false);
    assert.equal(parseDigest(digest), digest);
    assert.throws(
      () => parseDigest('md5:abc'),
      (e: unknown) => e instanceof TokenfoldError && e.code === 'invalid_digest',
    );
    assert.equal(digestEquals(digest, digest), true);
    assert.equal(digestEquals(digest, (await sha256('y')) as Digest), false);
  });
});

describe('Glob', () => {
  it('matches *, ** and ?', () => {
    assert.equal(globMatch('mcp__*', 'mcp__github_search'), true);
    assert.equal(globMatch('src/*.ts', 'src/a.ts'), true);
    assert.equal(globMatch('src/*.ts', 'src/deep/a.ts'), false);
    assert.equal(globMatch('src/**.ts', 'src/deep/a.ts'), true);
    assert.equal(globMatch('src/**/*.ts', 'src/deep/a.ts'), true);
    assert.equal(globMatch('file?.md', 'file1.md'), true);
    assert.equal(globMatch('file?.md', 'file10.md'), false);
  });

  it('treats every other character literally', () => {
    assert.equal(globMatch('a.b-(c)[d]{e}|f+g^h$', 'a.b-(c)[d]{e}|f+g^h$'), true);
    assert.equal(globMatch('a.b', 'axb'), false);
  });

  it('can ignore case and reports literal patterns', () => {
    assert.equal(new Glob('*@Example.com', { ignoreCase: true }).matches('a@example.COM'), true);
    assert.equal(new Glob('read_file').literal, true);
    assert.equal(new Glob('read_*').literal, false);
  });

  it('rejects empty and oversized patterns', () => {
    assert.throws(() => new Glob(''), TypeError);
    assert.throws(() => new Glob('a'.repeat(2000)), RangeError);
  });
});

describe('clip', () => {
  it('leaves short text alone and marks cut text', () => {
    assert.equal(clip('hello', 10), 'hello');
    assert.equal(clip('hello world', 8), 'hello w…');
    assert.equal(clip('hello world', 8, '...'), 'hello...');
  });

  it('never splits a surrogate pair', () => {
    const clipped = clip('ab\u{1F600}cd', 4);
    assert.equal(clipped, 'ab…');
    assert.doesNotThrow(() => encodeURIComponent(clipped));
  });

  it('rejects a bad limit', () => {
    assert.throws(() => clip('x', -1), RangeError);
  });
});

describe('base64', () => {
  it('round-trips bytes in both alphabets', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    assert.equal(base64Encode(bytes), 'AAEC+vv8/f7/');
    assert.equal(base64Encode(bytes, { url: true }), 'AAEC-vv8_f7_');
    assert.deepEqual(base64Decode('AAEC+vv8/f7/'), bytes);
    assert.deepEqual(base64Decode('AAEC-vv8_f7_'), bytes);
    assert.deepEqual(
      base64Decode(base64Encode(new TextEncoder().encode('hi'))),
      new TextEncoder().encode('hi'),
    );
    assert.deepEqual(base64Decode('aGk'), new TextEncoder().encode('hi'));
  });

  it('handles large inputs', () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 31) % 256);
    assert.deepEqual(base64Decode(base64Encode(bytes)), bytes);
  });

  it('rejects invalid input', () => {
    for (const text of ['a', 'ab!c', '====']) {
      assert.throws(
        () => base64Decode(text),
        (e: unknown) => e instanceof TokenfoldError && e.code === 'invalid_base64',
      );
    }
  });
});

describe('clocks', () => {
  it('ManualClock wakes sleepers in time order', async () => {
    const clock = new ManualClock(1000);
    const order: number[] = [];
    const a = clock.sleep(50).then(() => order.push(50));
    const b = clock.sleep(10).then(() => order.push(10));
    assert.equal(clock.pending, 2);
    clock.advance(20);
    await b;
    assert.equal(clock.now(), 1020);
    clock.advance(30);
    await a;
    assert.deepEqual(order, [10, 50]);
    assert.equal(clock.pending, 0);
  });

  it('ManualClock sleep rejects when aborted', async () => {
    const clock = new ManualClock();
    const controller = new AbortController();
    const sleeping = clock.sleep(100, controller.signal);
    controller.abort(new Error('stop'));
    await assert.rejects(sleeping, /stop/);
    assert.equal(clock.pending, 0);
  });

  it('SystemClock sleeps and can be aborted', async () => {
    const clock = new SystemClock();
    const before = clock.now();
    await clock.sleep(5);
    assert.ok(clock.now() >= before);
    await assert.rejects(clock.sleep(10, AbortSignal.abort(new Error('early'))), /early/);
    const controller = new AbortController();
    const sleeping = clock.sleep(10_000, controller.signal);
    controller.abort(new Error('later'));
    await assert.rejects(sleeping, /later/);
  });

  it('rejects negative delays', async () => {
    await assert.rejects(new SystemClock().sleep(-1), RangeError);
    await assert.rejects(new ManualClock().sleep(Number.NaN), RangeError);
    assert.throws(() => new ManualClock().advance(-1), RangeError);
  });
});

describe('Semaphore', () => {
  it('never runs more than the limit and keeps result order', async () => {
    const semaphore = new Semaphore({ limit: 2 });
    let active = 0;
    let peak = 0;
    const results = await semaphore.map([30, 10, 20, 5], async (ms, index) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, ms));
      active--;
      return index;
    });
    assert.deepEqual(results, [0, 1, 2, 3]);
    assert.equal(peak, 2);
    assert.equal(semaphore.running, 0);
  });

  it('releases the slot when a task throws', async () => {
    const semaphore = new Semaphore({ limit: 1 });
    await assert.rejects(
      semaphore.run(async () => Promise.reject(new Error('boom'))),
      /boom/,
    );
    assert.equal(await semaphore.run(async () => 'next'), 'next');
  });

  it('removes a waiting task when its signal aborts', async () => {
    const semaphore = new Semaphore({ limit: 1 });
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const first = semaphore.run(() => gate);
    const controller = new AbortController();
    let started = false;
    const second = semaphore.run(async () => {
      started = true;
    }, controller.signal);
    assert.equal(semaphore.waiting, 1);
    controller.abort(new Error('cancelled'));
    await assert.rejects(second, /cancelled/);
    open();
    await first;
    assert.equal(started, false);
    assert.equal(semaphore.running, 0);
  });

  it('rejects when too many tasks are waiting', async () => {
    const semaphore = new Semaphore({ limit: 1, maxWaiting: 1 });
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const first = semaphore.run(() => gate);
    const second = semaphore.run(async () => 'queued');
    await assert.rejects(
      semaphore.run(async () => 'overflow'),
      (e: unknown) => e instanceof TokenfoldError && e.code === 'queue_full',
    );
    open();
    await first;
    assert.equal(await second, 'queued');
  });

  it('validates its options', () => {
    assert.throws(() => new Semaphore({ limit: 0 }), RangeError);
    assert.throws(() => new Semaphore({ limit: 1, maxWaiting: -1 }), RangeError);
  });
});

describe('BoundedQueue', () => {
  it('drops the oldest items past maxItems', () => {
    const queue = new BoundedQueue<number>({ maxItems: 3 });
    for (let i = 0; i < 5; i++) queue.push(i);
    assert.equal(queue.length, 3);
    assert.equal(queue.dropped, 2);
    assert.deepEqual(queue.drain(), [2, 3, 4]);
    assert.equal(queue.length, 0);
  });

  it('drops by size and refuses items larger than the limit', () => {
    const queue = new BoundedQueue<string>({ maxItems: 100, maxSize: 10, sizeOf: (s) => s.length });
    queue.push('aaaa');
    queue.push('bbbb');
    queue.push('cccc');
    assert.deepEqual(queue.drain(), ['bbbb', 'cccc']);
    queue.push('x'.repeat(11));
    assert.equal(queue.length, 0);
    assert.equal(queue.dropped, 2);
  });

  it('validates its options', () => {
    assert.throws(() => new BoundedQueue({ maxItems: 0 }), RangeError);
    assert.throws(() => new BoundedQueue({ maxItems: 1, maxSize: 5 }), TypeError);
  });
});

describe('safeCall', () => {
  it('reports throws and rejections without propagating them', async () => {
    const errors: unknown[] = [];
    safeCall(
      () => {
        throw new Error('sync');
      },
      [],
      (e) => errors.push(e),
    );
    safeCall(
      async () => Promise.reject(new Error('async')),
      [],
      (e) => errors.push(e),
    );
    safeCall(undefined, []);
    safeCall(
      () => {
        throw new Error('ignored');
      },
      [],
      () => {
        throw new Error('handler fails too');
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(
      errors.map((e) => (e as Error).message),
      ['sync', 'async'],
    );
  });

  it('passes arguments through', () => {
    let seen = 0;
    safeCall(
      (a: number, b: number) => {
        seen = a + b;
      },
      [2, 3],
    );
    assert.equal(seen, 5);
  });
});

describe('randomId', () => {
  it('returns hex of the requested length and differs between calls', () => {
    assert.match(randomId(), /^[0-9a-f]{32}$/);
    assert.match(randomId(4), /^[0-9a-f]{8}$/);
    assert.notEqual(randomId(), randomId());
    assert.throws(() => randomId(0), RangeError);
  });
});

describe('option checks', () => {
  it('return valid values and throw on invalid ones', () => {
    assert.equal(requireString('x', 'name'), 'x');
    assert.throws(() => requireString('', 'name'), /name must be a non-empty string/);
    assert.throws(() => requireString('abc', 'name', { maxLength: 2 }), RangeError);
    assert.equal(requireInteger(5, 'limit', { min: 1 }), 5);
    assert.throws(() => requireInteger(1.5, 'limit'), /limit must be an integer/);
    assert.equal(requireOneOf('b', 'mode', ['a', 'b'] as const), 'b');
    assert.throws(() => requireOneOf('c', 'mode', ['a', 'b']), /mode must be one of: a, b/);
  });
});
