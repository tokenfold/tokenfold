import type { Digest } from '@tokenfold/util';
import { withArguments } from './arguments.ts';
import type { Activation, FileDigests, Frontmatter, SkillMeta } from './types.ts';

export const SKILL_NAME: RegExp = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_NAME_CHARS = 64;
export const MAX_DESCRIPTION_CHARS = 1024;

export interface SkillInit {
  readonly name: string;
  readonly description: string;
  readonly activation: Activation;
  readonly fields: Frontmatter;
  /** Where the skill lives in its source. */
  readonly dir: string;
  /** Digest of every file, by path relative to `dir`. Must include `SKILL.md`. */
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
  readonly files: FileDigests;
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
    if (!init.files.has('SKILL.md'))
      throw new TypeError(`Skill ${init.name} has no SKILL.md digest.`);
    this.name = init.name;
    this.description = init.description;
    this.activation = init.activation;
    this.fields = Object.freeze({ ...init.fields });
    this.dir = init.dir;
    this.files = new Map(init.files);
    this.digest = init.digest;
    this.#body = init.body;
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
