import { FunctionTool, type Tool } from '@tokenfold/agent';
import { s } from '@tokenfold/schema';
import { clip, Glob, requireInteger } from '@tokenfold/util';
import type { Workspace } from './workspace.ts';
import { normalizePath } from './workspace.ts';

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

function editedTextFits(
  text: string,
  oldText: string,
  newText: string,
  matches: number,
  limit: number,
): boolean {
  const units = text.length + matches * (newText.length - oldText.length);
  if (units <= limit) return true;
  if (units > 2 * limit) return false;

  // A surrogate pair can span two pieces of the edited file.
  let points = 0;
  let previousHigh = false;
  const fits = (piece: string): boolean => {
    for (let i = 0; i < piece.length; i++) {
      const unit = piece.charCodeAt(i);
      if (!(previousHigh && unit >= 0xdc00 && unit <= 0xdfff)) points++;
      if (points > limit) return false;
      previousHigh = unit >= 0xd800 && unit <= 0xdbff;
    }
    return true;
  };
  let start = 0;
  for (let i = 0; i < matches; i++) {
    const match = text.indexOf(oldText, start);
    if (!fits(text.slice(start, match)) || !fits(newText)) return false;
    start = match + oldText.length;
  }
  return fits(text.slice(start));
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
    if (typeof workspace?.read !== 'function')
      throw new TypeError('workspace must be a Workspace.');
    this.#ws = workspace;
    this.#readOnly = options.readOnly === true;
    this.#maxReadBytes = requireInteger(options.maxReadBytes ?? 1024 * 1024, 'maxReadBytes', {
      min: 1,
    });
    this.#maxLineChars = requireInteger(options.maxLineChars ?? 2000, 'maxLineChars', { min: 10 });
    this.#maxReadLines = requireInteger(options.maxReadLines ?? 2000, 'maxReadLines', { min: 1 });
    this.#maxMatches = requireInteger(options.maxMatches ?? 200, 'maxMatches', { min: 1 });
    this.#maxFiles = requireInteger(options.maxFilesScanned ?? 10_000, 'maxFilesScanned', {
      min: 1,
    });
    this.#maxWriteChars = requireInteger(options.maxWriteChars ?? 1024 * 1024, 'maxWriteChars', {
      min: 1,
    });
  }

  tools(): Tool[] {
    const reading = [this.#readFile(), this.#listFiles(), this.#findFiles(), this.#grep()];
    return this.#readOnly
      ? reading
      : [reading[0]!, this.#writeFile(), this.#editFile(), ...reading.slice(1)];
  }

  #readFile(): Tool {
    return new FunctionTool({
      name: 'read_file',
      description:
        'Read a text file from the workspace. Lines are numbered. Use offset and limit to read part of a long file.',
      input: s.object({
        path: s.string({ description: 'Path relative to the workspace root.' }),
        offset: s.optional(
          s.integer({ minimum: 1, description: 'First line to read, starting at 1.' }),
        ),
        limit: s.optional(s.integer({ minimum: 1, description: 'Most lines to read.' })),
      }),
      traits: READS,
      run: async ({ path, offset, limit }, ctx) => {
        const text = await this.#ws.read(path, {
          maxBytes: this.#maxReadBytes,
          signal: ctx.signal,
        });
        const lines = text.split('\n');
        const start = (offset ?? 1) - 1;
        if (start >= lines.length && lines.length > 0 && text !== '') {
          return {
            content: [
              {
                type: 'text',
                text: `${path} has ${lines.length} lines; offset ${offset} is past the end.`,
              },
            ],
            isError: true,
          };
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
      description: 'Create or replace a text file in the workspace with the given content.',
      input: s.object({
        path: s.string({ description: 'Path relative to the workspace root.' }),
        content: s.string({ maxLength: this.#maxWriteChars }),
      }),
      run: async ({ path, content }, ctx) => {
        await this.#ws.write(path, content, { signal: ctx.signal });
        return `Wrote ${new TextEncoder().encode(content).length} bytes to ${normalizePath(path)}.`;
      },
    });
  }

  #editFile(): Tool {
    return new FunctionTool({
      name: 'edit_file',
      description:
        'Replace text in a file. old_text must match exactly, including whitespace, and occur once unless replace_all is true. Read the file first.',
      input: s.object({
        path: s.string(),
        old_text: s.string({ minLength: 1 }),
        new_text: s.string(),
        replace_all: s.optional(s.boolean()),
      }),
      run: async ({ path, old_text: oldText, new_text: newText, replace_all: all }, ctx) => {
        const stat = await this.#ws.stat(path);
        if (stat === null || stat.type !== 'file')
          return { content: [{ type: 'text', text: `${path} is not a file.` }], isError: true };
        const bytes = await this.#ws.readBytes(path, {
          maxBytes: this.#maxReadBytes,
          signal: ctx.signal,
        });
        ctx.signal.throwIfAborted();
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        } catch {
          return {
            content: [{ type: 'text', text: `${path} cannot be edited as UTF-8 text.` }],
            isError: true,
          };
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
          return {
            content: [
              {
                type: 'text',
                text: `old_text was not found in ${path}. Read the file and copy the text exactly.`,
              },
            ],
            isError: true,
          };
        if (count > 1 && all !== true) {
          return {
            content: [
              {
                type: 'text',
                text: `old_text occurs ${count} times in ${path}. Include more surrounding text to make it unique, or set replace_all.`,
              },
            ],
            isError: true,
          };
        }
        if (!editedTextFits(text, oldText, newText, count, this.#maxWriteChars))
          return {
            content: [{ type: 'text', text: 'The edited file would be too large.' }],
            isError: true,
          };
        const next = text.replaceAll(oldText, () => newText);
        // Written only if nothing changed the file since it was read.
        await this.#ws.write(path, next, { expectedVersion: stat.version, signal: ctx.signal });
        return `Replaced ${count} occurrence${count === 1 ? '' : 's'} in ${normalizePath(path)}.`;
      },
    });
  }

  #listFiles(): Tool {
    return new FunctionTool({
      name: 'list_files',
      description: 'List the files and directories in a workspace directory.',
      input: s.object({
        path: s.optional(s.string({ description: 'Directory to list; the root when omitted.' })),
        recursive: s.optional(s.boolean()),
        limit: s.optional(s.integer({ minimum: 1, maximum: 5000 })),
      }),
      traits: READS,
      run: async ({ path, recursive, limit }, ctx) => {
        const max = limit ?? 500;
        const entries = await this.#ws.list(path ?? '', {
          limit: max + 1,
          recursive: recursive === true,
          signal: ctx.signal,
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
      description:
        'Find files whose path matches a glob: * matches within a segment, ** across segments, ? one character.',
      input: s.object({
        pattern: s.string({ minLength: 1, maxLength: 500 }),
        limit: s.optional(s.integer({ minimum: 1, maximum: 5000 })),
      }),
      traits: READS,
      run: async ({ pattern, limit }, ctx) => {
        const glob = new Glob(pattern);
        const max = limit ?? 200;
        const found: string[] = [];
        for (const path of await this.#files(ctx.signal)) {
          if (glob.matches(path)) found.push(path);
          if (found.length > max) break;
        }
        if (found.length === 0) return `No files match ${pattern}.`;
        return (
          found.slice(0, max).join('\n') + (found.length > max ? '\n[More matches not shown.]' : '')
        );
      },
    });
  }

  #grep(): Tool {
    return new FunctionTool({
      name: 'grep',
      description: `Search file contents with a regular expression. Returns path:line: text for each match (at most ${this.#maxMatches}). Lines longer than ${this.#maxLineChars} characters are searched only in their first ${this.#maxLineChars}.`,
      input: s.object({
        pattern: s.string({ minLength: 1, maxLength: 500 }),
        glob: s.optional(
          s.string({ description: 'Only search files whose path matches this glob.' }),
        ),
        ignore_case: s.optional(s.boolean()),
        limit: s.optional(s.integer({ minimum: 1 })),
      }),
      traits: READS,
      run: async ({ pattern, glob, ignore_case: ignoreCase, limit }, ctx) => {
        let re: RegExp;
        try {
          re = new RegExp(pattern, ignoreCase === true ? 'iu' : 'u');
        } catch {
          return {
            content: [{ type: 'text', text: `Invalid regular expression: ${pattern}` }],
            isError: true,
          };
        }
        const filter = glob === undefined ? undefined : new Glob(glob);
        const max = Math.min(limit ?? this.#maxMatches, this.#maxMatches);
        const matches: string[] = [];
        let skipped = 0;
        for (const path of await this.#files(ctx.signal)) {
          ctx.signal.throwIfAborted();
          if (filter !== undefined && !filter.matches(path)) continue;
          let text: string;
          try {
            text = await this.#ws.read(path, { maxBytes: this.#maxReadBytes, signal: ctx.signal });
          } catch {
            ctx.signal.throwIfAborted();
            skipped++;
            continue;
          }
          ctx.signal.throwIfAborted();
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
        const notes = [
          ...(matches.length > max
            ? ['[More matches not shown; narrow the pattern or glob.]']
            : []),
          ...(skipped > 0 ? [`[${skipped} file(s) skipped: too large or unreadable.]`] : []),
        ];
        if (matches.length === 0) return [`No matches for ${pattern}.`, ...notes].join('\n');
        return [...matches.slice(0, max), ...notes].join('\n');
      },
    });
  }

  /** Every file path, up to the scan limit. */
  async #files(signal: AbortSignal): Promise<string[]> {
    const entries = await this.#ws.list('', { recursive: true, limit: this.#maxFiles * 2, signal });
    signal.throwIfAborted();
    return entries
      .filter((e) => e.type === 'file')
      .slice(0, this.#maxFiles)
      .map((e) => e.path);
  }
}
