import type { Digest } from '@tokenfold/util';

/** A frontmatter value: text, a flag, a list of text, or a one-level map of text (`metadata`). */
export type FrontmatterValue =
  | string
  | boolean
  | readonly string[]
  | { readonly [key: string]: string };

/** Parsed frontmatter fields by key. */
export type Frontmatter = { readonly [key: string]: FrontmatterValue };

/** A problem found while reading or checking skills. Diagnostics are reported, not thrown. */
export interface Diagnostic {
  readonly level: 'error' | 'warning';
  /** Stable, machine-readable code such as `invalid_name`. */
  readonly code: string;
  readonly message: string;
  /** The source path the problem is about, when there is one. */
  readonly path?: string;
  /** 1-based frontmatter line, when the problem is in the frontmatter. */
  readonly line?: number;
}

/**
 * When a skill's instructions reach the model: `model` (listed, loaded on demand), `manual` (only
 * when a person asks), `always` (included up front).
 */
export type Activation = 'model' | 'manual' | 'always';

/** What is known about a skill without reading its body. */
export interface SkillMeta {
  readonly name: string;
  readonly description: string;
  readonly activation: Activation;
  readonly fields: Frontmatter;
}

/** Skills that can be listed and activated by name. `SkillRegistry` and `SkillBundle` implement it. */
export interface SkillProvider {
  list(): readonly SkillMeta[];
  /** The skill's instructions with arguments applied. Throws `SkillError` for an unknown skill. */
  activate(name: string, args?: string, signal?: AbortSignal): Promise<string>;
}

/** Per-file digests of a skill, by path relative to the skill directory. */
export type FileDigests = ReadonlyMap<string, Digest>;
