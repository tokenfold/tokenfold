import { requireMethods } from './options.ts';
import { WorkspaceError } from './workspace-error.ts';

export interface ReadOptions {
  /** Largest file read; a larger one fails with `too_large`. */
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface WriteOptions {
  /**
   * Optimistic concurrency: `null` requires that the file does not exist yet; a version requires
   * that the file is still at that version. A mismatch fails with `conflict`.
   */
  readonly expectedVersion?: string | null;
  readonly signal?: AbortSignal;
}

export interface ListOptions {
  /**
   * Most entries returned. A listing returns exactly `min(limit, total)` entries: it may not come
   * back short while more entries exist, so a caller can tell a complete listing from a cut one.
   * Without a limit, the implementation chooses one.
   */
  readonly limit?: number;
  /** Include everything below `path`, not only its direct children. */
  readonly recursive?: boolean;
  readonly signal?: AbortSignal;
}

export interface Entry {
  readonly path: string;
  readonly type: 'file' | 'dir';
  readonly size?: number;
}

export interface Stat {
  readonly type: 'file' | 'dir';
  readonly size: number;
  /** Changes whenever the file's content changes. Empty for directories. */
  readonly version: string;
}

/**
 * Files an agent can work on. Paths are relative, `/`-separated and normalized with
 * `normalizePath`; `''` is the root. Directories exist implicitly while they hold files.
 * An app implements this over its storage (object storage, a database, a real directory);
 * `MemoryWorkspace` is the in-memory version. Implementations should pass `workspaceConformance`.
 */
export interface Workspace {
  read(path: string, options?: ReadOptions): Promise<string>;
  readBytes(path: string, options?: ReadOptions): Promise<Uint8Array>;
  write(
    path: string,
    content: string | Uint8Array,
    options?: WriteOptions,
  ): Promise<{ version: string }>;
  list(path: string, options?: ListOptions): Promise<Entry[]>;
  stat(path: string, signal?: AbortSignal): Promise<Stat | null>;
  /** Removes a file, or a directory and everything below it. Missing paths fail with `not_found`. */
  remove(path: string, signal?: AbortSignal): Promise<void>;
  /** Moves a file. The target must not exist. */
  rename(from: string, to: string, signal?: AbortSignal): Promise<void>;
}

export function requireWorkspace(workspace: Workspace): Workspace {
  return requireMethods(
    workspace,
    'read',
    'readBytes',
    'write',
    'list',
    'stat',
    'remove',
    'rename',
  );
}

const MAX_PATH = 1024;

/**
 * The normal form of a relative path: no leading `./` or `/`-repeats, no `.` segments, no trailing
 * slash. Refuses absolute paths, `..` segments, backslashes, NUL and other control characters,
 * so a path can never leave the workspace.
 */
export function normalizePath(path: string): string {
  if (typeof path !== 'string')
    throw new WorkspaceError('invalid_path', String(path), 'A path must be a string.');
  if (path.length > MAX_PATH)
    throw new WorkspaceError(
      'invalid_path',
      path.slice(0, 64),
      `A path may be at most ${MAX_PATH} characters.`,
    );
  for (const char of path) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f)
      throw new WorkspaceError('invalid_path', path, 'A path may not contain control characters.');
  }
  if (path.startsWith('/'))
    throw new WorkspaceError('invalid_path', path, 'A path must be relative to the workspace.');
  if (path.includes('\\'))
    throw new WorkspaceError('invalid_path', path, 'Use / to separate path segments.');
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..')
      throw new WorkspaceError('invalid_path', path, 'A path may not contain "..".');
    segments.push(segment);
  }
  return segments.join('/');
}

/** The parent directory of a normalized path (`''` for a top-level entry). */
export function parentPath(path: string): string {
  const index = path.lastIndexOf('/');
  return index < 0 ? '' : path.slice(0, index);
}

/** Whether `path` is `dir` or below it. */
export function isWithin(path: string, dir: string): boolean {
  return dir === '' || path === dir || path.startsWith(`${dir}/`);
}
