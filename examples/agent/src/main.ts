// Runs the example assistant once and prints what happened.
//
//   node examples/agent/src/main.ts       (also: deno run -A …, bun …)
//
// With CF_ACCOUNT_ID and CF_API_TOKEN set, it uses a Workers AI model through Cloudflare's AI REST
// API (CF_MODEL picks another, such as 'anthropic/claude-sonnet-4-5' through AI Gateway). Without
// them it uses a scripted model and runs offline.

import process from 'node:process';
import { type Model, messageText } from '@tokenfold/ai';
import { CloudflareAiModel } from '@tokenfold/ai/cloudflare';
import { createAssistant } from './assistant.ts';
import { scriptedModel } from './scripted.ts';

const { CF_ACCOUNT_ID, CF_API_TOKEN, CF_MODEL } = process.env;
const model: Model =
  CF_ACCOUNT_ID && CF_API_TOKEN
    ? new CloudflareAiModel({
        accountId: CF_ACCOUNT_ID,
        apiToken: CF_API_TOKEN,
        model: CF_MODEL ?? '@cf/moonshotai/kimi-k2.6',
      })
    : scriptedModel();

const assistant = await createAssistant({ model, userName: 'Ada' });
const result = await assistant.harness.prompt(
  'Write release notes for this release.',
  AbortSignal.timeout(180_000),
);

console.log(
  `Model: ${model.id}  ·  ended: ${result.end.reason}  ·  tokens in/out: ${result.usage.inputTokens}/${result.usage.outputTokens}\n`,
);
console.log(`Answer:\n${messageText(result.added.at(-1)!)}\n`);
for (const message of result.added) {
  if (message.role !== 'tool') continue;
  const text = messageText(message).split('\n')[0]!.slice(0, 100);
  console.log(`  ${message.isError ? '✗' : '✓'} ${message.callId}: ${text}`);
}

console.log('\nPolicy decisions:');
for (const record of assistant.records()) {
  console.log(`  ${record.final.padEnd(5)} ${record.request.tool.padEnd(22)} ${record.finalCode}`);
}

console.log(
  `\nRELEASE_NOTES.md:\n${await assistant.workspace.read('RELEASE_NOTES.md').catch(() => '(not written)')}`,
);

await assistant.tracer.flush();
const spans = assistant.traces.batches.flatMap((batch) => batch.spans);
console.log(
  `Telemetry: ${spans.length} spans — ${[...new Set(spans.map((s) => s.name))].join(', ')}`,
);
