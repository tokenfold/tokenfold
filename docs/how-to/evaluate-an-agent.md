# Catch a skipped tool call with an eval

A release-notes assistant can say “I wrote RELEASE_NOTES.md” even when it never opened
the file. Run the same eval against two scripted models. Both mention the right filename.
Only one uses the tools and produces the file.

## Run the comparison offline

In a tokenfold checkout, use Node 24+ and run `pnpm install` at the repository root.
Save this as `examples/evals/compare.ts` and run `node examples/evals/compare.ts` from
the root. The example uses workspace fixtures and requires no provider credentials.

```ts
import { ScriptedModel, textReply } from '@tokenfold/ai/testing';
import { scriptedModel } from '@tokenfold-examples/agent';
import { runSuite } from './src/suite.ts';

const baseline = await runSuite(scriptedModel, { repeat: 1 });
const candidate = await runSuite(
  () => new ScriptedModel([textReply('I wrote RELEASE_NOTES.md.')]),
  { repeat: 1 },
);

for (const [label, report] of [['baseline', baseline], ['candidate', candidate]] as const) {
  const trial = report.results[0]!;
  console.log(label, trial.passed ? 'PASS' : 'FAIL', trial.toolCalls, 'tool calls');
  for (const score of trial.scores) {
    if (!score.passed) console.log(' ', score.name, score.detail ?? '');
  }
}
```

## Read the failure

```text
baseline PASS 5 tool calls
candidate FAIL 0 tool calls
  tool_called skill called 0 time(s)
  tool_called write_file called 0 time(s)
  trajectory missing: skill, read_file, write_file
  release-notes-written
```

| Failed score | What it tells you in this run |
|---|---|
| `tool_called` (twice) | The model requested neither `skill` nor `write_file`. The score details name each missing tool. |
| `trajectory` | The trace is missing the expected sequence of `skill`, `read_file` and `write_file`. |
| `release-notes-written` | The workspace contained no release notes with a `## Fixed` heading. |

The candidate passes the `contains` check because its answer names the file. A
`tool_called` check counts a requested call even if execution fails. The file check
reads the workspace after the run, so it can catch a failed write even when the tool
name and the final answer look right.

## Adapt the suite to your agent

The [release-notes suite](../../examples/evals/src/suite.ts) defines the prompt, the expected
calls and the file check. Give each trial a fresh assistant and workspace so a file left by
a previous trial cannot make the next one pass. Forward the trial's `signal` to the agent.

For a task that changes application state, read the resulting file or record in the
subject's `run` method, attach it to `trial.artifacts`, and grade it in a custom scorer.
Use the built-in checks for the answer text and call sequence. The [evals package
reference](../../packages/evals/README.md) lists the checks and report formats.
