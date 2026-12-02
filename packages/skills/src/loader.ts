import { type Digest, requireInteger, sha256 } from '@tokenfold/util';
import { decodeUtf8, skillDigest } from './digests.ts';
import { FrontmatterParser } from './frontmatter.ts';
import { baseName, joinPath, normalizeDir, skillPathProblem } from './paths.ts';
import { MAX_DESCRIPTION_CHARS, MAX_NAME_CHARS, SKILL_NAME, Skill } from './skill.ts';
import type { SkillSource } from './source.ts';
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
}

export const DEFAULT_SKILL_LIMITS: SkillLimits = Object.freeze({
  skillBytes: 256 * 1024,
  fileBytes: 1024 * 1024,
  files: 200,
  totalBytes: 8 * 1024 * 1024,
});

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
 * Loads one skill directory from a source: its SKILL.md frontmatter and instructions, and a digest
 * of every file. Problems are reported as diagnostics, never thrown; a skill with an error does not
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
    const limits = { ...DEFAULT_SKILL_LIMITS, ...options.limits };
    for (const key of ['skillBytes', 'fileBytes', 'files', 'totalBytes'] as const) {
      requireInteger(limits[key], `limits.${key}`, { min: 1 });
    }
    this.limits = Object.freeze(limits);
  }

  get source(): SkillSource {
    return this.#source;
  }

  async load(dir: string, signal?: AbortSignal): Promise<LoadResult> {
    const root = normalizeDir(dir);
    const diagnostics: Diagnostic[] = [];
    const at = (path: string): string => joinPath(root, path);
    const fail = (code: string, message: string, path = at('SKILL.md')): LoadResult => ({
      diagnostics: [...diagnostics, { level: 'error', code, message, path }],
    });

    const paths: string[] = [];
    for await (const full of this.#source.list(root === '' ? '' : `${root}/`, signal)) {
      const path = root === '' ? full : full.slice(root.length + 1);
      if (path === '' || path.endsWith('/')) continue;
      const problem = skillPathProblem(path);
      if (problem !== undefined)
        return fail('invalid_path', `A file path ${problem}: ${JSON.stringify(path)}.`, full);
      if (path !== 'SKILL.md' && baseName(path) === 'SKILL.md') {
        diagnostics.push({
          level: 'warning',
          code: 'nested_skill',
          message: 'A nested SKILL.md is part of this skill, not a skill of its own.',
          path: full,
        });
      }
      paths.push(path);
      if (paths.length > this.limits.files)
        return fail('too_many_files', `The skill has more than ${this.limits.files} files.`, root);
    }
    if (!paths.includes('SKILL.md'))
      return fail('missing_skill_md', 'The directory has no SKILL.md.');

    const files = new Map<string, Digest>();
    let total = 0;
    let skillText = '';
    for (const path of paths.sort()) {
      const bytes = await this.#source.read(at(path), signal);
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
      files.set(path, await sha256(bytes));
      if (path === 'SKILL.md') {
        const text = decodeUtf8(bytes);
        if (text === undefined) return fail('invalid_utf8', 'SKILL.md is not valid UTF-8.');
        skillText = text;
      }
    }

    const parsed = this.#parser.parse(skillText);
    for (const d of parsed.diagnostics) diagnostics.push({ ...d, path: at('SKILL.md') });
    if (!parsed.hasFrontmatter) return fail('missing_frontmatter', 'SKILL.md has no frontmatter.');
    const meta = skillMeta(parsed.fields, root, diagnostics, at('SKILL.md'));
    if (parsed.body === '')
      diagnostics.push({
        level: 'error',
        code: 'empty_body',
        message: 'SKILL.md has no instructions.',
        path: at('SKILL.md'),
      });
    if (meta === undefined || diagnostics.some((d) => d.level === 'error')) return { diagnostics };
    const skill = new Skill({
      ...meta,
      dir: root,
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
  dir: string,
  diagnostics: Diagnostic[],
  path: string,
): { name: string; description: string; activation: Activation; fields: Frontmatter } | undefined {
  const error = (code: string, message: string): undefined => {
    diagnostics.push({ level: 'error', code, message, path });
    return undefined;
  };
  const name = fields.name;
  if (typeof name !== 'string') return error('missing_name', 'SKILL.md needs a name.');
  if (!SKILL_NAME.test(name) || name.length > MAX_NAME_CHARS) {
    return error(
      'invalid_name',
      `Invalid name ${JSON.stringify(name)}: lowercase letters, digits and single hyphens, at most ${MAX_NAME_CHARS}.`,
    );
  }
  if (dir !== '' && baseName(dir) !== name) {
    diagnostics.push({
      level: 'warning',
      code: 'name_mismatch',
      message: `The name ${name} differs from its directory ${baseName(dir)}.`,
      path,
    });
  }
  const description = fields.description;
  if (typeof description !== 'string' || description.trim() === '')
    return error('missing_description', 'SKILL.md needs a description.');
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
