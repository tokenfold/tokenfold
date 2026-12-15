import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ToolContext } from '@tokenfold/agent';
import { ManualClock } from '@tokenfold/util';
import { ReadUrlTool } from '../src/read-url-tool.ts';

const origin = 'https://docs.example';
const allowedOrigins = [origin];
function context(signal = new AbortController().signal): ToolContext {
  return { signal, callId: 'id', operationId: 'op', progress() {}, endRun() {}, stopRun() {} };
}

it('reads bounded UTF-8 text and attributes the final approved URL', async () => {
  const calls: string[] = [];
  const tool = new ReadUrlTool({
    allowedOrigins,
    maxBytes: 4,
    fetch: async (url, init) => {
      calls.push(String(url));
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.redirect, 'manual');
      if (calls.length === 1)
        return new Response(null, { status: 302, headers: { location: '/final' } });
      const bytes = new TextEncoder().encode('🌵');
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(bytes.slice(0, 1));
            c.enqueue(bytes.slice(1));
            c.close();
          },
        }),
        { headers: { 'content-type': 'text/plain' } },
      );
    },
  });
  const result = await tool.execute(tool.parse({ url: origin }), context());
  assert.deepEqual(calls, [`${origin}/`, `${origin}/final`]);
  assert.deepEqual(result.structured, { url: `${origin}/final`, text: '🌵' });
  assert.match(JSON.stringify(result.content), /final/);
});

it('checks origin, scheme and credentials before each request', async () => {
  for (const bad of [
    'https://docs.example.other',
    'http://docs.example',
    'https://u:secret@docs.example',
  ]) {
    let calls = 0;
    const tool = new ReadUrlTool({
      allowedOrigins,
      fetch: async () => {
        calls++;
        return new Response(null, { status: 307, headers: { location: bad } });
      },
    });
    for (const url of [bad, origin]) {
      const result = await tool.execute({ url }, context());
      assert.equal(result.isError, true);
      assert.doesNotMatch(JSON.stringify(result), /secret/);
    }
    assert.equal(calls, 1);
  }
  for (const invalid of [
    'http://docs.example',
    `${origin}/docs`,
    `${origin}/docs/..`,
    `${origin}?x`,
    'https://u:p@docs.example',
  ])
    assert.throws(() => new ReadUrlTool({ allowedOrigins: [invalid] }), TypeError);
});

it('limits streamed bytes and redirects, refuses binary data and hides upstream errors', async () => {
  for (const get of [
    () =>
      new Response('秘密', { headers: { 'content-length': '1', 'content-type': 'text/plain' } }),
    () => new Response(null, { status: 308, headers: { location: '/loop' } }),
    () => new Response('secret', { headers: { 'content-type': 'image/png' } }),
    () => new Response('secret', { status: 403, statusText: 'secret' }),
    () => {
      throw new Error('secret');
    },
  ]) {
    let calls = 0;
    const tool = new ReadUrlTool({
      allowedOrigins,
      maxBytes: 5,
      maxRedirects: 1,
      fetch: async () => {
        calls++;
        return get();
      },
    });
    const result = await tool.execute({ url: `${origin}/?token=secret` }, context());
    assert.equal(result.isError, true);
    assert.ok(calls <= 2);
    assert.doesNotMatch(JSON.stringify(result), /secret|秘密/);
  }
});

it('times out and honors cancellation while the transport or body is stalled', async () => {
  for (const stage of ['fetch', 'body']) {
    for (const action of ['timeout', 'abort']) {
      const started = Promise.withResolvers<void>();
      let canceled = false;
      const abort = new AbortController();
      const tool = new ReadUrlTool({
        allowedOrigins,
        timeoutMs: action === 'timeout' ? 30 : 2000,
        fetch: async () => {
          if (stage === 'fetch') {
            started.resolve();
            return new Promise<Response>(() => {});
          }
          return new Response(
            new ReadableStream({
              pull() {
                started.resolve();
              },
              cancel() {
                canceled = true;
              },
            }),
            { headers: { 'content-type': 'text/plain' } },
          );
        },
      });
      const pending = tool.execute({ url: origin }, context(abort.signal));
      await started.promise;
      if (action === 'abort') {
        abort.abort(new Error('stopped'));
        await assert.rejects(pending, /stopped/);
      } else assert.equal((await pending).isError, true);
      if (stage === 'body') assert.equal(canceled, true);
    }
  }
});

it('bounds the configured origins and calls fetch without a receiver', async () => {
  assert.throws(
    () => new ReadUrlTool({ allowedOrigins: [origin, 'https://other.example'], maxOrigins: 1 }),
    RangeError,
  );
  let receiver: unknown;
  const tool = new ReadUrlTool({
    allowedOrigins,
    fetch: async function (this: unknown) {
      receiver = this;
      return new Response('ok', { headers: { 'content-type': 'text/plain' } });
    },
  });
  const result = await tool.execute({ url: origin }, context());
  assert.deepEqual(result.structured, { url: `${origin}/`, text: 'ok' });
  assert.equal(receiver, undefined);
});

it('times out on its configured clock', async () => {
  const clock = new ManualClock(0);
  const started = Promise.withResolvers<void>();
  let fetchSignal: AbortSignal | undefined;
  const tool = new ReadUrlTool({
    allowedOrigins,
    timeoutMs: 5_000,
    clock,
    fetch: async (_url, init) => {
      fetchSignal = init?.signal ?? undefined;
      started.resolve();
      return new Promise<Response>(() => {});
    },
  });
  const pending = tool.execute({ url: origin }, context());
  await started.promise;
  assert.equal(clock.pending, 1);
  clock.advance(4_999);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchSignal?.aborted, false);
  clock.advance(1);
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /timed out/);
  assert.equal(fetchSignal?.aborted, true);
  assert.equal(clock.pending, 0);
});
