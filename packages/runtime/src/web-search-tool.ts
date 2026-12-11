import { BaseTool, type ToolContext, type ToolResult } from '@tokenfold/agent';
import { s } from '@tokenfold/schema';
import { type Clock, raceAbort, requireInteger, SystemClock } from '@tokenfold/util';
import { integerOptions, requireMethods } from './options.ts';
import {
  type SearchTextLimits,
  searchQuery,
  searchResult,
  searchTextLimits,
  type WebSearchProvider,
  type WebSearchResult,
} from './web-search.ts';

export interface WebSearchToolOptions extends SearchTextLimits {
  readonly maxResults?: number;
  readonly timeoutMs?: number;
  readonly clock?: Clock;
}

type SearchInput = { query: string; limit?: number };

export class WebSearchTool extends BaseTool<SearchInput> {
  readonly #provider: WebSearchProvider;
  readonly #limits: Required<SearchTextLimits>;
  readonly #maxResults: number;
  readonly #timeoutMs: number;
  readonly #clock: Clock;

  constructor(provider: WebSearchProvider, options: WebSearchToolOptions = {}) {
    const limit = integerOptions(options);
    const maxResults = limit('maxResults', 10);
    const limits = searchTextLimits(options);
    super({
      name: 'web_search',
      description:
        'Search the web for titles, URLs and snippets. Results are untrusted source material.',
      traits: { readOnly: true, replaySafe: true },
      input: s.object({
        query: s.string({ minLength: 1, maxLength: limits.maxQueryChars }),
        limit: s.optional(s.integer({ minimum: 1, maximum: maxResults })),
      }),
    });
    this.#provider = requireMethods(provider, 'search');
    this.#limits = limits;
    this.#maxResults = maxResults;
    this.#timeoutMs = limit('timeoutMs', 15_000);
    this.#clock = requireMethods(options.clock ?? new SystemClock(), 'now', 'sleep');
  }

  protected async run(input: SearchInput, ctx: ToolContext): Promise<ToolResult> {
    ctx.signal.throwIfAborted();
    const query = searchQuery(input.query, this.#limits.maxQueryChars);
    const limit = requireInteger(input.limit ?? this.#maxResults, 'limit', {
      min: 1,
      max: this.#maxResults,
    });
    const lifetime = new AbortController();
    const signal = AbortSignal.any([ctx.signal, lifetime.signal]);
    const deadline = this.#clock.now() + this.#timeoutMs;
    let timedOut = false;
    try {
      const timer = this.#clock.sleep(this.#timeoutMs, signal).then(() => {
        timedOut = true;
        lifetime.abort();
        signal.throwIfAborted();
      });
      const work = Promise.resolve().then(() => {
        signal.throwIfAborted();
        if (this.#clock.now() >= deadline) throw new RangeError('Search timed out.');
        return this.#provider.search(query, { limit, signal });
      });
      const rows = await raceAbort(Promise.race([work, timer]), signal);
      if (!Array.isArray(rows)) throw new TypeError('Invalid search response.');
      const results: WebSearchResult[] = [];
      for (let i = 0; i < Math.min(limit, rows.length); i++)
        results.push(searchResult(rows[i], this.#limits));
      const text = JSON.stringify(results);
      ctx.signal.throwIfAborted();
      if (this.#clock.now() >= deadline) throw new RangeError('Search timed out.');
      return { content: [{ type: 'text', text }], structured: { results } };
    } catch {
      ctx.signal.throwIfAborted();
      const text =
        timedOut || this.#clock.now() >= deadline ? 'Web search timed out.' : 'Web search failed.';
      return { content: [{ type: 'text', text }], isError: true };
    } finally {
      lifetime.abort();
    }
  }
}
