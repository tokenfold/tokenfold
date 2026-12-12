import { requireInteger, TokenfoldError } from '@tokenfold/util';
import { type Frame, type RunEvent, WIRE_VERSION } from './events.ts';

export interface ReplayBufferOptions {
  /** Most frames kept for clients that reconnect. */
  maxEvents: number;
  /** Most bytes (of JSON) kept. */
  maxBytes: number;
  /** Most subscribers waiting for a new frame. */
  maxWaiters?: number;
}

interface Stored {
  readonly json: string;
  readonly seq: number;
  readonly size: number;
}

/**
 * The frames of one run, kept so a client that disconnects can resume from its last position.
 * Bounded: the oldest frames are dropped past the limits, and a client resuming from before them
 * gets a `gap` frame first, so it knows to reload rather than silently missing events.
 */
export class ReplayBuffer {
  readonly maxEvents: number;
  readonly maxBytes: number;
  readonly #maxWaiters: number;
  #frames: Stored[] = [];
  #bytes = 0;
  #next = 1;
  #closed = false;
  readonly #encoder = new TextEncoder();
  readonly #waiters = new Set<() => void>();

  constructor(options: Partial<ReplayBufferOptions> = {}) {
    this.maxEvents = requireInteger(options.maxEvents ?? 5_000, 'maxEvents', { min: 1 });
    this.#maxWaiters = requireInteger(options.maxWaiters ?? 1024, 'maxWaiters');
    this.maxBytes = requireInteger(options.maxBytes ?? 2_000_000, 'maxBytes', { min: 64 });
  }

  /** Adds an event and returns its frame. Throws after `close`. */
  push(event: RunEvent): Frame {
    if (this.#closed) throw new TypeError('The replay buffer is closed.');
    const seq = this.#next;
    if (!Number.isSafeInteger(seq)) throw new RangeError('Replay positions are exhausted.');
    const frame: Frame = { v: WIRE_VERSION, pos: String(seq), event };
    const json = JSON.stringify(frame);
    if (this.#closed || this.#next !== seq)
      throw new TypeError('The replay buffer changed while serializing the event.');
    const size = this.#encoder.encode(json).byteLength;
    this.#next++;
    this.#frames.push({ json, seq, size });
    this.#bytes += size;
    while (this.#frames.length > this.maxEvents || this.#bytes > this.maxBytes) {
      this.#bytes -= this.#frames.shift()!.size;
    }
    this.#wake();
    return frame;
  }

  /**
   * Frames after `pos` (all frames when absent). Starts with a `gap` frame when frames the client
   * has not seen were already dropped.
   */
  since(pos?: string): Frame[] {
    const frames: Frame[] = [];
    let after = this.#position(pos);
    while (after < this.#next - 1) {
      const frame = this.#nextFrame(after);
      frames.push(frame);
      after = Number(frame.pos);
    }
    return frames;
  }

  #position(pos: string | undefined): number {
    if (pos === undefined) return 0;
    const after = Number(pos);
    if (!Number.isSafeInteger(after) || after < 0 || after >= this.#next || String(after) !== pos)
      throw new TypeError('pos must be a position from this buffer.');
    return after;
  }

  #nextFrame(after: number): Frame {
    const oldest = this.#frames[0]?.seq ?? this.#next;
    if (after + 1 < oldest)
      return { v: WIRE_VERSION, pos: String(oldest - 1), event: { type: 'gap' } };
    return JSON.parse(this.#frames[after + 1 - oldest]!.json) as Frame;
  }

  /** Ends the stream: subscribers finish after the remaining frames. */
  close(): void {
    this.#closed = true;
    this.#wake();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Frames after `pos`, then live frames as they arrive, until `close` or the signal aborts. */
  subscribe(pos?: string, signal?: AbortSignal): AsyncGenerator<Frame> {
    const stop = new AbortController();
    const wake = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const frames = this.#stream(pos, wake, signal);
    return {
      next: (...args) => frames.next(...args),
      return: (value) => {
        stop.abort();
        return frames.return(value);
      },
      throw: (error) => {
        stop.abort();
        return frames.throw(error);
      },
      [Symbol.asyncIterator]() {
        return this;
      },
      async [Symbol.asyncDispose]() {
        await this.return(undefined);
      },
    };
  }

  async *#stream(
    pos: string | undefined,
    wake: AbortSignal,
    signal?: AbortSignal,
  ): AsyncGenerator<Frame> {
    signal?.throwIfAborted();
    let after = this.#position(pos);
    while (true) {
      signal?.throwIfAborted();
      if (wake.aborted) return;
      if (after < this.#next - 1) {
        const frame = this.#nextFrame(after);
        after = Number(frame.pos);
        yield frame;
      } else {
        if (this.#closed) return;
        await this.#wait(wake);
      }
    }
  }

  #wait(signal: AbortSignal): Promise<void> {
    if (this.#waiters.size >= this.#maxWaiters)
      throw new TokenfoldError('queue_full', 'Too many subscribers are waiting for a frame.');
    const { promise, resolve } = Promise.withResolvers<void>();
    const wake = (): void => {
      this.#waiters.delete(wake);
      signal.removeEventListener('abort', wake);
      resolve();
    };
    signal.addEventListener('abort', wake, { once: true });
    this.#waiters.add(wake);
    return promise;
  }

  #wake(): void {
    for (const wake of this.#waiters) wake();
  }
}
