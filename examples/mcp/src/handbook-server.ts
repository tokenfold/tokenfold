// A team handbook served over MCP with the official SDK: each page is a resource, a URI template
// reaches any page by topic, and a prompt asks a question about a page. Editing a page publishes a
// change notification to every client listening.
//
// It runs in process and is reached through `fetch`, so the example needs no network. A deployed
// server would be the same handler behind an HTTPS route with an authorizer in front.

import {
  createMcpHandler,
  fromJsonSchema,
  type McpHttpHandler,
  McpServer,
  ResourceTemplate,
} from '@modelcontextprotocol/server';

export const pageUri = (topic: string): string => `docs://handbook/${topic}`;

export class HandbookServer {
  readonly #pages = new Map<string, string>();
  readonly #handler: McpHttpHandler;

  constructor(pages: Readonly<Record<string, string>>) {
    for (const [topic, text] of Object.entries(pages)) this.#pages.set(topic, text);
    // A new server per request, so listings always reflect the current pages.
    this.#handler = createMcpHandler(() => this.#server(), { legacy: 'stateless' });
  }

  /** Serves one MCP request. */
  readonly fetch = (request: Request): Promise<Response> => this.#handler.fetch(request);

  /** Changes a page, telling listening clients that it changed (or that the list did, for a new page). */
  edit(topic: string, text: string): void {
    const isNew = !this.#pages.has(topic);
    this.#pages.set(topic, text);
    this.#handler.bus.publish(
      isNew
        ? { kind: 'resources_list_changed' }
        : { kind: 'resource_updated', uri: pageUri(topic) },
    );
  }

  async close(): Promise<void> {
    await this.#handler.close();
  }

  #server(): McpServer {
    // Declaring `subscribe` is what lets clients watch a page for edits.
    const server = new McpServer(
      { name: 'handbook', version: '1.0.0' },
      { capabilities: { resources: { subscribe: true, listChanged: true } } },
    );
    for (const [topic, text] of this.#pages) {
      server.registerResource(
        topic,
        pageUri(topic),
        { mimeType: 'text/markdown', description: `The handbook page on ${topic}.` },
        async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text }] }),
      );
    }
    server.registerResource(
      'page',
      new ResourceTemplate('docs://handbook/{topic}', { list: undefined }),
      { mimeType: 'text/markdown', description: 'Any handbook page, by topic.' },
      async (uri, { topic }) => {
        const text = this.#pages.get(String(topic));
        if (text === undefined) throw new Error(`No handbook page on ${String(topic)}.`);
        return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text }] };
      },
    );
    server.registerPrompt(
      'ask-handbook',
      {
        description: 'Answer a question from one handbook page, quoting it.',
        argsSchema: fromJsonSchema<{ topic: string; question: string }>({
          type: 'object',
          properties: { topic: { type: 'string' }, question: { type: 'string' } },
          required: ['topic', 'question'],
        }),
      },
      ({ topic, question }) => ({
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Answer from the handbook page on ${topic} only, quoting the line you rely on.\n\nQuestion: ${question}\n\nPage:\n${this.#pages.get(topic) ?? '(no such page)'}`,
            },
          },
        ],
      }),
    );
    return server;
  }
}
