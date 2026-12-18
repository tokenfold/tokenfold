# @tokenfold/evals

Eval suites for agents, prompts and pipelines. Covers declarative checks, LLM judges that fail
closed, concurrent runs with timeouts, confidence intervals, A/B comparison and reports. The
package depends only on `@tokenfold/util` and works with any subject. Runs unchanged on Node 24+,
Deno, Bun, Cloudflare Workers and browsers.

```sh
pnpm add @tokenfold/evals
```

```ts
import { EvalSuite, MarkdownReporter, ModelJudge, trialFromMessages } from '@tokenfold/evals';

const suite = new EvalSuite({
  name: 'support-answers',
  cases: [
    {
      id: 'refund-policy',
      input: 'Can I get a refund after 40 days?',
      checks: [
        { type: 'contains', text: '30 days' },
        { type: 'tool_called', tool: 'search_policies' },
        { type: 'rubric', rubric: 'Declines politely and points to the 30-day policy.' },
      ],
    },
  ],
  judge: new ModelJudge(graderModel),
  repeat: 5,
  concurrency: 4,
  timeoutMs: 120_000,
});

const report = await suite.run({
  run: async (evalCase, signal) => {
    const result = await agent.run({ messages: [userMessage(evalCase.input)], checkpointer, signal });
    return trialFromMessages(result.messages, { usage: result.usage, end: result.end.reason });
  },
});

console.log(new MarkdownReporter().render(report));
```

A subject is any `{ run(case, signal) → Trial }`. A trial is the final `output` text and the
`toolCalls` made. `trialFromMessages` builds one from an `@tokenfold/agent` run. Pass the call
ids of `tool_end` events with `blocked` as `deniedCallIds` to grade `tool_denied`.

See [Catch a skipped tool call with an eval](../../docs/how-to/evaluate-an-agent.md) for a runnable example that grades the transcript and the file an assistant produces.

## Checks

| Check | Passes when |
|---|---|
| `equals`, `contains`, `not_contains` | The output matches the text (`ignoreCase` optional) |
| `matches` | The output matches a regular expression (flags `i`, `m`, `s`, `u` only; no backreferences or nested unbounded quantifiers such as `(a+)+`; reads the first 20,000 characters) |
| `tool_called`, `tool_not_called`, `tool_denied` | The model requested the tool, omitted it, or requested it and a gate refused it |
| `max_tool_calls` | At most `count` calls were made |
| `trajectory` | The expected tools were called `in_order` (other calls allowed between) or `exact`ly, after `ignore` |
| `rubric` | A judge says the output meets the rubric (`verdict`: PASS/FAIL, or `score` against a `threshold`) |

Checks are validated when the suite is built. Suite-wide `scorers` run on every trial beside each
case's checks. A custom grade needs a boolean `passed`, a finite `score` from 0 to 1, a
nonempty name and a `graded` value of `rule` or `model`. A malformed grade counts as a failed
score and the remaining scorers still run. `TrajectoryScorer` and `LlmJudge` can be used that way, or write your own `Scorer`.

## Judges fail closed

`LlmJudge` fences the rubric, the input and the output as data. It removes every fence tag from
them, repeatedly, so an answer can't close its fence or pose as the rubric. It parses the reply
strictly: a verdict must open with PASS or FAIL standing alone (`PASS/FAIL` or `Pass?` is not one),
and a reply that names both fails. A judge that errors, times out, or answers in any other form
gives a failed score, never a pass. `LlmJudge` times each judgment with its `clock` option
(default `SystemClock`). A `rubric` check with no judge configured also fails. `ModelJudge` adapts any
`@tokenfold/ai` model. Its optional second constructor argument accepts `clock`, `timeoutMs` (60,000), `maxEvents` (100,000), `maxParts` (512) and `maxReplyChars` (1,000,000). Direct judgments reject malformed final replies with `incomplete_judgment`, oversized replies with `judgment_limit`, and missed deadlines with `eval_timeout`.

## Runs

- `maxScorers` limits the combined case checks and suite scorers per trial (default 1,000).
- `maxTrialBytes` limits the combined output, tool calls and optional artifacts to 16 MiB of canonical UTF-8 JSON by default. An oversized trial fails before scoring.
- `maxCases` limits the number of cases captured at construction and defaults to 10,000. Every
  case must be JSON; anything else throws `EvalsError` (`invalid_suite`) before a trial runs.
- Each case runs `repeat` times, at most `concurrency` at once, and each trial is bounded by
  `timeoutMs`. The suite uses its injected clock for both timing and deadlines.
- Reports describe unexpected subject, scorer and clock failures by stage. Timeout messages include the configured duration.
- A trial whose subject throws or times out is recorded as failed, with a safe failure description, and the suite
  carries on. Aborting the run's `signal` stops everything.
- `onResult` sees each result as it lands. It's guarded, so it can't break the run, and the suite
  waits for it at most `observerTimeoutMs` (default 5,000) per result.
- A report gives the pass rate with its Wilson 95% interval, plus `casesDigest`, a sha256 of the
  cases.

## Comparing

`Comparator.compare(control, treatment)` pairs two reports case by case: A/B arms, or a baseline
run against a candidate. It reports each case's delta, `newlyFailing` and `newlyPassing` cases,
and the flags below. A majority reversal requires a strict majority in both arms and a complete pair.

- `no-lift`, `negative`: the treatment didn't improve on, or did worse than, the control
- `control-saturated`, `treatment-saturated`: every case passed in that arm, so the comparison
  can't show more
- `flaky`: a case both passed and failed within one arm
- `incomplete`: a pair is missing a side, has missing or duplicate repeats, has unequal trial counts, or had a trial error

The headline `lift` is withheld (`null`) when the reports ran different cases (the digests
differ), or when any pair is incomplete. A partial comparison overstates what it shows.

`suite.ablate(control, treatment)` runs both arms. It alternates which goes first on each repeat,
so order effects such as warm caches don't favor one arm. It returns both reports and their
comparison.

## Reports

`MarkdownReporter` renders a report or comparison for pull requests and chat. `JsonReporter`
renders JSON for storage.

`suite.digest(signal?)` accepts a cancellation signal when hashing the cases.

## Testing

`@tokenfold/evals/testing` provides `scorerConformance(create, sample?)` and
`judgeConformance(create)`, the checks every `Scorer` and `Judge` should pass (an aborted signal
rejects with its reason; a score is from 0 to 1 in the documented shape; a judge answers with
text), plus `StaticJudge`, a judge that answers from a script and records what it was asked.

`StaticJudge.requests` returns detached request snapshots. Closing or disposing the judge releases retained requests and scripted replies. Later judgments reject with code `closed`.

Conformance cases from `/testing` accept `run(signal?, timeoutMs?)` with a 5,000 ms default deadline per case.

## Prompt cache regression checks

Use `preservesPromptPrefix(previous, next)` with two recorded model requests. It checks
the system prompt, cache routing key, ordered tools and previous messages. Appending messages
passes. Disabling caching or changing the prefix fails. The default comparison budget is
16 MiB of canonical JSON per request, configurable with `maxBytes`. Measure actual cache
reads with provider usage and telemetry.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/evals` | `EvalSuite`, judges, `Comparator`, reporters |
| `@tokenfold/evals/testing` | `StaticJudge`, `scorerConformance`, `judgeConformance` |

## Related

- [Catch a skipped tool call with an eval](../../docs/how-to/evaluate-an-agent.md)
- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
