import { requireInteger } from '@tokenfold/util';
import { type Frame, type RunEvent, WIRE_VERSION } from './events.ts';

export interface ReplayBufferOptions {
  /** Most frames kept for clients that reconnect. */
  maxEvents: number;
  /** Most bytes (of JSON) kept. */
  maxBytes: number;
}

interface Stored {
  readonly frame: Frame;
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
  #frames: Stored[] = [];
  #bytes = 0;
  #next = 1;
  #closed = false;
  #waiters: (() => void)[] = [];

  constructor(options: ReplayBufferOptions) {
    this.maxEvents = requireInteger(options.maxEvents, 'maxEvents', { min: 1 });
    this.maxBytes = requireInteger(options.maxBytes, 'maxBytes', { min: 64 });
  }

  /** Adds an event and returns its frame. Throws after `close`. */
  push(event: RunEvent): Frame {
    if (this.#closed) throw new TypeError('The replay buffer is closed.');
    const seq = this.#next++;
    const frame: Frame = { v: WIRE_VERSION, pos: String(seq), event };
    const size = JSON.stringify(frame).length;
    this.#frames.push({ frame, seq, size });
    this.#bytes += size;
    while (
      this.#frames.length > this.maxEvents ||
      (this.#bytes > this.maxBytes && this.#frames.length > 1)
    ) {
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
    const after = pos === undefined ? 0 : Number(pos);
    if (!Number.isSafeInteger(after) || after < 0)
      throw new TypeError('pos must be a position from this buffer.');
    const oldest = this.#frames[0]?.seq ?? this.#next;
    const frames = this.#frames.filter((s) => s.seq > after).map((s) => s.frame);
    if (after + 1 < oldest && this.#next > 1) {
      return [{ v: WIRE_VERSION, pos: String(oldest - 1), event: { type: 'gap' } }, ...frames];
    }
    return frames;
  }

  /** Ends the stream: subscribers finish after the remaining frames. */
  close(): void {
    this.#closed = true;
    this.#wake();
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Frames after `pos`, then live frames as they arrive, until `close` or the signal aborts. */
  async *subscribe(pos?: string, signal?: AbortSignal): AsyncGenerator<Frame> {
    let last = pos;
    while (true) {
      signal?.throwIfAborted();
      const frames = this.since(last);
      for (const frame of frames) {
        yield frame;
        last = frame.pos;
      }
      if (this.#closed) return;
      if (frames.length === 0) await this.#wait(signal);
    }
  }

  #wait(signal?: AbortSignal): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const onAbort = (): void => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    this.#waiters.push(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    });
    return promise;
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
  }
}
