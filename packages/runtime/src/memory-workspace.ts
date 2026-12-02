import { requireInteger } from '@tokenfold/util';
import { WorkspaceError } from './errors.ts';
import {
  type Entry,
  isWithin,
  type ListOptions,
  normalizePath,
  parentPath,
  type ReadOptions,
  type Stat,
  type Workspace,
  type WriteOptions,
} from './workspace.ts';

export interface MemoryWorkspaceOptions {
  /** Most files held. */
  readonly maxFiles: number;
  /** Most bytes held across all files. */
  readonly maxBytes: number;
  /** Files to start with, by path. */
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
}

interface File {
  readonly bytes: Uint8Array;
  readonly version: string;
}

const encoder = new TextEncoder();
const DEFAULT_LIST_LIMIT = 1000;

/** A workspace held in memory, bounded by file count and total bytes. Versions are a per-workspace counter. */
export class MemoryWorkspace implements Workspace {
  readonly maxFiles: number;
  readonly maxBytes: number;
  readonly #files = new Map<string, File>();
  #bytes = 0;
  #counter = 0;

  constructor(options: MemoryWorkspaceOptions) {
    this.maxFiles = requireInteger(options.maxFiles, 'maxFiles', { min: 1 });
    this.maxBytes = requireInteger(options.maxBytes, 'maxBytes', { min: 1 });
    for (const [path, content] of Object.entries(options.files ?? {}))
      this.#put(normalizePath(path), toBytes(content));
  }

  /** Total bytes held. */
  get size(): number {
    return this.#bytes;
  }

  async read(path: string, options: ReadOptions = {}): Promise<string> {
    return new TextDecoder().decode(await this.readBytes(path, options));
  }

  async readBytes(path: string, options: ReadOptions = {}): Promise<Uint8Array> {
    options.signal?.throwIfAborted();
    const normal = normalizePath(path);
    const file = this.#files.get(normal);
    if (file === undefined) {
      throw this.#isDir(normal)
        ? new WorkspaceError('not_a_file', normal, `${normal} is a directory.`)
        : new WorkspaceError('not_found', normal, `${normal || 'The path'} does not exist.`);
    }
    if (options.maxBytes !== undefined && file.bytes.length > options.maxBytes) {
      throw new WorkspaceError(
        'too_large',
        normal,
        `${normal} is ${file.bytes.length} bytes, more than ${options.maxBytes}.`,
      );
    }
    return file.bytes.slice();
  }

  async write(
    path: string,
    content: string | Uint8Array,
    options: WriteOptions = {},
  ): Promise<{ version: string }> {
    options.signal?.throwIfAborted();
    const normal = normalizePath(path);
    if (normal === '')
      throw new WorkspaceError('invalid_path', normal, 'Cannot write to the workspace root.');
    if (this.#isDir(normal))
      throw new WorkspaceError('not_a_file', normal, `${normal} is a directory.`);
    for (let dir = parentPath(normal); dir !== ''; dir = parentPath(dir)) {
      if (this.#files.has(dir))
        throw new WorkspaceError('not_a_file', dir, `${dir} is a file, not a directory.`);
    }
    const existing = this.#files.get(normal);
    const expected = options.expectedVersion;
    if (expected === null && existing !== undefined)
      throw new WorkspaceError('conflict', normal, `${normal} already exists.`);
    if (typeof expected === 'string' && existing?.version !== expected) {
      throw new WorkspaceError('conflict', normal, `${normal} changed since version ${expected}.`);
    }
    return { version: this.#put(normal, toBytes(content)) };
  }

  async list(path: string, options: ListOptions = {}): Promise<Entry[]> {
    options.signal?.throwIfAborted();
    const dir = normalizePath(path);
    if (this.#files.has(dir))
      throw new WorkspaceError('not_a_file', dir, `${dir} is a file, not a directory.`);
    if (dir !== '' && !this.#isDir(dir))
      throw new WorkspaceError('not_found', dir, `${dir} does not exist.`);
    const limit = requireInteger(options.limit ?? DEFAULT_LIST_LIMIT, 'limit', { min: 1 });
    const entries = new Map<string, Entry>();
    const prefix = dir === '' ? '' : `${dir}/`;
    for (const [file, { bytes }] of [...this.#files].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length).split('/');
      if (options.recursive) {
        for (let i = 1; i < rest.length; i++) {
          const sub = prefix + rest.slice(0, i).join('/');
          if (!entries.has(sub)) entries.set(sub, { path: sub, type: 'dir' });
        }
        entries.set(file, { path: file, type: 'file', size: bytes.length });
      } else {
        const child = prefix + rest[0]!;
        if (!entries.has(child)) {
          entries.set(
            child,
            rest.length === 1
              ? { path: child, type: 'file', size: bytes.length }
              : { path: child, type: 'dir' },
          );
        }
      }
      if (entries.size >= limit) break;
    }
    return [...entries.values()].slice(0, limit);
  }

  async stat(path: string): Promise<Stat | null> {
    const normal = normalizePath(path);
    const file = this.#files.get(normal);
    if (file !== undefined) return { type: 'file', size: file.bytes.length, version: file.version };
    return normal === '' || this.#isDir(normal) ? { type: 'dir', size: 0, version: '' } : null;
  }

  async remove(path: string): Promise<void> {
    const normal = normalizePath(path);
    const file = this.#files.get(normal);
    if (file !== undefined) {
      this.#delete(normal);
      return;
    }
    if (normal === '' || !this.#isDir(normal))
      throw new WorkspaceError('not_found', normal, `${normal || 'The path'} does not exist.`);
    for (const name of [...this.#files.keys()]) if (isWithin(name, normal)) this.#delete(name);
  }

  async rename(from: string, to: string): Promise<void> {
    const source = normalizePath(from);
    const target = normalizePath(to);
    const file = this.#files.get(source);
    if (file === undefined)
      throw new WorkspaceError('not_found', source, `${source} is not a file.`);
    if (source === target) return;
    if ((await this.stat(target)) !== null)
      throw new WorkspaceError('exists', target, `${target} already exists.`);
    if (target === '')
      throw new WorkspaceError('invalid_path', target, 'Cannot rename to the workspace root.');
    for (let dir = parentPath(target); dir !== ''; dir = parentPath(dir)) {
      if (this.#files.has(dir))
        throw new WorkspaceError('not_a_file', dir, `${dir} is a file, not a directory.`);
    }
    // Delete first, so a full workspace can still move a file.
    this.#delete(source);
    this.#put(target, file.bytes);
  }

  #isDir(path: string): boolean {
    if (path === '') return true;
    const prefix = `${path}/`;
    for (const name of this.#files.keys()) if (name.startsWith(prefix)) return true;
    return false;
  }

  #put(path: string, bytes: Uint8Array): string {
    const existing = this.#files.get(path);
    const nextBytes = this.#bytes - (existing?.bytes.length ?? 0) + bytes.length;
    if (existing === undefined && this.#files.size >= this.maxFiles) {
      throw new WorkspaceError('full', path, `The workspace holds at most ${this.maxFiles} files.`);
    }
    if (nextBytes > this.maxBytes)
      throw new WorkspaceError('full', path, `The workspace holds at most ${this.maxBytes} bytes.`);
    const version = `v${++this.#counter}`;
    this.#files.set(path, { bytes: bytes.slice(), version });
    this.#bytes = nextBytes;
    return version;
  }

  #delete(path: string): void {
    const file = this.#files.get(path);
    if (file === undefined) return;
    this.#bytes -= file.bytes.length;
    this.#files.delete(path);
  }
}

function toBytes(content: string | Uint8Array): Uint8Array {
  if (typeof content === 'string') return encoder.encode(content);
  if (content instanceof Uint8Array) return content;
  throw new TypeError('content must be a string or a Uint8Array.');
}
