import { type Digest, isDigest } from '@tokenfold/util';
import { withArguments } from './arguments.ts';
import { skillPathProblem } from './paths.ts';
import type { Activation, FileDigests, Frontmatter, SkillMeta } from './types.ts';

const SKILL_NAME: RegExp = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 1024;
export const ACTIVATION_REQUIREMENT = 'activation must be model, manual or always.';
export const DESCRIPTION_REQUIREMENT: string = `Expected a non-blank description of at most ${MAX_DESCRIPTION_CHARS} characters.`;
export const NAME_REQUIREMENT: string = `Use lowercase letters, digits and single hyphens (max ${MAX_NAME_CHARS} characters).`;

export function validSkillName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_NAME_CHARS && SKILL_NAME.test(value);
}

export function validActivation(value: unknown): value is Activation {
  return value === 'model' || value === 'manual' || value === 'always';
}

export function descriptionProblem(
  value: unknown,
): 'missing_description' | 'description_too_long' | undefined {
  if (typeof value !== 'string' || !value.trim()) return 'missing_description';
  if (value.length > MAX_DESCRIPTION_CHARS) return 'description_too_long';
  return undefined;
}

/** A single-file skill's file name: one path segment ending in `.md`. */
export const SKILL_FILE: RegExp = /^[A-Za-z0-9._-]{1,125}\.md$/;

export interface SkillInit {
  readonly name: string;
  readonly description: string;
  readonly activation: Activation;
  readonly fields: Frontmatter;
  /** Where the skill lives in its source: `''` or a relative path that `skillPathProblem` accepts. */
  readonly dir: string;
  /** The file with the frontmatter and instructions. Defaults to `SKILL.md`; `<name>.md` for a single-file skill. */
  readonly entry?: string;
  /** Digest of every file, by path relative to `dir`. Must include `entry`. */
  readonly files: FileDigests;
  /** Digest over the file digests. */
  readonly digest: Digest;
  /** The instructions after the frontmatter. */
  readonly body: string;
}

/** A loaded skill: its metadata, file digests and instructions. Immutable. */
export class Skill implements SkillMeta {
  readonly name: string;
  readonly description: string;
  readonly activation: Activation;
  readonly fields: Frontmatter;
  readonly dir: string;
  /** The file with the frontmatter and instructions, relative to `dir`. */
  readonly entry: string;
  readonly #files: FileDigests;
  readonly digest: Digest;
  readonly #body: string;

  constructor({
    name,
    description,
    activation,
    files,
    fields,
    dir,
    entry = 'SKILL.md',
    digest,
    body,
  }: SkillInit) {
    if (!validSkillName(name)) throw new TypeError(NAME_REQUIREMENT);
    if (descriptionProblem(description)) {
      throw new TypeError(DESCRIPTION_REQUIREMENT);
    }
    if (!validActivation(activation)) throw new TypeError(ACTIVATION_REQUIREMENT);
    if (!SKILL_FILE.test(entry)) throw new TypeError(`Skill ${name} has an invalid entry.`);
    if (typeof dir !== 'string' || (dir !== '' && skillPathProblem(dir) !== undefined))
      throw new TypeError(`Skill ${name} has an invalid directory.`);
    if (!isDigest(digest)) throw new TypeError(`Skill ${name} has an invalid digest.`);
    this.#files = new Map(files);
    if (!this.#files.has(entry)) throw new TypeError(`Skill ${name} has no ${entry} digest.`);
    for (const [path, fileDigest] of this.#files) {
      if (typeof path !== 'string' || skillPathProblem(path) !== undefined)
        throw new TypeError(`Skill ${name} has an invalid file path.`);
      if (!isDigest(fileDigest)) throw new TypeError(`Skill ${name} has an invalid file digest.`);
    }
    this.name = name;
    this.description = description;
    this.activation = activation;
    this.fields = Object.freeze(structuredClone(fields));
    for (const value of Object.values(this.fields)) Object.freeze(value);
    this.dir = dir;
    this.entry = entry;
    this.digest = digest;
    this.#body = body;
    if (new.target === Skill) Object.freeze(this);
  }

  get files(): FileDigests {
    return new Map(this.#files);
  }

  /** The instructions, with `args` put where they ask for `$ARGUMENTS` (appended otherwise). */
  body(args?: string): string {
    return args === undefined ? this.#body : withArguments(this.#body, args);
  }

  /** The metadata alone. */
  meta(): SkillMeta {
    return {
      name: this.name,
      description: this.description,
      activation: this.activation,
      fields: this.fields,
    };
  }
}

/** Skills in deterministic name order for manifests and registries. */
export function sortedSkills(skills: Iterable<Skill>): Skill[] {
  return [...skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
