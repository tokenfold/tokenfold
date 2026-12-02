import { requireInteger } from '@tokenfold/util';
import { SkillError } from './errors.ts';
import type { SkillLoader } from './loader.ts';
import { normalizeDir } from './paths.ts';
import type { Skill } from './skill.ts';
import type { Diagnostic, SkillMeta, SkillProvider } from './types.ts';

export interface DiscoverOptions {
  /** Most skills kept. Defaults to 1,000. */
  readonly maxSkills?: number;
  /** Most paths listed per root. Defaults to 100,000. */
  readonly maxPaths?: number;
  readonly signal?: AbortSignal;
}

export interface IndexOptions {
  /** The tool that loads a skill, named in a sentence before the list. */
  readonly toolName?: string;
}

/**
 * The skills found under one or more roots, by unique name. A directory with a SKILL.md is a skill,
 * and discovery does not look for skills inside it. When two skills share a name, the first root
 * wins (then the first path), and the other is reported as a collision.
 */
export class SkillRegistry implements SkillProvider {
  readonly #skills: ReadonlyMap<string, Skill>;

  constructor(skills: readonly Skill[] = []) {
    const map = new Map<string, Skill>();
    for (const skill of skills) {
      if (map.has(skill.name)) throw new TypeError(`Duplicate skill name: ${skill.name}.`);
      map.set(skill.name, skill);
    }
    this.#skills = map;
  }

  static async discover(
    loader: SkillLoader,
    roots: readonly string[],
    options: DiscoverOptions = {},
  ): Promise<{ registry: SkillRegistry; diagnostics: Diagnostic[] }> {
    const maxSkills = requireInteger(options.maxSkills ?? 1000, 'maxSkills', { min: 1 });
    const maxPaths = requireInteger(options.maxPaths ?? 100_000, 'maxPaths', { min: 1 });
    const diagnostics: Diagnostic[] = [];
    const chosen = new Map<string, Skill>();
    for (const given of roots) {
      const root = normalizeDir(given);
      const dirs: string[] = [];
      let listed = 0;
      for await (const path of loader.source.list(root === '' ? '' : `${root}/`, options.signal)) {
        if (++listed > maxPaths) {
          diagnostics.push({
            level: 'error',
            code: 'too_many_paths',
            message: `More than ${maxPaths} paths under this root; the rest were not read.`,
            path: root,
          });
          break;
        }
        if (path === 'SKILL.md' && root === '') dirs.push('');
        else if (path.endsWith('/SKILL.md')) dirs.push(path.slice(0, -'/SKILL.md'.length));
      }
      // A skill's own subdirectories are part of it, not skills of their own.
      const skillDirs = dirs
        .sort()
        .filter(
          (dir, _, all) =>
            !all.some((other) => other !== dir && (other === '' || dir.startsWith(`${other}/`))),
        );
      for (const dir of skillDirs) {
        const result = await loader.load(dir, options.signal);
        diagnostics.push(...result.diagnostics);
        const skill = result.skill;
        if (skill === undefined) continue;
        const winner = chosen.get(skill.name);
        if (winner !== undefined) {
          diagnostics.push({
            level: 'warning',
            code: 'name_collision',
            message: `Skill ${skill.name} at ${dir} is hidden by the one at ${winner.dir}.`,
            path: dir,
          });
          continue;
        }
        if (chosen.size >= maxSkills) {
          diagnostics.push({
            level: 'error',
            code: 'too_many_skills',
            message: `More than ${maxSkills} skills; the rest were not loaded.`,
            path: dir,
          });
          return { registry: new SkillRegistry([...chosen.values()]), diagnostics };
        }
        chosen.set(skill.name, skill);
      }
    }
    return { registry: new SkillRegistry([...chosen.values()]), diagnostics };
  }

  get(name: string): Skill | undefined {
    return this.#skills.get(name);
  }

  list(): readonly Skill[] {
    return [...this.#skills.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  }

  /** Skills whose instructions belong in every prompt (`activation: always`). */
  always(): readonly Skill[] {
    return this.list().filter((s) => s.activation === 'always');
  }

  async activate(name: string, args?: string): Promise<string> {
    const skill = this.#skills.get(name);
    if (skill === undefined) throw new SkillError('unknown_skill', `No skill named ${name}.`);
    return skill.body(args);
  }

  /**
   * The `<available_skills>` block for a system prompt: name and description of each skill the
   * model may load (`activation: model`), XML-escaped. Empty when there are none.
   */
  index(options: IndexOptions = {}): string {
    return skillIndex(this.list(), options);
  }
}

/** The `<available_skills>` block for any skill list. */
export function skillIndex(skills: readonly SkillMeta[], options: IndexOptions = {}): string {
  const shown = skills.filter((s) => s.activation === 'model');
  if (shown.length === 0) return '';
  const lines: string[] = [];
  if (options.toolName !== undefined) {
    lines.push(
      `When a task matches a skill's description, load it with the ${escapeXml(options.toolName)} tool before starting.`,
    );
  }
  lines.push('<available_skills>');
  for (const skill of shown) {
    lines.push(
      '  <skill>',
      `    <name>${escapeXml(skill.name)}</name>`,
      `    <description>${escapeXml(skill.description)}</description>`,
      '  </skill>',
    );
  }
  lines.push('</available_skills>');
  return lines.join('\n');
}

function escapeXml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!,
  );
}
