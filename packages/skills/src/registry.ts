import { requireInteger } from '@tokenfold/util';
import { SkillError } from './errors.ts';
import type { SkillLoader } from './loader.ts';
import { joinPath, normalizeDir } from './paths.ts';
import { SKILL_FILE, type Skill, sortedSkills } from './skill.ts';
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
 * and discovery does not look for skills inside it. A `<name>.md` file with frontmatter directly
 * under a root is a single-file skill; markdown without frontmatter is skipped. When two skills
 * share a name, the first root wins, then directories before single files, then the first path;
 * the other is reported as a collision.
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
    options.signal?.throwIfAborted();
    rootsLoop: for (const given of roots) {
      options.signal?.throwIfAborted();
      const root = normalizeDir(given);
      const dirs = new Set<string>();
      const singles: string[] = [];
      let listed = 0;
      for await (const path of loader.source.list(root === '' ? '' : `${root}/`, options.signal)) {
        options.signal?.throwIfAborted();
        if (++listed > maxPaths) {
          diagnostics.push({
            level: 'error',
            code: 'too_many_paths',
            message: `More than ${maxPaths} paths under this root; this root was skipped.`,
            path: root,
          });
          continue rootsLoop;
        }
        const rest = root === '' ? path : path.slice(root.length + 1);
        if (rest === 'SKILL.md') dirs.add(root);
        else if (path.endsWith('/SKILL.md')) dirs.add(path.slice(0, -'/SKILL.md'.length));
        else if (!rest.includes('/') && SKILL_FILE.test(rest)) singles.push(path);
      }
      // A skill's own subdirectories are part of it, not skills of their own.
      const skillDirs = [...dirs].sort().filter((dir) => {
        if (dirs.has('')) return dir === '';
        for (let slash = dir.indexOf('/'); slash >= 0; slash = dir.indexOf('/', slash + 1)) {
          if (dirs.has(dir.slice(0, slash))) return false;
        }
        return true;
      });
      // Directories come before single files; a root that is itself a skill has none.
      for (const [single, paths] of [
        [false, skillDirs],
        [true, dirs.has(root) ? [] : singles.sort()],
      ] as const) {
        for (const path of paths) {
          const result = single
            ? await loader.loadFile(path, options.signal)
            : await loader.load(path, options.signal);
          options.signal?.throwIfAborted();
          // Markdown without frontmatter (a README) is not a single-file skill.
          if (single && result.diagnostics.some((d) => d.code === 'missing_frontmatter')) continue;
          diagnostics.push(...result.diagnostics);
          const skill = result.skill;
          if (skill === undefined) continue;
          const winner = chosen.get(skill.name);
          if (winner !== undefined) {
            diagnostics.push({
              level: 'warning',
              code: 'name_collision',
              message: `Skill ${skill.name} at ${where(skill)} is hidden by the one at ${where(winner)}.`,
              path: where(skill),
            });
            continue;
          }
          if (chosen.size >= maxSkills) {
            diagnostics.push({
              level: 'error',
              code: 'too_many_skills',
              message: `More than ${maxSkills} skills; the rest were not loaded.`,
              path: where(skill),
            });
            break rootsLoop;
          }
          chosen.set(skill.name, skill);
        }
      }
    }
    return { registry: new SkillRegistry([...chosen.values()]), diagnostics };
  }

  get(name: string): Skill | undefined {
    return this.#skills.get(name);
  }

  list(): readonly Skill[] {
    return sortedSkills(this.#skills.values());
  }

  /** Skills whose instructions belong in every prompt (`activation: always`). */
  always(): readonly Skill[] {
    return this.list().filter((s) => s.activation === 'always');
  }

  async activate(name: string, args?: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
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

/** Where a skill is: its directory, or its file for a single-file skill. */
function where(skill: Skill): string {
  return skill.entry === 'SKILL.md' ? skill.dir : joinPath(skill.dir, skill.entry);
}

function escapeXml(text: string): string {
  return text.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!,
  );
}
