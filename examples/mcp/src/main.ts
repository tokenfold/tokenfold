// Reads a handbook over MCP, asks for a prompt, and keeps a local copy current while pages change.
//
//   node examples/mcp/src/main.ts       (also: deno run -A …, bun …)

import { McpClient, StreamableHttpTransport } from '@tokenfold/mcp';
import { HandbookCache } from './handbook-cache.ts';
import { HandbookServer, pageUri } from './handbook-server.ts';

const server = new HandbookServer({
  refunds: '# Refunds\n- Up to $50 without approval.\n- Above $50, a lead approves.',
  shipping: '# Shipping\n- Orders ship within two business days.',
});
const client = new McpClient({
  transport: new StreamableHttpTransport({
    url: 'https://handbook.internal/mcp',
    fetch: (input, init) => server.fetch(new Request(input, init)),
  }),
});

const hello = await client.connect();
console.log(`Connected to ${hello.serverInfo?.name ?? 'the server'} (${hello.era} protocol).\n`);

console.log('Resources:');
for (const r of await client.listResources()) console.log(`  ${r.uri}  ${r.description ?? ''}`);
console.log('Templates:');
for (const t of await client.listResourceTemplates())
  console.log(`  ${t.uriTemplate}  ${t.description ?? ''}`);

const prompt = await client.getPrompt('ask-handbook', {
  topic: 'refunds',
  question: 'Can I refund $80 on my own?',
});
const first = prompt.messages[0];
console.log(
  `\nPrompt "ask-handbook" gives ${prompt.messages.length} message(s); the first reads:\n${
    first?.content.type === 'text' ? first.content.text : `(${first?.content.type})`
  }\n`,
);

const cache = new HandbookCache(client);
const stop = new AbortController();
const resources = (await client.listResources()).map((r) => r.uri);
const watching = cache.watch(resources, stop.signal);

// The cache fills once the stream is open. Then the handbook changes while the client listens:
// one page is edited, and a new one is added.
await waitFor(() => cache.pages().size === 2);
server.edit('refunds', '# Refunds\n- Up to $100 without approval.\n- Above $100, a lead approves.');
await waitFor(() => cache.pages().get(pageUri('refunds'))?.includes('$100') === true);
server.edit('returns', '# Returns\n- Returns are accepted within 30 days.');
await waitFor(() => cache.pages().has(pageUri('returns')));
await cache.settled();

console.log('Cached pages after the edits:');
for (const [uri, text] of cache.pages()) console.log(`  ${uri}: ${text.split('\n')[1]}`);

stop.abort();
console.log(`\nStopped listening: ${await watching}.`);
await client.close();
await server.close();

async function waitFor(done: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the cache to update.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
