import { clip, requireInteger } from '@tokenfold/util';
import { SkillError } from './errors.ts';
import type { SkillLoader } from './loader.ts';
import { joinPath, skillPathProblem, tryNormalizeDir } from './paths.ts';
import { SKILL_FILE, type Skill, sortedSkills } from './skill.ts';
import { scanPaths } from './source.ts';
import type { Diagnostic, SkillMeta, SkillProvider } from './types.ts';

export interface DiscoverOptions {
  /** Most skills kept. Defaults to 1,000. */
  readonly maxSkills?: number;
  /** Most paths listed per root. Defaults to 100,000. */
  readonly maxPaths?: number;
  /** Most roots visited. Defaults to 1,000. */
  readonly maxRoots?: number;
  /** Most diagnostics returned, including the truncation warning. Defaults to 1,000. */
  readonly maxDiagnostics?: number;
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

  constructor(skills: readonly Skill[] = [], options: { readonly maxSkills?: number } = {}) {
    const maxSkills = requireInteger(options.maxSkills ?? 1000, 'maxSkills', { min: 1 });
    if (!Array.isArray(skills)) throw new TypeError('skills must be an array.');
    const count = skills.length;
    if (count > maxSkills) throw new RangeError('Too many skills for the registry.');
    const map = new Map<string, Skill>();
    for (let index = 0; index < count; index++) {
      const skill: Skill = skills[index]!;
      const name = skill.name;
      if (map.has(name)) throw new TypeError(`Duplicate skill name: ${name}.`);
      map.set(name, skill);
    }
    this.#skills = map;
  }

  /**
   * Finds and loads the skills under `roots`. Problems with a root or a skill (an invalid path, a
   * source that fails to list or read) are diagnostics, so one bad root never stops the others.
   * Rejects only for invalid options, with `RangeError`, and on cancellation, with the abort reason.
   */
  static async discover(
    loader: SkillLoader,
    roots: readonly string[],
    options: DiscoverOptions = {},
  ): Promise<{ registry: SkillRegistry; diagnostics: Diagnostic[] }> {
    const { signal } = options;
    const maxSkills = requireInteger(options.maxSkills ?? 1000, 'maxSkills', { min: 1 });
    const maxPaths = requireInteger(options.maxPaths ?? 100_000, 'maxPaths', { min: 1 });
    const maxRoots = requireInteger(options.maxRoots ?? 1000, 'maxRoots', { min: 1 });
    const maxDiagnostics = requireInteger(options.maxDiagnostics ?? 1000, 'maxDiagnostics', {
      min: 1,
    });
    const diagnostics: Diagnostic[] = [];
    let truncated = false;
    const report = (diagnostic: Diagnostic): void => {
      if (diagnostics.length < maxDiagnostics) diagnostics.push(diagnostic);
      else if (!truncated) {
        truncated = true;
        diagnostics[maxDiagnostics - 1] = {
          level: 'warning',
          code: 'too_many_diagnostics',
          message: 'Additional discovery diagnostics were omitted.',
        };
      }
    };
    const chosen = new Map<string, Skill>();
    signal?.throwIfAborted();
    if (roots.length > maxRoots)
      report({
        level: 'error',
        code: 'too_many_roots',
        message: `Discovery is limited to the first ${maxRoots} roots.`,
      });
    rootsLoop: for (const given of roots.slice(0, maxRoots)) {
      signal?.throwIfAborted();
      const root = tryNormalizeDir(given);
      if (typeof root !== 'string') {
        report({
          level: 'error',
          code: 'invalid_path',
          message: root.problem,
          path: typeof given === 'string' ? clip(given, 200) : '',
        });
        continue;
      }
      const dirs = new Set<string>();
      const singles: string[] = [];
      let invalidCandidate = false;
      let complete: boolean;
      try {
        complete = await scanPaths(
          loader.source,
          root,
          maxPaths,
          (path, rest) => {
            if (rest === 'SKILL.md') dirs.add(root);
            else if (path.endsWith('/SKILL.md')) {
              const dir = path.slice(0, -'/SKILL.md'.length);
              if (skillPathProblem(dir)) invalidCandidate = true;
              else dirs.add(dir);
            } else if (!rest.includes('/') && SKILL_FILE.test(rest)) {
              if (skillPathProblem(path)) invalidCandidate = true;
              else singles.push(path);
            }
          },
          signal,
        );
      } catch (error) {
        signal?.throwIfAborted();
        const invalid = error instanceof SkillError && error.code === 'invalid_source';
        report({
          level: 'error',
          code: invalid ? 'invalid_source' : 'read_failed',
          message: invalid ? error.message : 'The skill source failed to list the root.',
          path: root,
        });
        continue;
      }
      if (!complete) {
        report({
          level: 'error',
          code: 'too_many_paths',
          message: `Skipped root with more than ${maxPaths} paths.`,
          path: root,
        });
        continue;
      }
      if (invalidCandidate)
        report({
          level: 'error',
          code: 'invalid_path',
          message: 'Skipped an invalid skill path.',
          path: root,
        });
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
            ? await loader.loadFile(path, signal)
            : await loader.load(path, signal);
          signal?.throwIfAborted();
          // Markdown without frontmatter (a README) is not a single-file skill.
          if (single && result.diagnostics.some((d) => d.code === 'missing_frontmatter')) continue;
          for (const diagnostic of result.diagnostics) report(diagnostic);
          const skill = result.skill;
          if (skill === undefined) continue;
          const winner = chosen.get(skill.name);
          if (winner !== undefined) {
            report({
              level: 'warning',
              code: 'name_collision',
              message: `Duplicate skill ${skill.name}; using ${where(winner)}.`,
              path: where(skill),
            });
            continue;
          }
          if (chosen.size >= maxSkills) {
            report({
              level: 'error',
              code: 'too_many_skills',
              message: `Stopped after ${maxSkills} skills.`,
              path: where(skill),
            });
            break rootsLoop;
          }
          chosen.set(skill.name, skill);
        }
      }
    }
    return { registry: new SkillRegistry([...chosen.values()], { maxSkills }), diagnostics };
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
      `If a skill matches the task, load it with the ${escapeXml(options.toolName)} tool before starting.`,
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
