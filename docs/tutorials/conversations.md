# Carry a conversation across prompts

Use one `Harness` and one `SessionStore` per conversation. Each prompt reads the saved history,
appends the user's message and saves the agent's replies. The application
only supplies the new question.

## See what the model receives

In a tokenfold checkout, run `pnpm install` at the repository root. Save the following as
`examples/agent/conversation.ts` and run `node examples/agent/conversation.ts` from the
root with Node 24+. In your own ESM project, configure the [package registry](../../README.md#install)
and install `@tokenfold/ai` and `@tokenfold/harness`.

```ts
import { messageText } from '@tokenfold/ai';
import { ScriptedModel, textReply } from '@tokenfold/ai/testing';
import { Harness, MemorySessionStore } from '@tokenfold/harness';

const store = new MemorySessionStore();
const model = new ScriptedModel([
  textReply('I will use the name Cedar.'),
  textReply('Cedar.'),
]);

await using conversation = new Harness({
  agent: { model, limits: { maxTurns: 1 } },
  store,
});

await conversation.prompt('Call this shipment Cedar.', AbortSignal.timeout(10_000));
await conversation.prompt('What did we call it?', AbortSignal.timeout(10_000));

console.log('Second model request');
for (const message of model.requests[1]!.messages) {
  console.log(message.role, messageText(message));
}
console.log('Saved messages:', (await store.read()).length);
```

```text
Second model request
user Call this shipment Cedar.
assistant I will use the name Cedar.
user What did we call it?
Saved messages: 4
```

The second request contains both sides of the first exchange. After the second reply,
the store contains all four messages. The scripted replies make the run repeatable, and
`model.requests` lets you inspect the history independently of what those replies say.

## Handle another message while a prompt runs

| When a message arrives | Method | What the caller can await |
|---|---|---|
| The conversation is idle | `prompt(input, signal)` | The result of the new run. A concurrent call rejects with `busy`. |
| A run is active and the message should start its own run | `followUp(input, signal)` | A separate result after earlier prompts finish. |
| The message should change the current run | `steer(input)` | Delivery between turns. If the run ends before delivery, the promise rejects. |

## Keep a conversation after restart

`MemorySessionStore` lives in the current process. To reopen a conversation after a
restart, implement `SessionStore` over persistent storage and bind the store instance to
that conversation's ID. Create a new harness with that store when the next question
arrives. The harness reads the saved history on each prompt. Check a store implementation
with `sessionStoreConformance` from `@tokenfold/harness/testing`.

If the process can stop after an external action succeeds but before its result is saved,
see the [refund recovery example](../how-to/recover-a-refund.md).
It shows how the application checks an interrupted refund and handles a retried request.
