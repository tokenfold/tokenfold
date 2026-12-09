import type { Digest } from '@tokenfold/util';
import { withArguments } from './arguments.ts';
import type { Activation, FileDigests, Frontmatter, SkillMeta } from './types.ts';

export const SKILL_NAME: RegExp = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_NAME_CHARS = 64;
export const MAX_DESCRIPTION_CHARS = 1024;
/** A single-file skill's file name: one path segment ending in `.md`. */
export const SKILL_FILE: RegExp = /^[A-Za-z0-9._-]{1,125}\.md$/;

export interface SkillInit {
  readonly name: string;
  readonly description: string;
  readonly activation: Activation;
  readonly fields: Frontmatter;
  /** Where the skill lives in its source. */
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

  constructor(init: SkillInit) {
    if (
      typeof init.name !== 'string' ||
      !SKILL_NAME.test(init.name) ||
      init.name.length > MAX_NAME_CHARS
    ) {
      throw new TypeError(
        `Invalid skill name ${JSON.stringify(init.name)}: lowercase letters, digits and single hyphens, at most ${MAX_NAME_CHARS}.`,
      );
    }
    if (
      typeof init.description !== 'string' ||
      init.description.trim() === '' ||
      init.description.length > MAX_DESCRIPTION_CHARS
    ) {
      throw new TypeError(
        `Skill ${init.name} needs a description of at most ${MAX_DESCRIPTION_CHARS} characters.`,
      );
    }
    if (!['model', 'manual', 'always'].includes(init.activation))
      throw new TypeError(`Skill ${init.name} has an invalid activation.`);
    const entry = init.entry ?? 'SKILL.md';
    if (!SKILL_FILE.test(entry)) throw new TypeError(`Skill ${init.name} has an invalid entry.`);
    if (!init.files.has(entry)) throw new TypeError(`Skill ${init.name} has no ${entry} digest.`);
    this.name = init.name;
    this.description = init.description;
    this.activation = init.activation;
    this.fields = Object.freeze(structuredClone(init.fields));
    for (const value of Object.values(this.fields)) {
      if (typeof value === 'object' && value !== null) Object.freeze(value);
    }
    this.dir = init.dir;
    this.entry = entry;
    this.#files = new Map(init.files);
    this.digest = init.digest;
    this.#body = init.body;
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
