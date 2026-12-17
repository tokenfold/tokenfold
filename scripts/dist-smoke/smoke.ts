// The checks run against the packed packages, the way a consumer installs them. This file and
// its runners are copied into a project outside the workspace that depends on the tarballs, so
// every import below resolves through `publishConfig.exports` to `dist/`. It uses only
// web-standard APIs, so the same checks run on Node, Bun, Deno, workerd and a browser.

import { FunctionTool, MemoryTaskBudgetStore } from '@tokenfold/agent';
import { taskBudgetStoreConformance } from '@tokenfold/agent/testing';
import { messageText } from '@tokenfold/ai';
import { ScriptedModel, textReply, toolCallReply } from '@tokenfold/ai/testing';
import { EvalSuite } from '@tokenfold/evals';
import {
  Harness,
  MemorySessionStore,
  MemoryToolResultStore,
  StaticSection,
  SystemPromptBuilder,
} from '@tokenfold/harness';
import { toolResultStoreConformance } from '@tokenfold/harness/testing';
import {
  ApprovalCatalog,
  McpClient,
  McpToolset,
  StreamableHttpTransport,
  toolDigest,
} from '@tokenfold/mcp';
import { MemoryTokenStore } from '@tokenfold/mcp/oauth';
import { McpServerHandler } from '@tokenfold/mcp/server';
import { mcpTransportConformance, tokenStoreConformance } from '@tokenfold/mcp/testing';
import { MemoryContext, MemoryRecordStore } from '@tokenfold/memory';
import { memoryStoreConformance, versionedFeedbackConformance } from '@tokenfold/memory/testing';
import {
  DecisionLog,
  DenyAllApprover,
  Enforcer,
  EnforcerToolPolicy,
  MemoryDecisionSink,
  Policy,
  RuleEngine,
} from '@tokenfold/policy';
import {
  decisionSinkConformance,
  policyApproverConformance,
  policyEngineConformance,
} from '@tokenfold/policy/testing';
import { QuickJsEngine } from '@tokenfold/quickjs';
import {
  FilteredWorkspace,
  MemoryShell,
  MemoryWebSearchProvider,
  MemoryWorkspace,
  ReadUrlTool,
  WebSearchTool,
  WorkspaceToolkit,
} from '@tokenfold/runtime';
import { shellConformance } from '@tokenfold/runtime/testing';
import { s } from '@tokenfold/schema';
import { MemorySkillSource, SkillLoader, SkillRegistry, SkillTool } from '@tokenfold/skills';
import { skillSourceConformance } from '@tokenfold/skills/testing';
import { MemorySink, Tracer } from '@tokenfold/telemetry';
import { AgentTracer, TracedModel } from '@tokenfold/telemetry/genai';
import { canonicalJson } from '@tokenfold/util';
import { ENTRY_POINTS } from './entries.ts';

export interface SmokeEnv {
  readonly mcpUrl?: string;
  /** The QuickJS binary, loaded however the runtime loads files. */
  readonly quickjsWasm: BufferSource | WebAssembly.Module;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`smoke: ${message}`);
}

export function createTrackerServer(): McpServerHandler {
  const lookup = new FunctionTool({
    name: 'lookup_issue',
    description: 'Look up an issue by id.',
    input: s.object({ id: s.string({ pattern: '^ISSUE-\\d+$' }) }),
    traits: { readOnly: true },
    run: async ({ id }) => `${id}: uploads fail on flaky networks.`,
  });
  return new McpServerHandler({
    name: 'tracker',
    version: '1.0.0',
    tools: [lookup],
    authorizer: null,
  });
}

/** Runs every check and returns one line per check passed. Throws on the first failure. */
export async function smoke(env: SmokeEnv): Promise<string[]> {
  const passed: string[] = [];
  const signal = AbortSignal.timeout(30_000);

  // Every public entry point loads and exports something.
  for (const [name, module] of Object.entries(ENTRY_POINTS)) {
    check(Object.keys(module).length > 0, `${name} has no exports`);
  }
  passed.push(`${Object.keys(ENTRY_POINTS).length} entry points load`);

  const adapterChecks = [
    ...policyEngineConformance(() => new RuleEngine()),
    ...policyApproverConformance(() => new DenyAllApprover()),
    ...decisionSinkConformance(() => {
      const sink = new MemoryDecisionSink();
      return { sink, read: () => sink.records };
    }),
    ...shellConformance(() => new MemoryShell([{ command: 'sample', output: 'abcde' }]), 'sample'),
    ...tokenStoreConformance(() => new MemoryTokenStore()),
    ...memoryStoreConformance(() => new MemoryRecordStore()),
    ...versionedFeedbackConformance(() => new MemoryRecordStore()),
    ...taskBudgetStoreConformance(() => new MemoryTaskBudgetStore()),
    ...toolResultStoreConformance(() => new MemoryToolResultStore()),
    ...skillSourceConformance((files) => new MemorySkillSource(files)),
    ...mcpTransportConformance(
      () =>
        new StreamableHttpTransport({
          url: 'https://fixture.example/mcp',
          fetch: async (input, init) => {
            // A 405 to the GET stream means the server offers none.
            if (init?.method === 'GET') return new Response(null, { status: 405 });
            const request = (await new Request(input, init).json()) as { id: number };
            return Response.json({ jsonrpc: '2.0', id: request.id, result: {} });
          },
        }),
    ),
  ];
  for (const probe of adapterChecks) await probe.run();
  passed.push('decision sink, shell, skill source, token store and MCP transport conformance');

  check(canonicalJson({ b: 1, a: [true, null] }) === '{"a":[true,null],"b":1}', 'canonicalJson');
  passed.push('util and schema');

  const url = 'https://fixture.example/guide';
  const lookup = new WebSearchTool(
    new MemoryWebSearchProvider([{ title: 'Guide', url, snippet: 'Start here' }]),
  );
  const reader = new ReadUrlTool({
    allowedOrigins: ['https://fixture.example'],
    fetch: async () =>
      new Response('Guide contents', { headers: { 'content-type': 'text/plain' } }),
  });
  const context = {
    signal,
    callId: 'lookup',
    operationId: 'smoke-lookup',
    progress() {},
    endRun() {},
    stopRun() {},
  };
  const hits = await lookup.execute(lookup.parse({ query: 'Guide' }), context);
  check(!hits.isError && JSON.stringify(hits.content).includes(url), 'web search result');
  const page = await reader.execute(reader.parse({ url }), context);
  check(!page.isError && JSON.stringify(page.content).includes('Guide contents'), 'URL read');
  passed.push('web search and URL reading');

  const server = env.mcpUrl ? undefined : createTrackerServer();
  const client = new McpClient({
    transport: new StreamableHttpTransport({
      url: env.mcpUrl ?? 'https://tracker.example/mcp',
      ...(server && { fetch: (input, init) => server.fetch(new Request(input, init)) }),
    }),
  });
  const approvals = new ApprovalCatalog();
  for (const tool of await client.listTools())
    approvals.approve('tracker', tool.name, await toolDigest(tool));
  const tracker = await new McpToolset(client, { server: 'tracker', approval: approvals }).tools();
  passed.push('mcp client and server');

  // The full assistant: skills, a filtered workspace, policy with approvals, telemetry.
  const traces = new MemorySink();
  const tracer = new Tracer({ sinks: [traces] });
  const agentTracer = new AgentTracer(tracer, { agentName: 'smoke' });
  const model = new TracedModel(
    new ScriptedModel([
      toolCallReply('skill', { name: 'notes' }, 'c1'),
      toolCallReply('read_file', { path: 'CHANGES.md' }, 'c2'),
      toolCallReply('tracker__lookup_issue', { id: 'ISSUE-1' }, 'c3'),
      toolCallReply('grep', { pattern: 'secret' }, 'c4'),
      toolCallReply('write_file', { path: 'NOTES.md', content: '## Fixed\n- uploads\n' }, 'c5'),
      textReply('Wrote NOTES.md.'),
    ]),
    tracer,
    { parent: () => agentTracer.span },
  );
  const workspace = new FilteredWorkspace({
    workspace: new MemoryWorkspace({
      maxFiles: 10,
      maxBytes: 10_000,
      files: { 'CHANGES.md': '- fix: uploads\n', 'secrets/key.txt': 'secret' },
    }),
    hide: ['secrets'],
  });
  const { registry } = await SkillRegistry.discover(
    new SkillLoader({
      source: new MemorySkillSource({
        'skills/notes/SKILL.md':
          '---\nname: notes\ndescription: Write notes. Use when asked for notes.\n---\n\nRead CHANGES.md.',
      }),
    }),
    ['skills'],
  );
  const decisions = new MemoryDecisionSink();
  const enforcer = new Enforcer({
    policy: await Policy.create({
      schema: 'tokenfold.policy.v1',
      version: '1',
      inputs: { '*_file': { path: 'path' } },
      rules: [
        { id: 'reads', effect: 'permit', tools: ['read_file', 'grep', 'skill', 'tracker__*'] },
        { id: 'writes', effect: 'escalate', tools: ['write_file'] },
      ],
    } as never),
    log: new DecisionLog(decisions),
    approver: {
      approve: async () => ({ approved: true, approver: 'smoke', reason: 'test', at: 0 }),
    },
  });
  const store = new MemorySessionStore();
  const memory = new MemoryRecordStore();
  await memory.put(
    'smoke',
    { id: 'style', kind: 'workflow', text: 'Write notes with headings.' },
    signal,
  );
  let references: readonly string[] = [];
  const harness = new Harness({
    context: new MemoryContext(memory, {
      scope: 'smoke',
      onReferences(ids) {
        references = ids;
      },
    }),
    agent: {
      model,
      tools: [...new WorkspaceToolkit(workspace).tools(), new SkillTool(registry), ...tracker],
      limits: { maxTurns: 8 },
      observers: [agentTracer],
    },
    store,
    system: new SystemPromptBuilder([new StaticSection('role', 'You write notes.')]),
    policy: new EnforcerToolPolicy(enforcer, { agent: 'smoke' }),
  });
  const result = await harness.prompt('Write notes.', signal);
  check(result.end.reason === 'complete', `run ended with ${result.end.reason}`);
  check(
    references.length === 1 && references[0] === 'style',
    'the assistant missed the saved style reference',
  );
  check(
    !result.messages.some((m) => messageText(m).includes('Write notes with headings.')),
    'memory leaked into the transcript',
  );
  check((await workspace.read('NOTES.md')).includes('## Fixed'), 'NOTES.md was not written');
  const toolText = result.added
    .filter((m) => m.role === 'tool')
    .map((m) => messageText(m))
    .join('\n');
  check(toolText.includes('ISSUE-1: uploads fail'), 'the MCP tool did not answer');
  check(!toolText.includes('secrets/'), 'a hidden path reached the model');
  check((await DecisionLog.verify(decisions.records)).ok, 'the decision log chain is broken');
  await tracer.flush();
  check(
    traces.batches.some((b) => b.spans.length > 0),
    'no spans were recorded',
  );
  passed.push('assistant run: agent, harness, skills, runtime, policy, telemetry');

  // Evals over a trivial subject.
  const report = await new EvalSuite({
    name: 'smoke',
    cases: [{ id: 'echo', input: 'hello', checks: [{ type: 'contains', text: 'hello' }] }],
    repeat: 2,
  }).run({ run: async (c) => ({ output: String(c.input), toolCalls: [] }) });
  check(report.passRate === 1, `evals pass rate ${report.passRate}`);
  passed.push('evals');

  // QuickJS: a script that calls a host tool.
  const engine = new QuickJsEngine({ wasm: env.quickjsWasm });
  const value = await engine.run(
    'const n = await tools.double({ n: 21 }); print("got", n); return n;',
    {
      tools: ['double'],
      call: async (_tool, args) => (args as { n: number }).n * 2,
      print: () => undefined,
    },
    { deadline: Date.now() + 10_000, signal },
  );
  check(value === 42, `quickjs returned ${JSON.stringify(value)}`);
  passed.push('quickjs');

  await client.close();
  await server?.close();
  return passed;
}
