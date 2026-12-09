import { type Digest, requireInteger, sha256 } from '@tokenfold/util';
import { decodeUtf8, skillDigest } from './digests.ts';
import { FrontmatterParser } from './frontmatter.ts';
import { GitignoreMatcher } from './gitignore.ts';
import { baseName, joinPath, normalizeDir, skillPathProblem } from './paths.ts';
import { MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS, SKILL_FILE, SKILL_NAME, Skill } from './skill.ts';
import { readBytes, type SkillSource } from './source.ts';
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
 * frontmatter and instructions, and a digest of every file. Problems are reported as diagnostics, never thrown; a skill with an error does not
 * load. Every read is bounded, and paths that could leave the directory are refused.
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
    const root = normalizeDir(dir);
    const diagnostics: Diagnostic[] = [];
    const at = (path: string): string => joinPath(root, path);
    const fail = (code: string, message: string, path = at('SKILL.md')): LoadResult => ({
      diagnostics: [...diagnostics, { level: 'error', code, message, path }],
    });

    const listed: string[] = [];
    for await (const full of this.#source.list(root === '' ? '' : `${root}/`, signal)) {
      const path = root === '' ? full : full.slice(root.length + 1);
      if (path === '' || path.endsWith('/')) continue;
      listed.push(path);
      if (listed.length > this.limits.paths)
        return fail(
          'too_many_paths',
          `The skill lists more than ${this.limits.paths} paths.`,
          root,
        );
    }
    if (!listed.includes('SKILL.md'))
      return fail('missing_skill_md', 'The directory has no SKILL.md.');

    const read = new Map<string, Uint8Array>();
    let ignore: GitignoreMatcher | undefined;
    if (listed.includes('.gitignore')) {
      const bytes = await readBytes(this.#source, at('.gitignore'), signal);
      if (bytes.length > this.limits.fileBytes)
        return fail('file_too_large', `.gitignore is larger than ${this.limits.fileBytes} bytes.`);
      const text = decodeUtf8(bytes);
      try {
        if (text === undefined) throw new TypeError('.gitignore is not valid UTF-8.');
        ignore = new GitignoreMatcher(text);
      } catch (error) {
        return fail('invalid_gitignore', (error as Error).message, at('.gitignore'));
      }
      read.set('.gitignore', new Uint8Array(bytes));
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
          message: 'A nested SKILL.md is part of this skill, not a skill of its own.',
          path: at(path),
        });
      }
      paths.push(path);
      if (paths.length > this.limits.files)
        return fail('too_many_files', `The skill has more than ${this.limits.files} files.`, root);
    }

    const files = new Map<string, Digest>();
    let total = 0;
    let entryBytes: Uint8Array | undefined;
    for (const path of paths.sort()) {
      const bytes = read.get(path) ?? (await readBytes(this.#source, at(path), signal));
      const limit = path === 'SKILL.md' ? this.limits.skillBytes : this.limits.fileBytes;
      if (bytes.length > limit)
        return fail('file_too_large', `${path} is larger than ${limit} bytes.`, at(path));
      total += bytes.length;
      if (total > this.limits.totalBytes)
        return fail(
          'skill_too_large',
          `The skill is larger than ${this.limits.totalBytes} bytes.`,
          root,
        );
      const content = path === 'SKILL.md' ? new Uint8Array(bytes) : bytes;
      files.set(path, await sha256(content));
      if (path === 'SKILL.md') entryBytes = content;
    }
    return this.#finish(root, 'SKILL.md', baseName(root), entryBytes!, files, diagnostics);
  }

  /**
   * Loads a single-file skill: one `<name>.md` with frontmatter and instructions, and no other
   * files.
   */
  async loadFile(path: string, signal?: AbortSignal): Promise<LoadResult> {
    const full = normalizeDir(path);
    const slash = full.lastIndexOf('/');
    const dir = slash < 0 ? '' : full.slice(0, slash);
    const entry = full.slice(slash + 1);
    const fail = (code: string, message: string): LoadResult => ({
      diagnostics: [{ level: 'error', code, message, path: full }],
    });
    if (!SKILL_FILE.test(entry) || entry === 'SKILL.md')
      return fail('invalid_path', 'A single-file skill is a <name>.md file other than SKILL.md.');
    const bytes = await readBytes(this.#source, full, signal);
    if (bytes.length > this.limits.skillBytes)
      return fail('file_too_large', `${entry} is larger than ${this.limits.skillBytes} bytes.`);
    if (bytes.length > this.limits.totalBytes)
      return fail('skill_too_large', `The skill is larger than ${this.limits.totalBytes} bytes.`);
    const owned = new Uint8Array(bytes);
    const files = new Map([[entry, await sha256(owned)]]);
    return this.#finish(dir, entry, entry.slice(0, -'.md'.length), owned, files, []);
  }

  /** Parses the entry file and builds the skill, or reports why it cannot be built. */
  async #finish(
    dir: string,
    entry: string,
    expectedName: string,
    bytes: Uint8Array,
    files: Map<string, Digest>,
    diagnostics: Diagnostic[],
  ): Promise<LoadResult> {
    const path = joinPath(dir, entry);
    const fail = (code: string, message: string): LoadResult => ({
      diagnostics: [...diagnostics, { level: 'error', code, message, path }],
    });
    const text = decodeUtf8(bytes);
    if (text === undefined) return fail('invalid_utf8', `${entry} is not valid UTF-8.`);
    const parsed = this.#parser.parse(text);
    for (const d of parsed.diagnostics) diagnostics.push({ ...d, path });
    if (!parsed.hasFrontmatter) return fail('missing_frontmatter', `${entry} has no frontmatter.`);
    const meta = skillMeta(parsed.fields, expectedName, diagnostics, path);
    if (parsed.body === '')
      diagnostics.push({
        level: 'error',
        code: 'empty_body',
        message: `${entry} has no instructions.`,
        path,
      });
    if (meta === undefined || diagnostics.some((d) => d.level === 'error')) return { diagnostics };
    const skill = new Skill({
      ...meta,
      dir,
      entry,
      files,
      digest: await skillDigest(files),
      body: parsed.body,
    });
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
  const name = fields.name;
  if (typeof name !== 'string') return error('missing_name', 'The skill needs a name.');
  if (!SKILL_NAME.test(name) || name.length > MAX_NAME_CHARS) {
    return error(
      'invalid_name',
      `Invalid name ${JSON.stringify(name)}: lowercase letters, digits and single hyphens, at most ${MAX_NAME_CHARS}.`,
    );
  }
  if (expectedName !== '' && expectedName !== name) {
    diagnostics.push({
      level: 'warning',
      code: 'name_mismatch',
      message: `The name ${name} differs from its directory or file name ${expectedName}.`,
      path,
    });
  }
  const description = fields.description;
  if (typeof description !== 'string' || description.trim() === '')
    return error('missing_description', 'The skill needs a description.');
  if (description.length > MAX_DESCRIPTION_CHARS)
    return error(
      'description_too_long',
      `The description exceeds ${MAX_DESCRIPTION_CHARS} characters.`,
    );
  let activation: Activation = 'model';
  const given = fields.activation;
  if (given !== undefined) {
    if (given !== 'model' && given !== 'manual' && given !== 'always')
      return error('invalid_activation', 'activation must be model, manual or always.');
    activation = given;
  } else if (fields['disable-model-invocation'] === true) {
    activation = 'manual';
  }
  return { name, description: description.trim(), activation, fields };
}
