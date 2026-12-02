import { TokenfoldError } from '@tokenfold/util';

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
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let data: string[] = [];
    let size = 0;
    let event: string | undefined;
    let id: string | undefined;
    let finished = false;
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
        this.#onActivity?.({ keepAlive: true });
        return undefined;
      }
      const colon = line.indexOf(':');
      const name = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (name === 'data') {
        data.push(value);
        size += value.length;
        if (size > this.maxEventBytes) throw tooLarge(this.maxEventBytes);
      } else if (name === 'event') event = value;
      else if (name === 'id' && !value.includes('\0')) id = value;
      return undefined;
    };
    try {
      while (true) {
        signal?.throwIfAborted();
        const chunk = await readUntilAborted(reader, signal);
        if (!chunk.done) this.#onActivity?.({ keepAlive: false });
        pending += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
        if (pending.length > this.maxEventBytes) throw tooLarge(this.maxEventBytes);
        let start = 0;
        for (let i = 0; i < pending.length; i++) {
          const c = pending[i];
          if (c !== '\r' && c !== '\n') continue;
          // A CR at the end of a chunk may be the first half of CRLF.
          if (c === '\r' && i === pending.length - 1 && !chunk.done) break;
          const result = field(pending.slice(start, i));
          if (c === '\r' && pending[i + 1] === '\n') i++;
          start = i + 1;
          if (result !== undefined) yield result;
        }
        pending = pending.slice(start);
        if (chunk.done) {
          finished = true;
          // An event is dispatched only by a blank line; an unterminated final event is dropped.
          return;
        }
      }
    } finally {
      if (!finished) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

function tooLarge(max: number): TokenfoldError {
  return new TokenfoldError(
    'sse_event_too_large',
    `A server-sent event exceeded ${max} characters.`,
  );
}

/**
 * One read that the signal can interrupt. A stream that stalls without closing would otherwise
 * hold a read open forever; on abort the read rejects with the signal's reason and the stream is
 * cancelled.
 */
function readUntilAborted(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal === undefined) return reader.read();
  const { promise, resolve, reject } =
    Promise.withResolvers<ReadableStreamReadResult<Uint8Array>>();
  const onAbort = (): void => {
    reject(signal.reason);
    reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  reader.read().then(
    (result) => {
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    },
    (error: unknown) => {
      signal.removeEventListener('abort', onAbort);
      reject(error);
    },
  );
  return promise;
}
