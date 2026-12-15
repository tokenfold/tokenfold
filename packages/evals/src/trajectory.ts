import type { Json } from '@tokenfold/util';
import type { EvalCase, Score, Scorer, Trial } from './types.ts';

export interface TrajectoryGrade {
  /** Share of the expected calls found, in order, from 0 to 1. */
  readonly score: number;
  readonly passed: boolean;
  /** Expected tools that were not called (in order). */
  readonly missing: readonly string[];
  /** Calls that are not expected (only reported in `exact` mode). */
  readonly unexpected: readonly string[];
}

/**
 * Grades the tools a trial called against the expected sequence. `in_order` passes when the
 * expected tools appear in order, with anything between them; `exact` passes only when the calls
 * are exactly the expected ones. Tools in `ignore` are left out of the calls first.
 */
export function gradeTrajectory(
  expected: readonly string[],
  actual: readonly string[],
  mode: 'in_order' | 'exact' = 'in_order',
  ignore: readonly string[] = [],
): TrajectoryGrade {
  const skip = new Set(ignore);
  const calls = actual.filter((name) => !skip.has(name));
  const missing: string[] = [];
  let at = 0;
  let found = 0;
  for (const name of expected) {
    const index = calls.indexOf(name, at);
    if (index < 0) missing.push(name);
    else {
      found++;
      at = index + 1;
    }
  }
  const score =
    expected.length === 0
      ? calls.length === 0 || mode === 'in_order'
        ? 1
        : 0
      : found / expected.length;
  if (mode === 'in_order') return { score, passed: missing.length === 0, missing, unexpected: [] };
  const exact = calls.length === expected.length && calls.every((name, i) => name === expected[i]);
  const remaining = [...expected];
  const unexpected = calls.filter((name) => {
    const i = remaining.indexOf(name);
    if (i < 0) return true;
    remaining.splice(i, 1);
    return false;
  });
  return { score: exact ? 1 : Math.min(score, 0.99), passed: exact, missing, unexpected };
}

/** A scorer for a fixed expected trajectory, for suites where every case expects the same calls. */
export class TrajectoryScorer implements Scorer<Json> {
  readonly name: string;
  readonly #expected: readonly string[];
  readonly #mode: 'in_order' | 'exact';
  readonly #ignore: readonly string[];

  constructor(
    expected: readonly string[],
    options: { mode?: 'in_order' | 'exact'; ignore?: readonly string[]; name?: string } = {},
  ) {
    if (!Array.isArray(expected) || expected.some((n) => typeof n !== 'string' || n === '')) {
      throw new TypeError('expected must be a list of tool names.');
    }
    this.#expected = [...expected];
    this.#mode = options.mode ?? 'in_order';
    this.#ignore = [...(options.ignore ?? [])];
    this.name = options.name ?? `trajectory(${this.#mode})`;
  }

  async score(_case: EvalCase<Json>, trial: Trial, signal: AbortSignal): Promise<Score> {
    signal.throwIfAborted();
    const grade = gradeTrajectory(
      this.#expected,
      trial.toolCalls.map((c) => c.name),
      this.#mode,
      this.#ignore,
    );
    return {
      name: this.name,
      score: grade.score,
      passed: grade.passed,
      graded: 'rule',
      detail: describe(grade),
    };
  }
}

export function describe(grade: TrajectoryGrade): string {
  const parts: string[] = [];
  if (grade.missing.length > 0) parts.push(`missing: ${grade.missing.join(', ')}`);
  if (grade.unexpected.length > 0) parts.push(`unexpected: ${grade.unexpected.join(', ')}`);
  return parts.length === 0 ? 'matches' : parts.join('; ');
}
