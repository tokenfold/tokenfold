// An assistant that writes release notes from a workspace, wired from every tokenfold package:
// ai (the model), agent (the loop), harness (the conversation, compaction, prompt sections),
// runtime (the workspace and its tools), skills (instructions loaded on demand), policy (who may
// write what, with approvals and an audit log) and telemetry (spans for every run, turn and call).
//
// Everything here is plain TypeScript on web-standard APIs, so it runs unchanged on Node, Deno,
// Bun, Cloudflare Workers and browsers.

import type { Model } from '@tokenfold/ai';
import {
  Compactor,
  Harness,
  MemorySessionStore,
  type SessionStore,
  StaticSection,
  SystemPromptBuilder,
  untrusted,
} from '@tokenfold/harness';
import {
  DecisionLog,
  type DecisionRecord,
  Enforcer,
  EnforcerToolPolicy,
  MemoryDecisionSink,
  Policy,
  type PolicyApprover,
} from '@tokenfold/policy';
import { MemoryWorkspace, WorkspaceToolkit } from '@tokenfold/runtime';
import { MemorySkillSource, SkillLoader, SkillRegistry, SkillTool } from '@tokenfold/skills';
import { MemorySink, Tracer } from '@tokenfold/telemetry';
import { AgentTracer, TracedModel } from '@tokenfold/telemetry/genai';

const SKILLS = {
  'skills/release-notes/SKILL.md': [
    '---',
    'name: release-notes',
    'description: Write release notes from a changelog. Use when asked for release notes or a summary of changes.',
    '---',
    '',
    'Read CHANGES.md. Group entries under "Added", "Fixed" and "Changed", one line each, newest first.',
    'Write the result to RELEASE_NOTES.md. Never touch anything under secrets/.',
  ].join('\n'),
};

const FILES = {
  'CHANGES.md':
    '- fix: retry uploads after a dropped connection\n- feat: export reports as CSV\n- chore: rename the settings page\n',
  'secrets/api-key.txt': 'do-not-read',
};

const POLICY_DOCUMENT = {
  schema: 'tokenfold.policy.v1',
  version: '2026-12-01',
  inputs: { '*_file': { path: 'path' }, list_files: { path: 'path' } },
  rules: [
    {
      id: 'reads',
      effect: 'permit',
      tools: ['read_file', 'list_files', 'find_files', 'grep', 'skill'],
    },
    { id: 'writes-need-approval', effect: 'escalate', tools: ['write_file', 'edit_file'] },
    {
      id: 'no-secrets',
      effect: 'forbid',
      tools: ['*_file'],
      constraints: [{ id: 'secrets-dir', input: 'path', kind: 'prefix', values: ['secrets/'] }],
    },
  ],
} as const;

export interface AssistantOptions {
  readonly model: Model;
  /** Who approves writes. Defaults to approving every write, for the demo. */
  readonly approver?: PolicyApprover;
  readonly store?: SessionStore;
  /** The person's display name, shown to the model as untrusted data. */
  readonly userName?: string;
}

export interface Assistant {
  readonly harness: Harness;
  readonly workspace: MemoryWorkspace;
  readonly tracer: Tracer;
  readonly traces: MemorySink;
  readonly decisions: MemoryDecisionSink;
  /** The decision log's records, in order. */
  records(): readonly DecisionRecord[];
}

const approveEverything: PolicyApprover = {
  approve: async () => ({
    approved: true,
    approver: 'demo',
    reason: 'Approved automatically in the example.',
    at: Date.now(),
  }),
};

export async function createAssistant(options: AssistantOptions): Promise<Assistant> {
  // Telemetry: spans for the run, each turn, each model call and each tool call.
  const traces = new MemorySink();
  const tracer = new Tracer({ sinks: [traces] });
  const agentTracer = new AgentTracer(tracer, { agentName: 'release-notes-writer' });
  const model = new TracedModel(options.model, tracer, { parent: () => agentTracer.span });

  // Runtime: a workspace and the file tools over it.
  const workspace = new MemoryWorkspace({ maxFiles: 100, maxBytes: 1_000_000, files: FILES });
  const fileTools = new WorkspaceToolkit(workspace).tools();

  // Skills: discovered from a source, listed in the prompt, loaded on demand by the skill tool.
  const { registry } = await SkillRegistry.discover(
    new SkillLoader({ source: new MemorySkillSource(SKILLS) }),
    ['skills'],
  );

  // Policy: reads run, writes need approval, nothing under secrets/ is touched; every decision is
  // written to a hash-chained log before the call runs.
  const decisions = new MemoryDecisionSink();
  const enforcer = new Enforcer({
    policy: await Policy.create(POLICY_DOCUMENT as never),
    log: new DecisionLog(decisions),
    approver: options.approver ?? approveEverything,
  });

  const store = options.store ?? new MemorySessionStore();
  const harness = new Harness({
    agent: {
      model,
      tools: [...fileTools, new SkillTool(registry)],
      limits: { maxTurns: 8, maxToolCalls: 20 },
      observers: [agentTracer],
      finalTurnNote: 'This is the last turn: answer with what you have.',
    },
    store,
    system: new SystemPromptBuilder([
      new StaticSection(
        'role',
        'You write release notes. Use the tools; never guess file contents.',
      ),
      { key: 'skills', render: () => registry.index({ toolName: 'skill' }) },
      {
        key: 'user',
        render: (ctx) =>
          typeof ctx.data.name === 'string'
            ? untrusted`You are helping ${ctx.data.name}.`
            : undefined,
      },
    ]),
    promptData: options.userName === undefined ? {} : { name: options.userName },
    policy: new EnforcerToolPolicy(enforcer, { agent: 'release-notes-writer' }),
    compactor: new Compactor({ store, contextWindow: 32_000, summarizer: model }),
  });

  return { harness, workspace, tracer, traces, decisions, records: () => decisions.records };
}
