import {
  type Clock,
  canonicalJson,
  type Digest,
  type Json,
  requireInteger,
  requireString,
  SystemClock,
  sha256,
} from '@tokenfold/util';
import { CheckScorer } from './checks.ts';
import { Comparator } from './comparator.ts';
import { EvalsError } from './errors.ts';
import { wilsonInterval } from './stats.ts';
import type {
  Comparison,
  EvalCase,
  Judge,
  Score,
  Scorer,
  Subject,
  SuiteReport,
  TrialResult,
} from './types.ts';

export interface EvalSuiteOptions<I extends Json> {
  readonly name: string;
  readonly cases: readonly EvalCase<I>[];
  /** Scorers applied to every trial, beside each case's own checks. */
  readonly scorers?: readonly Scorer<I>[];
  /** Answers `rubric` checks. Without one, rubric checks fail. */
  readonly judge?: Judge;
  /** Trials per case. Defaults to 1. */
  readonly repeat?: number;
  /** Trials running at once. Defaults to 4. */
  readonly concurrency?: number;
  /** Longest one trial (run and scoring) may take. Defaults to 5 minutes. */
  readonly timeoutMs?: number;
  readonly clock?: Clock;
}

export interface RunOptions {
  /** Names the arm in the report. Defaults to `default`. */
  readonly arm?: string;
  readonly signal?: AbortSignal;
  /** Sees each result as it lands. Guarded: a throw cannot change the run. */
  readonly onResult?: (result: TrialResult) => void | Promise<void>;
}

/** Both arms of an ablation and their comparison. */
export interface Ablation {
  readonly control: SuiteReport;
  readonly treatment: SuiteReport;
  readonly comparison: Comparison;
}

const MAX_CASES = 10_000;

/**
 * A set of cases to run a subject against. Each case runs `repeat` times, at most `concurrency` at
 * once, each trial bounded by `timeoutMs`. A trial that throws or times out is recorded as failed
 * with its error, and the suite carries on. Aborting `signal` stops the whole run.
 */
export class EvalSuite<I extends Json = string> {
  readonly name: string;
  readonly repeat: number;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly #cases: readonly EvalCase<I>[];
  readonly #scorers: readonly Scorer<I>[];
  readonly #checkScorers: ReadonlyMap<string, readonly CheckScorer[]>;
  readonly #clock: Clock;

  constructor(options: EvalSuiteOptions<I>) {
    this.name = requireString(options.name, 'name', { maxLength: 200 });
    if (!Array.isArray(options.cases) || options.cases.length === 0)
      throw new EvalsError('invalid_suite', 'A suite needs at least one case.');
    if (options.cases.length > MAX_CASES)
      throw new EvalsError('invalid_suite', `A suite holds at most ${MAX_CASES} cases.`);
    const ids = new Set<string>();
    const checks = new Map<string, CheckScorer[]>();
    this.#cases = structuredClone([...options.cases]);
    for (const c of this.#cases) {
      requireString(c?.id, 'case.id', { maxLength: 200 });
      if (ids.has(c.id)) throw new EvalsError('invalid_suite', `Duplicate case id: ${c.id}.`);
      ids.add(c.id);
      checks.set(
        c.id,
        (c.checks ?? []).map(
          (check) =>
            new CheckScorer(check, options.judge === undefined ? {} : { judge: options.judge }),
        ),
      );
    }
    this.#checkScorers = checks;
    this.#scorers = [...(options.scorers ?? [])];
    this.repeat = requireInteger(options.repeat ?? 1, 'repeat', { min: 1, max: 1000 });
    this.concurrency = requireInteger(options.concurrency ?? 4, 'concurrency', {
      min: 1,
      max: 256,
    });
    this.timeoutMs = requireInteger(options.timeoutMs ?? 300_000, 'timeoutMs', { min: 1 });
    this.#clock = options.clock ?? new SystemClock();
  }

  get cases(): readonly EvalCase<I>[] {
    return structuredClone(this.#cases);
  }

  /** sha256 of the cases as canonical JSON. */
  digest(): Promise<Digest> {
    return sha256(canonicalJson(this.#cases as unknown as Json));
  }

  /** Runs every case `repeat` times and reports. */
  async run(subject: Subject<I>, options: RunOptions = {}): Promise<SuiteReport> {
    const arm = options.arm ?? 'default';
    const rounds = Array.from({ length: this.repeat }, (_, i) => i);
    const results = await this.#trials(subject, arm, rounds, options);
    return this.#report(arm, results);
  }

  /**
   * Runs a control and a treatment over the same cases, alternating which arm goes first on each
   * repeat so order effects (warm caches, rate limits) do not favor one arm, then compares them.
   */
  async ablate(
    control: Subject<I>,
    treatment: Subject<I>,
    options: Omit<RunOptions, 'arm'> = {},
  ): Promise<Ablation> {
    const c: TrialResult[] = [];
    const t: TrialResult[] = [];
    for (let round = 0; round < this.repeat; round++) {
      const order =
        round % 2 === 0 ? (['control', 'treatment'] as const) : (['treatment', 'control'] as const);
      for (const arm of order) {
        const subject = arm === 'control' ? control : treatment;
        const results = await this.#trials(subject, arm, [round], options);
        (arm === 'control' ? c : t).push(...results);
      }
    }
    const controlReport = await this.#report('control', c);
    const treatmentReport = await this.#report('treatment', t);
    return {
      control: controlReport,
      treatment: treatmentReport,
      comparison: new Comparator().compare(controlReport, treatmentReport),
    };
  }

  async #trials(
    subject: Subject<I>,
    arm: string,
    rounds: readonly number[],
    options: RunOptions,
  ): Promise<TrialResult[]> {
    if (typeof subject?.run !== 'function') throw new TypeError('subject must have a run method.');
    const signal = options.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const results: TrialResult[] = [];
    const count = rounds.length * this.#cases.length;
    let next = 0;
    const work = async (): Promise<void> => {
      while (next < count) {
        signal.throwIfAborted();
        const index = next++;
        const evalCase = this.#cases[index % this.#cases.length]!;
        const round = rounds[Math.floor(index / this.#cases.length)]!;
        const result = await this.#trial(subject, arm, evalCase, round, signal);
        if (options.onResult !== undefined) {
          try {
            await raceAbort(Promise.resolve(options.onResult(structuredClone(result))), signal);
          } catch {
            signal.throwIfAborted();
          }
        }
        results.push(result);
      }
    };
    await Promise.all(Array.from({ length: Math.min(count, this.concurrency) }, work));
    signal.throwIfAborted();
    return results;
  }

  async #trial(
    subject: Subject<I>,
    arm: string,
    evalCase: EvalCase<I>,
    round: number,
    outer: AbortSignal,
  ): Promise<TrialResult> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = AbortSignal.any([outer, timeout]);
    const started = this.#clock.now();
    const base = { suite: this.name, arm, caseId: evalCase.id, trial: round };
    try {
      const trial = structuredClone(
        await raceAbort(subject.run(structuredClone(evalCase), signal), signal),
      );
      if (typeof trial?.output !== 'string' || !Array.isArray(trial.toolCalls)) {
        throw new EvalsError('invalid_trial', 'A subject must return { output, toolCalls }.');
      }

      const scorers: readonly Scorer<I>[] = [
        ...(this.#checkScorers.get(evalCase.id) ?? []),
        ...this.#scorers,
      ];
      const scores: Score[] = [];
      for (const scorer of scorers) {
        try {
          const score = await raceAbort(
            scorer.score(structuredClone(evalCase), structuredClone(trial), signal),
            signal,
          );
          scores.push(structuredClone(score));
        } catch (error) {
          signal.throwIfAborted();
          scores.push({
            name: scorer.name,
            score: 0,
            passed: false,
            graded: 'rule',
            detail: `The scorer failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      signal.throwIfAborted();
      const score =
        scores.length === 0 ? 1 : scores.reduce((n, s) => n + s.score, 0) / scores.length;
      return {
        ...base,
        passed: scores.every((s) => s.passed),
        score,
        scores,
        ...(trial.usage === undefined ? {} : { usage: trial.usage }),
        ...(trial.costUsd === undefined ? {} : { costUsd: trial.costUsd }),
        ms: trial.ms ?? this.#clock.now() - started,
        toolCalls: trial.toolCalls.length,
      };
    } catch (error) {
      outer.throwIfAborted();
      const message = timeout.aborted
        ? `Timed out after ${this.timeoutMs} ms.`
        : error instanceof Error
          ? error.message
          : String(error);
      return {
        ...base,
        passed: false,
        score: 0,
        scores: [],
        error: message,
        ms: this.#clock.now() - started,
        toolCalls: 0,
      };
    }
  }

  async #report(arm: string, results: TrialResult[]): Promise<SuiteReport> {
    const order = new Map(this.#cases.map((c, i) => [c.id, i]));
    const sorted = [...results].sort(
      (a, b) => order.get(a.caseId)! - order.get(b.caseId)! || a.trial - b.trial,
    );
    const passes = sorted.filter((r) => r.passed).length;
    return {
      schema: 'tokenfold.evals.report.v1',
      suite: this.name,
      arm,
      casesDigest: await this.digest(),
      cases: this.#cases.length,
      trials: sorted.length,
      passRate: sorted.length === 0 ? 0 : passes / sorted.length,
      ci95: wilsonInterval(passes, sorted.length),
      results: sorted,
    };
  }
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  work.then(
    (v) => {
      signal.removeEventListener('abort', onAbort);
      resolve(v);
    },
    (e: unknown) => {
      signal.removeEventListener('abort', onAbort);
      reject(e);
    },
  );
  return promise;
}
