import { requireInteger } from '@tokenfold/util';
import { integerOptions } from './options.ts';
import {
  type SearchTextLimits,
  searchQuery,
  searchResult,
  searchTextLimits,
  type WebSearchOptions,
  type WebSearchProvider,
  type WebSearchResult,
} from './web-search.ts';

export interface MemoryWebSearchProviderOptions extends SearchTextLimits {
  readonly maxEntries?: number;
}

export class MemoryWebSearchProvider implements WebSearchProvider {
  readonly #entries: readonly WebSearchResult[];
  readonly #maxQueryChars: number;

  constructor(
    entries: readonly WebSearchResult[] = [],
    options: MemoryWebSearchProviderOptions = {},
  ) {
    const maxEntries = integerOptions(options)('maxEntries', 1000);
    if (!Array.isArray(entries)) throw new TypeError('Search entries must be an array.');
    if (entries.length > maxEntries) throw new RangeError('Too many search entries.');
    const limits = searchTextLimits(options);
    this.#maxQueryChars = limits.maxQueryChars;
    const copied: WebSearchResult[] = [];
    const count = entries.length;
    for (let i = 0; i < count; i++) copied.push(searchResult(entries[i], limits));
    this.#entries = copied;
  }

  async search(query: string, options: WebSearchOptions): Promise<readonly WebSearchResult[]> {
    options.signal.throwIfAborted();
    const needle = searchQuery(query, this.#maxQueryChars).toLowerCase();
    const limit = requireInteger(options.limit, 'limit', { min: 1 });
    const matches: WebSearchResult[] = [];
    for (const entry of this.#entries) {
      if (
        [entry.title, entry.url, entry.snippet].some((field) =>
          field.toLowerCase().includes(needle),
        )
      ) {
        matches.push({ ...entry });
        if (matches.length >= limit) break;
      }
    }
    return matches;
  }
}
