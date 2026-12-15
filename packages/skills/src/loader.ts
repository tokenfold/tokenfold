import { clip, type Digest, requireInteger, sha256 } from '@tokenfold/util';
import { decodeUtf8, skillDigest } from './digests.ts';
import { SkillError } from './errors.ts';
import { FrontmatterParser } from './frontmatter.ts';
import { GitignoreMatcher } from './gitignore.ts';
import { baseName, joinPath, skillPathProblem, tryNormalizeDir } from './paths.ts';
import {
  ACTIVATION_REQUIREMENT,
  DESCRIPTION_REQUIREMENT,
  descriptionProblem,
  NAME_REQUIREMENT,
  SKILL_FILE,
  Skill,
  validActivation,
  validSkillName,
} from './skill.ts';
import { readBytes, type SkillSource, scanPaths } from './source.ts';
import type { Activation, Diagnostic, Frontmatter } from './types.ts';

export interface SkillLimits {
  /** Largest SKILL.md, in bytes. Defaults to 256 KiB. */
  readonly skillBytes: number;
  /** Largest other file, in bytes. Defaults to 1 MiB. */
  readonly fileBytes: number;
  /** Most files in one skill. Defaults to 200. */
  readonly files: number;
  /** Most bytes in one skill. Defaults to 8 MiB. */
  readonly totalBytes: number;
  /** Most paths listed in a skill directory, ignored ones included. Defaults to 10,000. */
  readonly paths: number;
}

export const DEFAULT_SKILL_LIMITS: SkillLimits = Object.freeze({
  skillBytes: 256 * 1024,
  fileBytes: 1024 * 1024,
  files: 200,
  totalBytes: 8 * 1024 * 1024,
  paths: 10_000,
});

export function skillLimits(options?: Partial<SkillLimits>): SkillLimits {
  const limits = { ...DEFAULT_SKILL_LIMITS, ...options };
  for (const key of Object.keys(DEFAULT_SKILL_LIMITS) as (keyof SkillLimits)[]) {
    requireInteger(limits[key], `limits.${key}`, { min: 1 });
  }
  return Object.freeze(limits);
}

export interface SkillLoaderOptions {
  readonly source: SkillSource;
  readonly parser?: FrontmatterParser;
  readonly limits?: Partial<SkillLimits>;
}

export interface LoadResult {
  /** The skill, when it loaded without errors. */
  readonly skill?: Skill;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Loads one skill from a source, a directory with a SKILL.md or a single `<name>.md` file: its
 * frontmatter and instructions, and a digest of every file. Problems are reported as diagnostics,
 * never thrown: an invalid path is `invalid_path`, a source that misbehaves is `invalid_source`, and
 * a source that fails to list or read is `read_failed`. Only cancellation rejects, with the abort
 * reason. A skill with an error does not load. Every read is bounded, and paths that could leave
 * the directory are refused.
 */
export class SkillLoader {
  readonly limits: SkillLimits;
  readonly #source: SkillSource;
  readonly #parser: FrontmatterParser;

  constructor(options: SkillLoaderOptions) {
    if (typeof options?.source?.list !== 'function' || typeof options.source.read !== 'function') {
      throw new TypeError('source must be a SkillSource.');
    }
    this.#source = options.source;
    this.#parser = options.parser ?? new FrontmatterParser();
    this.limits = skillLimits(options.limits);
  }

  get source(): SkillSource {
    return this.#source;
  }

  /**
   * Loads a skill directory. A `.gitignore` at its top leaves matching files out of the skill;
   * SKILL.md is never ignored.
   */
  async load(dir: string, signal?: AbortSignal): Promise<LoadResult> {
    signal?.throwIfAborted();
    const root = tryNormalizeDir(dir);
    if (typeof root !== 'string') return failure('invalid_path', root.problem, shown(dir));
    const diagnostics: Diagnostic[] = [];
    try {
      return await this.#load(root, diagnostics, signal);
    } catch (error) {
      return sourceFailure(error, root, diagnostics, signal);
    }
  }

  async #load(root: string, diagnostics: Diagnostic[], signal?: AbortSignal): Promise<LoadResult> {
    const at = (path: string): string => joinPath(root, path);
    const fail = (code: string, message: string, path = at('SKILL.md')): LoadResult =>
      failure(code, message, path, diagnostics);

    const listed: string[] = [];
    const complete = await scanPaths(
      this.#source,
      root,
      this.limits.paths,
      (_, path) => {
        if (path !== '' && !path.endsWith('/')) listed.push(path);
      },
      signal,
    );
    if (!complete)
      return fail('too_many_paths', `The skill lists more than ${this.limits.paths} paths.`, root);
    if (!listed.includes('SKILL.md'))
      return fail('missing_skill_md', 'The directory has no SKILL.md.');

    let ignoreBytes: Uint8Array | undefined;
    let ignore: GitignoreMatcher | undefined;
    if (listed.includes('.gitignore')) {
      const bytes = await this.#read(at('.gitignore'), this.limits.fileBytes, signal);
      if (!bytes) return fail('not_found', 'The listed file disappeared.', at('.gitignore'));
      if (bytes.length > this.limits.fileBytes)
        return fail('file_too_large', `.gitignore is larger than ${this.limits.fileBytes} bytes.`);
      const text = decodeUtf8(bytes);
      try {
        if (text === undefined) throw new TypeError('.gitignore is not valid UTF-8.');
        ignore = new GitignoreMatcher(text);
      } catch (error) {
        return fail('invalid_gitignore', (error as Error).message, at('.gitignore'));
      }
      ignoreBytes = new Uint8Array(bytes);
    }

    const paths: string[] = [];
    for (const path of listed) {
      if (path !== 'SKILL.md' && ignore?.ignores(path) === true) continue;
      const problem = skillPathProblem(path);
      if (problem !== undefined)
        return fail('invalid_path', `A file path ${problem}: ${JSON.stringify(path)}.`, at(path));
      if (path !== 'SKILL.md' && baseName(path) === 'SKILL.md') {
        diagnostics.push({
          level: 'warning',
          code: 'nested_skill',
          message: 'Included nested SKILL.md in the enclosing skill.',
          path: at(path),
        });
      }
      paths.push(path);
      if (paths.length > this.limits.files)
        return fail('too_many_files', `The skill has more than ${this.limits.files} files.`, root);
    }

    return this.#loadFiles(root, 'SKILL.md', paths, diagnostics, signal, ignoreBytes);
  }

  /**
   * Loads a single-file skill: one `<name>.md` with frontmatter and instructions, and no other
   * files.
   */
  async loadFile(path: string, signal?: AbortSignal): Promise<LoadResult> {
    signal?.throwIfAborted();
    const full = tryNormalizeDir(path);
    if (typeof full !== 'string') return failure('invalid_path', full.problem, shown(path));
    const slash = full.lastIndexOf('/');
    const dir = slash < 0 ? '' : full.slice(0, slash);
    const entry = full.slice(slash + 1);
    if (!SKILL_FILE.test(entry) || entry === 'SKILL.md')
      return failure(
        'invalid_path',
        'A single-file skill is a <name>.md file other than SKILL.md.',
        full,
      );
    const diagnostics: Diagnostic[] = [];
    try {
      return await this.#loadFiles(dir, entry, [entry], diagnostics, signal);
    } catch (error) {
      return sourceFailure(error, full, diagnostics, signal);
    }
  }

  async #read(path: string, limit: number, signal?: AbortSignal): Promise<Uint8Array | undefined> {
    try {
      return await readBytes(this.#source, path, limit, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SkillError && error.code === 'not_found') return undefined;
      throw error;
    }
  }

  async #loadFiles(
    root: string,
    entry: string,
    paths: string[],
    diagnostics: Diagnostic[],
    signal?: AbortSignal,
    ignoreBytes?: Uint8Array,
  ): Promise<LoadResult> {
    const files = new Map<string, Digest>();
    let total = 0;
    let entryBytes: Uint8Array | undefined;
    for (const path of paths.sort()) {
      const full = joinPath(root, path);
      const limit = path === entry ? this.limits.skillBytes : this.limits.fileBytes;
      const bytes =
        path === '.gitignore' && ignoreBytes ? ignoreBytes : await this.#read(full, limit, signal);
      if (!bytes) return failure('not_found', 'The file was not found.', full, diagnostics);
      if (bytes.length > limit)
        return failure(
          'file_too_large',
          `${path} is larger than ${limit} bytes.`,
          full,
          diagnostics,
        );
      total += bytes.length;
      if (total > this.limits.totalBytes)
        return failure(
          'skill_too_large',
          `The skill is larger than ${this.limits.totalBytes} bytes.`,
          entry === 'SKILL.md' ? root : full,
          diagnostics,
        );
      const content = path === entry ? new Uint8Array(bytes) : bytes;
      files.set(path, await sha256(content, signal));
      if (path === entry) entryBytes = content;
    }
    signal?.throwIfAborted();
    const path = joinPath(root, entry);
    const fail = (code: string, message: string): LoadResult =>
      failure(code, message, path, diagnostics);
    const text = decodeUtf8(entryBytes!);
    if (text === undefined) return fail('invalid_utf8', `${entry} is not valid UTF-8.`);
    const parsed = this.#parser.parse(text);
    for (const d of parsed.diagnostics) diagnostics.push({ ...d, path });
    if (!parsed.hasFrontmatter) return fail('missing_frontmatter', `${entry} has no frontmatter.`);
    const expectedName = entry === 'SKILL.md' ? baseName(root) : entry.slice(0, -3);
    const meta = skillMeta(parsed.fields, expectedName, diagnostics, path);
    if (parsed.body === '') return fail('empty_body', `${entry} has no instructions.`);
    if (meta === undefined || diagnostics.some((d) => d.level === 'error')) return { diagnostics };
    const skill = new Skill({
      ...meta,
      dir: root,
      entry,
      files,
      digest: await skillDigest(files, signal),
      body: parsed.body,
    });
    signal?.throwIfAborted();
    return { skill, diagnostics };
  }
}

/** Name, description and activation from frontmatter, with diagnostics for anything wrong. */
function skillMeta(
  fields: Frontmatter,
  expectedName: string,
  diagnostics: Diagnostic[],
  path: string,
): { name: string; description: string; activation: Activation; fields: Frontmatter } | undefined {
  const error = (code: string, message: string): undefined => {
    diagnostics.push({ level: 'error', code, message, path });
    return undefined;
  };
  const own = (key: string): unknown => (Object.hasOwn(fields, key) ? fields[key] : undefined);
  const name = own('name');
  if (typeof name !== 'string') return error('missing_name', 'The skill needs a name.');
  if (!validSkillName(name)) return error('invalid_name', NAME_REQUIREMENT);
  if (expectedName !== '' && expectedName !== name) {
    diagnostics.push({
      level: 'warning',
      code: 'name_mismatch',
      message: `Expected skill name ${expectedName}, found ${name}.`,
      path,
    });
  }
  const given = own('description');
  const description = typeof given === 'string' ? given : '';
  const problem = descriptionProblem(description);
  if (problem) return error(problem, DESCRIPTION_REQUIREMENT);
  let activation: Activation = 'model';
  const chosen = own('activation');
  if (chosen !== undefined) {
    if (!validActivation(chosen)) return error('invalid_activation', ACTIVATION_REQUIREMENT);
    activation = chosen;
  } else if (own('disable-model-invocation') === true) {
    activation = 'manual';
  }
  return { name, description: description.trim(), activation, fields };
}

/** A diagnostic for a source that threw; cancellation still rejects. */
function sourceFailure(
  error: unknown,
  path: string,
  diagnostics: Diagnostic[],
  signal: AbortSignal | undefined,
): LoadResult {
  signal?.throwIfAborted();
  if (error instanceof SkillError && error.code === 'invalid_source')
    return failure('invalid_source', error.message, path, diagnostics);
  return failure(
    'read_failed',
    'The skill source failed to list or read the skill.',
    path,
    diagnostics,
  );
}

/** A caller-supplied path, bounded for a diagnostic. */
function shown(path: unknown): string {
  return typeof path === 'string' ? clip(path, 200) : '';
}

function failure(
  code: string,
  message: string,
  path: string,
  diagnostics: Diagnostic[] = [],
): LoadResult {
  return { diagnostics: [...diagnostics, { level: 'error', code, message, path }] };
}
