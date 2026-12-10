import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { McpClient, StreamableHttpTransport } from '@tokenfold/mcp';
import { HandbookCache, HandbookServer, pageUri } from '../src/index.ts';

function connect(server: HandbookServer): McpClient {
  return new McpClient({
    transport: new StreamableHttpTransport({
      url: 'https://handbook.internal/mcp',
      fetch: (input, init) => server.fetch(new Request(input, init)),
    }),
  });
}

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('MCP handbook example', () => {
  it('lists and reads resources and templates, and fills in a prompt', async () => {
    const server = new HandbookServer({ refunds: '# Refunds\n- Up to $50.' });
    await using client = connect(server);
    assert.deepEqual(
      (await client.listResources()).map((r) => r.uri),
      [pageUri('refunds')],
    );
    assert.deepEqual(
      (await client.listResourceTemplates()).map((t) => t.uriTemplate),
      ['docs://handbook/{topic}'],
    );
    const [page] = await client.readResource(pageUri('refunds'));
    assert.ok(page?.type === 'text');
    assert.equal(page.text, '# Refunds\n- Up to $50.');
    const prompt = await client.getPrompt('ask-handbook', {
      topic: 'refunds',
      question: 'How much?',
    });
    const content = prompt.messages[0]?.content;
    assert.ok(content?.type === 'text');
    assert.match(String(content.text), /Question: How much\?[\s\S]*Up to \$50/);
    await server.close();
  });

  it('keeps the cache current as pages are edited and added', async () => {
    const server = new HandbookServer({ refunds: 'v1', shipping: 's1' });
    await using client = connect(server);
    const cache = new HandbookCache(client);
    const stop = new AbortController();
    const resources = (await client.listResources()).map((r) => r.uri);
    const watching = cache.watch(resources, stop.signal);
    await until(() => cache.pages().size === 2, 'the first load');

    server.edit('refunds', 'v2');
    await until(() => cache.pages().get(pageUri('refunds')) === 'v2', 'the edit');
    server.edit('returns', 'r1');
    await until(() => cache.pages().get(pageUri('returns')) === 'r1', 'the new page');
    await cache.settled();
    assert.deepEqual(cache.errors, []);

    stop.abort();
    assert.equal(await watching, 'aborted');
    await server.close();
  });

  it('preserves the last complete snapshot when a later page read fails', async () => {
    const server = new HandbookServer({ refunds: 'old', shipping: 'original' });
    await using client = connect(server);
    try {
      const cache = new HandbookCache(client);
      await cache.load();
      const previous = cache.pages();
      server.edit('refunds', 'new');
      const read = client.readResource.bind(client);
      client.readResource = async (uri, options) => {
        if (uri === pageUri('shipping')) throw new Error('unavailable');
        return read(uri, options);
      };
      await assert.rejects(cache.load(), /unavailable/);
      assert.deepEqual(cache.pages(), previous);
    } finally {
      await server.close();
    }
  });

  it('keeps overlapping refreshes in order and skips cancelled queued reads', async () => {
    const server = new HandbookServer({ refunds: 'original' });
    await using client = connect(server);
    const release = Promise.withResolvers<void>();
    try {
      const cache = new HandbookCache(client);
      const started = Promise.withResolvers<void>();
      const read = client.readResource.bind(client);
      let reads = 0;
      client.readResource = async (uri, options) => {
        const first = ++reads === 1;
        const contents = await read(uri, options);
        if (first) {
          started.resolve();
          await release.promise;
        }
        return contents;
      };
      const first = cache.load();
      await started.promise;
      server.edit('refunds', 'updated');
      const stop = new AbortController();
      const skipped = cache.load(stop.signal);
      const second = cache.load();
      stop.abort();
      await assert.rejects(skipped, (reason) => reason === stop.signal.reason);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const readsBeforeRelease = reads;
      release.resolve();
      await Promise.all([first, second]);
      assert.equal(readsBeforeRelease, 1);
      assert.equal(reads, 2);
      assert.equal(cache.pages().get(pageUri('refunds')), 'updated');
    } finally {
      release.resolve();
      await server.close();
    }
  });

  it('bounds the number and length of errors retained by a watch', async () => {
    const server = new HandbookServer({});
    await using client = connect(server);
    const cache = new HandbookCache(client, { maxErrors: 2, maxErrorChars: 10 });
    const stop = new AbortController();
    let reads = 0;
    client.listResources = async () => {
      throw new Error(`failure${++reads}: details`);
    };
    const watching = cache.watch([], stop.signal);
    try {
      await until(() => reads === 1, 'the initial failed refresh');
      for (const n of [2, 3]) {
        server.edit(`page${n}`, 'text');
        await until(() => reads === n, 'the next failed refresh');
      }
      await cache.settled();
      assert.deepEqual(cache.errors, ['failure2:…', 'failure3:…']);
    } finally {
      stop.abort();
      await watching;
      await server.close();
    }
  });

  it('validates its page limit', () => {
    const server = new HandbookServer({});
    assert.throws(() => new HandbookCache(connect(server), { maxPages: 0 }), RangeError);
  });
});
