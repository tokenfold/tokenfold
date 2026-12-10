// A local copy of every page a handbook server lists, kept current through `McpClient.listen`:
// a page that changes is read again, and a change to the list reloads it.

import type { McpClient, McpResourceContents } from '@tokenfold/mcp';
import { clip, requireInteger, Semaphore } from '@tokenfold/util';

export class HandbookCache {
  readonly #client: McpClient;
  readonly #refreshes = new Semaphore({ limit: 1 });
  #pages = new Map<string, string>();
  readonly #pending = new Set<Promise<void>>();
  readonly #maxPages: number;
  readonly #maxErrors: number;
  readonly #maxErrorChars: number;
  /** Refreshes that failed, kept for display; the cache keeps the last good copy. */
  readonly errors: string[] = [];

  constructor(
    client: McpClient,
    options: { maxPages?: number; maxErrors?: number; maxErrorChars?: number } = {},
  ) {
    this.#client = client;
    this.#maxErrors = requireInteger(options.maxErrors ?? 100, 'maxErrors');
    this.#maxErrorChars = requireInteger(options.maxErrorChars ?? 1024, 'maxErrorChars', {
      min: 1,
    });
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
    await this.#refreshes.run(async () => {
      const listed = await this.#client.listResources(signal);
      if (listed.length > this.#maxPages)
        throw new RangeError(`The handbook lists more than ${this.#maxPages} pages.`);
      const next = new Map<string, string>();
      for (const { uri } of listed) {
        if (!next.has(uri)) next.set(uri, await this.#read(uri, signal));
      }
      signal?.throwIfAborted();
      this.#pages = next;
    }, signal);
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
      this.#track(
        this.#refreshes.run(async () => {
          if (!this.#pages.has(uri)) return;
          const text = await this.#read(uri, signal);
          signal.throwIfAborted();
          this.#pages.set(uri, text);
        }, signal),
      ),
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

  async #read(uri: string, signal?: AbortSignal): Promise<string> {
    const contents = await this.#client.readResource(uri, signal === undefined ? {} : { signal });
    return contents.map(textOf).join('\n');
  }

  #track(work: Promise<void>): void {
    const tracked = work.catch((error: unknown) => {
      if (this.#maxErrors === 0) return;
      const message =
        error instanceof Error
          ? error.message
          : typeof error === 'string'
            ? error
            : 'Refresh failed.';
      if (this.errors.length >= this.#maxErrors) this.errors.shift();
      this.errors.push(clip(message, this.#maxErrorChars));
    });
    this.#pending.add(tracked);
    void tracked.finally(() => this.#pending.delete(tracked));
  }
}

function textOf(content: McpResourceContents): string {
  return content.type === 'text' ? content.text : `(binary, ${content.blob.length} base64 chars)`;
}
