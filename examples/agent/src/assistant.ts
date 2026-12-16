// An assistant that writes release notes from a workspace, wired from every tokenfold package:
// ai (the model), agent (the loop), harness (the conversation, compaction, prompt sections),
// runtime (the workspace and its tools), skills (instructions loaded on demand), mcp (an issue
// tracker on an MCP server), policy (who may write what, with approvals and an audit log) and
// telemetry (spans for every run, turn and call).
//
// Everything here is plain TypeScript on web-standard APIs, so it runs unchanged on Node, Deno,
// Bun, Cloudflare Workers and browsers.

import { FunctionTool, type ToolSelector } from '@tokenfold/agent';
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
  ApprovalCatalog,
  McpClient,
  McpToolset,
  StreamableHttpTransport,
  toolDigest,
} from '@tokenfold/mcp';
import { McpServerHandler } from '@tokenfold/mcp/server';
import { MemoryContext, type MemoryContextOptions, type MemoryRetriever } from '@tokenfold/memory';
import {
  DecisionLog,
  type DecisionRecord,
  Enforcer,
  EnforcerToolPolicy,
  MemoryDecisionSink,
  Policy,
  type PolicyApprover,
} from '@tokenfold/policy';
import {
  FilteredWorkspace,
  MemoryWorkspace,
  type Workspace,
  WorkspaceToolkit,
} from '@tokenfold/runtime';
import { s } from '@tokenfold/schema';
import { MemorySkillSource, SkillLoader, SkillRegistry, SkillTool } from '@tokenfold/skills';
import { MemorySink, Tracer } from '@tokenfold/telemetry';
import { AgentTracer, TracedModel } from '@tokenfold/telemetry/genai';

import { type Ask, askTool } from './ask.ts';
import { changelogReviewTool } from './changelog-review.ts';
import { sessionTools } from './session-tools.ts';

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
      tools: [
        'review_changelog',
        'read_file',
        'list_files',
        'find_files',
        'grep',
        'skill',
        'tracker__*',
      ],
    },
    { id: 'session-tools', effect: 'permit', tools: ['todo', 'context_notes'] },
    { id: 'questions', effect: 'permit', tools: ['ask'] },
    { id: 'writes-need-approval', effect: 'escalate', tools: ['write_file', 'edit_file'] },
    // The workspace already hides secrets/; this rule refuses and logs any call that names it.
    {
      id: 'no-secrets',
      effect: 'forbid',
      tools: ['*_file', 'list_files'],
      constraints: [{ id: 'secrets-dir', input: 'path', kind: 'prefix', values: ['secrets/'] }],
    },
  ],
} as const;

export interface AssistantOptions {
  readonly model: Model;
  readonly selector?: ToolSelector;
  readonly reviewModel?: Model;
  readonly ask?: Ask;
  readonly askTimeoutMs?: number;
  /** Who approves writes. Defaults to approving every write, for the demo. */
  readonly approver?: PolicyApprover;
  readonly store?: SessionStore;
  readonly sessionWorkspace?: Workspace;
  /** Optional shared references. The host supplies the authenticated scope. */
  readonly memory?: MemoryContextOptions & { readonly retriever: MemoryRetriever };
  /** The person's display name, shown to the model as untrusted data. */
  readonly userName?: string;
}

export interface Assistant {
  readonly harness: Harness;
  /** The workspace the tools see, with secrets/ hidden. */
  readonly workspace: Workspace;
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

/**
 * An issue tracker served over MCP. In the example it runs in process, reached through `fetch`; in
 * a real deployment the same client code points at a remote server's URL.
 */
async function trackerTools(): Promise<McpToolset> {
  const lookup = new FunctionTool({
    name: 'lookup_issue',
    description: 'Look up an issue by id, such as ISSUE-12.',
    input: s.object({ id: s.string({ pattern: '^ISSUE-\\d+$' }) }),
    traits: { readOnly: true },
    run: async ({ id }) =>
      id === 'ISSUE-12'
        ? 'ISSUE-12: uploads fail on flaky networks (fixed in this release).'
        : `${id}: not found.`,
  });
  // In process, so no authorizer; a server on a network route would pass one.
  const server = new McpServerHandler({
    name: 'tracker',
    version: '1.0.0',
    tools: [lookup],
    authorizer: null,
  });
  const client = new McpClient({
    transport: new StreamableHttpTransport({
      url: 'https://tracker.internal/mcp',
      fetch: (input, init) => server.fetch(new Request(input, init)),
    }),
  });
  // Approve exactly the tools as they are described now; if the server changes one, it is withheld.
  const approvals = new ApprovalCatalog();
  for (const tool of await client.listTools()) {
    approvals.approve('tracker', tool.name, await toolDigest(tool));
  }
  return new McpToolset(client, { server: 'tracker', approval: approvals });
}

export async function createAssistant(options: AssistantOptions): Promise<Assistant> {
  // Telemetry: spans for the run, each turn, each model call and each tool call.
  const traces = new MemorySink();
  const tracer = new Tracer({ sinks: [traces] });
  const agentTracer = new AgentTracer(tracer, { agentName: 'release-notes-writer' });
  const model = new TracedModel(options.model, tracer, { parent: () => agentTracer.span });

  // Runtime: a workspace with secrets/ taken out of it, and the file tools over it. To every tool,
  // grep and find_files included, secrets/ does not exist.
  const workspace = new FilteredWorkspace({
    workspace: new MemoryWorkspace({ maxFiles: 100, maxBytes: 1_000_000, files: FILES }),
    hide: ['secrets'],
  });
  const fileTools = new WorkspaceToolkit(workspace).tools();

  // Skills: discovered from a source, listed in the prompt, loaded on demand by the skill tool.
  const { registry } = await SkillRegistry.discover(
    new SkillLoader({ source: new MemorySkillSource(SKILLS) }),
    ['skills'],
  );

  // Policy: reads run, writes need approval, nothing under secrets/ is read or listed; every decision is
  // written to a hash-chained log before the call runs.
  const decisions = new MemoryDecisionSink();
  const enforcer = new Enforcer({
    policy: await Policy.create(POLICY_DOCUMENT as never),
    log: new DecisionLog(decisions),
    approver: options.approver ?? approveEverything,
  });

  const store = options.store ?? new MemorySessionStore();
  const harness = new Harness({
    ...(options.memory
      ? { context: new MemoryContext(options.memory.retriever, options.memory) }
      : {}),
    agent: {
      model,
      ...(options.selector && { selector: options.selector }),
      tools: [
        ...fileTools,
        ...(options.reviewModel ? [changelogReviewTool(workspace, options.reviewModel)] : []),
        ...(options.sessionWorkspace ? sessionTools(options.sessionWorkspace) : []),
        ...(options.ask ? [askTool(options.ask, options.askTimeoutMs)] : []),
        new SkillTool(registry),
        ...(await (await trackerTools()).tools()),
      ],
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
