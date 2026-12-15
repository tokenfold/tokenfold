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
  it('refuses missing array elements', () => {
    for (const length of [1, 2]) {
      assert.throws(
        () => canonicalJson(new Array<Json>(length)),
        (error: unknown) => error instanceof TokenfoldError && error.code === 'invalid_json',
      );
    }
  });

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

  it('matches line breaks and slashes with a globstar', () => {
    assert.equal(globMatch('a***b', 'a\r\n/\u2028b'), true);
    assert.equal(globMatch('a*b', 'a\nb'), true);
    assert.equal(globMatch('a*b', 'a\n/b'), false);
    assert.equal(globMatch('**/a*b?c', 'a/b/abb🐈c'), true);
    assert.equal(globMatch('**/a*b?c', 'a/b/ab/c'), false);
  });

  it('matches one Unicode code point at a time and preserves Unicode case folding', () => {
    assert.equal(globMatch('?', '🐈'), true);
    assert.equal(globMatch('??', '🐈'), false);
    assert.equal(globMatch('*kΣ𐐀', 'Kς𐐨', { ignoreCase: true }), true);
    assert.equal(globMatch('*ss', 'ß', { ignoreCase: true }), false);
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
    assert.equal(clip('abcdef', 2, 'a😀'), 'a');
    assert.equal(clip('abcdef', 2, '😀'), '😀');
    assert.equal(clip('abcdef', 0, '😀'), '');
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

  it('accepts complete padding or omitted padding in either alphabet', () => {
    for (const text of ['/w==', '_w==', '/w', '_w']) {
      assert.deepEqual(base64Decode(text), Uint8Array.of(255));
    }
    assert.deepEqual(base64Decode(''), new Uint8Array());
  });

  it('handles large inputs', () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 31) % 256);
    assert.deepEqual(base64Decode(base64Encode(bytes)), bytes);
  });

  it('rejects invalid input', () => {
    for (const text of ['a', 'ab!c', '====', 'Zg=', '+_8=', 'Z g==', 'Zg==\n', 'Zm=8']) {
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

  it('honors and orders deadlines that round to the same clock reading', async () => {
    const clock = new ManualClock(2 ** 53);
    const order: number[] = [];
    const sleeps = [5, 4, 3.5].map((delay) => clock.sleep(delay).then(() => order.push(delay)));
    clock.advance(4);
    await Promise.resolve();
    assert.deepEqual(order, [3.5, 4]);
    assert.equal(clock.pending, 1);
    clock.advance(2);
    await Promise.all(sleeps);
    assert.deepEqual(order, [3.5, 4, 5]);
  });

  it('rejects a deadline above the largest clock reading even when it rounds down', async () => {
    const spacing = 2 ** 971;
    const clock = new ManualClock(Number.MAX_VALUE - spacing);
    const sleep = clock.sleep(1.25 * spacing);
    assert.equal(clock.pending, 0);
    await assert.rejects(sleep, RangeError);
  });

  it('bounds pending manual sleeps and frees capacity on cancellation and wakeup', async () => {
    const clock = new ManualClock(10, { maxPending: 1 });
    const controller = new AbortController();
    const waiting = clock.sleep(3, controller.signal);
    await assert.rejects(clock.sleep(2), { code: 'queue_full' });
    assert.equal(clock.pending, 1);
    await clock.sleep(0);
    controller.abort(new Error('stop'));
    await assert.rejects(waiting, /stop/);
    for (let i = 0; i < 2; i++) {
      const next = clock.sleep(1);
      clock.advance(1);
      await next;
      assert.equal(clock.pending, 0);
    }
    assert.throws(() => new ManualClock(0, { maxPending: -1 }), RangeError);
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

  it('keeps a sleep longer than a native timer pending until aborted', async () => {
    const clock = new SystemClock();
    const controller = new AbortController();
    const reason = new Error('stop waiting');
    const sleeping = clock.sleep(2 ** 31, controller.signal);
    const timer = setTimeout(() => controller.abort(reason), 15);
    try {
      await assert.rejects(sleeping, reason);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  });

  it('keeps manual time finite when a deadline or advance overflows', async () => {
    const clock = new ManualClock(Number.MAX_VALUE);
    await assert.rejects(clock.sleep(Number.MAX_VALUE), RangeError);
    assert.throws(() => clock.advance(Number.MAX_VALUE), RangeError);
    assert.equal(clock.now(), Number.MAX_VALUE);
    assert.equal(clock.pending, 0);
  });

  it('rejects a positive delay too small to move manual time', async () => {
    const clock = new ManualClock(2 ** 53);
    const sleeping = clock.sleep(1);
    assert.throws(() => clock.advance(1), RangeError);
    await assert.rejects(sleeping, RangeError);
    assert.equal(clock.pending, 0);
    await clock.sleep(0);
    clock.advance(2);
    assert.equal(clock.now(), 2 ** 53 + 2);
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

  it('preserves FIFO order when a shared signal cancels nonadjacent waiters', async () => {
    const pool = new Semaphore({ limit: 1 });
    const gate = Promise.withResolvers<void>();
    const first = pool.run(() => gate.promise);
    const controller = new AbortController();
    const started: number[] = [];
    const waiting = [0, 1, 2, 3, 4].map((i) =>
      pool.run(async () => started.push(i), i % 2 === 0 ? controller.signal : undefined),
    );
    const settled = Promise.allSettled(waiting);
    controller.abort();
    assert.equal(pool.waiting, 2);
    gate.resolve();
    await first;
    assert.deepEqual(
      (await settled).map((result) => result.status),
      ['rejected', 'fulfilled', 'rejected', 'fulfilled', 'rejected'],
    );
    assert.deepEqual(started, [1, 3]);
    assert.equal(pool.running, 0);
  });

  it('passes the slot on when a waiter aborts during handoff', async () => {
    const semaphore = new Semaphore({ limit: 1 });
    const gate = Promise.withResolvers<void>();
    const first = semaphore.run(() => gate.promise);
    const controller = new AbortController();
    const started: string[] = [];
    const second = semaphore.run(async () => started.push('second'), controller.signal);
    const third = semaphore.run(async () => started.push('third'));
    gate.resolve();
    queueMicrotask(() => controller.abort(new Error('cancelled')));
    await assert.rejects(second, /cancelled/);
    await Promise.all([first, third]);
    assert.deepEqual(started, ['third']);
    assert.equal(semaphore.running, 0);
  });

  it('maps past a small waiting queue without filling it', async () => {
    const semaphore = new Semaphore({ limit: 1, maxWaiting: 1 });
    const read: number[] = [];
    let closed = false;
    function* items() {
      try {
        for (const i of [0, 1, 2, 3]) {
          read.push(i);
          yield i;
        }
      } finally {
        closed = true;
      }
    }
    assert.deepEqual(await semaphore.map(items(), async (i) => i), [0, 1, 2, 3]);
    assert.deepEqual(read, [0, 1, 2, 3]);
    assert.equal(closed, true);
  });

  it('rejects the map promise when the input iterator throws', async () => {
    const semaphore = new Semaphore({ limit: 1 });
    function* items() {
      yield 1;
      throw new Error('iterator failed');
    }
    await assert.rejects(
      semaphore.map(items(), async (i) => i),
      /iterator failed/,
    );
  });

  it('rejects an aborted map before reading the input', async () => {
    const semaphore = new Semaphore({ limit: 1 });
    const signal = AbortSignal.abort(new Error('cancelled'));
    let read = false;
    function* items() {
      read = true;
      yield 1;
    }
    await assert.rejects(
      semaphore.map(items(), async (i) => i, signal),
      /cancelled/,
    );
    assert.equal(read, false);
  });

  it('validates its options', () => {
    assert.throws(() => new Semaphore({ limit: 0 }), RangeError);
    assert.throws(() => new Semaphore({ limit: 2 ** 53 }), RangeError);
    assert.throws(() => new Semaphore({ limit: 1, maxWaiting: 2 ** 53 }), RangeError);
    assert.throws(() => new Semaphore({ limit: 1, maxWaiting: -1 }), RangeError);
  });
});

describe('BoundedQueue', () => {
  it('evicts before a finite size sum overflows', () => {
    const queue = new BoundedQueue<number>({
      maxItems: 4,
      maxSize: Number.MAX_VALUE,
      sizeOf: (n) => n,
    });
    queue.push(Number.MAX_VALUE);
    queue.push(Number.MAX_VALUE);
    assert.equal(queue.dropped, 1);
    assert.equal(queue.size, Number.MAX_VALUE);
    assert.deepEqual(queue.drain(), [Number.MAX_VALUE]);
  });

  it('recovers the size of small retained items when evicting a much larger item', () => {
    const queue = new BoundedQueue<number>({ maxItems: 2, sizeOf: (n) => n });
    queue.push(Number.MAX_VALUE);
    queue.push(1);
    queue.push(2);
    assert.equal(queue.size, 3);
    assert.deepEqual(queue.drain(), [1, 2]);
  });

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
  it('reports rejections from thenables and promises created in another realm', async () => {
    const { runInNewContext } = await import('node:vm');
    const errors: unknown[] = [];
    const report = (error: unknown) => errors.push(error);
    safeCall(
      // biome-ignore lint/suspicious/noThenProperty: exercise a non-Promise thenable.
      () => ({ then: (_: unknown, reject: (reason: unknown) => void) => reject('thenable') }),
      [],
      report,
    );
    safeCall(() => runInNewContext('Promise.reject("other realm")'), [], report);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(errors.sort(), ['other realm', 'thenable']);
  });

  it('notifies the error observer synchronously and absorbs its later rejection', async () => {
    let reported = false;
    safeCall(
      () => {
        throw new Error('observer');
      },
      [],
      async () => {
        reported = true;
        throw new Error('error observer');
      },
    );
    assert.equal(reported, true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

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

it('cancels SHA-256 before starting and while awaiting WebCrypto', async () => {
  const reason = new Error('cancel digest');
  await assert.rejects(sha256('value', AbortSignal.abort(reason)), (error) => error === reason);
  const controller = new AbortController();
  const pending = sha256('value', controller.signal);
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
});

it('disposes pending manual sleeps and detaches their abort listeners', async () => {
  const clock = new ManualClock();
  const controller = new AbortController();
  const pending = [clock.sleep(5, controller.signal), clock.sleep(20)];
  const closed = (e: unknown): boolean => e instanceof TokenfoldError && e.code === 'closed';
  const settled = Promise.all(pending.map((sleep) => assert.rejects(sleep, closed)));
  await clock[Symbol.asyncDispose]();
  clock.close();
  assert.equal(clock.pending, 0);
  controller.abort();
  await settled;
  await assert.rejects(clock.sleep(0), closed);
  await assert.rejects(clock.sleep(1, controller.signal), (e) => e === controller.signal.reason);
});

it('bounds real clock timers and cancels pending waits when disposed', async () => {
  const clock = new SystemClock({ maxPending: 1 });
  const controller = new AbortController();
  const first = clock.sleep(60_000, controller.signal);
  try {
    await assert.rejects(clock.sleep(0), { code: 'queue_full' });
  } finally {
    controller.abort();
    await assert.rejects(first, (e) => e === controller.signal.reason);
  }
  await clock.sleep(0);
  const pending = assert.rejects(clock.sleep(60_000), { code: 'closed' });
  await clock[Symbol.asyncDispose]();
  await pending;
  clock.close();
  await assert.rejects(clock.sleep(0), { code: 'closed' });
  assert.throws(() => new SystemClock({ maxPending: -1 }), RangeError);
});

it('keeps queue contents and hides callback text when sizing an item fails', () => {
  const cause = new Error('private item content');
  const queue = new BoundedQueue<string>({
    maxItems: 1,
    sizeOf(item) {
      if (item === 'bad') throw cause;
      return item.length;
    },
  });
  queue.push('kept');
  assert.throws(
    () => queue.push('bad'),
    (e) =>
      e instanceof TokenfoldError &&
      e.code === 'size_failed' &&
      e.cause === cause &&
      !e.message.includes('private'),
  );
  assert.equal(queue.dropped, 0);
  assert.deepEqual(queue.drain(), ['kept']);
});

it('releases waiting semaphore tasks on close and lets running work finish', async () => {
  const pool = new Semaphore({ limit: 1 });
  const gate = Promise.withResolvers<void>();
  const first = pool.run(() => gate.promise);
  let calls = 0;
  const task = async () => ++calls;
  const queued = pool.run(task);
  try {
    pool.close();
    assert.equal(pool.waiting, 0);
    assert.equal(pool.running, 1);
    await assert.rejects(queued, { code: 'closed' });
    await pool[Symbol.asyncDispose]();
    await assert.rejects(pool.run(task), { code: 'closed' });
    await assert.rejects(pool.map([], task), { code: 'closed' });
  } finally {
    gate.resolve();
    await first;
  }
  assert.equal(pool.running, 0);
  assert.equal(calls, 0);
});

it('refuses semaphore work handed a slot just before disposal', async () => {
  const pool = new Semaphore({ limit: 1 });
  const gate = Promise.withResolvers<void>();
  const first = pool.run(() => gate.promise);
  let ran = false;
  const waiting = pool.run(async () => {
    ran = true;
  });
  gate.resolve();
  await first;
  pool.close();
  await assert.rejects(waiting, { code: 'closed' });
  assert.equal(ran, false);
  assert.equal(pool.running, 0);
});

it('discards buffered items on disposal and rejects a push closed during sizing', async () => {
  const queue = new BoundedQueue<number>({
    maxItems: 2,
    sizeOf(value) {
      if (value === 4) queue.close();
      return 1;
    },
  });
  for (const value of [1, 2, 3]) queue.push(value);
  assert.throws(() => queue.push(4), { code: 'closed' });
  await queue[Symbol.asyncDispose]();
  assert.equal(queue.length, 0);
  assert.equal(queue.size, 0);
  assert.equal(queue.dropped, 3);
  assert.deepEqual(queue.drain(), []);
  assert.throws(() => queue.push(5), { code: 'closed' });
});

it('sanitizes canonical JSON property and reflection failures', () => {
  const cause = new TokenfoldError('private', 'private getter detail');
  const fail = (): never => {
    throw cause;
  };
  for (const value of [
    {
      get key() {
        return fail();
      },
    },
    new Proxy({}, { ownKeys: fail }),
    new Proxy([], { get: fail }),
  ]) {
    assert.throws(
      () => canonicalJson(value),
      (e) =>
        e instanceof TokenfoldError &&
        e.code === 'invalid_json' &&
        e.cause === cause &&
        !e.message.includes('private'),
    );
  }
});

it('bounds canonical JSON by encoded bytes and configurable depth', () => {
  const shared = { key: '界' };
  const value = [shared, shared, '\n'];
  const expected = JSON.stringify(value);
  const bytes = new TextEncoder().encode(expected).length;
  assert.equal(canonicalJson(value, { maxBytes: bytes, maxDepth: 2 }), expected);
  const oversized = (e: unknown): boolean =>
    e instanceof TokenfoldError && e.code === 'json_too_large';
  assert.throws(() => canonicalJson(value, { maxBytes: bytes - 1 }), oversized);
  assert.throws(() => canonicalJson(value, { maxDepth: 1 }), /nesting/);
  for (const text of ['"', '\\', '\n', '\u0001', 'é', '界', '🐈', '\ud800']) {
    const encoded = JSON.stringify(text);
    const length = new TextEncoder().encode(encoded).length;
    assert.equal(canonicalJson(text, { maxBytes: length }), encoded);
    assert.throws(() => canonicalJson(text, { maxBytes: length - 1 }), oversized);
  }
  const wide = new Array<Json>(100);
  Object.defineProperty(wide, 0, {
    get() {
      assert.fail('oversized array read');
    },
  });
  assert.throws(() => canonicalJson(wide, { maxBytes: 10 }), oversized);
  assert.throws(() => canonicalJson(null, { maxBytes: -1 }), RangeError);
});

it('reads a queue snapshot in FIFO order after eviction without draining it', () => {
  const queue = new BoundedQueue<number>({ maxItems: 3 });
  for (const item of [1, 2, 3, 4]) queue.push(item);
  const snapshot = queue.toArray();
  assert.deepEqual(snapshot, [2, 3, 4]);
  snapshot.pop();
  queue.push(5);
  assert.deepEqual(snapshot, [2, 3]);
  assert.deepEqual(queue.toArray(), queue.drain());
});
