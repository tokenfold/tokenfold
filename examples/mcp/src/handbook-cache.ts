// A local copy of every page a handbook server lists, kept current through `McpClient.listen`:
// a page that changes is read again, and a change to the list reloads it.

import type { McpClient, McpResourceContents } from '@tokenfold/mcp';

export class HandbookCache {
  readonly #client: McpClient;
  readonly #pages = new Map<string, string>();
  readonly #pending = new Set<Promise<void>>();
  readonly #maxPages: number;
  /** Refreshes that failed, kept for display; the cache keeps the last good copy. */
  readonly errors: string[] = [];

  constructor(client: McpClient, options: { maxPages?: number } = {}) {
    this.#client = client;
    this.#maxPages = options.maxPages ?? 100;
    if (!Number.isSafeInteger(this.#maxPages) || this.#maxPages < 1)
      throw new RangeError('maxPages must be a positive integer.');
  }

  /** The cached pages, by URI. */
  pages(): ReadonlyMap<string, string> {
    return new Map(this.#pages);
  }

  /** Lists the server's pages and reads each one. */
  async load(signal?: AbortSignal): Promise<void> {
    const listed = await this.#client.listResources(signal);
    if (listed.length > this.#maxPages)
      throw new RangeError(`The handbook lists more than ${this.#maxPages} pages.`);
    const uris = new Set(listed.map((r) => r.uri));
    for (const uri of this.#pages.keys()) if (!uris.has(uri)) this.#pages.delete(uri);
    for (const uri of uris) await this.#read(uri, signal);
  }

  /**
   * Keeps the cache current until `signal` aborts or the client closes. Reads every page once the
   * stream is open, so no change falls between reading and listening. Resolves with how the stream
   * ended; `'unsupported'` means the server sends no notifications.
   *
   * `resources` are the pages to watch for edits; a page added later is picked up through the
   * list-changed notification.
   */
  watch(resources: readonly string[], signal: AbortSignal): Promise<string> {
    const stopUpdates = this.#client.onResourceUpdated((uri) =>
      this.#track(this.#read(uri, signal)),
    );
    const stopChanges = this.#client.onResourcesChanged(() => this.#track(this.load(signal)));
    return this.#client
      .listen({ resources, signal, onOpen: () => this.#track(this.load(signal)) })
      .finally(() => {
        stopUpdates();
        stopChanges();
      });
  }

  /** Resolves when every refresh started so far has finished. */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }

  async #read(uri: string, signal?: AbortSignal): Promise<void> {
    const contents = await this.#client.readResource(uri, signal === undefined ? {} : { signal });
    this.#pages.set(uri, contents.map(textOf).join('\n'));
  }

  #track(work: Promise<void>): void {
    const tracked = work.catch((error: unknown) => {
      this.errors.push(error instanceof Error ? error.message : String(error));
    });
    this.#pending.add(tracked);
    void tracked.finally(() => this.#pending.delete(tracked));
  }
}

function textOf(content: McpResourceContents): string {
  return content.type === 'text' ? content.text : `(binary, ${content.blob.length} base64 chars)`;
}
