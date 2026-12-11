import { SseDecoder } from '@tokenfold/ai/sse';
import { TokenfoldError } from '@tokenfold/util';
import { type Frame, parseFrame } from './events.ts';

/** Server-sent events for run frames: `id` is the frame's position, `event` its type. */
export class SseCodec {
  readonly #decoder: SseDecoder;

  constructor(options: { maxEventBytes?: number } = {}) {
    this.#decoder = new SseDecoder({ maxEventBytes: options.maxEventBytes ?? 1024 * 1024 });
  }

  encode(frame: Frame): string {
    const data = JSON.stringify(frame);
    const { pos, event } = parseFrame(JSON.parse(data));
    return `id: ${pos}\nevent: ${event.type}\ndata: ${data}\n\n`;
  }

  /** Frames from an SSE body, each validated with `parseFrame`. */
  async *decode(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Frame> {
    for await (const event of this.#decoder.decode(body, signal)) {
      let value: unknown;
      try {
        value = JSON.parse(event.data);
      } catch (cause) {
        throw new TokenfoldError('invalid_frame', 'Invalid frame: not JSON.', { cause });
      }
      const frame = parseFrame(value);
      if (
        (event.id !== undefined && event.id !== frame.pos) ||
        (event.event !== undefined && event.event !== frame.event.type)
      )
        throw new TokenfoldError('invalid_frame', 'SSE metadata does not match the frame.');
      yield frame;
    }
  }

  /**
   * A streaming `Response` of `frames`. Use with `ReplayBuffer.subscribe(lastEventId, request.signal)`
   * so a reconnecting `EventSource` resumes where it left off.
   */
  response(frames: AsyncIterable<Frame>, init: ResponseInit = {}): Response {
    if (init.status === 204 || init.status === 205 || init.status === 304)
      throw new TypeError(`HTTP ${init.status} cannot carry an SSE body.`);
    const encoder = new TextEncoder();
    let iterator: AsyncIterator<Frame> | undefined;
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await iterator?.return?.();
    };
    const body = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          try {
            iterator ??= frames[Symbol.asyncIterator]();
            const next = await iterator.next();
            if (closed) return;
            if (next.done) {
              closed = true;
              controller.close();
            } else controller.enqueue(encoder.encode(this.encode(next.value)));
          } catch (error) {
            controller.error(error);
            await close().catch(() => undefined);
          }
        },
        cancel: close,
      },
      { highWaterMark: 0 },
    );
    const headers = new Headers(init.headers);
    headers.set('content-type', 'text/event-stream; charset=utf-8');
    headers.set('cache-control', 'no-cache, no-transform');
    return new Response(body, { ...init, headers });
  }
}
