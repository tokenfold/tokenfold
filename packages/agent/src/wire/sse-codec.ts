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
    return `id: ${frame.pos}\nevent: ${frame.event.type}\ndata: ${JSON.stringify(frame)}\n\n`;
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
      yield parseFrame(value);
    }
  }

  /**
   * A streaming `Response` of `frames`. Use with `ReplayBuffer.subscribe(lastEventId, request.signal)`
   * so a reconnecting `EventSource` resumes where it left off.
   */
  response(frames: AsyncIterable<Frame>, init: ResponseInit = {}): Response {
    const encoder = new TextEncoder();
    const iterator = frames[Symbol.asyncIterator]();
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const next = await iterator.next();
          if (next.done) controller.close();
          else controller.enqueue(encoder.encode(this.encode(next.value)));
        } catch (error) {
          controller.error(error);
        }
      },
      cancel: async () => {
        await iterator.return?.();
      },
    });
    const headers = new Headers(init.headers);
    headers.set('content-type', 'text/event-stream; charset=utf-8');
    headers.set('cache-control', 'no-cache, no-transform');
    return new Response(body, { ...init, headers });
  }
}
