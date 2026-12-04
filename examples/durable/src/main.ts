// Runs the refund assistant through a crash and a restart, and prints what happened.
//
//   node examples/durable/src/main.ts       (also: deno run -A …, bun …)

import { type Message, messageText } from '@tokenfold/ai';
import { Crash, Payments, RefundProcess, Storage } from './refunds.ts';
import { scriptedModel } from './scripted.ts';

const model = scriptedModel();
const payments = new Payments([{ id: 'A-1001', total: 120 }]);
const storage = new Storage();
const request = 'req-7f3a';
const prompt = 'Refund $40 on order A-1001; the item arrived damaged.';

// The process dies after the refund went through, before its result was saved.
storage.crashOnceBefore((m) => m.role === 'tool' && m.callId === 'c2');
const first = new RefundProcess({ model, payments, storage });
try {
  await first.prompt(request, prompt, AbortSignal.timeout(60_000));
} catch (error) {
  if (!(error instanceof Crash)) throw error;
  console.log(`Crash: ${error.message}\n`);
}

// A new process picks the same request up from storage.
const second = new RefundProcess({ model, payments, storage });
const summary = await second.prompt(request, prompt, AbortSignal.timeout(60_000));
console.log(`Resumed: ended ${summary.end.reason}, ${summary.added} messages added.\n`);

// The client retries the request; the recorded result comes back without asking the model.
const asked = model.requests.length;
await new RefundProcess({ model, payments, storage }).prompt(
  request,
  prompt,
  AbortSignal.timeout(60_000),
);
console.log(`Retried request: model asked ${model.requests.length - asked} more times.\n`);

console.log('Conversation:');
for (const message of storage.messages) console.log(`  ${describe(message)}`);
console.log(`\nRefunds that moved money: ${payments.executed}`);

function describe(message: Message): string {
  if (message.role === 'tool') {
    const text = messageText(message).split('\n')[0]!.slice(0, 90);
    return `${message.isError ? '✗' : '✓'} ${message.callId}: ${text}`;
  }
  const calls = message.content.flatMap((p) => (p.type === 'tool_call' ? [`${p.name}()`] : []));
  return `${message.role}: ${calls.length > 0 ? calls.join(', ') : messageText(message)}`;
}
