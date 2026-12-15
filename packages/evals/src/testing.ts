import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';
// Conformance suites for `Scorer` and `Judge` implementations, and a scripted judge. No test
// framework is imported; the cases run in whichever runner the caller uses.

import type { Json } from '@tokenfold/util';
import { EvalsError } from './errors.ts';
import type { EvalCase, Judge, Score, Scorer, Trial } from './types.ts';

export type { ConformanceCase } from '@tokenfold/util/testing';
export { type JudgeRequest, StaticJudge } from './static-judge.ts';

/** A case and trial for a scorer to grade. */
export interface ScorerSample {
  readonly evalCase: EvalCase<Json>;
  readonly trial: Trial;
}

const SAMPLE: ScorerSample = {
  evalCase: { id: 'sample', input: 'Name a search tool.' },
  trial: { output: 'I used search to find a result.', toolCalls: [{ name: 'search' }] },
};

function fail(message: string, cause?: unknown): never {
  throw new EvalsError('conformance_failed', message, cause === undefined ? undefined : { cause });
}

function validScore(score: Score): boolean {
  return (
    typeof score === 'object' &&
    score !== null &&
    typeof score.name === 'string' &&
    score.name !== '' &&
    Number.isFinite(score.score) &&
    score.score >= 0 &&
    score.score <= 1 &&
    typeof score.passed === 'boolean' &&
    (score.graded === 'rule' || score.graded === 'model') &&
    (score.detail === undefined || typeof score.detail === 'string')
  );
}

async function rejectsAborted(start: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
  const controller = new AbortController();
  controller.abort(new EvalsError('conformance_abort', 'Aborted by the conformance suite.'));
  let pending: Promise<unknown>;
  try {
    pending = start(controller.signal);
  } catch {
    return fail('An aborted call must reject, not throw synchronously.');
  }
  try {
    await pending;
  } catch (error) {
    if (error === controller.signal.reason) return;
    fail('An aborted call must reject with the abort reason.', error);
  }
  fail('An aborted call must reject.');
}

/** Checks every `Scorer` should pass. `create` returns a fresh scorer per case. */
export function scorerConformance(
  create: (signal?: AbortSignal) => Scorer<Json> | Promise<Scorer<Json>>,
  sample: ScorerSample = SAMPLE,
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'rejects with the abort reason when the signal is already aborted',
      async run(signal) {
        const scorer = await create(signal);
        signal.throwIfAborted();
        await rejectsAborted((aborted) =>
          scorer.score(structuredClone(sample.evalCase), structuredClone(sample.trial), aborted),
        );
      },
    },
    {
      name: 'grades with a score from 0 to 1 in the documented shape',
      async run(signal) {
        const scorer = await create(signal);
        signal.throwIfAborted();
        if (typeof scorer.name !== 'string' || scorer.name === '')
          fail('A scorer needs a non-empty name.');
        const score = await scorer.score(
          structuredClone(sample.evalCase),
          structuredClone(sample.trial),
          signal,
        );
        if (!validScore(score))
          fail('A score needs a name, a score from 0 to 1, passed, and graded rule or model.');
      },
    },
  ]);
}

/** Checks every `Judge` should pass. `create` returns a fresh judge per case. */
export function judgeConformance(
  create: (signal?: AbortSignal) => Judge | Promise<Judge>,
): ConformanceCase[] {
  const request = { system: 'Answer PASS or FAIL.', user: '<output>\nyes\n</output>' };
  return conformanceCases([
    {
      name: 'rejects with the abort reason when the signal is already aborted',
      async run(signal) {
        const judge = await create(signal);
        signal.throwIfAborted();
        await rejectsAborted((aborted) => judge.judge({ ...request, signal: aborted }));
      },
    },
    {
      name: 'answers a request with text',
      async run(signal) {
        const judge = await create(signal);
        signal.throwIfAborted();
        const reply = await judge.judge({
          ...request,
          signal: signal,
        });
        if (typeof reply !== 'string') fail('A judge must answer with a string.');
      },
    },
  ]);
}
