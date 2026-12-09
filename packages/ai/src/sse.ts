import { safeCall, TokenfoldError } from '@tokenfold/util';

import { readChunks } from './read-chunks.ts';

/** One server-sent event. */
export interface SseEvent {
  readonly data: string;
  readonly event?: string;
  readonly id?: string;
}

export interface SseDecoderOptions {
  /** Largest event, in UTF-16 code units, before decoding fails. Defaults to 4 MiB. */
  maxEventBytes?: number;
  /** Called for every chunk read, with `keepAlive` true for comment lines (heartbeats). */
  onActivity?: (info: { keepAlive: boolean }) => void;
}

/**
 * Decodes a `text/event-stream` body into events, across arbitrary byte, UTF-8 and line boundaries.
 * Bounded: an event larger than `maxEventBytes` fails instead of growing without limit. When the
 * consumer stops early, the body is cancelled.
 */
export class SseDecoder {
  readonly maxEventBytes: number;
  readonly #onActivity: ((info: { keepAlive: boolean }) => void) | undefined;

  constructor(options: SseDecoderOptions = {}) {
    const max = options.maxEventBytes ?? 4 * 1024 * 1024;
    if (!Number.isInteger(max) || max < 1)
      throw new RangeError('maxEventBytes must be a positive integer.');
    this.maxEventBytes = max;
    this.#onActivity = options.onActivity;
  }

  async *decode(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseEvent> {
    const decoder = new TextDecoder();
    let pending = '';
    let afterCR = false;
    let data: string[] = [];
    let size = 0;
    let event: string | undefined;
    let id: string | undefined;
    const dispatch = (): SseEvent | undefined => {
      if (data.length === 0) {
        event = undefined;
        return undefined;
      }
      const result: SseEvent = {
        data: data.join('\n'),
        ...(event === undefined ? {} : { event }),
        ...(id === undefined ? {} : { id }),
      };
      data = [];
      size = 0;
      event = undefined;
      return result;
    };
    const field = (line: string): SseEvent | undefined => {
      if (line === '') return dispatch();
      if (line.startsWith(':')) {
        safeCall(this.#onActivity, [{ keepAlive: true }]);
        return undefined;
      }
      const colon = line.indexOf(':');
      const name = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (name === 'data') {
        size += value.length + (data.length === 0 ? 0 : 1);
        if (size > this.maxEventBytes) throw tooLarge(this.maxEventBytes);
        data.push(value);
      } else if (name === 'event') event = value;
      else if (name === 'id' && !value.includes('\0')) id = value;
      return undefined;
    };
    for await (const chunk of readChunks(body, signal)) {
      safeCall(this.#onActivity, [{ keepAlive: false }]);
      const offset = pending.length;
      pending += decoder.decode(chunk, { stream: true });
      let start = 0;
      for (let i = offset; i < pending.length; i++) {
        const c = pending[i];
        if (afterCR) {
          afterCR = false;
          if (c === '\n') {
            start = i + 1;
            continue;
          }
        }
        if (c !== '\r' && c !== '\n') continue;
        if (i - start > this.maxEventBytes) throw tooLarge(this.maxEventBytes);
        afterCR = c === '\r';
        const result = field(pending.slice(start, i));
        start = i + 1;
        if (result !== undefined) {
          signal?.throwIfAborted();
          yield result;
        }
      }
      pending = pending.slice(start);
      if (pending.length > this.maxEventBytes) throw tooLarge(this.maxEventBytes);
    }
    if (pending.length + decoder.decode().length > this.maxEventBytes)
      throw tooLarge(this.maxEventBytes);
  }
}

function tooLarge(max: number): TokenfoldError {
  return new TokenfoldError(
    'sse_event_too_large',
    `A server-sent event exceeded ${max} characters.`,
  );
}
