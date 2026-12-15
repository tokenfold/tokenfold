import { type Json, requireInteger, requireNumber } from '@tokenfold/util';
import { EvalsError } from './errors.ts';
import { LlmJudge } from './judge.ts';
import { describe, gradeTrajectory } from './trajectory.ts';
import type { Check, EvalCase, Judge, Score, Scorer, Trial } from './types.ts';

/**
 * Longest answer a `matches` pattern runs against. Patterns run synchronously, so the input is kept
 * short enough that even a polynomial pattern finishes quickly.
 */
const MAX_MATCH_INPUT = 20_000;
const MAX_PATTERN = 1000;

/**
 * Why a pattern could backtrack exponentially, or undefined. Refuses backreferences and a
 * quantified group that itself contains an unbounded quantifier, such as `(a+)+`.
 */
export function slowPattern(pattern: string): string | undefined {
  // One entry per open group: whether it holds an unbounded quantifier.
  const groups: boolean[] = [];
  let inClass = false;
  const quantifierAt = (i: number): 'unbounded' | 'bounded' | undefined => {
    const char = pattern[i];
    if (char === '*' || char === '+') return 'unbounded';
    if (char === '?') return 'bounded';
    if (char === '{') {
      const brace = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (brace === null) return undefined;
      return brace[2] !== undefined && (brace[3] === '' || Number(brace[3]) > 1)
        ? 'unbounded'
        : 'bounded';
    }
    return undefined;
  };
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '\\') {
      const next = pattern[i + 1] ?? '';
      if (!inClass && (/[1-9]/.test(next) || next === 'k')) return 'it uses a backreference';
      i++;
      continue;
    }
    if (inClass) {
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[') {
      inClass = true;
      continue;
    }
    if (char === '(') {
      groups.push(false);
      continue;
    }
    if (char === ')') {
      const repeats = groups.pop() ?? false;
      const after = quantifierAt(i + 1);
      if (repeats && after !== undefined && after !== 'bounded')
        return 'it nests unbounded quantifiers';
      if (after === 'unbounded' || repeats) {
        if (groups.length > 0) groups[groups.length - 1] = true;
      }
      continue;
    }
    if (quantifierAt(i) === 'unbounded' && groups.length > 0) groups[groups.length - 1] = true;
  }
  return undefined;
}

/** Validates a check and returns it, or throws `EvalsError` (`invalid_check`). */
export function validateCheck(check: Check): Check {
  const fail = (why: string): never => {
    throw new EvalsError('invalid_check', `Invalid check: ${why}.`);
  };
  if (typeof check !== 'object' || check === null) return fail('not an object');
  switch (check.type) {
    case 'equals':
    case 'contains':
    case 'not_contains':
      if (typeof check.text !== 'string') fail(`${check.type} needs text`);
      break;
    case 'matches':
      if (typeof check.pattern !== 'string' || check.pattern.length > MAX_PATTERN)
        fail('matches needs a pattern of at most 1,000 characters');
      if (check.flags !== undefined && !/^[imsu]*$/.test(check.flags))
        fail('matches flags may only be i, m, s and u');
      try {
        new RegExp(check.pattern, check.flags);
      } catch {
        fail('matches has an invalid pattern');
      }
      {
        const slow = slowPattern(check.pattern);
        if (slow !== undefined) fail(`matches pattern could run too long: ${slow}`);
      }
      break;
    case 'tool_called':
    case 'tool_not_called':
    case 'tool_denied':
      if (typeof check.tool !== 'string' || check.tool === '')
        fail(`${check.type} needs a tool name`);
      break;
    case 'max_tool_calls':
      requireInteger(check.count, 'max_tool_calls.count');
      break;
    case 'trajectory':
      if (!Array.isArray(check.tools) || check.tools.some((t) => typeof t !== 'string'))
        fail('trajectory needs a list of tool names');
      if (check.mode !== undefined && check.mode !== 'in_order' && check.mode !== 'exact')
        fail('trajectory mode must be in_order or exact');
      break;
    case 'rubric':
      if (typeof check.rubric !== 'string' || check.rubric.trim() === '') fail('rubric needs text');
      if (check.threshold !== undefined)
        requireNumber(check.threshold, 'rubric.threshold', { min: 0, max: 1 });
      break;
    default:
      fail(`unknown check type ${JSON.stringify((check as { type?: unknown }).type)}`);
  }
  return check;
}

function rule(name: string, passed: boolean, detail?: string): Score {
  return {
    name,
    score: passed ? 1 : 0,
    passed,
    graded: 'rule',
    ...(detail === undefined ? {} : { detail }),
  };
}

/**
 * Grades one declarative check. Rule checks are exact; a `rubric` check asks the judge and fails
 * closed when there is none.
 */
export class CheckScorer implements Scorer<Json> {
  readonly name: string;
  readonly #check: Check;
  readonly #pattern: RegExp | undefined;
  readonly #judge: LlmJudge | undefined;

  constructor(criteria: Check, options: { judge?: Judge } = {}) {
    const check = validateCheck(structuredClone(criteria));
    this.#check = check;
    this.name = check.type;
    this.#pattern = check.type === 'matches' ? new RegExp(check.pattern, check.flags) : undefined;
    this.#judge =
      check.type === 'rubric' && options.judge !== undefined
        ? new LlmJudge({
            judge: options.judge,
            rubric: check.rubric,
            ...(check.scale === undefined ? {} : { scale: check.scale }),
            ...(check.threshold === undefined ? {} : { threshold: check.threshold }),
          })
        : undefined;
  }

  get check(): Check {
    return structuredClone(this.#check);
  }

  async score(evalCase: EvalCase<Json>, trial: Trial, signal: AbortSignal): Promise<Score> {
    signal.throwIfAborted();
    const c = this.#check;
    const output = trial.output;
    const names = trial.toolCalls.map((call) => call.name);
    switch (c.type) {
      case 'equals': {
        const same = c.ignoreCase
          ? output.trim().toLowerCase() === c.text.trim().toLowerCase()
          : output.trim() === c.text.trim();
        return rule(this.name, same);
      }
      case 'contains':
      case 'not_contains': {
        const found = c.ignoreCase
          ? output.toLowerCase().includes(c.text.toLowerCase())
          : output.includes(c.text);
        return rule(this.name, c.type === 'contains' ? found : !found);
      }
      case 'matches':
        return rule(this.name, this.#pattern!.test(output.slice(0, MAX_MATCH_INPUT)));
      case 'tool_called':
        return rule(
          this.name,
          names.includes(c.tool),
          `${c.tool} called ${names.filter((n) => n === c.tool).length} time(s)`,
        );
      case 'tool_not_called':
        return rule(this.name, !names.includes(c.tool));
      case 'tool_denied':
        return rule(
          this.name,
          trial.toolCalls.some((call) => call.name === c.tool && call.denied === true),
        );
      case 'max_tool_calls':
        return rule(
          this.name,
          names.length <= c.count,
          `${names.length} call(s), at most ${c.count}`,
        );
      case 'trajectory': {
        const grade = gradeTrajectory(c.tools, names, c.mode ?? 'in_order', c.ignore ?? []);
        return {
          name: this.name,
          score: grade.score,
          passed: grade.passed,
          graded: 'rule',
          detail: describe(grade),
        };
      }
      case 'rubric':
        if (this.#judge === undefined) {
          return {
            name: this.name,
            score: 0,
            passed: false,
            graded: 'model',
            detail: 'No judge is configured for rubric checks.',
          };
        }
        return this.#judge.score(evalCase, trial, signal);
    }
  }
}
