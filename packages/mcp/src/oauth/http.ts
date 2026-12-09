import { raceAbort, readChunks, TokenfoldError } from '@tokenfold/util';

/** An OAuth failure. The message never carries a token, a secret or a response body. */
export class OAuthError extends TokenfoldError {}

const MAX_RESPONSE_BYTES = 64 * 1024;

export async function fetchOAuth(
  get: typeof fetch,
  url: string | URL,
  init: RequestInit,
): Promise<Response> {
  const { signal } = init;
  signal?.throwIfAborted();
  let pending: Promise<Response> | undefined;
  try {
    pending = get(url, init);
    if (!signal) return await pending;
    const response = await raceAbort(pending, signal);
    signal.throwIfAborted();
    return response;
  } catch (error) {
    if (signal?.aborted) {
      void pending?.then((late) => late.body?.cancel()).catch(() => undefined);
      throw signal.reason;
    }
    throw new OAuthError('network', 'The authorization server could not be reached.', {
      cause: error,
    });
  }
}

export async function readJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  if (!response.body) return undefined;
  let bytes = 0;
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of readChunks(response.body, signal)) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) return undefined;
    text += decoder.decode(chunk, { stream: true });
  }
  return parseJson(text + decoder.decode());
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
