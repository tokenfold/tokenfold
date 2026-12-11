import { clip } from '@tokenfold/util';
import { integerOptions } from './options.ts';

export type WebSearchResult = {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
};

export interface WebSearchOptions {
  readonly limit: number;
  readonly signal: AbortSignal;
}

export interface WebSearchProvider {
  search(query: string, options: WebSearchOptions): Promise<readonly WebSearchResult[]>;
}

export interface SearchTextLimits {
  readonly maxQueryChars?: number;
  readonly maxTitleChars?: number;
  readonly maxUrlChars?: number;
  readonly maxSnippetChars?: number;
}

export function searchTextLimits(options: SearchTextLimits): Required<SearchTextLimits> {
  const limit = integerOptions(options);
  return {
    maxQueryChars: limit('maxQueryChars', 512),
    maxTitleChars: limit('maxTitleChars', 256),
    maxUrlChars: limit('maxUrlChars', 2048),
    maxSnippetChars: limit('maxSnippetChars', 1024),
  };
}

export function searchQuery(query: string, max: number): string {
  if (typeof query !== 'string' || query.length > max || !query.trim())
    throw new TypeError('Invalid search query.');
  return query.trim();
}

export function searchResult(value: unknown, limits: Required<SearchTextLimits>): WebSearchResult {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('title' in value) ||
    !('url' in value) ||
    !('snippet' in value)
  )
    throw new TypeError('Invalid search result.');
  const { title, url, snippet } = value;
  if (
    typeof title !== 'string' ||
    typeof url !== 'string' ||
    typeof snippet !== 'string' ||
    url.length > limits.maxUrlChars
  )
    throw new TypeError('Invalid search result.');
  const link = URL.parse(url);
  if (
    !link ||
    !['http:', 'https:'].includes(link.protocol) ||
    link.username ||
    link.password ||
    link.href.length > limits.maxUrlChars
  )
    throw new TypeError('Invalid search result URL.');
  return {
    title: clip(title, limits.maxTitleChars),
    url: link.href,
    snippet: clip(snippet, limits.maxSnippetChars),
  };
}
