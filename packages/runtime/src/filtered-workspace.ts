import { Glob, raceAbort } from '@tokenfold/util';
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
import { WorkspaceError } from './workspace-error.ts';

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
  /**
   * Most entries asked of the wrapped workspace for one listing. A listing whose visible entries
   * cannot be filled to its limit within this many entries fails with `too_large`. Defaults to
   * 100,000.
   */
  readonly maxListScan?: number;
}

const MAX_PATTERNS = 100;
const DEFAULT_LIST_LIMIT = 1000;

/**
 * A workspace with some paths taken out of it. To everything using it, including every tool in
 * `WorkspaceToolkit`, `grep` and `find_files` among them, a hidden path does not exist: reads fail
 * with `not_found`, `stat` returns `null` and listings leave it out. Writes and renames into a
 * hidden path fail with `invalid_path` whether or not something is there, and a directory that
 * holds a hidden path cannot be removed. Wraps any `Workspace`.
 *
 * A listing still returns `min(limit, visible entries)`: when hidden entries take up part of what
 * the wrapped workspace returned, it asks again for twice as many, up to `maxListScan`. Without a
 * `limit`, listings use 1,000.
 *
 * Removing a directory relies on the wrapped workspace honoring the `Workspace.list` contract: the
 * directory is scanned with a limit of `maxRemoveScan + 1`, and it is removed only when the scan
 * came back short of that limit, so the scan saw everything below it, and none of it is hidden.
 */
export class FilteredWorkspace implements Workspace {
  readonly maxRemoveScan: number;
  readonly maxListScan: number;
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
    const limit = integerOptions(options);
    this.maxRemoveScan = limit('maxRemoveScan', 10_000);
    this.maxListScan = limit('maxListScan', 100_000);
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

  async list(path: string, options: ListOptions = {}): Promise<Entry[]> {
    const normal = this.#visible(path);
    const limit = integerOptions(options)('limit', DEFAULT_LIST_LIMIT);
    const scanCap = Math.max(limit, this.maxListScan);
    for (let request = limit; ; request = Math.min(request * 2, scanCap)) {
      const entries = await this.#inner.list(normal, { ...options, limit: request });
      options.signal?.throwIfAborted();
      const visible = entries.filter((entry) => !this.isHidden(entry.path));
      // A listing shorter than its request is complete, by the `Workspace.list` contract.
      if (visible.length >= limit || entries.length < request) return visible.slice(0, limit);
      if (request >= scanCap)
        throw new WorkspaceError(
          'too_large',
          normal,
          `${normal || 'The root'} holds more hidden entries than one listing scans.`,
        );
    }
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
      const limit = Math.min(this.maxRemoveScan + 1, Number.MAX_SAFE_INTEGER);
      const listing = this.#inner.list(normal, {
        ...(signal === undefined ? {} : { signal }),
        recursive: true,
        limit,
      });
      const below = await (signal ? raceAbort(listing, signal) : listing);
      signal?.throwIfAborted();
      // Fails closed: a scan that filled its limit may have missed hidden entries.
      if (
        !Array.isArray(below) ||
        below.length >= limit ||
        below.some((e) => this.isHidden(e.path))
      ) {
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
