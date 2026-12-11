import { readChunks, requireInteger, safeCall, TokenfoldError } from '@tokenfold/util';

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
    this.maxEventBytes = requireInteger(options.maxEventBytes ?? 4 * 1024 * 1024, 'maxEventBytes', {
      min: 1,
      max: Number.POSITIVE_INFINITY,
    });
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
    const checkSize = (length: number): void => {
      if (length > this.maxEventBytes) throw tooLarge(this.maxEventBytes);
    };
    const append = (part: string): void => {
      checkSize(pending.length + part.length);
      pending += part;
    };
    const field = (line: string): SseEvent | undefined => {
      if (line === '') {
        const result =
          data.length === 0
            ? undefined
            : {
                data: data.join('\n'),
                ...(event === undefined ? {} : { event }),
                ...(id === undefined ? {} : { id }),
              };
        data = [];
        size = 0;
        event = undefined;
        return result;
      }
      if (line.startsWith(':')) {
        safeCall(this.#onActivity, [{ keepAlive: true }]);
        return undefined;
      }
      const colon = line.indexOf(':');
      const name = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (name === 'data') {
        size += value.length + (data.length === 0 ? 0 : 1);
        checkSize(size);
        data.push(value);
      } else if (name === 'event') event = value;
      else if (name === 'id' && !value.includes('\0')) id = value;
      return undefined;
    };
    for await (const chunk of readChunks(body, signal)) {
      safeCall(this.#onActivity, [{ keepAlive: false }]);
      signal?.throwIfAborted();
      for (let offset = 0; offset < chunk.length; offset += 16_384) {
        const text = decoder.decode(chunk.subarray(offset, offset + 16_384), { stream: true });
        let start = 0;
        for (let i = 0; i < text.length; i++) {
          const c = text[i];
          const skip = afterCR && c === '\n';
          afterCR = c === '\r';
          if (!afterCR && c !== '\n') continue;
          if (!skip) {
            append(text.slice(start, i));
            const result = field(pending);
            pending = '';
            if (result !== undefined) yield result;
            signal?.throwIfAborted();
          }
          start = i + 1;
        }
        append(text.slice(start));
      }
    }
    append(decoder.decode());
  }
}

function tooLarge(max: number): TokenfoldError {
  return new TokenfoldError(
    'sse_event_too_large',
    `A server-sent event exceeded ${max} characters.`,
  );
}
