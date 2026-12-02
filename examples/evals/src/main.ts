// Runs the eval suite over the example assistant and prints a Markdown report.
//
//   node examples/evals/src/main.ts       (also: deno run -A …, bun …)
//
// With CF_ACCOUNT_ID and CF_API_TOKEN set, trials use a Workers AI model; otherwise the scripted
// model, which passes every check.

import process from 'node:process';
import type { Model } from '@tokenfold/ai';
import { CloudflareAiModel } from '@tokenfold/ai/cloudflare';
import { MarkdownReporter } from '@tokenfold/evals';
import { scriptedModel } from '@tokenfold-examples/agent';
import { runSuite } from './suite.ts';

const { CF_ACCOUNT_ID, CF_API_TOKEN, CF_MODEL } = process.env;
const createModel = (): Model =>
  CF_ACCOUNT_ID && CF_API_TOKEN
    ? new CloudflareAiModel({
        accountId: CF_ACCOUNT_ID,
        apiToken: CF_API_TOKEN,
        model: CF_MODEL ?? '@cf/moonshotai/kimi-k2.6',
      })
    : scriptedModel();

const report = await runSuite(createModel, { repeat: 3 });
console.log(new MarkdownReporter().render(report));
