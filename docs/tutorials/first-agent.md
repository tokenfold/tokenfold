# Run your first tool call

This example answers “How many labels do I need for three boxes?” in two model turns. A
scripted model requests a tool on the first turn and supplies the final answer on the second.
The agent validates the arguments, executes the tool and saves the messages between turns.

## Set up

Use Node 24+ and pnpm. In a tokenfold checkout, run `pnpm install` at the repository root,
then save the code below as `examples/agent/first-agent.ts` and run it from that directory
with `node first-agent.ts`. The example package already declares the dependencies.

In your own project, use an ESM package (`"type": "module"` in `package.json`), configure
the [GitHub Packages registry](../../README.md#install), and install the three packages first.
Save `first-agent.ts` in that project and run the same Node command.

```sh
pnpm add @tokenfold/agent @tokenfold/ai @tokenfold/schema
```

## Run and inspect the result

```ts
import { Agent, FunctionTool, MemoryCheckpointer } from '@tokenfold/agent';
import { messageText, userMessage } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { s } from '@tokenfold/schema';

const countLabels = new FunctionTool({
  name: 'count_labels',
  description: 'Count two shipping labels per box.',
  input: s.object({ boxes: s.integer({ minimum: 1 }) }),
  run: async ({ boxes }) => String(boxes * 2),
});

const model = new ScriptedModel([
  toolCallReply('count_labels', { boxes: 3 }),
  textReply('You need six labels.'),
]);

const agent = new Agent({ model, tools: [countLabels], limits: { maxTurns: 2 } });
const result = await agent.run({
  messages: [userMessage('How many labels do I need for three boxes?')],
  checkpointer: new MemoryCheckpointer(),
  signal: AbortSignal.timeout(10_000),
});

for (const message of result.added) {
  if (message.role === 'tool') console.log('Tool returned:', messageText(message));
}
console.log('Final reply:', messageText(result.added.at(-1)!));
console.log('End reason:', result.end.reason);
```

```text
Tool returned: 6
Final reply: You need six labels.
End reason: complete
```

Change `boxes: 3` to `boxes: 4` in the scripted call and run it again. The tool returns
`8`. The final reply still says six because `textReply` supplies a fixed sentence. To have a
model interpret the tool result, pass a [provider model](../../packages/ai/README.md) to the same
`Agent` constructor.

The checkpointer keeps messages in memory for this run. To accept a follow-up question with the
previous conversation in context, [carry the conversation across prompts](conversations.md).
