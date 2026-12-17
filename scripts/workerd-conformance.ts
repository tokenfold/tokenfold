/// <reference path="./dist-smoke/wasm.d.ts" />
import { MemoryCheckpointer, MemoryTaskBudgetStore } from '../packages/agent/src/index.ts';
import {
  checkpointerConformance,
  taskBudgetStoreConformance,
} from '../packages/agent/src/testing.ts';
import { modelConformance, ScriptedModel, textReply } from '../packages/ai/src/testing.ts';
import { CheckScorer } from '../packages/evals/src/index.ts';
import { judgeConformance, StaticJudge, scorerConformance } from '../packages/evals/src/testing.ts';
import {
  AllowAllPolicy,
  MemorySessionStore,
  MemoryToolResultStore,
} from '../packages/harness/src/index.ts';
import {
  sessionStoreConformance,
  toolPolicyConformance,
  toolResultStoreConformance,
} from '../packages/harness/src/testing.ts';
import { LoopbackTransport, mcpTransportConformance } from '../packages/mcp/src/testing.ts';
import { MemoryRecordStore } from '../packages/memory/src/index.ts';
import {
  memoryStoreConformance,
  versionedFeedbackConformance,
} from '../packages/memory/src/testing.ts';
import {
  DecisionLog,
  DenyAllApprover,
  Enforcer,
  EnforcerToolPolicy,
  MemoryDecisionSink,
  Policy,
  RuleEngine,
} from '../packages/policy/src/index.ts';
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
import { MemorySkillSource } from '../packages/skills/src/index.ts';
import { skillSourceConformance } from '../packages/skills/src/testing.ts';
import { TracedModel } from '../packages/telemetry/src/genai.ts';
import { MemorySink, Tracer } from '../packages/telemetry/src/index.ts';
import { sinkConformance } from '../packages/telemetry/src/testing.ts';
import { ManualClock, MemoryPromptLock, SystemClock } from '../packages/util/src/index.ts';
import { clockConformance } from '../packages/util/src/testing.ts';
import wasm from './quickjs.wasm';

export default {
  async test(): Promise<void> {
    const checks = [
      ...modelConformance(() => new ScriptedModel(() => textReply('hello'))),
      ...modelConformance(
        () => new TracedModel(new ScriptedModel(() => textReply('hello')), new Tracer()),
      ),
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
        busy: 'print(1); while (true) {}',
      }),
      ...sinkConformance(() => new MemorySink()),
      ...clockConformance(() => new SystemClock()),
      ...clockConformance(() => new ManualClock(1000)),
      ...toolPolicyConformance(() => new AllowAllPolicy()),
      ...toolPolicyConformance(
        async () =>
          new EnforcerToolPolicy(
            new Enforcer({
              policy: await Policy.create({
                schema: 'tokenfold.policy.v1',
                version: '1',
                rules: [],
              }),
              log: new DecisionLog(new MemoryDecisionSink()),
            }),
            { agent: 'conformance' },
          ),
      ),
      ...memoryStoreConformance(() => new MemoryRecordStore()),
      ...versionedFeedbackConformance(() => new MemoryRecordStore()),
      ...taskBudgetStoreConformance(() => new MemoryTaskBudgetStore()),
      ...toolResultStoreConformance(() => new MemoryToolResultStore()),
      ...skillSourceConformance((files) => new MemorySkillSource(files)),
      ...scorerConformance(() => new CheckScorer({ type: 'contains', text: 'a' })),
      ...judgeConformance(() => new StaticJudge('PASS')),
      ...mcpTransportConformance(
        () =>
          new LoopbackTransport({
            handle: (message) =>
              'id' in message && 'method' in message
                ? [{ jsonrpc: '2.0', id: message.id, result: {} }]
                : [],
          }),
      ),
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
