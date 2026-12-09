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
    const files = options.files;
    if (files !== undefined) {
      if (
        files === null ||
        typeof files !== 'object' ||
        Object.prototype.toString.call(files) !== '[object Object]'
      ) {
        throw new TypeError('files must be an object mapping paths to file contents.');
      }
      for (const path in files) {
        if (Object.hasOwn(files, path)) this.#write(normalizePath(path), files[path]!);
      }
    }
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
    const maxBytes = options.maxBytes;
    if (maxBytes !== undefined) requireInteger(maxBytes, 'maxBytes');
    const file = this.#files.get(normal);
    if (file === undefined) {
      throw this.#isDir(normal)
        ? new WorkspaceError('not_a_file', normal, `${normal} is a directory.`)
        : new WorkspaceError('not_found', normal, `${normal || 'The path'} does not exist.`);
    }
    if (maxBytes !== undefined && file.bytes.length > maxBytes) {
      throw new WorkspaceError(
        'too_large',
        normal,
        `${normal} is ${file.bytes.length} bytes, more than ${maxBytes}.`,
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
    const expected = options.expectedVersion;
    if (expected !== undefined && expected !== null && typeof expected !== 'string')
      throw new TypeError('expectedVersion must be a string or null.');
    return { version: this.#write(normalizePath(path), content, expected) };
  }

  #write(normal: string, content: string | Uint8Array, expected?: string | null): string {
    if (normal === '')
      throw new WorkspaceError('invalid_path', normal, 'Cannot write to the workspace root.');
    if (this.#isDir(normal))
      throw new WorkspaceError('not_a_file', normal, `${normal} is a directory.`);
    for (let dir = parentPath(normal); dir !== ''; dir = parentPath(dir)) {
      if (this.#files.has(dir))
        throw new WorkspaceError('not_a_file', dir, `${dir} is a file, not a directory.`);
    }
    const existing = this.#files.get(normal);
    if (expected === null && existing !== undefined)
      throw new WorkspaceError('conflict', normal, `${normal} already exists.`);
    if (typeof expected === 'string' && existing?.version !== expected) {
      throw new WorkspaceError('conflict', normal, `${normal} changed since version ${expected}.`);
    }
    if (existing === undefined && this.#files.size >= this.maxFiles) {
      throw new WorkspaceError(
        'full',
        normal,
        `The workspace holds at most ${this.maxFiles} files.`,
      );
    }
    if (typeof content !== 'string' && !(content instanceof Uint8Array)) {
      throw new TypeError('content must be a string or a Uint8Array.');
    }
    const otherBytes = this.#bytes - (existing?.bytes.length ?? 0);
    const available = this.maxBytes - otherBytes;
    if (content.length > available)
      throw new WorkspaceError(
        'full',
        normal,
        `The workspace holds at most ${this.maxBytes} bytes.`,
      );
    const bytes = typeof content === 'string' ? encoder.encode(content) : new Uint8Array(content);
    if (bytes.length > available)
      throw new WorkspaceError(
        'full',
        normal,
        `The workspace holds at most ${this.maxBytes} bytes.`,
      );
    const version = `v${++this.#counter}`;
    this.#files.set(normal, { bytes, version });
    this.#bytes = otherBytes + bytes.length;
    return version;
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
    if (this.#files.has(target) || this.#isDir(target))
      throw new WorkspaceError('exists', target, `${target} already exists.`);
    if (target === '')
      throw new WorkspaceError('invalid_path', target, 'Cannot rename to the workspace root.');
    for (let dir = parentPath(target); dir !== ''; dir = parentPath(dir)) {
      if (this.#files.has(dir))
        throw new WorkspaceError('not_a_file', dir, `${dir} is a file, not a directory.`);
    }
    this.#files.delete(source);
    this.#files.set(target, { bytes: file.bytes, version: `v${++this.#counter}` });
  }

  #isDir(path: string): boolean {
    if (path === '') return true;
    const prefix = `${path}/`;
    for (const name of this.#files.keys()) if (name.startsWith(prefix)) return true;
    return false;
  }

  #delete(path: string): void {
    const file = this.#files.get(path);
    if (file === undefined) return;
    this.#bytes -= file.bytes.length;
    this.#files.delete(path);
  }
}
