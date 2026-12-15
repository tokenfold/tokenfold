import { raceAbort, requireInteger } from '@tokenfold/util';
import { SkillError } from './errors.ts';

/**
 * Where skill files are read from: a filesystem, an object store, a key-value store or memory.
 * Paths are `/`-separated and relative to the source's root, with no leading slash.
 */
export interface SkillSource {
  /** Every file path that starts with `prefix` (`''` lists everything). Order does not matter. */
  list(prefix: string, signal?: AbortSignal): AsyncIterable<string>;
  /**
   * A file's bytes. With `maxBytes`, at most that many: the file's first `maxBytes` bytes, or the
   * whole file when it is shorter. Rejects with `SkillError` (`not_found`) when there is no such
   * file.
   */
  read(path: string, signal?: AbortSignal, maxBytes?: number): Promise<Uint8Array>;
}

export async function scanPaths(
  source: SkillSource,
  root: string,
  maxPaths: number,
  visit: (path: string, relative: string) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const prefix = root === '' ? '' : `${root}/`;
  signal?.throwIfAborted();
  const iterator = source.list(prefix, signal)[Symbol.asyncIterator]();
  let finished = false;
  try {
    for (let count = 0; ; count++) {
      const next = await waitFor(() => iterator.next(), signal);
      if (
        next === null ||
        typeof next !== 'object' ||
        (next.done !== undefined && typeof next.done !== 'boolean')
      )
        throw new SkillError(
          'invalid_source',
          'A skill source returned an invalid listing result.',
        );
      if (next.done) {
        finished = true;
        return true;
      }
      if (count >= maxPaths) return false;
      const path: unknown = next.value;
      if (typeof path !== 'string')
        throw new SkillError('invalid_source', 'A skill source must list string paths.');
      if (path.startsWith(prefix)) visit(path, path.slice(prefix.length));
    }
  } finally {
    if (!finished) {
      try {
        void iterator.return?.().catch(() => undefined);
      } catch {
        // A source can throw synchronously while closing its iterator.
      }
    }
  }
}

export async function readBytes(
  source: SkillSource,
  path: string,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const value: unknown = await waitFor(
    () => source.read(path, signal, Math.min(limit + 1, Number.MAX_SAFE_INTEGER)),
    signal,
  );
  const bytes = byteView(value);
  if (bytes === undefined)
    throw new SkillError('invalid_source', 'A skill source must return Uint8Array file bytes.');
  return bytes;
}

// Use the typed-array accessors directly so cross-realm views retain their real offset and size.
function byteView(value: unknown): Uint8Array | undefined {
  if (!ArrayBuffer.isView(value)) return undefined;
  const prototype: object = Object.getPrototypeOf(Uint8Array.prototype);
  if (Reflect.get(prototype, Symbol.toStringTag, value) !== 'Uint8Array') return undefined;
  const buffer: ArrayBufferLike = Reflect.get(prototype, 'buffer', value);
  const offset: number = Reflect.get(prototype, 'byteOffset', value);
  const length: number = Reflect.get(prototype, 'byteLength', value);
  try {
    return new Uint8Array(buffer, offset, length);
  } catch {
    return undefined;
  }
}

async function waitFor<T>(start: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const work = start();
  const result = await (signal ? raceAbort(work, signal) : work);
  signal?.throwIfAborted();
  return result;
}

/** Skill files held in memory, for tests and bundled defaults. */
export class MemorySkillSource implements SkillSource {
  readonly #files = new Map<string, Uint8Array>();

  readonly #maxFiles: number;
  readonly #maxBytes: number;
  #bytes = 0;
  #closed = false;

  constructor(
    files: Readonly<Record<string, string | Uint8Array>> = {},
    options: { maxFiles?: number; maxBytes?: number } = {},
  ) {
    this.#maxFiles = requireInteger(options.maxFiles ?? 10_000, 'maxFiles');
    this.#maxBytes = requireInteger(options.maxBytes ?? 64 * 1024 * 1024, 'maxBytes');
    for (const path in files) {
      if (Object.hasOwn(files, path)) this.#write(path, files[path]!);
    }
  }

  #checkOpen(): void {
    if (this.#closed) throw new SkillError('closed', 'The memory skill source is closed.');
  }

  async *list(prefix: string, signal?: AbortSignal): AsyncGenerator<string> {
    signal?.throwIfAborted();
    this.#checkOpen();
    for (const path of [...this.#files.keys()].sort()) {
      if (!path.startsWith(prefix)) continue;
      yield path;
      signal?.throwIfAborted();
      this.#checkOpen();
    }
  }

  async read(path: string, signal?: AbortSignal, maxBytes?: number): Promise<Uint8Array> {
    signal?.throwIfAborted();
    this.#checkOpen();
    const bytes = this.#files.get(path);
    if (bytes === undefined) throw new SkillError('not_found', `No such file: ${path}.`);
    if (maxBytes !== undefined) requireInteger(maxBytes, 'maxBytes');
    return bytes.slice(0, maxBytes);
  }

  /** Replaces or adds a file (to model a source that changes underneath a bundle). */
  write(path: string, content: string | Uint8Array): void {
    this.#write(path, content);
  }

  #write(path: string, content: string | Uint8Array): void {
    this.#checkOpen();
    if (typeof path !== 'string' || path === '' || path.startsWith('/'))
      throw new TypeError('Source paths must be relative and non-empty.');
    const previous = this.#files.get(path);
    if (!previous && this.#files.size >= this.#maxFiles)
      throw new RangeError(`The source holds at most ${this.#maxFiles} files.`);
    const value = typeof content === 'string' ? content : byteView(content);
    if (value === undefined) throw new TypeError('Expected text or Uint8Array.');
    const available = this.#maxBytes - this.#bytes + (previous?.length ?? 0);
    const checkSize = (size: number): void => {
      if (size > available)
        throw new RangeError(`The source holds at most ${this.#maxBytes} bytes.`);
    };
    checkSize((previous ? 0 : path.length) + value.length);
    const encoder = new TextEncoder();
    const pathBytes = previous ? 0 : encoder.encode(path).length;
    checkSize(pathBytes + value.length);
    const bytes = typeof value === 'string' ? encoder.encode(value) : value;
    checkSize(pathBytes + bytes.length);
    this.#files.set(path, typeof value === 'string' ? bytes : new Uint8Array(bytes));
    this.#bytes += pathBytes + bytes.length - (previous?.length ?? 0);
  }

  /** Removes a file. */
  delete(path: string): void {
    this.#checkOpen();
    const previous = this.#files.get(path);
    if (!previous) return;
    this.#bytes -= new TextEncoder().encode(path).length + previous.length;
    this.#files.delete(path);
  }

  close(): void {
    this.#closed = true;
    this.#files.clear();
    this.#bytes = 0;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }
}
