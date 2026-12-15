import { raceAbort, readChunks } from '@tokenfold/util';
import { isRedirect } from '../transport.ts';
import { OAuthError } from './oauth-error.ts';

export const DEFAULT_RESPONSE_BYTES: number = 64 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS: number = 30_000;

/** What one OAuth HTTP exchange returned, with its JSON body already read. */
export interface OAuthReply {
  readonly status: number;
  readonly ok: boolean;
  /** The parsed body; `undefined` when absent, not JSON, too large, or skipped. */
  readonly value: unknown;
}

export interface OAuthRequestLimits {
  readonly signal: AbortSignal | undefined;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  /** Read the body of a non-2xx answer too (token errors). Otherwise it is discarded. */
  readonly readFailures: boolean;
}

/**
 * One request to an authorization server, bounded in time from sending until the body is read.
 * Redirects are refused, so a request never reaches another origin. A cancelled request rejects
 * with the caller's reason; a request past its deadline rejects with `OAuthError('timeout')`.
 */
export async function requestOAuth(
  get: typeof fetch,
  url: string | URL,
  init: RequestInit,
  limits: OAuthRequestLimits,
): Promise<OAuthReply> {
  const caller = limits.signal;
  caller?.throwIfAborted();
  const deadline = AbortSignal.timeout(limits.timeoutMs);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  let pending: Promise<Response> | undefined;
  try {
    let response: Response;
    try {
      pending = get(url, { ...init, signal, redirect: 'manual' });
      response = await raceAbort(pending, signal);
    } catch (cause) {
      if (signal.aborted) throw signal.reason;
      throw new OAuthError('network', 'The authorization server could not be reached.', { cause });
    }
    signal.throwIfAborted();
    if (isRedirect(response)) {
      cancel(response);
      throw new OAuthError('redirect', 'The authorization server answered with a redirect.');
    }
    if (!response.ok && !limits.readFailures) {
      cancel(response);
      return { status: response.status, ok: false, value: undefined };
    }
    const value = await readJson(response, limits.maxBytes, signal);
    signal.throwIfAborted();
    return { status: response.status, ok: response.ok, value };
  } catch (error) {
    if (signal.aborted) {
      void pending?.then(cancel).catch(() => undefined);
      if (caller?.aborted) throw caller.reason;
      throw new OAuthError(
        'timeout',
        `The authorization server did not answer within ${limits.timeoutMs} ms.`,
        { cause: error },
      );
    }
    throw error;
  }
}

function cancel(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

async function readJson(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  if (!response.body) return undefined;
  let bytes = 0;
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of readChunks(response.body, signal)) {
    bytes += chunk.length;
    if (bytes > maxBytes) return undefined;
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
