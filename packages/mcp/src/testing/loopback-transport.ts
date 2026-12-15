import { raceAbort, requireFunction, requireInteger, safeCall } from '@tokenfold/util';
import { stringifyBounded } from '../bounded-json.ts';
import { McpProtocolError } from '../errors/mcp-protocol-error.ts';
import {
  type McpTransport,
  type Replies,
  type SendOptions,
  type StreamEvent,
  type StreamOptions,
  toMessage,
} from '../transport.ts';
import type { JsonRpcMessage } from '../types.ts';

export interface LoopbackTransportOptions {
  /** The peer: answers one message with the messages it sends back (none for a notification). */
  readonly handle: (message: JsonRpcMessage, options: SendOptions) => Replies | Promise<Replies>;
  /** The peer's session stream. Without it, `openStream` resolves to `undefined`. */
  readonly stream?: (
    options: StreamOptions,
  ) => AsyncIterable<StreamEvent> | undefined | Promise<AsyncIterable<StreamEvent> | undefined>;
  /** The session id the peer assigns, if any. Cleared by `resetSession` and `close`. */
  readonly sessionId?: string;
  /** Largest message in UTF-8 bytes of JSON, either way. Defaults to 16 MiB. */
  readonly maxMessageBytes?: number;
  /** Most messages read from one reply or stream. Defaults to 10,000. */
  readonly maxMessages?: number;
}

/**
 * An `McpTransport` that hands each message to an in-process peer, for tests. Every message is
 * copied through bounded JSON and checked as JSON-RPC both ways, as it would be on a wire, so the
 * peer and the client never share objects.
 */
export class LoopbackTransport implements McpTransport {
  readonly maxMessageBytes: number;
  readonly maxMessages: number;
  readonly #handle: LoopbackTransportOptions['handle'];
  readonly #stream: LoopbackTransportOptions['stream'];
  readonly #lifetime = new AbortController();
  #sessionId: string | undefined;

  constructor(options: LoopbackTransportOptions) {
    this.#handle = requireFunction(options?.handle, 'handle');
    this.#stream =
      options.stream === undefined ? undefined : requireFunction(options.stream, 'stream');
    if (options.sessionId !== undefined && typeof options.sessionId !== 'string')
      throw new TypeError('sessionId must be a string.');
    this.#sessionId = options.sessionId;
    this.maxMessageBytes = requireInteger(
      options.maxMessageBytes ?? 16 * 1024 * 1024,
      'maxMessageBytes',
      { min: 1024 },
    );
    this.maxMessages = requireInteger(options.maxMessages ?? 10_000, 'maxMessages', { min: 1 });
  }

  get sessionId(): string | undefined {
    return this.#sessionId;
  }

  resetSession(): void {
    this.#sessionId = undefined;
  }

  async send(message: JsonRpcMessage, options: SendOptions): Promise<Replies> {
    const signal = this.#active(options.signal);
    const copy = this.#copy(message);
    const replies = await raceAbort(
      Promise.resolve(this.#handle(copy, { ...options, signal })),
      signal,
    );
    return this.#read(replies, signal, (value) => this.#copy(value));
  }

  async openStream(options: StreamOptions): Promise<AsyncIterable<StreamEvent> | undefined> {
    const signal = this.#active(options.signal);
    if (this.#stream === undefined) return undefined;
    const stream = await raceAbort(Promise.resolve(this.#stream({ ...options, signal })), signal);
    if (stream === undefined) return undefined;
    return this.#read(stream, signal, (event) => {
      if (event.id !== undefined && typeof event.id !== 'string')
        throw new McpProtocolError('invalid stream event id.');
      const message = this.#copy(event.message);
      return event.id === undefined ? { message } : { id: event.id, message };
    });
  }

  /** Ends every exchange in flight. Safe to call more than once. */
  async close(signal?: AbortSignal): Promise<void> {
    this.#sessionId = undefined;
    if (!this.#lifetime.signal.aborted)
      this.#lifetime.abort(new McpProtocolError('the transport is closed.'));
    signal?.throwIfAborted();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #active(caller: AbortSignal): AbortSignal {
    caller.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    return AbortSignal.any([caller, this.#lifetime.signal]);
  }

  #copy(value: unknown): JsonRpcMessage {
    if (typeof value !== 'object' || value === null)
      throw new McpProtocolError('a message is not JSON-RPC 2.0.');
    return toMessage(JSON.parse(stringifyBounded(value, this.maxMessageBytes)));
  }

  async *#read<T, R>(
    source: AsyncIterable<T> | Iterable<T>,
    signal: AbortSignal,
    project: (value: T) => R,
  ): AsyncGenerator<R, void> {
    const iterator =
      Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
    let finished = false;
    let count = 0;
    try {
      while (true) {
        signal.throwIfAborted();
        const next = await raceAbort(Promise.resolve(iterator.next()), signal);
        signal.throwIfAborted();
        if (next.done) {
          finished = true;
          return;
        }
        if (++count > this.maxMessages)
          throw new McpProtocolError(`more than ${this.maxMessages} messages in one reply.`);
        yield project(next.value);
      }
    } finally {
      if (!finished) safeCall(() => iterator.return?.(), []);
    }
  }
}
