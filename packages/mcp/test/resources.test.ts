import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LoopbackTransport, mcpTransportConformance } from '@tokenfold/mcp/testing';
import {
  type JsonRpcMessage,
  McpClient,
  McpError,
  McpHttpError,
  McpProtocolError,
  StreamableHttpTransport,
} from '../src/index.ts';

const URL_ = 'https://mcp.example/mcp';
const encoder = new TextEncoder();

/** A server-sent event stream the test writes to and closes. */
class Pipe {
  #controller!: ReadableStreamDefaultController<Uint8Array>;
  cancelled = false;
  readonly body: ReadableStream<Uint8Array> = new ReadableStream({
    start: (controller) => {
      this.#controller = controller;
    },
    cancel: () => {
      this.cancelled = true;
    },
  });

  send(message: unknown, id?: string): void {
    const line = id === undefined ? '' : `id: ${id}\n`;
    this.#controller.enqueue(encoder.encode(`${line}data: ${JSON.stringify(message)}\n\n`));
  }

  close(): void {
    this.#controller.close();
  }
}

interface Received {
  readonly method: string;
  readonly headers: Headers;
  readonly body: (JsonRpcMessage & { id?: number; params?: Record<string, unknown> }) | undefined;
}

const note = (method: string, params?: unknown): unknown => ({
  jsonrpc: '2.0',
  method,
  ...(params === undefined ? {} : { params }),
});

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A server speaking the 2025 revisions: a session, and a GET stream per scripted entry. */
class LegacyServer {
  readonly received: Received[] = [];
  /** What each GET gets: a stream, or an HTTP status. */
  readonly streams: (Pipe | number)[] = [];
  results: Record<string, (params: Record<string, unknown>) => unknown> = {};

  readonly fetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body =
      request.method === 'POST' ? ((await request.json()) as Received['body']) : undefined;
    this.received.push({ method: request.method, headers: request.headers, body });
    if (request.method === 'DELETE') return new Response(null, { status: 204 });
    if (request.method === 'GET') {
      const next = this.streams.shift() ?? 405;
      if (typeof next === 'number') return new Response(null, { status: next });
      return new Response(next.body, { headers: { 'content-type': 'text/event-stream' } });
    }
    if (body === undefined || !('id' in body)) return new Response(null, { status: 202 });
    const id = body.id;
    const method = 'method' in body ? body.method : '';
    if (method === 'server/discover')
      return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no' } });
    if (method === 'initialize') {
      return Response.json(
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { resources: { subscribe: true }, prompts: {} },
            serverInfo: { name: 'legacy', version: '1' },
          },
        },
        { headers: { 'mcp-session-id': 'session-1' } },
      );
    }
    const handler = this.results[method];
    if (handler === undefined) return Response.json({ jsonrpc: '2.0', id, result: {} });
    try {
      return Response.json({ jsonrpc: '2.0', id, result: handler(body.params ?? {}) });
    } catch (error) {
      return Response.json({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: (error as Error).message },
      });
    }
  }) as typeof fetch;

  client(options: Partial<ConstructorParameters<typeof McpClient>[0]> = {}): McpClient {
    return new McpClient({
      transport: new StreamableHttpTransport({ url: URL_, fetch: this.fetch }),
      era: 'legacy',
      ...options,
    });
  }

  requests(method: string): Received[] {
    return this.received.filter(
      (r) => r.body !== undefined && 'method' in r.body && r.body.method === method,
    );
  }
}

/** A server speaking the 2026-07-28 revision: no session; notifications on `subscriptions/listen`. */
class ModernServer {
  readonly received: Received[] = [];
  /** What each `subscriptions/listen` gets: a stream, or a JSON-RPC error code. */
  readonly listens: (Pipe | number)[] = [];
  results: Record<string, (params: Record<string, unknown>) => unknown> = {};

  readonly fetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = (await request.json()) as Received['body'];
    this.received.push({ method: request.method, headers: request.headers, body });
    if (body === undefined || !('id' in body)) return new Response(null, { status: 202 });
    const id = body.id;
    const method = 'method' in body ? body.method : '';
    if (method === 'server/discover') {
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: { supportedVersions: ['2026-07-28'], capabilities: { resources: {} } },
      });
    }
    if (method === 'subscriptions/listen') {
      const next = this.listens.shift() ?? -32601;
      if (typeof next === 'number')
        return Response.json({ jsonrpc: '2.0', id, error: { code: next, message: 'no' } });
      return new Response(next.body, { headers: { 'content-type': 'text/event-stream' } });
    }
    const handler = this.results[method];
    return Response.json({ jsonrpc: '2.0', id, result: handler?.(body.params ?? {}) ?? {} });
  }) as typeof fetch;

  client(): McpClient {
    return new McpClient({
      transport: new StreamableHttpTransport({ url: URL_, fetch: this.fetch }),
      era: 'modern',
    });
  }
}

describe('McpClient resources', () => {
  it('lists resources and templates across pages, keeping only well-typed fields', async () => {
    const server = new LegacyServer();
    server.results['resources/list'] = (p) =>
      p.cursor === undefined
        ? {
            resources: [
              { uri: 'file:///a.md', name: 'a', mimeType: 'text/markdown', size: 12, title: 7 },
            ],
            nextCursor: 'p2',
          }
        : { resources: [{ uri: 'file:///b.png', name: 'b', size: -1 }] };
    server.results['resources/templates/list'] = () => ({
      resourceTemplates: [
        { uriTemplate: 'file:///{path}', name: 'files', description: 'Any file' },
      ],
    });
    const client = server.client();
    assert.deepEqual(await client.listResources(), [
      { uri: 'file:///a.md', name: 'a', mimeType: 'text/markdown', size: 12 },
      { uri: 'file:///b.png', name: 'b' },
    ]);
    assert.deepEqual(await client.listResourceTemplates(), [
      { uriTemplate: 'file:///{path}', name: 'files', description: 'Any file' },
    ]);
  });

  it('refuses malformed entries, runaway listings and repeated cursors', async () => {
    const server = new LegacyServer();
    server.results['resources/list'] = () => ({ resources: [{ name: 'no uri' }] });
    await assert.rejects(server.client().listResources(), /without a valid uri/);
    server.results['resources/list'] = () => ({
      resources: Array.from({ length: 3 }, (_, i) => ({ uri: `x:${i}`, name: `r${i}` })),
    });
    await assert.rejects(server.client({ maxResources: 2 }).listResources(), McpProtocolError);
    server.results['resources/list'] = () => ({ resources: [], nextCursor: 'same' });
    await assert.rejects(server.client().listResources(), /repeated a resources\/list cursor/);
  });

  it('rejects supplied malformed pagination cursors', async () => {
    const server = new LegacyServer();
    for (const nextCursor of [12, null]) {
      server.results['resources/list'] = () => ({ resources: [], nextCursor });
      await assert.rejects(server.client().listResources(), McpProtocolError);
    }
  });

  it('rejects malformed tool result envelopes and retains extension blocks', async () => {
    const server = new LegacyServer();
    const client = server.client();
    for (const value of [
      {},
      { content: 42 },
      { content: [null] },
      { content: [{}] },
      { content: [{ type: 'text' }] },
      { content: [], isError: 'yes' },
      { content: [], structuredContent: [] },
    ]) {
      server.results['tools/call'] = () => value;
      await assert.rejects(client.callTool('echo', {}), McpProtocolError);
    }
    const extension = { type: 'extension', custom: true };
    server.results['tools/call'] = () => ({ content: [extension] });
    assert.deepEqual((await client.callTool('echo', {})).content, [extension]);
  });

  it('distinguishes empty collections from malformed resource and prompt replies', async () => {
    const server = new LegacyServer();
    const client = server.client();
    for (const [method, field, request] of [
      ['resources/list', 'resources', () => client.listResources()],
      ['resources/read', 'contents', () => client.readResource('x')],
      ['prompts/get', 'messages', () => client.getPrompt('p')],
    ] as const) {
      for (const invalid of [undefined, null, {}]) {
        server.results[method] = () => ({ [field]: invalid });
        await assert.rejects(request, McpProtocolError);
      }
      server.results[method] = () => ({ [field]: [] });
      await request();
    }
  });

  it('preserves negotiated metadata across callers of connect and hello', async () => {
    const client = new LegacyServer().client();
    const hello = await client.connect();
    Reflect.set(hello, 'protocolVersion', 'changed');
    Reflect.set(hello.serverInfo, 'name', 'changed');
    Object.assign(hello.capabilities, { resources: false });
    assert.equal(client.hello, hello);
    const next = await client.connect();
    assert.equal(next.protocolVersion, '2025-11-25');
    assert.equal(next.serverInfo.name, 'legacy');
    assert.deepEqual(next.capabilities.resources, { subscribe: true });
  });

  it('stops waiting for a fetch that ignores cancellation and releases its late response', async () => {
    const server = new LegacyServer();
    const entered = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const pipe = new Pipe();
    const client = new McpClient({
      era: 'legacy',
      transport: new StreamableHttpTransport({
        url: URL_,
        fetch: async (input, init) => {
          if (typeof init?.body === 'string' && JSON.parse(init.body).method === 'resources/read') {
            entered.resolve();
            return response.promise;
          }
          return server.fetch(input, init);
        },
      }),
    });
    const controller = new AbortController();
    const reason = new Error('cancel read');
    const read = assert.rejects(
      client.readResource('x', { signal: controller.signal }),
      (error) => error === reason,
    );
    await entered.promise;
    controller.abort(reason);
    try {
      assert.equal(
        await Promise.race([
          read.then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 0)),
        ]),
        true,
      );
    } finally {
      response.resolve(new Response(pipe.body));
      await read;
      await until(() => pipe.cancelled, 'late response cleanup');
    }
  });

  it('reads text and blob contents, bounded by maxResourceBytes', async () => {
    const server = new LegacyServer();
    server.results['resources/read'] = (p) => ({
      contents: [
        { uri: p.uri, mimeType: 'text/plain', text: 'héllo' },
        { uri: p.uri, blob: 'AAEC' },
      ],
    });
    const client = server.client();
    assert.deepEqual(await client.readResource('file:///a'), [
      { type: 'text', uri: 'file:///a', mimeType: 'text/plain', text: 'héllo' },
      { type: 'blob', uri: 'file:///a', blob: 'AAEC' },
    ]);
    await assert.rejects(
      server.client({ maxResourceBytes: 8 }).readResource('file:///a'),
      /larger than 8 bytes/,
    );
    server.results['resources/read'] = () => ({ contents: [{ uri: 'x', blob: 'not base64!' }] });
    await assert.rejects(client.readResource('x'), /without text or base64/);
    await assert.rejects(client.readResource(''), TypeError);
  });

  it('counts decoded blob bytes together with UTF-8 text across resource parts', async () => {
    const server = new LegacyServer();
    const uri = 'file:///a';
    for (const blobs of [
      ['YQ==', 'YWI='],
      ['YQ', 'YWI'],
    ]) {
      server.results['resources/read'] = () => ({
        contents: [{ uri, text: '界' }, ...blobs.map((blob) => ({ uri, blob }))],
      });
      const exact = await server.client({ maxResourceBytes: 6 }).readResource(uri);
      assert.deepEqual(
        exact.slice(1),
        blobs.map((blob) => ({ type: 'blob', uri, blob })),
      );
      await assert.rejects(
        server.client({ maxResourceBytes: 5 }).readResource(uri),
        /larger than 5 bytes/,
      );
    }
  });

  it('rejects incomplete base64 groups and misplaced padding', async () => {
    const server = new LegacyServer();
    const client = server.client();
    for (const blob of ['A', 'YQ=', 'YWJj=', 'AA=A', '==']) {
      server.results['resources/read'] = () => ({ contents: [{ uri: 'x', blob }] });
      await assert.rejects(client.readResource('x'), McpProtocolError);
    }
  });

  it('names the resource in Mcp-Name in the modern revision, in base64 when not plain ASCII', async () => {
    const server = new ModernServer();
    server.results['resources/read'] = (p) => ({ contents: [{ uri: p.uri, text: 'x' }] });
    const client = server.client();
    await client.readResource('file:///notes.md');
    await client.readResource('file:///café.md');
    const names = server.received.slice(-2).map((r) => r.headers.get('mcp-name'));
    assert.equal(names[0], 'file:///notes.md');
    assert.equal(
      names[1],
      `=?base64?${btoa(String.fromCharCode(...encoder.encode('file:///café.md')))}?=`,
    );
    assert.equal(server.received.at(-1)?.headers.get('mcp-method'), 'resources/read');
  });
});

describe('McpClient prompts', () => {
  it('lists prompts and fills one in with its arguments', async () => {
    const server = new LegacyServer();
    server.results['prompts/list'] = () => ({
      prompts: [
        {
          name: 'review',
          description: 'Review code',
          arguments: [{ name: 'path', required: true }, { name: 'style' }],
        },
      ],
    });
    server.results['prompts/get'] = (p) => ({
      description: 'A review',
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: `Review ${(p.arguments as { path: string }).path}` },
        },
        { role: 'assistant', content: { type: 'text', text: 'Sure.' } },
      ],
    });
    const client = server.client();
    assert.deepEqual(await client.listPrompts(), [
      {
        name: 'review',
        description: 'Review code',
        arguments: [{ name: 'path', required: true }, { name: 'style' }],
      },
    ]);
    const filled = await client.getPrompt('review', { path: 'src/a.ts' });
    assert.equal(filled.description, 'A review');
    assert.deepEqual(filled.messages[0], {
      role: 'user',
      content: { type: 'text', text: 'Review src/a.ts' },
    });
    assert.deepEqual(server.requests('prompts/get')[0]?.body?.params, {
      name: 'review',
      arguments: { path: 'src/a.ts' },
    });
  });

  it('validates familiar prompt content and preserves extension blocks', async () => {
    const server = new LegacyServer();
    const client = server.client();
    for (const content of [{ type: 'text' }, { type: 'image', data: 'AA==' }]) {
      server.results['prompts/get'] = () => ({ messages: [{ role: 'user', content }] });
      await assert.rejects(client.getPrompt('p'), McpProtocolError);
    }
    const content = { type: 'extension', custom: true };
    server.results['prompts/get'] = () => ({ messages: [{ role: 'user', content }] });
    assert.deepEqual((await client.getPrompt('p')).messages[0]?.content, content);
  });

  it('refuses unknown roles, too many messages and non-string arguments', async () => {
    const server = new LegacyServer();
    server.results['prompts/get'] = () => ({
      messages: [{ role: 'system', content: { type: 'text', text: 'x' } }],
    });
    await assert.rejects(server.client().getPrompt('p'), /unknown role/);
    server.results['prompts/get'] = () => ({
      messages: Array.from({ length: 3 }, () => ({
        role: 'user',
        content: { type: 'text', text: 'x' },
      })),
    });
    await assert.rejects(server.client({ maxPrompts: 2 }).getPrompt('p'), /more than 2 messages/);
    await assert.rejects(
      server.client().getPrompt('p', { n: 1 } as unknown as Record<string, string>),
      TypeError,
    );
  });
});

describe('McpClient.listen on the GET stream (2025 revisions)', () => {
  it('delivers notifications, subscribes watched resources, and resumes with Last-Event-ID', async () => {
    const server = new LegacyServer();
    const first = new Pipe();
    const second = new Pipe();
    server.streams.push(first, second);
    const client = server.client();
    const seen: string[] = [];
    client.onToolsChanged(() => seen.push('tools'));
    client.onResourcesChanged(() => seen.push('resources'));
    client.onPromptsChanged(() => seen.push('prompts'));
    client.onResourceUpdated((uri) => seen.push(`updated ${uri}`));
    let opens = 0;
    const listening = client.listen({
      resources: ['file:///a'],
      onOpen: () => {
        opens++;
        throw new Error('an onOpen that throws changes nothing');
      },
      reconnect: { initialDelayMs: 1, maxDelayMs: 5 },
    });
    await until(() => server.requests('resources/subscribe').length === 1, 'the subscribe');
    assert.deepEqual(server.requests('resources/subscribe')[0]?.body?.params, { uri: 'file:///a' });
    const get = server.received.find((r) => r.method === 'GET')!;
    assert.equal(get.headers.get('accept'), 'text/event-stream');
    assert.equal(get.headers.get('mcp-session-id'), 'session-1');
    assert.equal(get.headers.get('mcp-protocol-version'), '2025-11-25');
    first.send(note('notifications/tools/list_changed'), 'e1');
    first.send(note('notifications/resources/list_changed'), 'e2');
    first.send(note('notifications/prompts/list_changed'), 'e3');
    first.send(note('notifications/resources/updated', { uri: 'file:///a' }), 'e4');
    await until(() => seen.length === 4, 'four notifications');
    assert.equal(opens, 1, 'onOpen runs when the stream opens');
    first.close();
    await until(
      () => server.received.filter((r) => r.method === 'GET').length === 2,
      'a reconnect',
    );
    assert.equal(
      server.received.filter((r) => r.method === 'GET')[1]?.headers.get('last-event-id'),
      'e4',
    );
    await until(() => server.requests('resources/subscribe').length === 2, 'the second subscribe');
    // Resumed: nothing is reported as missed.
    assert.deepEqual(seen, ['tools', 'resources', 'prompts', 'updated file:///a']);
    second.send(note('notifications/tools/list_changed'), 'e5');
    await until(() => seen.length === 5, 'a notification on the new stream');
    assert.equal(opens, 2, 'onOpen runs again after a reconnect');
    await client.close();
    assert.equal(await listening, 'closed');
    assert.ok(second.cancelled, 'closing cancels the open stream');
  });

  it('reports everything watched as changed after a reconnect it cannot resume', async () => {
    const server = new LegacyServer();
    const first = new Pipe();
    server.streams.push(first, new Pipe());
    const client = server.client();
    const seen: string[] = [];
    client.onToolsChanged(() => seen.push('tools'));
    client.onResourceUpdated((uri) => seen.push(uri));
    const controller = new AbortController();
    const listening = client.listen({
      resources: ['file:///a'],
      signal: controller.signal,
      reconnect: { initialDelayMs: 1, maxDelayMs: 5 },
    });
    await until(() => server.requests('resources/subscribe').length === 1, 'the subscribe');
    first.close();
    await until(() => seen.length === 2, 'the missed-change report');
    assert.deepEqual(seen, ['tools', 'file:///a']);
    controller.abort();
    assert.equal(await listening, 'aborted');
  });

  it('ends as unsupported when the server offers no stream', async () => {
    const server = new LegacyServer();
    server.streams.push(405);
    assert.equal(await server.client().listen(), 'unsupported');
  });

  it('gives up after maxAttempts consecutive failures, with the last error', async () => {
    const server = new LegacyServer();
    server.streams.push(503, 503, 503);
    const error = await server
      .client()
      .listen({ reconnect: { initialDelayMs: 1, maxDelayMs: 2, maxAttempts: 3 } })
      .catch((e: unknown) => e);
    assert.ok(error instanceof McpHttpError);
    assert.equal(error.status, 503);
    assert.equal(server.received.filter((r) => r.method === 'GET').length, 3);
  });

  it('stops at once on a failure retrying cannot fix', async () => {
    const server = new LegacyServer();
    server.streams.push(new Pipe());
    server.results['resources/subscribe'] = () => {
      throw new Error('subscriptions are off');
    };
    await assert.rejects(server.client().listen({ resources: ['file:///a'] }), McpError);
  });

  it('propagates a reconnect clock failure and releases the listener slot', async () => {
    const server = new LegacyServer();
    server.streams.push(503, 405);
    const failure = new Error('timer unavailable');
    await using client = server.client({
      clock: {
        now: () => 0,
        sleep: async () => {
          throw failure;
        },
      },
    });
    await assert.rejects(client.listen(), (error) => error === failure);
    assert.equal(await client.listen(), 'unsupported');
  });

  it('can listen again after signal setup fails', async () => {
    const server = new LegacyServer();
    await using client = server.client();
    await assert.rejects(
      client.listen({
        get signal(): AbortSignal {
          throw new Error('signal unavailable');
        },
      }),
      /signal unavailable/,
    );
    assert.equal(await client.listen(), 'unsupported');
  });

  it('starts newly registered callbacks on the next notification', async () => {
    const server = new LegacyServer();
    const pipe = new Pipe();
    server.streams.push(pipe);
    await using client = server.client();
    const seen: string[] = [];
    const first = client.onToolsChanged(() => {
      first();
      client.onToolsChanged(() => seen.push('new'));
      seen.push('first');
    });
    const opened = Promise.withResolvers<void>();
    const stop = new AbortController();
    const listening = client.listen({ signal: stop.signal, onOpen: opened.resolve });
    try {
      await opened.promise;
      pipe.send(note('notifications/tools/list_changed'));
      pipe.send(note('notifications/tools/list_changed'));
      let drained = false;
      client.onPromptsChanged(() => {
        drained = true;
      });
      pipe.send(note('notifications/prompts/list_changed'));
      await until(() => drained, 'both notifications');
      assert.deepEqual(seen, ['first', 'new']);
    } finally {
      stop.abort();
      await listening;
    }
  });

  it('allows one listen at a time, and guards listeners that throw', async () => {
    const server = new LegacyServer();
    const pipe = new Pipe();
    server.streams.push(pipe);
    const client = server.client();
    let calls = 0;
    client.onToolsChanged(() => {
      throw new Error('bad listener');
    });
    client.onToolsChanged(() => calls++);
    const listening = client.listen();
    await assert.rejects(client.listen(), /already listening/);
    await until(() => server.received.some((r) => r.method === 'GET'), 'the stream');
    pipe.send(note('notifications/tools/list_changed'));
    await until(() => calls === 1, 'the second listener');
    await client.close();
    assert.equal(await listening, 'closed');
    await assert.rejects(client.listen(), /closed/);
  });
});

describe('McpClient.listen with subscriptions/listen (2026-07-28)', () => {
  it('asks for every list and the watched resources, and ends when the server ends it', async () => {
    const server = new ModernServer();
    const pipe = new Pipe();
    server.listens.push(pipe);
    const client = server.client();
    const seen: string[] = [];
    client.onPromptsChanged(() => seen.push('prompts'));
    client.onResourceUpdated((uri) => seen.push(uri));
    const listening = client.listen({ resources: ['file:///a'] });
    await until(
      () =>
        server.received.some(
          (r) => r.body && 'method' in r.body && r.body.method === 'subscriptions/listen',
        ),
      'the listen request',
    );
    const request = server.received.find(
      (r) => r.body && 'method' in r.body && r.body.method === 'subscriptions/listen',
    )!;
    assert.deepEqual(request.body?.params?.notifications, {
      toolsListChanged: true,
      promptsListChanged: true,
      resourcesListChanged: true,
      resourceSubscriptions: ['file:///a'],
    });
    assert.equal(request.headers.get('mcp-method'), 'subscriptions/listen');
    pipe.send(note('notifications/subscriptions/acknowledged', { notifications: {} }));
    pipe.send(note('notifications/prompts/list_changed'));
    pipe.send(note('notifications/resources/updated', { uri: 'file:///a' }));
    await until(() => seen.length === 2, 'two notifications');
    pipe.send({ jsonrpc: '2.0', id: request.body?.id, result: {} });
    assert.equal(await listening, 'ended');
    assert.deepEqual(seen, ['prompts', 'file:///a']);
  });

  it('ends as unsupported when the server does not know subscriptions/listen', async () => {
    const server = new ModernServer();
    server.listens.push(-32601);
    assert.equal(await server.client().listen(), 'unsupported');
  });

  it('opens the subscription again after a drop and reports what may have been missed', async () => {
    const server = new ModernServer();
    const first = new Pipe();
    const second = new Pipe();
    server.listens.push(first, second);
    const client = server.client();
    let changed = 0;
    client.onToolsChanged(() => changed++);
    const listening = client.listen({ reconnect: { initialDelayMs: 1, maxDelayMs: 5 } });
    await until(() => server.listens.length === 1, 'the first listen');
    first.send(note('notifications/subscriptions/acknowledged', { notifications: {} }));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(changed, 0, 'the first stream reports nothing as missed');
    first.close();
    await until(() => server.listens.length === 0, 'the second listen');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(changed, 0, 'nothing is reported until the new stream opens');
    second.send(note('notifications/subscriptions/acknowledged', { notifications: {} }));
    await until(() => changed === 1, 'the missed-change report');
    await client.close();
    assert.equal(await listening, 'closed');
  });
});

describe('StreamableHttpTransport conformance', () => {
  for (const check of mcpTransportConformance(
    () => new StreamableHttpTransport({ url: URL_, fetch: new LegacyServer().fetch }),
  ))
    it(check.name, check.run);
});

/** A loopback peer that answers ping and keeps a session stream open until it is aborted. */
const loopbackPeer = (): LoopbackTransport =>
  new LoopbackTransport({
    sessionId: 'loopback-1',
    handle: (message) =>
      'id' in message && 'method' in message
        ? [{ jsonrpc: '2.0', id: message.id, result: {} }]
        : [],
    stream: ({ signal }) =>
      (async function* () {
        yield { id: '1', message: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' } };
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      })() as AsyncIterable<never>,
  });

describe('LoopbackTransport conformance', () => {
  for (const check of mcpTransportConformance(loopbackPeer)) it(check.name, check.run);
});

describe('LoopbackTransport', () => {
  it('serves a client end to end, copying messages both ways', async () => {
    const seen: JsonRpcMessage[] = [];
    const transport = new LoopbackTransport({
      handle: (message) => {
        seen.push(message);
        if (!('id' in message) || !('method' in message)) return [];
        if (message.method === 'initialize')
          return [
            {
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2025-11-25',
                capabilities: {},
                serverInfo: { name: 'loop', version: '1' },
              },
            },
          ];
        return [{ jsonrpc: '2.0', id: message.id, result: { tools: [] } }];
      },
    });
    const client = new McpClient({ transport, era: 'legacy' });
    assert.deepEqual(await client.listTools(), []);
    assert.deepEqual(
      seen.map((m) => ('method' in m ? m.method : '')),
      ['initialize', 'notifications/initialized', 'tools/list'],
    );
    await client.close();
    await assert.rejects(
      transport.send(
        { jsonrpc: '2.0', id: 9, method: 'ping' },
        { signal: AbortSignal.timeout(1000) },
      ),
      McpProtocolError,
    );
  });

  it('refuses malformed and oversized replies and validates its options', async () => {
    const send = (reply: unknown) =>
      new LoopbackTransport({ handle: () => [reply as JsonRpcMessage], maxMessageBytes: 1024 })
        .send({ jsonrpc: '2.0', id: 1, method: 'ping' }, { signal: AbortSignal.timeout(1000) })
        .then(async (replies) => {
          for await (const _ of replies) {
            // drain
          }
        });
    await assert.rejects(send({ hello: 'world' }), /not JSON-RPC/);
    await assert.rejects(
      send({ jsonrpc: '2.0', id: 1, result: { x: 'y'.repeat(2000) } }),
      /too large/,
    );
    assert.throws(() => new LoopbackTransport({} as never), TypeError);
    assert.throws(() => new LoopbackTransport({ handle: () => [], maxMessages: 0 }), RangeError);
  });
});

for (const era of ['legacy', 'modern'] as const) {
  for (const phase of ['opening', 'reading'] as const) {
    it(`stops ${era} listening while the transport is ${phase} and closes its iterator`, async () => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const stream: AsyncIterable<never> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              entered.resolve();
              await release.promise;
              return { done: true, value: undefined };
            },
            async return() {
              closed.resolve();
              return { done: true, value: undefined };
            },
          };
        },
      };
      const open = async () => {
        if (phase === 'opening') {
          entered.resolve();
          await release.promise;
        }
        return stream;
      };
      const server = era === 'legacy' ? new LegacyServer() : new ModernServer();
      const transport = new StreamableHttpTransport({ url: URL_, fetch: server.fetch });
      const send = transport.send.bind(transport);
      transport.send = (message, options) =>
        'method' in message && message.method === 'subscriptions/listen'
          ? open()
          : send(message, options);
      transport.openStream = open;
      await using client = new McpClient({ era, transport });
      const stop = new AbortController();
      const listening = client.listen({ signal: stop.signal });
      await entered.promise;
      stop.abort();
      try {
        assert.equal(
          await Promise.race([listening, new Promise((r) => setTimeout(r, 0))]),
          'aborted',
        );
      } finally {
        release.resolve();
        await listening;
      }
      await closed.promise;
    });
  }
}

it('stops listening during a reconnect delay even when the clock ignores cancellation', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const server = new LegacyServer();
  server.streams.push(503);
  await using client = server.client({
    clock: {
      now: () => 0,
      sleep: async () => {
        entered.resolve();
        await release.promise;
      },
    },
  });
  const stop = new AbortController();
  const listening = client.listen({ signal: stop.signal });
  await entered.promise;
  stop.abort();
  try {
    assert.equal(await Promise.race([listening, new Promise((r) => setTimeout(r, 0))]), 'aborted');
  } finally {
    release.resolve();
    await listening;
  }
});

it('checks the watch limit before reading resources and enforces the configured listener limit', async () => {
  let reads = 0;
  const resources = ['file:///one', 'file:///two'];
  Object.defineProperty(resources, 0, {
    get() {
      reads++;
      return 'file:///one';
    },
  });
  const server = new LegacyServer();
  await using client = server.client({ maxWatchedResources: 1, maxListeners: 1 });
  await assert.rejects(client.listen({ resources }), /at most 1/);
  assert.equal(reads, 0);
  const remove = client.onResourcesChanged(() => {});
  assert.throws(() => client.onResourcesChanged(() => {}), RangeError);
  remove();
  client.onResourcesChanged(() => {});
  assert.throws(() => server.client({ maxListeners: -1 }), RangeError);
  assert.throws(() => server.client({ maxWatchedResources: -1 }), RangeError);
});

it('guards lookup of the open observer without dropping the notification stream', async () => {
  const server = new LegacyServer();
  const pipe = new Pipe();
  server.streams.push(pipe);
  await using client = server.client();
  const stop = new AbortController();
  client.onToolsChanged(() => stop.abort());
  pipe.send(note('notifications/tools/list_changed'));
  assert.equal(
    await client.listen({
      signal: stop.signal,
      get onOpen(): never {
        throw new Error('observer unavailable');
      },
    }),
    'aborted',
  );
});

it('rejects unreadable legacy stream events before delivering notifications', async () => {
  const cause = new Error('private event detail');
  const server = new LegacyServer();
  const transport = new StreamableHttpTransport({ url: URL_, fetch: server.fetch });
  transport.openStream = async () =>
    (async function* () {
      yield {
        get id(): string {
          throw cause;
        },
        message: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' } as const,
      };
    })();
  await using client = new McpClient({ era: 'legacy', transport });
  let notifications = 0;
  client.onToolsChanged(() => notifications++);
  await assert.rejects(
    client.listen({ reconnect: { maxAttempts: 1, initialDelayMs: 1 } }),
    (e) => e instanceof McpProtocolError && e.cause === cause && !e.message.includes('private'),
  );
  assert.equal(notifications, 0);
});

describe('McpClient limits on server-sent traffic', () => {
  it('reports an oversized server-sent event as a protocol error on send', async () => {
    const pipe = new Pipe();
    const transport = new StreamableHttpTransport({
      url: URL_,
      maxMessageBytes: 1024,
      fetch: (async () =>
        new Response(pipe.body, {
          headers: { 'content-type': 'text/event-stream' },
        })) as typeof fetch,
    });
    pipe.send({ jsonrpc: '2.0', id: 1, result: { text: 'x'.repeat(5000) } });
    pipe.close();
    await assert.rejects(
      async () => {
        for await (const _ of await transport.send(
          { jsonrpc: '2.0', id: 1, method: 'ping' },
          { signal: AbortSignal.timeout(5000) },
        )) {
          // drain
        }
      },
      (error: unknown) => error instanceof McpProtocolError && /too large/.test(error.message),
    );
  });

  it('stops listening on an oversized event instead of reconnecting', async () => {
    const server = new LegacyServer();
    const pipe = new Pipe();
    server.streams.push(pipe, new Pipe(), new Pipe());
    const client = new McpClient({
      transport: new StreamableHttpTransport({
        url: URL_,
        fetch: server.fetch,
        maxMessageBytes: 1024,
      }),
      era: 'legacy',
    });
    const listening = client.listen({ reconnect: { initialDelayMs: 1, maxDelayMs: 2 } });
    await until(() => server.received.some((r) => r.method === 'GET'), 'the stream');
    pipe.send(note('notifications/message', { data: 'x'.repeat(5000) }));
    await assert.rejects(listening, McpProtocolError);
    assert.equal(server.received.filter((r) => r.method === 'GET').length, 1);
    await client.close();
  });

  it('bounds concurrent replies to server requests and times them out', async () => {
    const server = new LegacyServer();
    const pipe = new Pipe();
    server.streams.push(pipe);
    let replies = 0;
    let released = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (body !== undefined && !('method' in body)) {
        replies++;
        const signal = init?.signal;
        return new Promise<Response>((_, reject) =>
          signal?.addEventListener('abort', () => {
            released++;
            reject(signal.reason);
          }),
        );
      }
      return server.fetch(input, init);
    };
    const client = new McpClient({
      transport: new StreamableHttpTransport({ url: URL_, fetch }),
      era: 'legacy',
      requestTimeoutMs: 100,
      maxPendingReplies: 2,
    });
    const listening = client.listen();
    await until(() => server.received.some((r) => r.method === 'GET'), 'the stream');
    for (let id = 1; id <= 5; id++)
      pipe.send({ jsonrpc: '2.0', id: `s${id}`, method: 'sampling/createMessage', params: {} });
    await until(() => replies === 2, 'two replies');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(replies, 2, 'requests past the cap are not answered');
    await until(() => released === 2, 'the reply deadline');
    pipe.send({ jsonrpc: '2.0', id: 's6', method: 'ping' });
    await until(() => replies === 3, 'a reply after slots free up');
    await client.close();
    assert.equal(await listening, 'closed');
    assert.throws(() => server.client({ maxPendingReplies: 0 }), RangeError);
  });
});

it('bounds reply consumption while probing transport conformance', async () => {
  const probes = mcpTransportConformance(
    () => ({
      send: async () => [
        { jsonrpc: '2.0', method: 'notification' },
        { jsonrpc: '2.0', id: 1, result: {} },
      ],
      sessionId: undefined,
      resetSession() {},
      async close() {},
    }),
    { maxReplyMessages: 1 },
  );
  await assert.rejects(probes[0]!.run(), { code: 'conformance_failed' });
});

it('releases a stalled reply iterator when a conformance run is cancelled', async () => {
  const entered = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<IteratorResult<JsonRpcMessage>>();
  let returned = false;
  let closed = false;
  const [probe] = mcpTransportConformance(() => ({
    sessionId: undefined,
    resetSession() {},
    async close() {
      closed = true;
    },
    async send() {
      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              entered.resolve();
              return pending.promise;
            },
            async return() {
              returned = true;
              return { done: true as const, value: undefined };
            },
          };
        },
      };
    },
  }));
  const controller = new AbortController();
  const running = probe!.run(controller.signal);
  await entered.promise;
  controller.abort();
  try {
    await assert.rejects(running, (error) => error === controller.signal.reason);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(returned, true);
    assert.equal(closed, true);
  } finally {
    pending.resolve({ done: true, value: undefined });
  }
});

it('uses the per-run timeout while draining a transport reply', async () => {
  const [probe] = mcpTransportConformance(
    () => ({
      sessionId: undefined,
      resetSession() {},
      async close() {},
      async send() {
        return (async function* () {
          await new Promise((resolve) => setTimeout(resolve, 25));
          yield { jsonrpc: '2.0' as const, id: 1, result: {} };
        })();
      },
    }),
    { timeoutMs: 5 },
  );
  await probe!.run(undefined, 1000);
});

it('checks the original ping ID even if a transport edits the request', async () => {
  const [probe] = mcpTransportConformance(() => ({
    sessionId: undefined,
    resetSession() {},
    async close() {},
    async send(request) {
      Reflect.set(request, 'id', 2);
      return [{ jsonrpc: '2.0', id: 2, result: {} }];
    },
  }));
  await assert.rejects(probe!.run(), { code: 'conformance_failed' });
});

it('requires a reply for the recovery ping after an aborted exchange', async () => {
  const probes = mcpTransportConformance(() => ({
    sessionId: undefined,
    resetSession() {},
    async close() {},
    async send() {
      return [{ jsonrpc: '2.0', id: 1, result: {} }];
    },
  }));
  await assert.rejects(probes[2]!.run(), { code: 'conformance_failed' });
});

describe('loopback peer boundaries', () => {
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' } as const;

  it('reads an event ID once and keeps the validated value', async () => {
    let reads = 0;
    const transport = new LoopbackTransport({
      handle: () => [],
      stream: async function* () {
        yield {
          get id() {
            return String(++reads);
          },
          message: ping,
        };
      },
    });
    const stream = await transport.openStream({ signal: AbortSignal.timeout(1000) });
    for await (const event of stream!) assert.equal(event.id, '1');
    assert.equal(reads, 1);
  });

  it('wraps unreadable event fields without exposing peer text', async () => {
    const cause = new Error('private peer text');
    const transport = new LoopbackTransport({
      handle: () => [],
      stream: async function* () {
        yield {
          get message(): JsonRpcMessage {
            throw cause;
          },
        };
      },
    });
    const stream = await transport.openStream({ signal: AbortSignal.timeout(1000) });
    await assert.rejects(
      stream![Symbol.asyncIterator]().next(),
      (e) => e instanceof McpProtocolError && e.cause === cause && !e.message.includes('private'),
    );
  });

  it('skips peer dispatch when copying a request cancels the exchange', async () => {
    const controller = new AbortController();
    let dispatched = false;
    const transport = new LoopbackTransport({
      handle: () => {
        dispatched = true;
        return [];
      },
    });
    await assert.rejects(
      transport.send(
        {
          ...ping,
          get params() {
            controller.abort();
            return {};
          },
        },
        { signal: controller.signal },
      ),
      (e) => e === controller.signal.reason,
    );
    assert.equal(dispatched, false);
  });

  it('withholds a reply when copying it cancels the exchange', async () => {
    const controller = new AbortController();
    const transport = new LoopbackTransport({
      handle: () => [
        {
          jsonrpc: '2.0',
          id: 1,
          get result() {
            controller.abort();
            return {};
          },
        },
      ],
    });
    const replies = await transport.send(ping, { signal: controller.signal });
    await assert.rejects(
      async () => {
        for await (const _ of replies) assert.fail('cancelled reply delivered');
      },
      (e) => e === controller.signal.reason,
    );
  });

  it('rejects an invalid iterator completion flag and releases the iterator', async () => {
    let released = false;
    const transport = new LoopbackTransport({
      handle: () => ({
        [Symbol.iterator]() {
          return {
            next: () =>
              ({ done: 'finished', value: ping }) as unknown as IteratorResult<JsonRpcMessage>,
            return: () => {
              released = true;
              return { done: true as const, value: undefined };
            },
          };
        },
      }),
    });
    const replies = await transport.send(ping, { signal: AbortSignal.timeout(1000) });
    await assert.rejects(async () => {
      for await (const _ of replies) {
      }
    }, McpProtocolError);
    assert.equal(released, true);
  });
});

for (const phase of ['reply', 'stream'] as const) {
  it(`releases a loopback ${phase} that opens after cancellation`, async () => {
    const controller = new AbortController();
    const ready = Promise.withResolvers<void>();
    let released = 0;
    const late = async () => {
      await ready.promise;
      return {
        [Symbol.asyncIterator]() {
          return {
            next: async () => ({ done: true as const, value: undefined }),
            return: async () => {
              released++;
              return { done: true as const, value: undefined };
            },
          };
        },
      };
    };
    const transport = new LoopbackTransport({ handle: late, stream: late });
    const options = { signal: controller.signal };
    const opening =
      phase === 'stream'
        ? transport.openStream(options)
        : transport.send({ jsonrpc: '2.0', method: 'ping' }, options);
    controller.abort();
    await assert.rejects(opening, (e) => e === controller.signal.reason);
    ready.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(released, 1);
  });
}
