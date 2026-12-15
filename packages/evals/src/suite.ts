import {
  type Clock,
  canonicalJson,
  copyJson,
  type Digest,
  type Json,
  raceAbort,
  requireInteger,
  requireNumber,
  requireString,
  SystemClock,
  sha256,
} from '@tokenfold/util';
import { CheckScorer } from './checks.ts';
import { Comparator } from './comparator.ts';
import { EvalDeadline } from './deadline.ts';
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
  Trial,
  TrialResult,
} from './types.ts';

export interface EvalSuiteOptions<I extends Json> {
  readonly name: string;
  readonly cases: readonly EvalCase<I>[];
  /** Maximum indexed cases captured by the suite. Defaults to 10,000. */
  readonly maxCases?: number;
  readonly maxScorers?: number;
  readonly maxTrialBytes?: number;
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
  /** Longest wait for `onResult` per result; a slower observer is left behind. Defaults to 5 s. */
  readonly observerTimeoutMs?: number;
  readonly clock?: Clock;
}

export interface RunOptions {
  /** Names the arm in the report. Defaults to `default`. */
  readonly arm?: string;
  readonly signal?: AbortSignal;
  /**
   * Sees each result as it lands. Guarded: a throw cannot change the run, and the suite waits for
   * it at most `observerTimeoutMs`.
   */
  readonly onResult?: (result: TrialResult) => void | Promise<void>;
}

/** Both arms of an ablation and their comparison. */
export interface Ablation {
  readonly control: SuiteReport;
  readonly treatment: SuiteReport;
  readonly comparison: Comparison;
}

function validateTrial(trial: Trial): void {
  if (typeof trial?.output !== 'string' || !Array.isArray(trial.toolCalls))
    throw new EvalsError('invalid_trial', 'A subject must return { output, toolCalls }.');
  for (const call of trial.toolCalls) {
    if (
      typeof call?.name !== 'string' ||
      !call.name ||
      (call.error !== undefined && typeof call.error !== 'boolean') ||
      (call.denied !== undefined && typeof call.denied !== 'boolean')
    )
      throw new EvalsError('invalid_trial', 'A tool call needs a name and boolean status flags.');
  }
  if (trial.usage !== undefined) {
    const usage = trial.usage;
    requireInteger(usage.inputTokens, 'usage.inputTokens');
    requireInteger(usage.outputTokens, 'usage.outputTokens');
    if (usage.cachedInputTokens !== undefined)
      requireInteger(usage.cachedInputTokens, 'usage.cachedInputTokens');
    if (usage.reasoningTokens !== undefined)
      requireInteger(usage.reasoningTokens, 'usage.reasoningTokens');
  }
  if (trial.costUsd !== undefined)
    requireNumber(trial.costUsd, 'costUsd', { min: 0, max: Number.MAX_VALUE });
  if (trial.ms !== undefined) requireNumber(trial.ms, 'ms', { min: 0, max: Number.MAX_VALUE });
}

/**
 * A set of cases to run a subject against. Each case runs `repeat` times, at most `concurrency` at
 * once, each trial bounded by `timeoutMs`. A trial that throws or times out is recorded as failed
 * with a safe failure description, and the suite carries on. Aborting `signal` stops the whole run.
 */
export class EvalSuite<I extends Json = string> {
  readonly name: string;
  readonly repeat: number;
  readonly concurrency: number;
  readonly timeoutMs: number;
  readonly observerTimeoutMs: number;
  readonly #maxTrialBytes: number;
  readonly #cases: readonly EvalCase<I>[];
  readonly #scorers: readonly Scorer<I>[];
  readonly #checkScorers: ReadonlyMap<string, readonly CheckScorer[]>;
  readonly #clock: Clock;

  constructor(options: EvalSuiteOptions<I>) {
    this.name = requireString(options.name, 'name', { maxLength: 200 });
    const cases = options.cases;
    const maxCases = requireInteger(options.maxCases ?? 10_000, 'maxCases', { min: 1 });
    const count = Array.isArray(cases) ? cases.length : 0;
    if (!Number.isSafeInteger(count) || count < 1)
      throw new EvalsError('invalid_suite', 'A suite needs at least one case.');
    if (count > maxCases)
      throw new EvalsError('invalid_suite', `A suite holds at most ${maxCases} cases.`);
    this.#maxTrialBytes = requireInteger(
      options.maxTrialBytes ?? 16 * 1024 * 1024,
      'maxTrialBytes',
      { min: 1 },
    );
    const maxScorers = requireInteger(options.maxScorers ?? 1000, 'maxScorers');
    const scorers = options.scorers ?? [];
    if (!Array.isArray(scorers)) throw new TypeError('scorers must be an array.');
    const scorerCount = scorers.length;
    if (scorerCount > maxScorers) throw new RangeError('Too many suite scorers.');
    const ids = new Set<string>();
    const checks = new Map<string, CheckScorer[]>();
    this.#cases = Array.from({ length: count }, (_, index): EvalCase<I> => {
      try {
        return copyJson(cases[index] as unknown as Json) as unknown as EvalCase<I>;
      } catch (cause) {
        throw new EvalsError('invalid_suite', 'A suite case is not valid JSON.', { cause });
      }
    });
    for (const c of this.#cases) {
      requireString(c?.id, 'case.id', { maxLength: 200 });
      if (ids.has(c.id)) throw new EvalsError('invalid_suite', `Duplicate case id: ${c.id}.`);
      ids.add(c.id);
      if (scorerCount + (c.checks?.length ?? 0) > maxScorers)
        throw new RangeError('Too many scorers for the case.');
      checks.set(
        c.id,
        (c.checks ?? []).map(
          (check) =>
            new CheckScorer(check, options.judge === undefined ? {} : { judge: options.judge }),
        ),
      );
    }
    this.#checkScorers = checks;
    this.#scorers = Array.from({ length: scorerCount }, (_, index) => scorers[index]!);
    for (const scorer of this.#scorers) {
      requireString(scorer?.name, 'scorer.name');
      if (typeof scorer.score !== 'function') throw new TypeError('A scorer needs a score method.');
    }
    this.repeat = requireInteger(options.repeat ?? 1, 'repeat', { min: 1, max: 1000 });
    this.concurrency = requireInteger(options.concurrency ?? 4, 'concurrency', {
      min: 1,
      max: 256,
    });
    this.timeoutMs = requireInteger(options.timeoutMs ?? 300_000, 'timeoutMs', { min: 1 });
    this.observerTimeoutMs = requireInteger(
      options.observerTimeoutMs ?? 5000,
      'observerTimeoutMs',
      { min: 1 },
    );
    const clock = options.clock ?? new SystemClock();
    if (typeof clock?.now !== 'function' || typeof clock.sleep !== 'function')
      throw new TypeError('clock must be a Clock.');
    this.#clock = clock;
  }

  get cases(): readonly EvalCase<I>[] {
    return structuredClone(this.#cases);
  }

  /** sha256 of the cases as canonical JSON. */
  async digest(signal?: AbortSignal): Promise<Digest> {
    signal?.throwIfAborted();
    return sha256(canonicalJson(this.#cases as unknown as Json), signal);
  }

  /** Runs every case `repeat` times and reports. */
  async run(subject: Subject<I>, options: RunOptions = {}): Promise<SuiteReport> {
    const arm = options.arm ?? 'default';
    const rounds = Array.from({ length: this.repeat }, (_, i) => i);
    const results = await this.#trials(subject, arm, rounds, options);
    return this.#report(arm, results, options.signal);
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
    const controlReport = await this.#report('control', c, options.signal);
    const treatmentReport = await this.#report('treatment', t, options.signal);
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
        await this.#observe(options, result, signal);
        results.push(result);
      }
    };
    await Promise.all(Array.from({ length: Math.min(count, this.concurrency) }, work));
    signal.throwIfAborted();
    return results;
  }

  /** Calls `onResult`, waiting at most `observerTimeoutMs`. Never throws unless the run aborts. */
  async #observe(options: RunOptions, result: TrialResult, signal: AbortSignal): Promise<void> {
    const stop = new AbortController();
    const waiting = AbortSignal.any([signal, stop.signal]);
    try {
      const observer = options.onResult;
      if (observer === undefined) return;
      const called = Promise.resolve(observer.call(options, structuredClone(result)));
      called.catch(() => undefined);
      const expired = this.#clock.sleep(this.observerTimeoutMs, waiting).then(
        () => undefined,
        () => undefined,
      );
      await raceAbort(Promise.race([called, expired]), signal);
    } catch {
      signal.throwIfAborted();
    } finally {
      stop.abort();
    }
  }

  async #trial(
    subject: Subject<I>,
    arm: string,
    evalCase: EvalCase<I>,
    round: number,
    outer: AbortSignal,
  ): Promise<TrialResult> {
    const deadline = new EvalDeadline(this.#clock, this.timeoutMs, outer);
    const { signal } = deadline;
    let failure = 'The subject failed.';
    const base = { suite: this.name, arm, caseId: evalCase.id, trial: round };
    try {
      deadline.check();
      const output = await raceAbort(subject.run(structuredClone(evalCase), signal), signal);
      deadline.check();
      failure = 'The subject returned an invalid trial.';
      const { output: text, toolCalls, artifacts, ...metadata } = output;
      const content = {
        output: text,
        toolCalls,
        ...(artifacts === undefined ? {} : { artifacts }),
      };
      const copied = copyJson(content as unknown as Json, {
        maxBytes: this.#maxTrialBytes,
      }) as unknown as typeof content;
      const trial: Trial = { ...structuredClone(metadata), ...copied };
      try {
        validateTrial(trial);
      } catch (error) {
        // Only the built-in checks on the detached trial supply report text.
        if (error instanceof EvalsError || error instanceof RangeError) failure = error.message;
        throw error;
      }

      const scorers: readonly Scorer<I>[] = [
        ...(this.#checkScorers.get(evalCase.id) ?? []),
        ...this.#scorers,
      ];
      const scores: Score[] = [];
      for (const scorer of scorers) {
        let detail = 'The scorer failed.';
        try {
          const score = await raceAbort(
            scorer.score(structuredClone(evalCase), structuredClone(trial), signal),
            signal,
          );
          deadline.check();
          detail = 'The scorer returned an invalid grade.';
          const grade: Score = structuredClone(score);
          if (
            typeof grade?.name !== 'string' ||
            !grade.name ||
            !Number.isFinite(grade.score) ||
            grade.score < 0 ||
            grade.score > 1 ||
            typeof grade.passed !== 'boolean' ||
            (grade.graded !== 'rule' && grade.graded !== 'model') ||
            (grade.detail !== undefined && typeof grade.detail !== 'string')
          )
            throw new EvalsError('invalid_score', 'The scorer returned an invalid grade.');
          scores.push({
            name: grade.name,
            score: grade.score,
            passed: grade.passed,
            graded: grade.graded,
            ...(grade.detail === undefined ? {} : { detail: grade.detail }),
          });
        } catch {
          deadline.check();
          scores.push({
            name: scorer.name,
            score: 0,
            passed: false,
            graded: 'rule',
            detail,
          });
        }
      }
      const elapsed = deadline.check();
      const score =
        scores.length === 0 ? 1 : scores.reduce((n, s) => n + s.score, 0) / scores.length;
      return {
        ...base,
        passed: scores.every((s) => s.passed),
        score,
        scores,
        ...(trial.usage === undefined
          ? {}
          : {
              usage: {
                inputTokens: trial.usage.inputTokens,
                outputTokens: trial.usage.outputTokens,
                ...(trial.usage.cachedInputTokens === undefined
                  ? {}
                  : { cachedInputTokens: trial.usage.cachedInputTokens }),
                ...(trial.usage.reasoningTokens === undefined
                  ? {}
                  : { reasoningTokens: trial.usage.reasoningTokens }),
              },
            }),
        ...(trial.costUsd === undefined ? {} : { costUsd: trial.costUsd }),
        ms: trial.ms ?? elapsed,
        toolCalls: trial.toolCalls.length,
      };
    } catch {
      const ms = deadline.measure();
      outer.throwIfAborted();
      return {
        ...base,
        passed: false,
        score: 0,
        scores: [],
        error: deadline.failure ?? failure,
        ms,
        toolCalls: 0,
      };
    } finally {
      deadline.close();
    }
  }

  async #report(arm: string, results: TrialResult[], signal?: AbortSignal): Promise<SuiteReport> {
    signal?.throwIfAborted();
    const digest = this.digest(signal);
    const casesDigest = await (signal ? raceAbort(digest, signal) : digest);
    signal?.throwIfAborted();
    const order = new Map(this.#cases.map((c, i) => [c.id, i]));
    const sorted = [...results].sort(
      (a, b) => order.get(a.caseId)! - order.get(b.caseId)! || a.trial - b.trial,
    );
    const passes = sorted.filter((r) => r.passed).length;
    return {
      schema: 'tokenfold.evals.report.v1',
      suite: this.name,
      arm,
      casesDigest,
      cases: this.#cases.length,
      trials: sorted.length,
      passRate: sorted.length === 0 ? 0 : passes / sorted.length,
      ci95: wilsonInterval(passes, sorted.length),
      results: sorted,
    };
  }
}
