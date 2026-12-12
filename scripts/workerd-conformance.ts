/// <reference path="./dist-smoke/wasm.d.ts" />
import { MemoryCheckpointer } from '../packages/agent/src/index.ts';
import { checkpointerConformance } from '../packages/agent/src/testing.ts';
import { modelConformance, ScriptedModel, textReply } from '../packages/ai/src/testing.ts';
import { MemorySessionStore } from '../packages/harness/src/index.ts';
import { sessionStoreConformance } from '../packages/harness/src/testing.ts';
import { DenyAllApprover, MemoryDecisionSink, RuleEngine } from '../packages/policy/src/index.ts';
import {
  decisionSinkConformance,
  policyApproverConformance,
  policyEngineConformance,
} from '../packages/policy/src/testing.ts';
import { QuickJsEngine } from '../packages/quickjs/src/index.ts';
import {
  MemoryShell,
  MemoryStep,
  MemoryWebSearchProvider,
  MemoryWorkspace,
} from '../packages/runtime/src/index.ts';
import {
  durableStepConformance,
  durableTranscriptConformance,
  promptLockConformance,
  scriptEngineConformance,
  shellConformance,
  webSearchProviderConformance,
  workspaceConformance,
} from '../packages/runtime/src/testing.ts';
import { MemorySink } from '../packages/telemetry/src/index.ts';
import { sinkConformance } from '../packages/telemetry/src/testing.ts';
import { MemoryPromptLock } from '../packages/util/src/index.ts';
import wasm from './quickjs.wasm';

export default {
  async test(): Promise<void> {
    const checks = [
      ...modelConformance(() => new ScriptedModel(() => textReply('hello'))),
      ...checkpointerConformance(() => {
        const checkpointer = new MemoryCheckpointer();
        return { checkpointer, read: async () => checkpointer.messages };
      }),
      ...sessionStoreConformance(() => new MemorySessionStore()),
      ...durableTranscriptConformance(() => new MemorySessionStore()),
      ...policyEngineConformance(() => new RuleEngine()),
      ...policyApproverConformance(() => new DenyAllApprover()),
      ...decisionSinkConformance(() => {
        const sink = new MemoryDecisionSink();
        return { sink, read: () => sink.records };
      }),
      ...shellConformance(
        () => new MemoryShell([{ command: 'sample', output: 'abcde' }]),
        'sample',
      ),
      ...webSearchProviderConformance(
        () =>
          new MemoryWebSearchProvider([
            { title: 'First guide', url: 'https://docs.example/a', snippet: 'Getting started' },
            { title: 'Second guide', url: 'https://docs.example/b', snippet: 'Next steps' },
          ]),
        'guide',
      ),
      ...workspaceConformance(() => new MemoryWorkspace({ maxFiles: 100, maxBytes: 1024 * 1024 })),
      ...promptLockConformance(() => new MemoryPromptLock()),
      ...durableStepConformance(() => {
        let step = new MemoryStep();
        return {
          get step() {
            return step;
          },
          restart() {
            step = new MemoryStep({ completed: step.snapshot() });
            return step;
          },
          send: (type, payload) => step.send(type, payload),
        };
      }),
      ...scriptEngineConformance(() => new QuickJsEngine({ wasm }), {
        replay: 'return [Date.now(), Math.random()]',
        wait: 'return await tools.wait({})',
      }),
      ...sinkConformance(() => new MemorySink()),
    ];
    for (const check of checks) {
      try {
        await check.run();
      } catch (cause) {
        console.error('failed', check.name);
        throw cause;
      }
      console.log('ok', check.name);
    }
    console.log(`${checks.length} conformance checks passed on workerd`);
  },
};
