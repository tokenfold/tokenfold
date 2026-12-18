# Approve a write before it changes the workspace

The release-notes assistant can read the changelog on its own. Its policy escalates
`write_file` to an approver. Run the same prompt against two fresh workspaces and change
only the approver's answer. Inspect the decision log, the tool result in the next model
request, and the file itself.

## Run both decisions

From a tokenfold checkout with Node 24+, run `pnpm install` at the repository root.
Save this as `examples/agent/approval.ts` and run `node examples/agent/approval.ts`
from the root. Both models are scripted and run offline.

```ts
import { messageText } from '@tokenfold/ai';
import { createAssistant, scriptedModel } from './src/index.ts';

for (const approved of [true, false]) {
  const model = scriptedModel();
  const assistant = await createAssistant({
    model,
    approver: {
      approve: async () => ({
        approved,
        approver: 'reviewer',
        reason: approved ? 'Ready to publish.' : 'Needs another review.',
        at: Date.now(),
      }),
    },
  });
  await using harness = assistant.harness;
  const signal = AbortSignal.timeout(10_000);
  await harness.prompt('Write release notes for this release.', signal);

  const write = assistant.records().find(record => record.request.tool === 'write_file');
  const reply = model.requests.at(-1)?.messages.find(
    message => message.role === 'tool' && message.callId === write?.request.callId,
  );
  if (!write || !reply) throw new Error('Missing write decision or tool result.');

  console.log('Decision:', write.final, write.finalCode);
  console.log('Tool result:', messageText(reply));
  console.log('File exists:', (await assistant.workspace.stat('RELEASE_NOTES.md')) !== null);
}
```

```text
Decision: allow approved
Tool result: Wrote 125 bytes to RELEASE_NOTES.md.
File exists: true
Decision: deny approval_declined
Tool result: Not run: the approver declined write_file.
File exists: false
```

## Where the decision takes effect

The [assistant setup](../../examples/agent/src/assistant.ts) passes a `PolicyApprover` to
the `Enforcer`. Its `writes-need-approval` rule matches both `write_file` and `edit_file`.
`EnforcerToolPolicy` connects the enforcer to the harness, which checks the call before
the workspace tool runs. The decision record's `request.callId` identifies the matching
tool result even when the transcript contains several calls.

The scripted model gives the same closing sentence in both runs. To display the outcome
of the write, use the decision and tool result. To grade what the assistant actually
produced, [check the file in an eval](evaluate-an-agent.md).
