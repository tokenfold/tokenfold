import { Glob, raceAbort } from '@tokenfold/util';
import { WorkspaceError } from './errors.ts';
import { integerOptions } from './options.ts';
import {
  type Entry,
  type ListOptions,
  normalizePath,
  parentPath,
  type ReadOptions,
  requireWorkspace,
  type Stat,
  type Workspace,
  type WriteOptions,
} from './workspace.ts';

export interface FilteredWorkspaceOptions {
  /** The workspace to filter. */
  readonly workspace: Workspace;
  /**
   * Globs for paths to hide: `*` within a segment, `**` across segments, `?` one character. A path
   * is hidden when it or any directory above it matches, so `secrets` hides everything below it.
   * At most 100 patterns.
   */
  readonly hide: readonly string[];
  /** Match without regard to case, for storage that ignores case. Defaults to false. */
  readonly ignoreCase?: boolean;
  /**
   * Most entries examined when checking a directory for hidden paths before removing it. A larger
   * directory is not removed. Defaults to 10,000.
   */
  readonly maxRemoveScan?: number;
}

const MAX_PATTERNS = 100;

/**
 * A workspace with some paths taken out of it. To everything using it, including every tool in
 * `WorkspaceToolkit`, `grep` and `find_files` among them, a hidden path does not exist: reads fail
 * with `not_found`, `stat` returns `null` and listings leave it out. Writes and renames into a
 * hidden path fail with `invalid_path` whether or not something is there, and a directory that
 * holds a hidden path cannot be removed. Wraps any `Workspace`.
 *
 * Listings ask the wrapped workspace for `limit` entries and then drop hidden ones, so a listing can
 * come back shorter than `limit` while more visible entries exist.
 */
export class FilteredWorkspace implements Workspace {
  readonly maxRemoveScan: number;
  readonly #inner: Workspace;
  readonly #hide: readonly Glob[];

  constructor(options: FilteredWorkspaceOptions) {
    this.#inner = requireWorkspace(options.workspace);
    if (!Array.isArray(options.hide) || options.hide.length === 0) {
      throw new TypeError('hide must be a non-empty array of globs.');
    }
    if (options.hide.length > MAX_PATTERNS) {
      throw new RangeError(`hide may hold at most ${MAX_PATTERNS} patterns.`);
    }
    const ignoreCase = options.ignoreCase === true;
    this.#hide = options.hide.map((pattern) => {
      if (typeof pattern !== 'string') throw new TypeError('Each hide pattern must be a string.');
      // Patterns are written the way paths are: relative, without `./` or a trailing slash.
      return new Glob(pattern.replace(/^(\.\/)+/, '').replace(/\/+$/, ''), { ignoreCase });
    });
    this.maxRemoveScan = integerOptions(options)('maxRemoveScan', 10_000);
  }

  /** Whether `path`, or a directory above it, is hidden. Invalid paths throw `invalid_path`. */
  isHidden(path: string): boolean {
    for (let current = normalizePath(path); current !== ''; current = parentPath(current)) {
      if (this.#hide.some((glob) => glob.matches(current))) return true;
    }
    return false;
  }

  async read(path: string, options?: ReadOptions): Promise<string> {
    return this.#inner.read(this.#visible(path), options);
  }

  async readBytes(path: string, options?: ReadOptions): Promise<Uint8Array> {
    return this.#inner.readBytes(this.#visible(path), options);
  }

  async write(
    path: string,
    content: string | Uint8Array,
    options?: WriteOptions,
  ): Promise<{ version: string }> {
    return this.#inner.write(this.#writable(path), content, options);
  }

  async list(path: string, options?: ListOptions): Promise<Entry[]> {
    const entries = await this.#inner.list(this.#visible(path), options);
    return entries.filter((entry) => !this.isHidden(entry.path));
  }

  async stat(path: string, signal?: AbortSignal): Promise<Stat | null> {
    signal?.throwIfAborted();
    const normal = normalizePath(path);
    if (this.isHidden(normal)) return null;
    const stat = this.#inner.stat(normal, signal);
    return signal ? raceAbort(stat, signal) : stat;
  }

  async remove(path: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const normal = this.#visible(path);
    const pending = this.#inner.stat(normal, signal);
    const stat = await (signal ? raceAbort(pending, signal) : pending);
    signal?.throwIfAborted();
    if (stat?.type === 'dir') {
      const listing = this.#inner.list(normal, {
        ...(signal === undefined ? {} : { signal }),
        recursive: true,
        limit: Math.min(this.maxRemoveScan + 1, Number.MAX_SAFE_INTEGER),
      });
      const below = await (signal ? raceAbort(listing, signal) : listing);
      signal?.throwIfAborted();
      if (below.length > this.maxRemoveScan || below.some((e) => this.isHidden(e.path))) {
        throw new WorkspaceError(
          'invalid_path',
          normal,
          `${normal === '' ? 'The root' : normal} cannot be removed in this workspace.`,
        );
      }
    }
    return this.#inner.remove(normal, signal);
  }

  async rename(from: string, to: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    return this.#inner.rename(this.#visible(from), this.#writable(to), signal);
  }

  /** The normalized path, or `not_found` when it is hidden. */
  #visible(path: string): string {
    const normal = normalizePath(path);
    if (this.isHidden(normal))
      throw new WorkspaceError('not_found', normal, `${normal} does not exist.`);
    return normal;
  }

  /** The normalized path, or `invalid_path` when it is hidden, without saying whether it exists. */
  #writable(path: string): string {
    const normal = normalizePath(path);
    if (this.isHidden(normal)) {
      throw new WorkspaceError(
        'invalid_path',
        normal,
        `${normal} is not available in this workspace.`,
      );
    }
    return normal;
  }
}
