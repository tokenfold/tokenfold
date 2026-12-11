import { raceAbort } from '@tokenfold/util';
import { SkillError } from './errors.ts';

/**
 * Where skill files are read from: a filesystem, an object store, a key-value store or memory.
 * Paths are `/`-separated and relative to the source's root, with no leading slash.
 */
export interface SkillSource {
  /** Every file path that starts with `prefix` (`''` lists everything). Order does not matter. */
  list(prefix: string, signal?: AbortSignal): AsyncIterable<string>;
  /** A file's bytes. Rejects with `SkillError` (`not_found`) when there is no such file. */
  read(path: string, signal?: AbortSignal): Promise<Uint8Array>;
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
      if (next.done) {
        finished = true;
        return true;
      }
      if (count >= maxPaths) return false;
      if (next.value.startsWith(prefix)) visit(next.value, next.value.slice(prefix.length));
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

export function readBytes(
  source: SkillSource,
  path: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return waitFor(() => source.read(path, signal), signal);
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

  constructor(files: Readonly<Record<string, string | Uint8Array>> = {}) {
    for (const [path, content] of Object.entries(files)) this.#write(path, content);
  }

  async *list(prefix: string, signal?: AbortSignal): AsyncGenerator<string> {
    signal?.throwIfAborted();
    for (const path of [...this.#files.keys()].sort()) {
      if (!path.startsWith(prefix)) continue;
      yield path;
      signal?.throwIfAborted();
    }
  }

  async read(path: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const bytes = this.#files.get(path);
    if (bytes === undefined) throw new SkillError('not_found', `No such file: ${path}.`);
    return new Uint8Array(bytes);
  }

  /** Replaces or adds a file (to model a source that changes underneath a bundle). */
  write(path: string, content: string | Uint8Array): void {
    this.#write(path, content);
  }

  #write(path: string, content: string | Uint8Array): void {
    if (path === '' || path.startsWith('/'))
      throw new TypeError('Source paths must be relative and non-empty.');
    if (
      typeof content !== 'string' &&
      !(
        ArrayBuffer.isView(content) &&
        Object.prototype.toString.call(content) === '[object Uint8Array]'
      )
    )
      throw new TypeError('Expected text or Uint8Array.');
    this.#files.set(
      path,
      typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content),
    );
  }

  /** Removes a file. */
  delete(path: string): void {
    this.#files.delete(path);
  }
}
