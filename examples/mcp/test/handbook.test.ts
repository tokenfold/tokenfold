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

  it('validates its page limit', () => {
    const server = new HandbookServer({});
    assert.throws(() => new HandbookCache(connect(server), { maxPages: 0 }), RangeError);
  });
});
