import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ScriptedModel, textReply } from '@tokenfold/ai/testing';
import {
  type ConformanceCase,
  judgeConformance,
  StaticJudge,
  scorerConformance,
} from '@tokenfold/evals/testing';
import { type Json, ManualClock } from '@tokenfold/util';
import {
  CheckScorer,
  EvalSuite,
  EvalsError,
  type Judge,
  LlmJudge,
  ModelJudge,
  type Subject,
  TrajectoryScorer,
  validateCheck,
} from '../src/index.ts';

const signal = (): AbortSignal => new AbortController().signal;
const correct: Subject = { run: async () => ({ output: 'Paris', toolCalls: [] }) };

async function runAll(cases: readonly ConformanceCase[]): Promise<void> {
  for (const c of cases) await c.run(signal());
}

describe('suite cases must be JSON', () => {
  for (const [label, input] of [
    ['a bigint', 1n],
    ['a function', () => 'value'],
    ['a non-finite number', Number.NaN],
    ['a Map', new Map([['a', 1]])],
  ] as const) {
    it(`rejects a case whose input holds ${label}`, () => {
      assert.throws(
        () => new EvalSuite({ name: 'x', cases: [{ id: 'a', input: input as unknown as Json }] }),
        (e: unknown) => e instanceof EvalsError && e.code === 'invalid_suite',
      );
    });
  }
});

describe('result observer time limit', () => {
  it('stops waiting for an observer that never settles', async () => {
    const clock = new ManualClock();
    let calls = 0;
    const running = new EvalSuite({
      name: 'slow observer',
      cases: [{ id: 'a', input: 'q' }],
      repeat: 2,
      concurrency: 1,
      observerTimeoutMs: 50,
      clock,
    }).run(correct, {
      onResult: () => {
        calls++;
        return new Promise<void>(() => {});
      },
    });
    for (let i = 0; i < 20 && calls < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      clock.advance(50);
    }
    const report = await running;
    assert.equal(report.trials, 2);
    assert.equal(calls, 2);
  });

  it('validates observerTimeoutMs', () => {
    assert.throws(
      () => new EvalSuite({ name: 'x', cases: [{ id: 'a', input: '' }], observerTimeoutMs: 0 }),
      RangeError,
    );
  });
});

describe('matches checks refuse slow patterns', () => {
  for (const pattern of [
    '(a+)+$',
    '(a*)*b',
    '(\\w+\\s?)*$',
    '(x{1,})+',
    '(a)\\1',
    '(?<n>a)\\k<n>',
  ]) {
    it(`rejects ${pattern}`, () => {
      assert.throws(
        () => validateCheck({ type: 'matches', pattern }),
        (e: unknown) => e instanceof EvalsError && e.code === 'invalid_check',
      );
    });
  }
  it('still accepts ordinary patterns', () => {
    for (const pattern of ['^\\d{3}$', '(ab)+', '[(a+)+]', '\\(a+\\)+', 'colou?r', '(a|b)?c+']) {
      validateCheck({ type: 'matches', pattern });
    }
  });
});

describe('judge verdicts', () => {
  const verdict = async (answer: string): Promise<boolean> =>
    (
      await new LlmJudge({ judge: new StaticJudge(answer), rubric: 'R' }).score(
        { id: 'c', input: 'q' },
        { output: 'x', toolCalls: [] },
        signal(),
      )
    ).passed;

  it('fails closed on ambiguous verdicts', async () => {
    for (const answer of [
      'PASS/FAIL: FAIL',
      'Pass? No. FAIL',
      'PASS: actually FAIL',
      'PASSED',
      'PASS. Though some would say FAIL.',
    ]) {
      assert.equal(await verdict(answer), false, answer);
    }
  });

  it('accepts a clean verdict token', async () => {
    for (const answer of ['PASS', '**PASS** — polite.', 'pass: ok', '"PASS". Good.']) {
      assert.equal(await verdict(answer), true, answer);
    }
  });
});

describe('LlmJudge clock', () => {
  it('times a judgment with the injected clock', async () => {
    const clock = new ManualClock();
    const judge: Judge = { judge: () => new Promise<string>(() => {}) };
    const pending = new LlmJudge({ judge, rubric: 'R', timeoutMs: 1000, clock }).score(
      { id: 'c', input: 'q' },
      { output: 'x', toolCalls: [] },
      signal(),
    );
    await new Promise((resolve) => setTimeout(resolve, 1));
    clock.advance(1000);
    const grade = await pending;
    assert.equal(grade.passed, false);
  });

  it('validates the clock', () => {
    assert.throws(
      () => new LlmJudge({ judge: new StaticJudge('PASS'), rubric: 'R', clock: {} as never }),
      TypeError,
    );
  });
});

describe('conformance', () => {
  it('passes the built-in scorers', async () => {
    const judge = new StaticJudge('PASS — fine.');
    await runAll(scorerConformance(() => new CheckScorer({ type: 'contains', text: 'a' })));
    await runAll(scorerConformance(() => new CheckScorer({ type: 'rubric', rubric: 'R' })));
    await runAll(
      scorerConformance(() => new CheckScorer({ type: 'rubric', rubric: 'R' }, { judge })),
    );
    await runAll(scorerConformance(() => new TrajectoryScorer(['search'])));
    await runAll(scorerConformance(() => new LlmJudge({ judge, rubric: 'R' })));
    await runAll(
      scorerConformance(
        () => new LlmJudge({ judge: new StaticJudge('SCORE: 70'), rubric: 'R', scale: 'score' }),
      ),
    );
  });

  it('passes the built-in judges', async () => {
    await runAll(judgeConformance(() => new StaticJudge('PASS')));
    await runAll(
      judgeConformance(() => new ModelJudge(new ScriptedModel(() => textReply('PASS — ok.')))),
    );
  });

  it('catches a scorer that ignores cancellation or grades out of range', async () => {
    const lax = scorerConformance(() => ({
      name: 'lax',
      score: async () => ({ name: 'lax', score: 2, passed: true, graded: 'rule' as const }),
    }));
    const failures = await Promise.allSettled(lax.map((c) => c.run(signal())));
    assert.ok(failures.every((f) => f.status === 'rejected'));
  });

  it('catches a judge that ignores cancellation', async () => {
    const lax = judgeConformance(() => ({ judge: async () => 'PASS' }));
    const failures = await Promise.allSettled(lax.map((c) => c.run(signal())));
    assert.ok(failures.some((f) => f.status === 'rejected'));
  });

  it('StaticJudge records requests and replies in turn', async () => {
    const judge = new StaticJudge(['PASS', 'FAIL']);
    const request = { system: 's', user: 'u', signal: signal() };
    assert.equal(await judge.judge(request), 'PASS');
    assert.equal(await judge.judge(request), 'FAIL');
    assert.equal(await judge.judge(request), 'FAIL');
    assert.equal(judge.requests.length, 3);
    assert.throws(() => new StaticJudge([]), TypeError);
  });
});

it('rejects malformed judge text instead of coercing a verdict', async () => {
  const judge = new ModelJudge({
    async *stream() {
      yield {
        type: 'done',
        message: { content: [{ type: 'text', text: ['PASS'] as unknown as string }] },
      };
    },
  });
  await assert.rejects(judge.judge({ user: 'q', system: 'grade', signal: signal() }), {
    code: 'incomplete_judgment',
  });
});

it('bounds events, parts and text in a direct model judgment', async () => {
  const message = {
    content: [
      { type: 'text', text: 'P' },
      { type: 'text', text: 'ASS' },
    ],
  };
  const model = {
    async *stream() {
      yield { type: 'text' };
      yield { type: 'done', message };
    },
  };
  const request = { system: 'grade', user: 'q', signal: signal() };
  const limits = { maxEvents: 2, maxParts: 2, maxReplyChars: 4 };
  assert.equal(await new ModelJudge(model, limits).judge(request), 'PASS');
  for (const options of [{ maxEvents: 1 }, { maxParts: 1 }, { maxReplyChars: 3 }]) {
    await assert.rejects(new ModelJudge(model, options).judge(request), { code: 'judgment_limit' });
  }
});

it('times out a direct judgment and releases an uncooperative iterator', async () => {
  const clock = new ManualClock();
  const read = Promise.withResolvers<IteratorResult<{ type: string }>>();
  const cleanup = Promise.withResolvers<IteratorResult<{ type: string }>>();
  let closed = false;
  let received: AbortSignal | undefined;
  const judge = new ModelJudge(
    {
      stream(request) {
        received = request.signal;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: () => read.promise,
              return: () => {
                closed = true;
                return cleanup.promise;
              },
            };
          },
        };
      },
    },
    { clock, timeoutMs: 5 },
  );
  const controller = new AbortController();
  const pending = judge.judge({ system: 'grade', user: 'q', signal: controller.signal });
  clock.advance(5);
  const fallback = setTimeout(() => controller.abort(), 250);
  try {
    await assert.rejects(pending, { code: 'eval_timeout' });
    assert.equal(closed, true);
    assert.equal(received?.aborted, true);
    assert.equal(clock.pending, 0);
  } finally {
    clearTimeout(fallback);
    read.resolve({ done: true, value: undefined });
    cleanup.resolve({ done: true, value: undefined });
  }
});

it('isolates StaticJudge history and releases it when disposed', async () => {
  const judge = new StaticJudge('PASS');
  const request = { system: 's', user: 'u', signal: signal() };
  await judge.judge(request);
  Reflect.set(judge.requests[0]!, 'user', 'edited');
  assert.equal(judge.requests[0]?.user, 'u');
  await judge[Symbol.asyncDispose]();
  assert.deepEqual(judge.requests, []);
  await assert.rejects(judge.judge(request), { code: 'closed' });
});

it('bounds combined case checks and suite scorers', () => {
  const check = { type: 'contains' as const, text: 'Paris' };
  const options = {
    name: 'bounded',
    cases: [{ id: 'one', input: 'q', checks: [check] }],
    scorers: [new CheckScorer(check)],
  };
  assert.throws(() => new EvalSuite({ ...options, maxScorers: 1 }), RangeError);
  assert.doesNotThrow(() => new EvalSuite({ ...options, maxScorers: 2 }));
});

it('refuses to score a trial that exceeds its byte budget', async () => {
  const suite = new EvalSuite({
    name: 'bounded',
    cases: [{ id: 'one', input: 'q' }],
    maxTrialBytes: 48,
  });
  const report = await suite.run({ run: async () => ({ output: '界'.repeat(20), toolCalls: [] }) });
  assert.equal(report.results[0]?.passed, false);
  assert.equal((await suite.run(correct)).results[0]?.passed, true);
});

it('stops waiting for a evals conformance fixture on cancellation', async () => {
  const opening = Promise.withResolvers<never>();
  const controller = new AbortController();
  const pending = judgeConformance(() => opening.promise)[0]!.run(controller.signal);
  controller.abort();
  opening.reject(new Error('late fixture failure'));
  await assert.rejects(pending, (error) => error === controller.signal.reason);
});
