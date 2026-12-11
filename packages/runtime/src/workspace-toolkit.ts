import { FunctionTool, type Tool, type ToolResult } from '@tokenfold/agent';
import { s } from '@tokenfold/schema';
import { clip, Glob, raceAbort } from '@tokenfold/util';
import { integerOptions } from './options.ts';
import type { Workspace } from './workspace.ts';
import { normalizePath, requireWorkspace } from './workspace.ts';

const SCAN_LIMIT_NOTE = '[Workspace scan limit reached; results may be incomplete.]';

export interface WorkspaceToolkitOptions {
  /** Only the reading tools (`read_file`, `list_files`, `find_files`, `grep`). */
  readonly readOnly?: boolean;
  /** Largest file `read_file`, `edit_file` and `grep` open. Defaults to 1 MiB. */
  readonly maxReadBytes?: number;
  /** Most characters of one line shown or searched; longer lines are cut. Defaults to 2,000. */
  readonly maxLineChars?: number;
  /** Most lines `read_file` returns at once. Defaults to 2,000. */
  readonly maxReadLines?: number;
  /** Most matches `grep` returns. Defaults to 200. */
  readonly maxMatches?: number;
  /** Most files `find_files` and `grep` look through. Defaults to 10,000. */
  readonly maxFilesScanned?: number;
  /** Most Unicode code points a written file may have. Defaults to 1,048,576. */
  readonly maxWriteChars?: number;
}

const READS = { readOnly: true, replaySafe: true } as const;

function toolError(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function scanResults(
  matches: string[],
  max: number,
  empty: string,
  more: string,
  truncated: boolean,
): string[] {
  const lines = matches.slice(0, max);
  if (!lines.length) lines.push(empty);
  if (matches.length > max) lines.push(more);
  if (truncated) lines.push(SCAN_LIMIT_NOTE);
  return lines;
}

/**
 * File tools over a `Workspace`: `read_file`, `write_file`, `edit_file`, `list_files`,
 * `find_files` and `grep`. Every tool is bounded. `edit_file` replaces exactly one occurrence
 * unless told otherwise, and writes only if the file has not changed since it was read.
 */
export class WorkspaceToolkit {
  readonly #ws: Workspace;
  readonly #readOnly: boolean;
  readonly #maxReadBytes: number;
  readonly #maxLineChars: number;
  readonly #maxReadLines: number;
  readonly #maxMatches: number;
  readonly #maxFiles: number;
  readonly #maxWriteChars: number;

  constructor(workspace: Workspace, options: WorkspaceToolkitOptions = {}) {
    this.#ws = requireWorkspace(workspace);
    this.#readOnly = options.readOnly === true;
    const limit = integerOptions(options);
    this.#maxReadBytes = limit('maxReadBytes', 1024 * 1024);
    this.#maxLineChars = limit('maxLineChars', 2000, 10);
    this.#maxReadLines = limit('maxReadLines', 2000);
    this.#maxMatches = limit('maxMatches', 200);
    this.#maxFiles = limit('maxFilesScanned', 10_000);
    this.#maxWriteChars = limit('maxWriteChars', 1024 * 1024);
  }

  tools(): Tool[] {
    return [
      this.#readFile(),
      ...(this.#readOnly ? [] : [this.#writeFile(), this.#editFile()]),
      this.#listFiles(),
      this.#findFiles(),
      this.#grep(),
    ];
  }

  #readFile(): Tool {
    return new FunctionTool({
      name: 'read_file',
      description: 'Read numbered lines from a workspace file.',
      input: s.object({
        path: s.string({ description: 'Path relative to the workspace root.' }),
        offset: s.optional(s.integer({ minimum: 1, description: 'First line (1-based).' })),
        limit: s.optional(s.integer({ minimum: 1, description: 'Most lines to read.' })),
      }),
      traits: READS,
      run: async ({ path, offset, limit }, { signal }) => {
        const text = await this.#ws.read(path, {
          maxBytes: this.#maxReadBytes,
          signal,
        });
        const lines = text.split('\n');
        const start = (offset ?? 1) - 1;
        if (start >= lines.length && text !== '') {
          return toolError(`${path} has ${lines.length} lines; offset ${offset} is past the end.`);
        }
        const count = Math.min(limit ?? this.#maxReadLines, this.#maxReadLines);
        const shown = lines.slice(start, start + count);
        const width = String(start + shown.length).length;
        const body = shown
          .map(
            (line, i) =>
              `${String(start + i + 1).padStart(width)}\t${clip(line, this.#maxLineChars)}`,
          )
          .join('\n');
        const more =
          start + shown.length < lines.length
            ? `\n[${lines.length - start - shown.length} more lines; read with offset ${start + shown.length + 1}.]`
            : '';
        return body + more;
      },
    });
  }

  #writeFile(): Tool {
    return new FunctionTool({
      name: 'write_file',
      description: 'Create or replace a workspace text file.',
      input: s.object({
        path: s.string({ description: 'Path relative to the workspace root.' }),
        content: s.string({ maxLength: this.#maxWriteChars }),
      }),
      run: async ({ path, content }, { signal }) => {
        await this.#ws.write(path, content, { signal });
        return `Wrote ${new TextEncoder().encode(content).length} bytes to ${normalizePath(path)}.`;
      },
    });
  }

  #editFile(): Tool {
    return new FunctionTool({
      name: 'edit_file',
      description:
        'Read the file first. Match old_text exactly, including whitespace. Multiple matches require replace_all.',
      input: s.object({
        path: s.string(),
        old_text: s.string({ minLength: 1 }),
        new_text: s.string(),
        replace_all: s.optional(s.boolean()),
      }),
      run: async ({ path, old_text: oldText, new_text: newText, replace_all: all }, { signal }) => {
        signal.throwIfAborted();
        const stat = await raceAbort(this.#ws.stat(path, signal), signal);
        signal.throwIfAborted();
        if (stat?.type !== 'file') return toolError(`${path} is not a file.`);
        const bytes = await this.#ws.readBytes(path, {
          maxBytes: this.#maxReadBytes,
          signal,
        });
        signal.throwIfAborted();
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          return toolError(`${path} cannot be edited as UTF-8 text.`);
        }
        if (oldText.length === 0) throw new TypeError('old_text must be nonempty.');
        let count = 0;
        for (
          let index = text.indexOf(oldText);
          index !== -1;
          index = text.indexOf(oldText, index + oldText.length)
        ) {
          count++;
        }
        if (count === 0)
          return toolError(
            `old_text was not found in ${path}. Read the file and copy the text exactly.`,
          );
        if (count > 1 && all !== true) {
          return toolError(
            `old_text occurs ${count} times in ${path}. Include more surrounding text to make it unique, or set replace_all.`,
          );
        }
        const units = text.length + count * (newText.length - oldText.length);
        const tooLarge = () => toolError('The edited file would be too large.');
        if (units > 2 * this.#maxWriteChars) return tooLarge();
        const next = text.replaceAll(oldText, () => newText);
        if (units > this.#maxWriteChars) {
          let points = 0;
          for (const _ of next) {
            if (++points > this.#maxWriteChars) return tooLarge();
          }
        }
        // Written only if nothing changed the file since it was read.
        await this.#ws.write(path, next, { expectedVersion: stat.version, signal });
        return `Replaced ${count} occurrence${count === 1 ? '' : 's'} in ${normalizePath(path)}.`;
      },
    });
  }

  #listFiles(): Tool {
    return new FunctionTool({
      name: 'list_files',
      description: 'List files and directories.',
      input: s.object({
        path: s.optional(s.string({ description: 'Directory to list; the root when omitted.' })),
        recursive: s.optional(s.boolean()),
        limit: s.optional(s.integer({ minimum: 1, maximum: 5000 })),
      }),
      traits: READS,
      run: async ({ path, recursive, limit }, { signal }) => {
        const max = limit ?? 500;
        const entries = await this.#ws.list(path ?? '', {
          limit: max + 1,
          recursive: recursive === true,
          signal,
        });
        if (entries.length === 0) return '(empty)';
        const lines = entries
          .slice(0, max)
          .map((e) =>
            e.type === 'dir'
              ? `${e.path}/`
              : `${e.path}${e.size === undefined ? '' : ` (${e.size} bytes)`}`,
          );
        return (
          lines.join('\n') +
          (entries.length > max
            ? `\n[More entries not shown; raise limit or list a subdirectory.]`
            : '')
        );
      },
    });
  }

  #findFiles(): Tool {
    return new FunctionTool({
      name: 'find_files',
      description: 'Find paths by glob (* within a segment, ** across segments, ? one character).',
      input: s.object({
        pattern: s.string({ minLength: 1, maxLength: 500 }),
        limit: s.optional(s.integer({ minimum: 1, maximum: 5000 })),
      }),
      traits: READS,
      run: async ({ pattern, limit }, { signal }) => {
        const glob = new Glob(pattern);
        const max = limit ?? 200;
        const found: string[] = [];
        const { paths, truncated } = await this.#files(signal);
        for (const path of paths) {
          if (glob.matches(path)) found.push(path);
          if (found.length > max) break;
        }
        const lines = scanResults(
          found,
          max,
          `No files match ${pattern}.`,
          '[More matches not shown.]',
          truncated,
        );
        return lines.join('\n');
      },
    });
  }

  #grep(): Tool {
    return new FunctionTool({
      name: 'grep',
      description: `Search the first ${this.#maxLineChars} characters of each line by regular expression. Returns up to ${this.#maxMatches} matches as path:line: text.`,
      input: s.object({
        pattern: s.string({ minLength: 1, maxLength: 500 }),
        glob: s.optional(s.string({ description: 'Search only paths matching this glob.' })),
        ignore_case: s.optional(s.boolean()),
        limit: s.optional(s.integer({ minimum: 1 })),
      }),
      traits: READS,
      run: async ({ pattern, glob, ignore_case: ignoreCase, limit }, { signal }) => {
        let re: RegExp;
        try {
          re = new RegExp(pattern, ignoreCase === true ? 'iu' : 'u');
        } catch {
          return toolError(`Invalid regular expression: ${pattern}`);
        }
        const filter = glob === undefined ? undefined : new Glob(glob);
        const max = Math.min(limit ?? this.#maxMatches, this.#maxMatches);
        const matches: string[] = [];
        let skipped = 0;
        const { paths, truncated } = await this.#files(signal);
        for (const path of paths) {
          signal.throwIfAborted();
          if (filter !== undefined && !filter.matches(path)) continue;
          let text: string;
          try {
            text = await this.#ws.read(path, { maxBytes: this.#maxReadBytes, signal });
          } catch {
            signal.throwIfAborted();
            skipped++;
            continue;
          }
          signal.throwIfAborted();
          if (text.includes('\u0000')) continue;
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            // Bounded lines keep a pathological pattern from scanning unbounded text.
            const line = lines[i]!.slice(0, this.#maxLineChars);
            if (re.test(line)) matches.push(`${path}:${i + 1}: ${line}`);
            if (matches.length > max) break;
          }
          if (matches.length > max) break;
        }
        const lines = scanResults(
          matches,
          max,
          `No matches for ${pattern}.`,
          '[More matches not shown; narrow the pattern or glob.]',
          truncated,
        );
        if (skipped) lines.push(`[${skipped} file(s) skipped: too large or unreadable.]`);
        return lines.join('\n');
      },
    });
  }

  /** Every file path, up to the scan limit. */
  async #files(signal: AbortSignal): Promise<{ paths: string[]; truncated: boolean }> {
    signal.throwIfAborted();
    const maxEntries = Math.min(this.#maxFiles * 2, Number.MAX_SAFE_INTEGER);
    const entries = await raceAbort(
      this.#ws.list('', {
        recursive: true,
        limit: Math.min(maxEntries + 1, Number.MAX_SAFE_INTEGER),
        signal,
      }),
      signal,
    );
    signal.throwIfAborted();
    const paths: string[] = [];
    for (let i = 0; i < Math.min(entries.length, maxEntries); i++) {
      const entry = entries[i]!;
      if (entry.type !== 'file') continue;
      if (paths.length === this.#maxFiles) return { paths, truncated: true };
      paths.push(entry.path);
    }
    return { paths, truncated: entries.length > maxEntries };
  }
}
