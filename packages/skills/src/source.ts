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

export async function readBytes(
  source: SkillSource,
  path: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const work = source.read(path, signal);
  const bytes = await (signal ? raceAbort(work, signal) : work);
  signal?.throwIfAborted();
  return bytes;
}

/** Skill files held in memory, for tests and bundled defaults. */
export class MemorySkillSource implements SkillSource {
  readonly #files = new Map<string, Uint8Array>();

  constructor(files: Readonly<Record<string, string | Uint8Array>> = {}) {
    for (const [path, content] of Object.entries(files)) this.#write(path, content);
  }

  async *list(prefix: string, signal?: AbortSignal): AsyncGenerator<string> {
    for (const path of [...this.#files.keys()].sort()) {
      signal?.throwIfAborted();
      if (path.startsWith(prefix)) yield path;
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
      throw new TypeError(`Invalid source path: ${JSON.stringify(path)}.`);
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
