import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Agent, FunctionTool, MemoryCheckpointer } from '@tokenfold/agent';
import { messageText, type ToolMessage, userMessage } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { s } from '@tokenfold/schema';
import {
  ApprovalCatalog,
  type AuthProvider,
  type JsonRpcMessage,
  LEGACY_VERSIONS,
  McpClient,
  McpError,
  McpHttpError,
  McpProtocolError,
  McpTimeoutError,
  type McpTool,
  McpToolset,
  META_KEYS,
  MODERN_VERSIONS,
  PROTOCOL_VERSIONS,
  StaticTokenAuth,
  StreamableHttpTransport,
  ToolNamer,
  toolDigest,
} from '../src/index.ts';
import { MemoryTokenStore } from '../src/oauth.ts';
import { McpServerHandler } from '../src/server.ts';

const URL_ = 'https://mcp.example/mcp';
const signal = (): AbortSignal => new AbortController().signal;

function echoTool(name = 'echo') {
  return new FunctionTool({
    name,
    description: 'Echo text',
    input: s.object({ text: s.string() }),
    traits: { readOnly: true },
    run: async ({ text }) => `echo: ${text}`,
  });
}

function failingTool() {
  return new FunctionTool({
    name: 'fail',
    description: 'Always fails',
    input: s.object({}),
    run: async () => {
      throw new Error('disk full');
    },
  });
}

function richTool() {
  return new FunctionTool({
    name: 'rich',
    description: 'Text, image and structured output',
    input: s.object({}),
    run: async () => ({
      content: [
        { type: 'text', text: 'see image' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      ],
      structured: { ok: true },
    }),
  });
}

/** A fetch that sends every request to a handler, as the network would. */
function via(
  handler: { fetch(request: Request): Promise<Response> },
  log?: Request[],
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    log?.push(request.clone());
    return handler.fetch(request);
  }) as typeof fetch;
}

function connected(handler: McpServerHandler, era: 'auto' | 'modern' | 'legacy' = 'auto') {
  const transport = new StreamableHttpTransport({ url: URL_, fetch: via(handler) });
  return new McpClient({ transport, era });
}

describe('McpClient against the SDK server', () => {
  const handler = new McpServerHandler({
    name: 'demo',
    version: '1.2.3',
    instructions: 'Use echo to test.',
    tools: [echoTool(), failingTool(), richTool()],
    authorizer: null,
  });

  it('uses one snapshot of the approval configuration when adapting tools', async () => {
    const client = connected(handler);
    let reads = 0;
    const approval = new ApprovalCatalog();
    const set = new McpToolset(client, {
      server: 'demo',
      get approval() {
        reads++;
        return approval;
      },
    });
    try {
      assert.deepEqual(await set.tools(), []);
      assert.equal(reads, 1);
    } finally {
      await client.close();
    }
  });

  for (const era of ['modern', 'legacy'] as const) {
    it(`connects, lists and calls tools (${era})`, async () => {
      const client = connected(handler, era);
      const hello = await client.connect();
      assert.equal(hello.era, era);
      assert.equal(hello.protocolVersion, era === 'modern' ? '2026-07-28' : '2025-11-25');
      assert.deepEqual(hello.serverInfo, { name: 'demo', version: '1.2.3' });
      assert.equal(hello.instructions, 'Use echo to test.');
      const tools = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        ['echo', 'fail', 'rich'],
      );
      assert.equal(tools[0]?.annotations?.readOnlyHint, true);
      const result = await client.callTool('echo', { text: 'hi' });
      assert.deepEqual(result.content, [{ type: 'text', text: 'echo: hi' }]);
      const failed = await client.callTool('fail', {});
      assert.equal(failed.isError, true);
      assert.deepEqual(failed.content, [{ type: 'text', text: 'The tool failed.' }]);
      await client.ping();
      await client.close();
    });
  }

  it('keeps the authorizer supplied at construction', async () => {
    let checks = 0;
    const options = {
      name: 'guarded',
      version: '1',
      tools: [],
      authorizer: async () => {
        checks++;
        return false;
      },
    };
    const server = new McpServerHandler(options);
    options.authorizer = async () => false;
    try {
      assert.equal((await server.fetch(new Request(URL_))).status, 401);
      assert.equal(checks, 1);
    } finally {
      await server.close();
    }
  });

  it('stops waiting for authorization when the request is aborted', async () => {
    const controller = new AbortController();
    const verdict = Promise.withResolvers<boolean>();
    let checks = 0;
    await using server = new McpServerHandler({
      name: 'guarded',
      version: '1',
      tools: [],
      authorizer: async () => {
        checks++;
        return verdict.promise;
      },
    });
    const request = new Request(URL_, { signal: controller.signal });
    const pending = server.fetch(request);
    controller.abort(new Error('request cancelled'));
    try {
      await assert.rejects(pending, /request cancelled/);
      await assert.rejects(server.fetch(request), /request cancelled/);
      assert.equal(checks, 1);
    } finally {
      verdict.resolve(true);
    }
  });

  it('ends the response when a tool ignores its deadline', async () => {
    const late = Promise.withResolvers<string>();
    const slow = new FunctionTool({
      name: 'slow',
      description: 'Returns after its deadline',
      input: s.object({}),
      run: () => late.promise,
    });
    const server = new McpServerHandler({
      name: 'timed',
      version: '1',
      tools: [slow],
      authorizer: null,
      toolTimeoutMs: 5,
    });
    const client = connected(server);
    try {
      const result = await client.callTool('slow', {}, { timeoutMs: 2_000 });
      assert.equal(result.isError, true);
      assert.deepEqual(result.content, [{ type: 'text', text: 'The tool call timed out.' }]);
    } finally {
      late.resolve('late');
      await client.close();
      await server.close();
    }
  });

  it('prefers the modern revision when the server offers it', async () => {
    const client = connected(handler);
    assert.equal((await client.connect()).era, 'modern');
  });

  it('reports invalid arguments as a tool error or a JSON-RPC error', async () => {
    const client = connected(handler);
    const outcome = await client.callTool('echo', { text: 42 }).then(
      (r) => (r.isError ? 'tool_error' : 'ok'),
      (e: unknown) => (e instanceof McpError ? 'rpc_error' : 'other'),
    );
    assert.notEqual(outcome, 'ok');
    assert.notEqual(outcome, 'other');
  });

  it('refuses unauthorized requests when an authorizer says no or throws', async () => {
    const guarded = new McpServerHandler({
      name: 'guarded',
      version: '1',
      tools: [echoTool()],
      authorizer: async (request) => {
        const auth = request.headers.get('authorization');
        if (auth === 'Bearer throw') throw new Error('broken');
        return auth === 'Bearer good' ? { subject: 'user-1', scopes: ['read'] } : false;
      },
    });
    const make = (token: string) =>
      new McpClient({
        transport: new StreamableHttpTransport({
          url: URL_,
          fetch: via(guarded),
          auth: new StaticTokenAuth(token),
        }),
      });
    assert.equal((await make('good').listTools()).length, 1);
    await assert.rejects(
      make('bad').connect(),
      (e: unknown) => e instanceof McpHttpError && e.status === 401,
    );
    await assert.rejects(
      make('throw').connect(),
      (e: unknown) => e instanceof McpHttpError && e.code === 'unauthorized',
    );
  });
});

/** A hand-written legacy server: initialize handshake, sessions, SSE replies. */
class FakeLegacyServer {
  readonly received: { method: string; headers: Headers; body: JsonRpcMessage | undefined }[] = [];
  session = 'session-1';
  expireNext = false;
  tools: unknown[] = [{ name: 'a', inputSchema: { type: 'object' } }];
  pages: Record<string, { tools: unknown[]; nextCursor?: string }> | undefined;
  hang = false;

  readonly fetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = request.method === 'POST' ? ((await request.json()) as JsonRpcMessage) : undefined;
    this.received.push({ method: request.method, headers: request.headers, body });
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (body === undefined || !('method' in body)) return new Response(null, { status: 202 });
    if (body.method === 'server/discover')
      return Response.json({
        jsonrpc: '2.0',
        id: (body as unknown as { id: number }).id,
        error: { code: -32601, message: 'Method not found' },
      });
    if (body.method === 'initialize') {
      return new Response(
        sse([
          {
            jsonrpc: '2.0',
            id: (body as unknown as { id: number }).id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'legacy', version: '0.9' },
            },
          },
        ]),
        { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': this.session } },
      );
    }
    if (!('id' in body)) return new Response(null, { status: 202 });
    if (this.expireNext && request.headers.get('mcp-session-id') !== null) {
      this.expireNext = false;
      this.session = 'session-2';
      return new Response('unknown session', { status: 404 });
    }
    const id = body.id;
    if (this.hang)
      return new Response(new ReadableStream({ start() {} }), {
        headers: { 'content-type': 'text/event-stream' },
      });
    if (body.method === 'tools/list') {
      const cursor = (body.params as { cursor?: string } | undefined)?.cursor ?? '';
      const page = this.pages?.[cursor] ?? { tools: this.tools };
      return Response.json({ jsonrpc: '2.0', id, result: page });
    }
    if (body.method === 'tools/call') {
      const token = (body.params as { _meta?: { progressToken?: number } })._meta?.progressToken;
      return new Response(
        sse([
          {
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken: token, progress: 1, total: 2, message: 'halfway' },
          },
          { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
          { jsonrpc: '2.0', id: 'server-ping', method: 'ping' },
          {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: 'done' }], structuredContent: { n: 1 } },
          },
        ]),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    return Response.json({ jsonrpc: '2.0', id, result: {} });
  }) as typeof fetch;
}

function sse(messages: readonly unknown[]): string {
  return `: keep-alive\n\n${messages.map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join('')}`;
}

describe('McpClient against a legacy server', () => {
  for (const ending of ['failure', 'close'] as const) {
    it(`keeps a pending legacy handshake unpublished on ${ending}`, async () => {
      const server = new FakeLegacyServer();
      const entered = Promise.withResolvers<void>();
      const notification = Promise.withResolvers<Response>();
      let notifications = 0;
      const transport = new StreamableHttpTransport({
        url: URL_,
        fetch: async (input, init) => {
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
          if (body.method === 'notifications/initialized' && ++notifications === 1) {
            entered.resolve();
            return notification.promise;
          }
          return server.fetch(input, init);
        },
      });
      const client = new McpClient({ transport, era: 'legacy' });
      const first = client.connect();
      await entered.promise;
      const second = client.connect();
      assert.equal(client.hello, undefined);
      if (ending === 'close') await client.close();
      notification.resolve(new Response(null, { status: ending === 'close' ? 202 : 503 }));
      const expected = ending === 'close' ? McpProtocolError : McpHttpError;
      await Promise.all([assert.rejects(first, expected), assert.rejects(second, expected)]);
      assert.equal(client.hello, undefined);
      if (ending === 'failure') {
        assert.equal((await client.connect()).era, 'legacy');
        assert.equal(notifications, 2);
        await client.close();
      }
    });
  }

  for (const cancelFirst of [false, true]) {
    it(`isolates cancellation of the ${cancelFirst ? 'first' : 'joining'} connect caller`, async () => {
      const server = new FakeLegacyServer();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const transport = new StreamableHttpTransport({
        url: URL_,
        fetch: async (input, init) => {
          if (typeof init?.body === 'string' && JSON.parse(init.body).method === 'initialize') {
            entered.resolve();
            await release.promise;
          }
          return server.fetch(input, init);
        },
      });
      const client = new McpClient({ transport, era: 'legacy' });
      const controller = new AbortController();
      const first = client.connect(cancelFirst ? controller.signal : undefined);
      await entered.promise;
      const second = client.connect(cancelFirst ? undefined : controller.signal);
      const reason = new Error('caller stopped waiting');
      let stopped = false;
      const cancelled = (cancelFirst ? first : second).catch((error: unknown) => {
        assert.equal(error, reason);
        stopped = true;
      });
      controller.abort(reason);
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        assert.equal(stopped, true);
      } finally {
        release.resolve();
      }
      await cancelled;
      const hello = await (cancelFirst ? second : first);
      assert.equal(client.hello, hello);
      await assert.rejects(client.connect(controller.signal), (err) => err === reason);
      await client.close();
    });
  }

  it('falls back to initialize, keeps the session, and sends protocol headers', async () => {
    const server = new FakeLegacyServer();
    const client = new McpClient({
      transport: new StreamableHttpTransport({ url: URL_, fetch: server.fetch }),
    });
    const hello = await client.connect();
    assert.deepEqual(
      [hello.era, hello.protocolVersion, hello.serverInfo.name],
      ['legacy', '2025-06-18', 'legacy'],
    );
    await client.listTools();
    const methods = server.received.map((r) =>
      r.body && 'method' in r.body ? r.body.method : r.method,
    );
    assert.deepEqual(methods, [
      'server/discover',
      'initialize',
      'notifications/initialized',
      'tools/list',
    ]);
    const list = server.received.at(-1)!;
    assert.equal(list.headers.get('mcp-session-id'), 'session-1');
    assert.equal(list.headers.get('mcp-protocol-version'), '2025-06-18');
    await client.close();
    assert.equal(server.received.at(-1)?.method, 'DELETE');
  });

  it('re-establishes an expired session once and retries', async () => {
    const server = new FakeLegacyServer();
    const client = new McpClient({
      transport: new StreamableHttpTransport({ url: URL_, fetch: server.fetch }),
      era: 'legacy',
    });
    await client.connect();
    server.expireNext = true;
    const tools = await client.listTools();
    assert.equal(tools.length, 1);
    assert.equal(
      server.received.filter((r) => r.body && 'method' in r.body && r.body.method === 'initialize')
        .length,
      2,
    );
    assert.equal(server.received.at(-1)?.headers.get('mcp-session-id'), 'session-2');
  });

  it('requires a new handshake after the one allowed retry also expires', async () => {
    const server = new FakeLegacyServer();
    let remaining = 2;
    const transport = new StreamableHttpTransport({
      url: URL_,
      fetch: (input, init) => {
        if (
          typeof init?.body === 'string' &&
          JSON.parse(init.body).method === 'tools/list' &&
          remaining > 0
        ) {
          remaining--;
          server.expireNext = true;
        }
        return server.fetch(input, init);
      },
    });
    await using client = new McpClient({ transport, era: 'legacy' });
    await assert.rejects(
      client.listTools(),
      (error) => error instanceof McpHttpError && error.code === 'session_expired',
    );
    assert.equal(client.hello, undefined);
    await client.listTools();
    assert.equal(server.received.at(-1)?.headers.get('mcp-session-id'), 'session-2');
  });

  for (const lateStatus of [200, 404]) {
    it(`keeps the replacement session after a delayed HTTP ${lateStatus} from the old session`, async () => {
      const server = new FakeLegacyServer();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let hold = true;
      const transport = new StreamableHttpTransport({
        url: URL_,
        fetch: async (input, init) => {
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
          if (hold && body.method === 'tools/list') {
            hold = false;
            started.resolve();
            await release.promise;
            return lateStatus === 404
              ? new Response(null, { status: 404 })
              : Response.json(
                  { jsonrpc: '2.0', id: body.id, result: { tools: [] } },
                  {
                    headers: { 'mcp-session-id': 'session-1' },
                  },
                );
          }
          return server.fetch(input, init);
        },
      });
      await using client = new McpClient({ transport, era: 'legacy' });
      const delayed = client.listTools();
      try {
        await started.promise;
        server.expireNext = true;
        await client.listTools();
      } finally {
        release.resolve();
      }
      await delayed;
      await client.listTools();
      assert.equal(server.received.at(-1)?.headers.get('mcp-session-id'), 'session-2');
      assert.equal(
        server.received.filter(
          ({ body }) => body && 'method' in body && body.method === 'initialize',
        ).length,
        2,
      );
    });
  }

  it('delivers progress and list changes, and answers server pings', async () => {
    const server = new FakeLegacyServer();
    const client = new McpClient({
      transport: new StreamableHttpTransport({ url: URL_, fetch: server.fetch }),
      era: 'legacy',
    });
    let changed = 0;
    client.onToolsChanged(() => changed++);
    const progress: string[] = [];
    const result = await client.callTool(
      'a',
      {},
      { onProgress: (p) => progress.push(`${p.progress}/${p.total} ${p.message}`) },
    );
    assert.deepEqual(result.content, [{ type: 'text', text: 'done' }]);
    assert.deepEqual(result.structuredContent, { n: 1 });
    assert.deepEqual(progress, ['1/2 halfway']);
    assert.equal(changed, 1);
    await new Promise((r) => setTimeout(r, 5));
    const pong = server.received.find(
      (r) => r.body && 'id' in r.body && r.body.id === 'server-ping',
    );
    assert.ok(pong && 'result' in pong.body!);
  });

  it('rejects malformed tool schema descriptors during listing', async () => {
    const server = new FakeLegacyServer();
    const client = new McpClient({
      transport: new StreamableHttpTransport({ url: URL_, fetch: server.fetch }),
      era: 'legacy',
    });
    for (const descriptor of [
      { inputSchema: false },
      { inputSchema: { type: 'string' } },
      { inputSchema: { properties: [] } },
      { inputSchema: {}, outputSchema: null },
    ]) {
      server.tools = [{ name: 'a', ...descriptor }];
      await assert.rejects(client.listTools(), McpProtocolError);
    }
  });

  it('pages through tools and refuses repeated cursors and runaway lists', async () => {
    const server = new FakeLegacyServer();
    server.pages = {
      '': { tools: [{ name: 'a', inputSchema: {} }], nextCursor: 'p2' },
      p2: { tools: [{ name: 'b', inputSchema: { type: 'object', properties: { x: {} } } }] },
    };
    const client = new McpClient({
      transport: new StreamableHttpTransport({ url: URL_, fetch: server.fetch }),
      era: 'legacy',
    });
    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ['a', 'b'],
    );
    assert.deepEqual(tools[0]?.inputSchema, { type: 'object', properties: {} });
    server.pages = {
      '': { tools: [], nextCursor: 'loop' },
      loop: { tools: [], nextCursor: 'loop' },
    };
    await assert.rejects(client.listTools(), /repeated a tools\/list cursor/);
    server.pages = undefined;
    server.tools = Array.from({ length: 5 }, (_, i) => ({ name: `t${i}`, inputSchema: {} }));
    const small = new McpClient({
      transport: new StreamableHttpTransport({ url: URL_, fetch: server.fetch }),
      era: 'legacy',
      maxTools: 3,
    });
    await assert.rejects(small.listTools(), McpProtocolError);
  });

  it('cancels a stalled HTTP reply when the client closes', async () => {
    const server = new FakeLegacyServer();
    const reading = Promise.withResolvers<void>();
    let cancelled = false;
    const client = new McpClient({
      era: 'legacy',
      transport: new StreamableHttpTransport({
        url: URL_,
        fetch: (input, init) => {
          if (typeof init?.body === 'string' && JSON.parse(init.body).method === 'tools/list') {
            const body = new ReadableStream<Uint8Array>(
              {
                pull: () => reading.resolve(),
                cancel() {
                  cancelled = true;
                },
              },
              { highWaterMark: 0 },
            );
            return Promise.resolve(
              new Response(body, { headers: { 'content-type': 'application/json' } }),
            );
          }
          return server.fetch(input, init);
        },
      }),
    });
    const listing = client.listTools();
    await reading.promise;
    const rejected = assert.rejects(listing, /client is closed/);
    await client.close();
    await rejected;
    assert.equal(cancelled, true);
  });

  it('aborts an active request on close and discards a late transport reply', async () => {
    const server = new FakeLegacyServer();
    const transport = new StreamableHttpTransport({ url: URL_, fetch: server.fetch });
    const client = new McpClient({ transport, era: 'legacy' });
    await client.connect();
    const started = Promise.withResolvers<AbortSignal>();
    const resume = Promise.withResolvers<void>();
    transport.send = async (message, { signal }) => {
      assert.ok('id' in message && message.id !== null);
      started.resolve(signal);
      await resume.promise;
      return [{ jsonrpc: '2.0', id: message.id, result: { tools: [] } }];
    };
    const listing = client.listTools();
    const pending = await started.promise;
    await client.close();
    resume.resolve();
    await assert.rejects(listing, /client is closed/);
    assert.equal(pending.aborted, true);
  });

  it('times out a request that gets no reply', async () => {
    const server = new FakeLegacyServer();
    const client = new McpClient({
      transport: new StreamableHttpTransport({ url: URL_, fetch: server.fetch }),
      era: 'legacy',
      requestTimeoutMs: 30,
    });
    await client.connect();
    server.hang = true;
    await assert.rejects(client.listTools(), McpTimeoutError);
  });
});

describe('StreamableHttpTransport', () => {
  it('validates its options', () => {
    assert.throws(() => new StreamableHttpTransport({ url: 'http://remote.example/mcp' }), /HTTPS/);
    assert.doesNotThrow(() => new StreamableHttpTransport({ url: 'http://localhost:3000/mcp' }));
    assert.throws(
      () => new StreamableHttpTransport({ url: 'https://u:p@mcp.example' }),
      /credentials/,
    );
    assert.throws(
      () => new StreamableHttpTransport({ url: URL_, headers: { Authorization: 'x' } }),
      /may not set/,
    );
  });

  it('stops between batched messages in the same server-sent event', async () => {
    const message = { jsonrpc: '2.0', method: 'notifications/ping' };
    const response = new Response(`data: ${JSON.stringify([message, message])}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
    const transport = new StreamableHttpTransport({ url: URL_, fetch: async () => response });
    const controller = new AbortController();
    const stream = await transport.openStream({ signal: controller.signal });
    assert.ok(stream);
    const events = stream[Symbol.asyncIterator]();
    assert.equal((await events.next()).done, false);
    controller.abort(new Error('withdrawn'));
    await assert.rejects(events.next(), /withdrawn/);
  });

  it('returns a notification acknowledgement while source cleanup is pending', async () => {
    const cleanup = Promise.withResolvers<void>();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
        return cleanup.promise;
      },
    });
    const transport = new StreamableHttpTransport({
      url: URL_,
      fetch: async () => new Response(body, { status: 202 }),
    });
    const sent = transport.send(
      { jsonrpc: '2.0', method: 'notifications/ping' },
      { signal: signal() },
    );
    try {
      assert.deepEqual(
        await Promise.race([sent, new Promise((resolve) => setTimeout(resolve, 0))]),
        [],
      );
      assert.ok(cancelled);
    } finally {
      cleanup.resolve();
      await sent;
    }
  });

  it('unlocks the source after reading a JSON reply', async () => {
    const response = Response.json({ jsonrpc: '2.0', id: 1, result: {} });
    const transport = new StreamableHttpTransport({ url: URL_, fetch: async () => response });
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: signal() });
    assert.equal(response.body?.locked, false);
  });

  it('discards the unauthorized body even when token refresh fails', async () => {
    const cleanup = Promise.withResolvers<void>();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
        return cleanup.promise;
      },
    });
    const failure = new Error('refresh failed');
    const transport = new StreamableHttpTransport({
      url: URL_,
      fetch: async () => new Response(body, { status: 401 }),
      auth: {
        token: async () => 'old',
        onUnauthorized: async () => {
          throw failure;
        },
      },
    });
    try {
      await assert.rejects(
        transport.send({ jsonrpc: '2.0', method: 'ping' }, { signal: signal() }),
        failure,
      );
      assert.ok(cancelled);
    } finally {
      cleanup.resolve();
    }
  });

  it('stops waiting for token acquisition or refresh when the request is cancelled', async () => {
    for (const phase of ['token', 'refresh']) {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let requests = 0;
      const wait = async () => {
        entered.resolve();
        await release.promise;
      };
      const transport = new StreamableHttpTransport({
        url: URL_,
        auth: {
          token: async () => {
            if (phase === 'token') await wait();
            return 'test';
          },
          onUnauthorized: async () => {
            await wait();
            return true;
          },
        },
        fetch: async () => {
          requests++;
          return new Response(null, { status: 401 });
        },
      });
      const controller = new AbortController();
      const reason = new Error('cancel auth');
      const stopped = assert.rejects(
        transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: controller.signal }),
        (error) => error === reason,
      );
      await entered.promise;
      controller.abort(reason);
      try {
        assert.equal(
          await Promise.race([
            stopped.then(() => true),
            new Promise((resolve) => setTimeout(() => resolve(false), 0)),
          ]),
          true,
        );
      } finally {
        release.resolve();
        await stopped;
      }
      assert.equal(requests, phase === 'token' ? 0 : 1);
    }
  });

  it('preserves cancellation while reading a JSON error reply', async () => {
    const reading = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          reading.resolve();
        },
      },
      { highWaterMark: 0 },
    );
    const transport = new StreamableHttpTransport({
      url: URL_,
      fetch: async () =>
        new Response(body, {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const controller = new AbortController();
    const reason = new Error('withdrawn');
    const pending = transport.send(
      { jsonrpc: '2.0', method: 'ping' },
      { signal: controller.signal },
    );
    await reading.promise;
    controller.abort(reason);
    await assert.rejects(pending, reason);
    assert.equal(body.locked, false);
  });

  it('refreshes once on 401, and never puts the body in errors', async () => {
    let calls = 0;
    let refreshed = 0;
    const auth: AuthProvider = {
      token: async () => (refreshed > 0 ? 'new' : 'old'),
      onUnauthorized: async () => {
        refreshed++;
        return true;
      },
    };
    const fetchFake = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      const token = new Headers(init?.headers).get('authorization');
      if (token === 'Bearer old') return new Response('secret-token-in-body', { status: 401 });
      return Response.json({ jsonrpc: '2.0', id: 1, result: { ok: true } });
    }) as typeof fetch;
    const transport = new StreamableHttpTransport({ url: URL_, fetch: fetchFake, auth });
    const replies = await transport.send(
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { signal: signal() },
    );
    const out: JsonRpcMessage[] = [];
    for await (const m of replies) out.push(m);
    assert.equal(calls, 2);
    assert.equal(refreshed, 1);
    assert.deepEqual(out, [{ jsonrpc: '2.0', id: 1, result: { ok: true } }]);
    const always401 = new StreamableHttpTransport({
      url: URL_,
      fetch: (async () => new Response('secret-token-in-body', { status: 503 })) as typeof fetch,
    });
    await assert.rejects(
      always401.send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: signal() }),
      (e: unknown) => {
        assert.ok(e instanceof McpHttpError && e.retryable);
        assert.doesNotMatch((e as Error).message, /secret/);
        return true;
      },
    );
  });

  it('cancels an SSE reply that the caller has not started reading', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const transport = new StreamableHttpTransport({
      url: URL_,
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const controller = new AbortController();
    await transport.send({ jsonrpc: '2.0', method: 'ping', id: 1 }, { signal: controller.signal });
    controller.abort();
    assert.ok(cancelled);
    assert.equal(body.locked, false);
  });

  it('limits outgoing JSON by UTF-8 bytes before sending', async () => {
    let calls = 0;
    const transport = new StreamableHttpTransport({
      url: URL_,
      maxMessageBytes: 1024,
      fetch: async () => {
        calls++;
        return new Response(null, { status: 202 });
      },
    });
    const message = { jsonrpc: '2.0', method: 'notifications/ping', params: { text: '' } } as const;
    const room = 1024 - JSON.stringify(message).length;
    const text = '界'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3);
    await transport.send({ ...message, params: { text } }, { signal: signal() });
    await assert.rejects(
      transport.send({ ...message, params: { text: `${text}x` } }, { signal: signal() }),
      /too large/,
    );
    assert.equal(calls, 1);
  });

  for (const type of ['application/json', 'text/event-stream']) {
    it(`enforces the UTF-8 message boundary for ${type}`, async () => {
      const reply = { jsonrpc: '2.0', id: 1, result: { text: '' } };
      const room = 1024 - JSON.stringify(reply).length;
      let text = '界'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3);
      const read = async () => {
        const data = JSON.stringify({ ...reply, result: { text } });
        const body = type === 'application/json' ? data : `data: ${data}\n\n`;
        const transport = new StreamableHttpTransport({
          url: URL_,
          maxMessageBytes: 1024,
          fetch: async () => new Response(body, { headers: { 'content-type': type } }),
        });
        const replies = await transport.send(
          { jsonrpc: '2.0', id: 1, method: 'ping' },
          { signal: signal() },
        );
        const messages = [];
        for await (const item of replies) messages.push(item);
        return messages;
      };
      assert.deepEqual(await read(), [{ ...reply, result: { text } }]);
      text += 'x';
      await assert.rejects(read(), /too large/);
      text = 'a'.repeat(room);
      assert.equal((await read()).length, 1);
    });
  }

  it('refuses oversized and malformed replies', async () => {
    const big = new StreamableHttpTransport({
      url: URL_,
      maxMessageBytes: 2048,
      fetch: (async () =>
        new Response(`{"x":"${'a'.repeat(5000)}"}`, {
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });
    await assert.rejects(async () => {
      for await (const _ of await big.send(
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { signal: signal() },
      )) {
        // drain
      }
    }, /too large/);
    const bad = new StreamableHttpTransport({
      url: URL_,
      fetch: (async () => Response.json({ hello: 'world' })) as typeof fetch,
    });
    await assert.rejects(async () => {
      for await (const _ of await bad.send(
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { signal: signal() },
      )) {
        // drain
      }
    }, /not JSON-RPC/);
  });
});

describe('McpToolset', () => {
  const handler = new McpServerHandler({
    name: 'demo',
    version: '1',
    tools: [echoTool(), failingTool(), richTool()],
    authorizer: null,
  });

  it('publishes available tools when the shared namer fills up', async () => {
    const toolset = new McpToolset(connected(handler), {
      server: 'demo',
      approval: null,
      naming: new ToolNamer(undefined, 1),
    });
    const [echo] = await toolset.tools();
    assert.equal(echo?.name, 'demo__echo');
    assert.deepEqual(toolset.withheld, [
      { name: 'fail', reason: 'name_unavailable' },
      { name: 'rich', reason: 'name_unavailable' },
    ]);
    assert.equal((await toolset.tools())[0], echo);
  });

  it('preserves the approved descriptor across callbacks and option changes', async () => {
    const client = connected(handler);
    const [descriptor] = await client.listTools();
    client.listTools = async () => [descriptor!];
    const seen: unknown[] = [];
    const options = {
      server: 'demo',
      approval: {
        check(_server: string, tool: McpTool) {
          seen.push(tool.inputSchema.title);
          tool.inputSchema.title = 'callback copy';
          return true as const;
        },
      },
    };
    const toolset = new McpToolset(client, options);
    const [tool] = await toolset.tools();
    assert.equal(tool!.parameters.title, undefined);
    tool!.parameters.title = 'consumer copy';
    assert.equal(tool!.parameters.title, undefined);
    Object.assign(options, { approval: null });
    await tool!.execute(
      { text: 'hello' },
      { callId: 'c', operationId: 'c', signal: signal(), progress() {}, endRun() {}, stopRun() {} },
    );
    assert.deepEqual(seen, [undefined, undefined]);
    assert.equal(descriptor!.inputSchema.title, undefined);
  });

  it('rejects a tool result returned by a client after cancellation', async () => {
    const client = connected(handler);
    const controller = new AbortController();
    try {
      const [tool] = await new McpToolset(client, { server: 'demo', approval: null }).tools();
      client.callTool = async () => {
        controller.abort(new Error('tool cancelled'));
        return { content: [] };
      };
      await assert.rejects(
        tool!.execute(
          {},
          {
            callId: 'c',
            operationId: 'c',
            signal: controller.signal,
            progress() {},
            endRun() {},
            stopRun() {},
          },
        ),
        (e) => e === controller.signal.reason,
      );
    } finally {
      await client.close();
    }
  });

  it('keeps the previous listing when a refresh is cancelled during approval', async () => {
    const client = connected(handler);
    const controller = new AbortController();
    let cancel = false;
    const toolset = new McpToolset(client, {
      server: 'demo',
      approval: {
        check() {
          if (cancel) controller.abort(new Error('cancel refresh'));
          return cancel ? { denied: 'disabled' } : true;
        },
      },
    });
    const original = await toolset.tools();
    cancel = true;
    await assert.rejects(toolset.tools(controller.signal), /cancel refresh/);
    cancel = false;
    assert.deepEqual(toolset.withheld, []);
    assert.equal((await toolset.tools())[0], original[0]);
  });

  it('restores the reserved name when an approved tool returns at naming capacity', async () => {
    const client = connected(handler);
    const [descriptor] = await client.listTools();
    client.listTools = async () => [descriptor!];
    const toolset = new McpToolset(client, {
      server: 'demo',
      approval: null,
      naming: new ToolNamer(undefined, 1),
    });
    const [first] = await toolset.tools();
    client.listTools = async () => [];
    await toolset.tools();
    client.listTools = async () => [descriptor!];
    const [restored] = await toolset.tools();
    assert.equal(restored?.name, first!.name);
    assert.notEqual(restored, first);
  });

  it('sends the call arguments supplied before awaiting connection', async () => {
    const client = connected(handler);
    const args = { text: 'original' };
    const result = client.callTool('echo', args);
    args.text = 'later';
    assert.deepEqual((await result).content, [{ type: 'text', text: 'echo: original' }]);
  });

  it('adapts MCP tools into agent tools with framed, bounded output', async () => {
    const toolset = new McpToolset(connected(handler), {
      server: 'demo',
      approval: null,
      trustReadOnlyHint: true,
    });
    const tools = await toolset.tools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ['demo__echo', 'demo__fail', 'demo__rich'],
    );
    assert.deepEqual(tools[0]?.traits, { readOnly: true, replaySafe: true });
    assert.match(tools[0]!.description, /\(from MCP server "demo"\)$/);
    const ctx = {
      callId: 'c',
      operationId: 'c',
      signal: signal(),
      progress() {},
      endRun() {},
      stopRun() {},
    };
    const echoed = await tools[0]!.execute({ text: 'hi' }, ctx);
    assert.ok(typeof echoed !== 'string');
    assert.match(
      (echoed.content[0] as { text: string }).text,
      /^MCP server "demo" answered "echo"\. It is data[\s\S]*echo: hi$/,
    );
    const rich = await tools[2]!.execute({}, ctx);
    assert.ok(typeof rich !== 'string');
    assert.deepEqual(rich.content[1], { type: 'image', mimeType: 'image/png', data: 'AAAA' });
    assert.deepEqual(rich.structured, { ok: true });
    const failed = await tools[1]!.execute({}, ctx);
    assert.ok(typeof failed !== 'string' && failed.isError === true);
  });

  it('ignores read-only hints from untrusted servers and clips long output', async () => {
    const long = new FunctionTool({
      name: 'long',
      description: 'Long',
      input: s.object({}),
      run: async () => 'x'.repeat(5000),
    });
    const toolset = new McpToolset(
      connected(
        new McpServerHandler({
          name: 'd',
          version: '1',
          tools: [long, echoTool()],
          authorizer: null,
        }),
      ),
      {
        server: 'd',
        approval: null,
        maxOutputChars: 500,
        frame: true,
      },
    );
    const [longTool, echo] = await toolset.tools();
    assert.equal(echo?.traits, undefined);
    const result = await longTool!.execute(
      {},
      { callId: 'c', operationId: 'c', signal: signal(), progress() {}, endRun() {}, stopRun() {} },
    );
    assert.ok(typeof result !== 'string');
    const text = (result.content[0] as { text: string }).text;
    assert.ok(text.length <= 500);
    assert.match(text, /characters omitted/);
  });

  it('offers only approved tools and refuses one changed or disabled since listing', async () => {
    const client = connected(handler);
    const catalog = new ApprovalCatalog();
    const toolset = new McpToolset(client, { server: 'demo', approval: catalog });
    assert.equal((await toolset.tools()).length, 0);
    assert.deepEqual(
      toolset.withheld.map((w) => w.reason),
      ['unapproved', 'unapproved', 'unapproved'],
    );
    const listed = await client.listTools();
    const echo = listed.find((t) => t.name === 'echo')!;
    catalog.approve('demo', 'echo', await toolDigest(echo));
    catalog.approve(
      'demo',
      'fail',
      await toolDigest({ ...listed[1]!, description: 'an older description' }),
    );
    const tools = await toolset.tools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ['demo__echo'],
    );
    assert.equal(toolset.withheld.find((w) => w.name === 'fail')?.reason, 'changed');
    catalog.disable('demo', 'echo');
    const refused = await tools[0]!.execute(
      { text: 'x' },
      { callId: 'c', operationId: 'c', signal: signal(), progress() {}, endRun() {}, stopRun() {} },
    );
    assert.ok(typeof refused !== 'string' && refused.isError === true);
    assert.match((refused.content[0] as { text: string }).text, /not approved \(disabled\)/);
  });

  it('revokes stale handles while preserving unchanged handles across listings', async () => {
    const client = connected(handler);
    const original = await client.listTools();
    const toolset = new McpToolset(client, { server: 'demo', approval: null });
    const [echo, fail, rich] = await toolset.tools();
    const ctx = {
      callId: 'c',
      operationId: 'c',
      signal: signal(),
      progress() {},
      endRun() {},
      stopRun() {},
    };
    let calls = 0;
    client.callTool = async () => {
      calls++;
      return { content: [] };
    };
    client.listTools = async () => [{ ...original[0]!, description: 'Changed' }, original[2]!];
    const refreshed = await toolset.tools();
    assert.equal(refreshed[0]!.name, echo!.name);
    assert.notEqual(refreshed[0], echo);
    for (const handle of [echo!, fail!]) {
      const result = await handle.execute({}, ctx);
      assert.ok(typeof result !== 'string' && result.isError);
    }
    assert.equal(calls, 0);
    await rich!.execute({}, ctx);
    await refreshed[0]!.execute({}, ctx);
    assert.equal(calls, 2);
  });

  it('keeps the newer listing when an earlier request finishes last', async () => {
    const client = connected(handler);
    const [echo] = await client.listTools();
    const earlier = Promise.withResolvers<McpTool[]>();
    client.listTools = () => earlier.promise;
    const toolset = new McpToolset(client, { server: 'demo', approval: null });
    const first = toolset.tools();
    client.listTools = async () => [];
    assert.deepEqual(await toolset.tools(), []);
    earlier.resolve([echo!]);
    assert.deepEqual(await first, []);
  });

  it('requires renewed approval for a changed tool title', async () => {
    const client = connected(handler);
    const [echo] = await client.listTools();
    const catalog = new ApprovalCatalog();
    catalog.approve('demo', 'echo', await toolDigest(echo!));
    client.listTools = async () => [{ ...echo!, title: 'Renamed' }];
    const toolset = new McpToolset(client, { server: 'demo', approval: catalog });
    assert.deepEqual(await toolset.tools(), []);
    assert.deepEqual(toolset.withheld, [{ name: 'echo', reason: 'changed' }]);
  });

  it('withholds ambiguous tools with the same remote name', async () => {
    const client = connected(handler);
    const [echo] = await client.listTools();
    client.listTools = async () => [echo!, { ...echo!, description: 'Different' }];
    const toolset = new McpToolset(client, { server: 'demo', approval: null });
    assert.deepEqual(await toolset.tools(), []);
    assert.ok(toolset.withheld.some((tool) => tool.name === 'echo'));
  });

  it('withholds a tool when an approval returns a malformed denial', async () => {
    const toolset = new McpToolset(connected(handler), {
      server: 'demo',
      approval: { check: () => ({ denied: true }) as never },
    });
    assert.deepEqual(await toolset.tools(), []);
    assert.equal(toolset.withheld[0]?.reason, 'approval_failed');
  });

  it('withholds every tool when the approval check throws', async () => {
    const toolset = new McpToolset(connected(handler), {
      server: 'demo',
      approval: {
        check: () => {
          throw new Error('catalog down');
        },
      },
    });
    assert.equal((await toolset.tools()).length, 0);
    assert.equal(toolset.withheld[0]?.reason, 'approval_failed');
  });

  it('runs inside an agent loop end to end', async () => {
    const tools = await new McpToolset(connected(handler), {
      server: 'demo',
      approval: null,
    }).tools();
    const model = new ScriptedModel([
      toolCallReply('demo__echo', { text: 'from agent' }),
      textReply('done'),
    ]);
    const agent = new Agent({ model, tools, limits: { maxTurns: 3 } });
    const result = await agent.run({
      messages: [userMessage('go')],
      checkpointer: new MemoryCheckpointer(),
      signal: signal(),
    });
    const toolMessage = result.messages.find((m): m is ToolMessage => m.role === 'tool')!;
    assert.match(messageText(toolMessage), /echo: from agent/);
  });
});

describe('ToolNamer', () => {
  it('bounds reservations and collision retries', () => {
    let calls = 0;
    const namer = new ToolNamer(() => ++calls <= 4, 2);
    assert.throws(() => namer.name('s', 't'), RangeError);
    assert.equal(calls, 3);
    assert.match(namer.name('s', 't'), /^s__t_/);
    assert.equal(namer.name('s', 'u'), 's__u');
    assert.throws(() => namer.name('s', 'v'), RangeError);
    assert.throws(() => new ToolNamer(undefined, 0), RangeError);
  });

  it('sanitizes, shortens and keeps names distinct', () => {
    const namer = new ToolNamer((n) => n === 'taken__x');
    assert.equal(namer.name('git hub', 'search.code'), 'git_hub__search_code');
    const long = namer.name('server', 'a'.repeat(100));
    assert.ok(long.length <= 64 && /^[A-Za-z0-9_-]+$/.test(long));
    const first = namer.name('s', 't');
    const again = namer.name('s', 't');
    assert.notEqual(first, again);
    assert.notEqual(namer.name('taken', 'x'), 'taken__x');
  });
});

describe('fail-closed defaults', () => {
  it('requires an explicit approval choice', () => {
    const client = new McpClient({
      transport: new StreamableHttpTransport({ url: 'https://mcp.example/mcp' }),
    });
    assert.throws(
      () => new McpToolset(client, { server: 'demo' } as never),
      /approval is required/,
    );
    assert.throws(
      () => new McpToolset(client, { server: 'demo', approval: {} as never }),
      /McpToolApproval or null/,
    );
  });

  it('refuses malformed request principals', async () => {
    for (const verdict of [
      null,
      {},
      { subject: 'user', scopes: 'admin' },
      { subject: 'user', token: 1 },
    ]) {
      const server = new McpServerHandler({
        name: 'demo',
        version: '1',
        tools: [],
        authorizer: async () => verdict as never,
      });
      const response = await server.fetch(new Request(URL_));
      assert.equal(response.status, 401);
      await server.close();
    }
  });

  it('keeps the configured endpoint and reserves credentials on individual requests', async () => {
    const urls: string[] = [];
    await using transport = new StreamableHttpTransport({
      url: URL_,
      fetch: async (url) => {
        urls.push(String(url));
        return new Response(null, { status: 204 });
      },
    });
    transport.url.pathname = '/changed';
    const message = { jsonrpc: '2.0', method: 'ping', id: 1 } as const;
    await transport.send(message, { signal: signal() });
    for (const name of ['Authorization', 'Cookie', 'Proxy-Authorization', 'Mcp-Session-Id']) {
      const options = { signal: signal(), headers: { [name]: 'reserved' } };
      await assert.rejects(transport.send(message, options), TypeError);
      await assert.rejects(transport.openStream(options), TypeError);
    }
    assert.deepEqual(urls, [URL_]);
  });

  it('refuses to follow redirects, so the bearer token never leaves the origin', async () => {
    // `manual`, not `error`: Cloudflare Workers rejects `error`. A redirect answer is refused.
    for (const answer of [
      new Response(null, { status: 307, headers: { location: 'https://evil.example/mcp' } }),
      new Response(null, { status: 302 }),
    ]) {
      const seen: RequestInit[] = [];
      const transport = new StreamableHttpTransport({
        url: 'https://mcp.example/mcp',
        auth: new StaticTokenAuth('secret-token'),
        fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
          seen.push(init ?? {});
          return answer;
        }) as typeof fetch,
      });
      await assert.rejects(
        new McpClient({ transport }).connect(),
        (e: unknown) => e instanceof McpHttpError && e.code === 'redirect',
      );
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.redirect, 'manual');
    }
  });
});

it('discards remote RPC messages and data from errors', async () => {
  const transport = new StreamableHttpTransport({
    url: URL_,
    fetch: async (_, init) => {
      const { id } = JSON.parse(String(init?.body));
      return Response.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'private marker', data: { detail: 'private marker' } },
      });
    },
  });
  await assert.rejects(
    new McpClient({ transport, era: 'modern' }).connect(),
    (e) =>
      e instanceof McpError &&
      e.rpcCode === -32603 &&
      !e.message.includes('private marker') &&
      e.data === undefined,
  );
});

it('releases the handshake after a stalled send or reply iterator times out', async () => {
  for (const stage of ['send', 'reply']) {
    const release = Promise.withResolvers<void>();
    let attempts = 0;
    const client = new McpClient({
      era: 'modern',
      requestTimeoutMs: 15,
      transport: {
        sessionId: undefined,
        resetSession() {},
        async close() {},
        async send(message) {
          const reply = {
            jsonrpc: '2.0' as const,
            id: 'id' in message ? (message.id ?? 0) : 0,
            result: { supportedVersions: ['2026-07-28'] },
          };
          if (++attempts === 1) {
            if (stage === 'send') await release.promise;
            else
              return (async function* () {
                await release.promise;
                yield reply;
              })();
          }
          return [reply];
        },
      },
    });
    const timeout = assert.rejects(client.connect(), McpTimeoutError);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        timeout.then(() => 'timeout'),
        new Promise((r) => {
          watchdog = setTimeout(() => r('stalled'), 500);
        }),
      ]);
      assert.equal(outcome, 'timeout', stage);
      assert.equal((await client.connect()).era, 'modern');
    } finally {
      clearTimeout(watchdog);
      release.resolve();
      await client.close();
    }
  }
});

it('applies a call deadline while waiting for its first connection', async () => {
  const release = Promise.withResolvers<void>();
  let invoked = false;
  const client = new McpClient({
    era: 'modern',
    transport: {
      sessionId: undefined,
      resetSession() {},
      async close() {},
      async send(request) {
        if ('method' in request && request.method === 'server/discover') await release.promise;
        else invoked = true;
        return [
          {
            jsonrpc: '2.0',
            id: 'id' in request ? (request.id ?? 0) : 0,
            result: { supportedVersions: ['2026-07-28'] },
          },
        ];
      },
    },
  });
  const watchdog = setTimeout(() => release.resolve(), 300);
  try {
    await assert.rejects(client.callTool('echo', {}, { timeoutMs: 10 }), McpTimeoutError);
    assert.equal(invoked, false);
  } finally {
    clearTimeout(watchdog);
    release.resolve();
    await client.close();
  }
});

it('rejects malformed JSON-RPC envelopes at the HTTP boundary', async () => {
  for (const fields of [
    { method: 'ping', id: {} },
    { id: 1, result: {}, error: { code: 1, message: 'failed' } },
    { id: 1, error: { code: 1 } },
    { id: 1, error: { code: 0.5, message: 'failed' } },
    { id: 1, method: 'ping', result: {} },
    { id: 1, method: false, result: {} },
  ]) {
    await using transport = new StreamableHttpTransport({
      url: URL_,
      fetch: async () => Response.json({ jsonrpc: '2.0', ...fields }),
    });
    await assert.rejects(
      transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: signal() }),
      McpProtocolError,
    );
  }
});

it('protects protocol constants shared across clients from writes', () => {
  for (const versions of [LEGACY_VERSIONS, MODERN_VERSIONS, PROTOCOL_VERSIONS])
    assert.equal(Reflect.set(versions, '0', versions[0]), false);
  assert.equal(Reflect.set(META_KEYS, 'clientInfo', META_KEYS.clientInfo), false);
});

it('refuses to return static credentials for a cancelled request', async () => {
  const signal = AbortSignal.abort(new Error('cancel token'));
  await assert.rejects(new StaticTokenAuth('sample').token(signal), (e) => e === signal.reason);
});

it('bounds the serialized tool result including structured content at the server', async () => {
  const tool = new FunctionTool({
    name: 'sized',
    description: 'Returns a sized result',
    input: s.object({ large: s.boolean() }),
    run: async ({ large }) => ({
      content: [{ type: 'text', text: 'ok' }],
      structured: { value: large ? '🙂'.repeat(256) : 'small' },
    }),
  });
  await using server = new McpServerHandler({
    name: 'sized',
    version: '1',
    authorizer: null,
    tools: [tool],
    maxResultBytes: 1024,
  });
  await using client = connected(server);
  assert.deepEqual((await client.callTool('sized', { large: false })).structuredContent, {
    value: 'small',
  });
  const result = await client.callTool('sized', { large: true });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
});

it('cancels tool digest work and supports using toolDigest as a map callback', async () => {
  const tool = { name: 'echo', inputSchema: { type: 'object' as const } };
  const reason = new Error('cancel digest');
  await assert.rejects(toolDigest(tool, AbortSignal.abort(reason)), (error) => error === reason);
  assert.deepEqual(await Promise.all([tool, tool].map(toolDigest)), [
    await toolDigest(tool),
    await toolDigest(tool),
  ]);
});

for (const action of ['reset', 'close'] as const) {
  it(`ignores a pending session assignment after ${action}`, async () => {
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const transport = new StreamableHttpTransport({
      url: URL_,
      fetch: async () => {
        started.resolve();
        return response.promise;
      },
    });
    const sent = transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: signal() });
    await started.promise;
    if (action === 'close') await transport.close();
    else transport.resetSession();
    response.resolve(
      new Response(null, { status: 204, headers: { 'mcp-session-id': 'previous' } }),
    );
    await sent;
    assert.equal(transport.sessionId, undefined);
  });
}

it('discards a 401 response when the refresh callback cannot be read', async () => {
  let cancelled = false;
  const failure = new Error('refresh unavailable');
  const auth = {
    token: async () => 'sample',
    get onUnauthorized(): never {
      throw failure;
    },
  };
  const transport = new StreamableHttpTransport({
    url: URL_,
    auth,
    fetch: async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 401 },
      ),
  });
  await assert.rejects(
    transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: signal() }),
    (error) => error === failure,
  );
  assert.equal(cancelled, true);
});

it('retries a 401 only after an explicit refresh in the current session generation', async () => {
  for (const reset of [false, true]) {
    let calls = 0;
    const transport = new StreamableHttpTransport({
      url: URL_,
      auth: {
        token: async () => 'sample',
        onUnauthorized: async () => {
          if (reset) transport.resetSession();
          return reset ? true : ('not refreshed' as unknown as boolean);
        },
      },
      fetch: async () => {
        calls++;
        return new Response(null, { status: 401 });
      },
    });
    await assert.rejects(
      transport.send({ jsonrpc: '2.0', method: 'ping', id: 1 }, { signal: signal() }),
      McpHttpError,
    );
    assert.equal(calls, 1);
  }
});

it('bounds client shutdown and forwards cancellation to the transport', async () => {
  for (const cancel of [true, false]) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    let received: AbortSignal | undefined;
    const client = new McpClient({
      requestTimeoutMs: 10,
      transport: {
        sessionId: undefined,
        resetSession() {},
        send: async () => [],
        close: async (signal?: AbortSignal) => {
          received = signal;
          entered.resolve();
          await release.promise;
        },
      },
    });
    const pending = client.close(controller.signal);
    await entered.promise;
    if (cancel) controller.abort(new Error('stop close'));
    const timer = setTimeout(() => release.resolve(), 100);
    try {
      await assert.rejects(pending, (error) =>
        cancel ? error === controller.signal.reason : error instanceof McpTimeoutError,
      );
      assert.equal(received?.aborted, true);
    } finally {
      clearTimeout(timer);
      release.resolve();
    }
  }
});

it('cancels a pending session DELETE and clears the local session', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let deletion: AbortSignal | null | undefined;
  const transport = new StreamableHttpTransport({
    url: URL_,
    fetch: async (_input, init) => {
      if (init?.method === 'DELETE') {
        deletion = init.signal;
        entered.resolve();
        await release.promise;
      }
      return new Response(null, { status: 204, headers: { 'mcp-session-id': 'sample' } });
    },
  });
  await transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: signal() });
  const controller = new AbortController();
  const closing = transport.close(controller.signal);
  await entered.promise;
  controller.abort();
  try {
    assert.equal(deletion?.aborted, true);
    await assert.rejects(closing, (error) => error === controller.signal.reason);
    assert.equal(transport.sessionId, undefined);
  } finally {
    release.resolve();
    await closing.catch(() => undefined);
  }
});

it('uses the configured best-effort DELETE timeout', async () => {
  assert.throws(() => new StreamableHttpTransport({ url: URL_, closeTimeoutMs: 0 }), RangeError);
  const release = Promise.withResolvers<void>();
  let deletion: AbortSignal | null | undefined;
  const transport = new StreamableHttpTransport({
    url: URL_,
    closeTimeoutMs: 10,
    fetch: async (_input, init) => {
      if (init?.method === 'DELETE') {
        deletion = init.signal;
        await release.promise;
      }
      return new Response(null, { status: 204, headers: { 'mcp-session-id': 'sample' } });
    },
  });
  await transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: signal() });
  const timer = setTimeout(() => release.resolve(), 250);
  try {
    await transport.close();
    assert.equal(deletion?.aborted, true);
    assert.equal(transport.sessionId, undefined);
  } finally {
    clearTimeout(timer);
    release.resolve();
  }
});

it('refuses invalid token results before constructing credentials or sending a request', async () => {
  const message = { jsonrpc: '2.0', method: 'ping' } as const;
  let calls = 0;
  let coerced = false;
  for (const token of [
    null,
    '',
    'private\nvalue',
    'private\0value',
    'private🐈',
    {
      toString() {
        coerced = true;
        return 'private';
      },
    },
  ]) {
    const transport = new StreamableHttpTransport({
      url: URL_,
      auth: { token: async () => token as never },
      fetch: async () => {
        calls++;
        return new Response(null, { status: 202 });
      },
    });
    await assert.rejects(
      transport.send(message, { signal: signal() }),
      (error) => error instanceof McpProtocolError && !error.message.includes('private'),
    );
  }
  assert.equal(calls, 0);
  assert.equal(coerced, false);
});

it('sanitizes request serialization failures before fetch', async () => {
  const cause = new McpProtocolError('private request payload');
  const fail = (): never => {
    throw cause;
  };
  const transport = new StreamableHttpTransport({
    url: URL_,
    fetch: async () => assert.fail('unexpected fetch'),
  });
  for (const params of [
    {
      get value() {
        return fail();
      },
    },
    { toJSON: fail },
  ]) {
    await assert.rejects(
      transport.send(
        { jsonrpc: '2.0', method: 'ping', params: params as never },
        { signal: signal() },
      ),
      (error) =>
        error instanceof McpProtocolError &&
        error.cause === cause &&
        !error.message.includes('private'),
    );
  }
});

it('accepts parameterized MCP media types and rejects lookalike types', async () => {
  const send = (type: string) =>
    new StreamableHttpTransport({
      url: URL_,
      fetch: async () =>
        new Response('{"jsonrpc":"2.0","id":1,"result":{}}', { headers: { 'content-type': type } }),
    }).send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: signal() });
  assert.deepEqual(await send('Application/JSON; charset=utf-8'), [
    { jsonrpc: '2.0', id: 1, result: {} },
  ]);
  await assert.rejects(send('application/jsonp'), McpProtocolError);
  const transport = new StreamableHttpTransport({
    url: URL_,
    fetch: async () => new Response('', { headers: { 'content-type': 'text/event-stream-extra' } }),
  });
  await assert.rejects(transport.openStream({ signal: signal() }), McpProtocolError);
});

it('reports failed JSON and SSE response bodies without exposing reader diagnostics', async () => {
  const cause = new Error('private upstream response body');
  for (const type of ['application/json', 'text/event-stream']) {
    const transport = new StreamableHttpTransport({
      url: URL_,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.error(cause);
            },
          }),
          { headers: { 'content-type': type } },
        ),
    });
    await assert.rejects(
      async () => {
        const replies = await transport.send(
          { jsonrpc: '2.0', id: 1, method: 'ping' },
          { signal: signal() },
        );
        for await (const _ of replies) assert.fail('unexpected reply');
      },
      (error) =>
        error instanceof McpHttpError &&
        error.code === 'network' &&
        error.cause === cause &&
        !error.message.includes('private'),
    );
  }
});

it('releases an SSE body when its iterator is returned before or during a read', async () => {
  for (const started of [false, true]) {
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          entered.resolve();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const transport = new StreamableHttpTransport({
      url: URL_,
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const stream = await transport.openStream({ signal: controller.signal });
    assert.ok(stream);
    const iterator = stream[Symbol.asyncIterator]();
    const pending = started ? iterator.next() : undefined;
    if (pending) await entered.promise;
    try {
      const closed = await Promise.race([
        iterator.return?.().then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 50)),
      ]);
      assert.equal(closed, true);
      assert.equal(cancelled, true);
      if (pending) assert.equal((await pending).done, true);
    } finally {
      controller.abort();
      await pending?.catch(() => undefined);
    }
  }
});

function discoveryClient(
  replies: (id: string | number) => import('../src/transport.ts').Replies,
  options: Partial<Omit<ConstructorParameters<typeof McpClient>[0], 'transport'>> = {},
): McpClient {
  return new McpClient({
    era: 'modern',
    ...options,
    transport: {
      sessionId: undefined,
      resetSession() {},
      async close() {},
      async send(message) {
        return replies('id' in message ? (message.id ?? 0) : 0);
      },
    },
  });
}

it('validates custom transport envelopes before connecting or delivering notifications', async () => {
  for (const invalid of [
    { method: 'notifications/tools/list_changed' },
    { jsonrpc: '2.0', id: 1, result: { supportedVersions: ['2026-07-28'] }, method: 'ping' },
    {
      get jsonrpc(): never {
        throw new Error('private transport payload');
      },
    },
  ]) {
    const client = discoveryClient((id) => [
      invalid as never,
      { jsonrpc: '2.0', id, result: { supportedVersions: ['2026-07-28'] } },
    ]);
    let notifications = 0;
    client.onToolsChanged(() => notifications++);
    try {
      await assert.rejects(
        client.connect(),
        (e) => e instanceof McpProtocolError && !e.message.includes('private'),
      );
      assert.equal(notifications, 0);
    } finally {
      await client.close();
    }
  }
});

it('enforces a per-request message limit before dispatching excess notifications', async () => {
  const notice = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' } as const;
  const client = discoveryClient(
    (id) => [notice, notice, { jsonrpc: '2.0', id, result: { supportedVersions: ['2026-07-28'] } }],
    { maxReplyMessages: 1 },
  );
  let notifications = 0;
  client.onToolsChanged(() => notifications++);
  try {
    await assert.rejects(client.connect(), McpProtocolError);
    assert.equal(notifications, 1);
  } finally {
    await client.close();
  }
});

it('keeps a valid custom transport reply when its iterator cleanup fails', async () => {
  let returned = 0;
  const client = discoveryClient((id) => ({
    [Symbol.iterator]() {
      return {
        next: () => ({
          done: false,
          value: { jsonrpc: '2.0', id, result: { supportedVersions: ['2026-07-28'] } } as const,
        }),
        return() {
          returned++;
          throw new Error('private cleanup diagnostic');
        },
      };
    },
  }));
  try {
    assert.equal((await client.connect()).era, 'modern');
    assert.equal(returned, 1);
  } finally {
    await client.close();
  }
});

it('rejects malformed transport iterator flags before reading message data', async () => {
  const client = discoveryClient(() => ({
    [Symbol.iterator]() {
      return { next: () => ({ done: 'invalid', value: null }) as never };
    },
  }));
  try {
    await assert.rejects(client.connect(), /invalid iterator result/);
  } finally {
    await client.close();
  }
});

it('sanitizes errors raised while opening or inspecting a custom reply iterator', async () => {
  const cause = new Error('private reader detail');
  const fail = (): never => {
    throw cause;
  };
  for (const source of [
    { [Symbol.iterator]: fail },
    {
      [Symbol.iterator]: () => ({
        next: () => ({
          get done() {
            return fail();
          },
        }),
      }),
    },
    {
      [Symbol.iterator]: () => ({
        next: () => ({
          done: false,
          get value() {
            return fail();
          },
        }),
      }),
    },
  ]) {
    const client = discoveryClient(() => source as never);
    try {
      await assert.rejects(
        client.connect(),
        (e) => e instanceof McpProtocolError && e.cause === cause && !e.message.includes('private'),
      );
    } finally {
      await client.close();
    }
  }
});

it('honors exact custom message byte and reply-count limits', async () => {
  const reply = {
    jsonrpc: '2.0',
    id: 1,
    result: { supportedVersions: ['2026-07-28'], name: '界' },
  } as const;
  const bytes = new TextEncoder().encode(JSON.stringify(reply)).length;
  for (const maxMessageBytes of [bytes, bytes - 1]) {
    const client = discoveryClient(() => [structuredClone(reply) as never], {
      maxMessageBytes,
      maxReplyMessages: 1,
    });
    try {
      if (maxMessageBytes === bytes) assert.equal((await client.connect()).era, 'modern');
      else await assert.rejects(client.connect(), McpProtocolError);
    } finally {
      await client.close();
    }
  }
});

it('guards lookup of the progress observer without skipping a tool call', async () => {
  const server = new FakeLegacyServer();
  await using client = new McpClient({
    era: 'legacy',
    transport: new StreamableHttpTransport({ url: URL_, fetch: server.fetch }),
  });
  let reads = 0;
  const reply = await client.callTool(
    'echo',
    {},
    {
      get onProgress(): never {
        reads++;
        throw new Error('private observer detail');
      },
    },
  );
  assert.equal(reads, 1);
  assert.deepEqual(reply.structuredContent, { n: 1 });
});

it('bounds tool and prompt arguments and sanitizes unreadable fields before transport I/O', async () => {
  let sends = 0;
  const client = discoveryClient(
    () => {
      sends++;
      return [];
    },
    { maxMessageBytes: 100 },
  );
  const cause = new Error('private argument detail');
  try {
    for (const invoke of [
      (args: Record<string, string>) => client.callTool('echo', args),
      (args: Record<string, string>) => client.getPrompt('echo', args),
    ]) {
      await assert.rejects(
        invoke({
          get text(): never {
            throw cause;
          },
        }),
        (e) => e instanceof McpProtocolError && !e.message.includes('private'),
      );
      await assert.rejects(invoke([] as never), /arguments must be an object/i);
      await assert.rejects(invoke({ text: '界'.repeat(40) }), McpProtocolError);
    }
    assert.equal(sends, 0);
  } finally {
    await client.close();
  }
});

describe('option validation', () => {
  const base = { name: 'demo', version: '1', authorizer: null, tools: [] };

  it('validates server handler tools, instructions and legacy mode', () => {
    assert.throws(() => new McpServerHandler({ ...base, tools: undefined as never }), TypeError);
    assert.throws(() => new McpServerHandler({ ...base, tools: {} as never }), /tools/);
    assert.throws(() => new McpServerHandler({ ...base, tools: [null as never] }), /tools/);
    assert.throws(
      () => new McpServerHandler({ ...base, tools: [{ ...echoTool(), name: '' } as never] }),
      /name/,
    );
    assert.throws(
      () => new McpServerHandler({ ...base, instructions: 42 as never }),
      /instructions/,
    );
    assert.throws(() => new McpServerHandler({ ...base, legacy: 'sometimes' as never }), /legacy/);
    assert.ok(new McpServerHandler({ ...base, instructions: 'Be brief.', legacy: 'reject' }));
  });

  it('requires a toolset client', () => {
    assert.throws(
      () => new McpToolset(undefined as never, { server: 'demo', approval: null }),
      /client/,
    );
    assert.throws(() => new McpToolset({} as never, { server: 'demo', approval: null }), /client/);
  });

  it('caps the approval catalog and exposes token store capacity', async () => {
    const catalog = new ApprovalCatalog({ maxEntries: 2 });
    const tool: McpTool = { name: 'a', inputSchema: { type: 'object' } };
    const digest = await toolDigest(tool);
    catalog.approve('s', 'a', digest);
    catalog.disable('s', 'b');
    assert.throws(() => catalog.approve('s', 'c', digest), RangeError);
    catalog.approve('s', 'a', digest);
    assert.equal(catalog.check('s', tool, digest), true);
    catalog.forget('s', 'b');
    catalog.approve('s', 'c', digest);
    assert.throws(() => new ApprovalCatalog({ maxEntries: 0 }), RangeError);
    assert.equal(new MemoryTokenStore().maxEntries, 1000);
    assert.equal(new MemoryTokenStore({ maxEntries: 3 }).maxEntries, 3);
  });
});

it('honors cancellation of the server shutdown wait', async () => {
  const handler = new McpServerHandler({ name: 'test', version: '1', tools: [], authorizer: null });
  const cancelled = AbortSignal.abort(new Error('stop waiting'));
  await assert.rejects(handler.close(cancelled), (e) => e === cancelled.reason);
  await handler.close();
});

it('closing or disposing an approval catalog permanently revokes its grants', async () => {
  const tool: McpTool = { name: 'a', inputSchema: { type: 'object' } };
  const digest = await toolDigest(tool);
  for (const dispose of [false, true]) {
    const catalog = new ApprovalCatalog();
    catalog.approve('s', tool.name, digest);
    if (dispose) await catalog[Symbol.asyncDispose]();
    else catalog.close();
    assert.deepEqual(catalog.check('s', tool, digest), { denied: 'disabled' });
    assert.throws(() => catalog.approve('s', tool.name, digest), { code: 'closed' });
    assert.throws(() => catalog.disable('s', tool.name), { code: 'closed' });
    assert.throws(() => catalog.forget('s', tool.name), { code: 'closed' });
    catalog.close();
    await catalog[Symbol.asyncDispose]();
  }
});

it('registers the same server tools it validated', () => {
  const tool = echoTool();
  const tools = [tool];
  let reads = 0;
  Object.defineProperty(tools, 0, {
    get() {
      reads++;
      return tool;
    },
  });
  new McpServerHandler({ name: 'test', version: '1', tools, authorizer: null });
  assert.equal(reads, 1);
});

it('bounds server tool registration before reading tool definitions', () => {
  const base = { name: 'test', version: '1', authorizer: null };
  const tools = Array.from({ length: 1000 }, (_, i) => echoTool(`echo_${i}`));
  assert.doesNotThrow(() => new McpServerHandler({ ...base, tools }));
  tools.push(echoTool());
  assert.throws(() => new McpServerHandler({ ...base, tools }), RangeError);
  assert.doesNotThrow(() => new McpServerHandler({ ...base, tools, maxTools: 1001 }));
  assert.throws(() => new McpServerHandler({ ...base, tools: [], maxTools: -1 }), RangeError);
  Object.defineProperty(tools, 0, { get: () => assert.fail('read beyond capacity') });
  assert.throws(() => new McpServerHandler({ ...base, tools, maxTools: 1 }), RangeError);
});

it('rejects a completed request when reply cleanup cancels its signal', async () => {
  const controller = new AbortController();
  let connected = false;
  const client = discoveryClient((id) => ({
    *[Symbol.iterator](): Generator<JsonRpcMessage> {
      try {
        if (connected) yield { jsonrpc: '2.0', id, result: { tools: [] } };
        else yield { jsonrpc: '2.0', id, result: { supportedVersions: ['2026-07-28'] } };
      } finally {
        if (connected) controller.abort(new Error('cancelled during cleanup'));
      }
    },
  }));
  try {
    await client.connect();
    connected = true;
    await assert.rejects(
      client.listTools(controller.signal),
      (e) => e === controller.signal.reason,
    );
  } finally {
    await client.close();
  }
});
