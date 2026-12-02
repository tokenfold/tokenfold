import {
  canonicalJson,
  type Digest,
  Glob,
  isJsonObject,
  type Json,
  randomId,
  sha256,
} from '@tokenfold/util';
import { parsePolicyDocument } from './document.ts';
import { RuleEngine } from './rule-engine.ts';
import type {
  Decision,
  DecisionRequest,
  InputType,
  Outcome,
  PolicyDocument,
  PolicyEngine,
} from './types.ts';

const MAX_NAME_CHARS = 256;
const MAX_INPUT_CHARS = 4096;
const OUTCOMES: ReadonlySet<string> = new Set(['allow', 'deny', 'escalate']);

/** A request reduced to what the policy declares, or the reason it cannot be. */
export interface Recordable {
  readonly request: DecisionRequest;
  /** `[code, reason]` when an input is invalid; the policy denies such a request. */
  readonly problem?: readonly [code: string, reason: string];
}

/**
 * A validated policy document and the engine that evaluates it. Create one with `Policy.create`,
 * which validates the document and computes its digest. `decide` never throws: anything that goes
 * wrong is a denial with a reason code.
 */
export class Policy {
  readonly document: PolicyDocument;
  readonly digest: Digest;
  readonly #engine: PolicyEngine;
  readonly #inputGlobs: readonly (readonly [Glob, string, Readonly<Record<string, InputType>>])[];

  /** @internal Use `Policy.create`. */
  constructor(document: PolicyDocument, digest: Digest, engine: PolicyEngine) {
    this.document = document;
    this.digest = digest;
    this.#engine = engine;
    this.#inputGlobs = Object.entries(document.inputs ?? {}).map(
      ([tool, declared]) => [new Glob(tool), tool, declared] as const,
    );
  }

  /** Validates `doc` (throwing `PolicyError`) and computes its digest, the sha256 of its canonical JSON. */
  static async create(doc: unknown, options: { engine?: PolicyEngine } = {}): Promise<Policy> {
    const document = parsePolicyDocument(doc);
    const digest = await sha256(canonicalJson(document as unknown as Json));
    const engine = options.engine ?? new RuleEngine();
    if (typeof engine.evaluate !== 'function')
      throw new TypeError('engine must be a PolicyEngine.');
    return new Policy(document, digest, engine);
  }

  /** The decision for a request. Never throws. */
  decide(request: DecisionRequest): Decision {
    const id = randomId(12);
    const deny = (
      code: string,
      reasons: readonly string[],
      ruleIds: readonly string[] = [],
    ): Decision => ({
      id,
      outcome: 'deny',
      code,
      reasons,
      ruleIds,
      digest: this.digest,
    });
    try {
      const { request: canonical, problem } = this.recordable(request);
      if (problem !== undefined) return deny(problem[0], [problem[1]]);
      const verdict = this.#engine.evaluate(this.document, canonical);
      if (
        !isJsonObject(verdict as unknown) ||
        typeof verdict.outcome !== 'string' ||
        !OUTCOMES.has(verdict.outcome) ||
        typeof verdict.code !== 'string' ||
        !Array.isArray(verdict.ruleIds) ||
        !Array.isArray(verdict.errors)
      ) {
        return deny('engine_error', ['The policy engine returned an invalid verdict.']);
      }
      if (verdict.errors.length > 0) return deny('evaluation_error', verdict.errors.map(String));
      return {
        id,
        outcome: verdict.outcome as Outcome,
        code: verdict.code,
        reasons: reasonsFor(verdict.outcome as Outcome, verdict.code, request.tool),
        ruleIds: [...verdict.ruleIds],
        digest: this.digest,
      };
    } catch (error) {
      // Fails closed: an engine that throws denies.
      return deny('engine_error', [
        error instanceof Error ? error.message : 'The policy engine failed.',
      ]);
    }
  }

  /**
   * The request as it may be evaluated and logged: only the inputs the policy declares for this
   * tool, each checked against its type, and paths made canonical. A path that escapes with `..`
   * is a problem, never silently rewritten.
   */
  recordable(request: DecisionRequest): Recordable {
    const fail = (code: string, reason: string): Recordable => ({
      request: {
        agent: String(request?.agent ?? ''),
        tool: String(request?.tool ?? ''),
        inputs: {},
      },
      problem: [code, reason],
    });
    if (!isJsonObject(request as unknown))
      return fail('invalid_request', 'The request must be an object.');
    for (const key of ['agent', 'tool'] as const) {
      const value = request[key];
      if (typeof value !== 'string' || value === '' || value.length > MAX_NAME_CHARS) {
        return fail('invalid_request', `${key} must be a non-empty string.`);
      }
    }
    for (const key of ['onBehalfOf', 'runId', 'callId'] as const) {
      const value = request[key];
      if (value !== undefined && (typeof value !== 'string' || value.length > MAX_NAME_CHARS)) {
        return fail('invalid_request', `${key} must be a string.`);
      }
    }
    if (!isJsonObject(request.inputs as unknown))
      return fail('invalid_request', 'inputs must be an object.');
    const declared = this.#declared(request.tool);
    const inputs: Record<string, string | number> = {};
    for (const [name, type] of Object.entries(declared)) {
      const value = request.inputs[name];
      if (value === undefined) continue;
      if (type === 'int') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value))
          return fail('invalid_input', `Input ${name} must be an integer.`);
        inputs[name] = value;
      } else {
        if (typeof value !== 'string' || value.length > MAX_INPUT_CHARS) {
          return fail(
            'invalid_input',
            `Input ${name} must be a string of at most ${MAX_INPUT_CHARS} characters.`,
          );
        }
        if (type === 'path') {
          const path = canonicalPath(value);
          if (path === undefined)
            return fail('path_traversal', `Input ${name} is not a safe path.`);
          inputs[name] = path;
        } else inputs[name] = value;
      }
    }
    return {
      request: {
        agent: request.agent,
        tool: request.tool,
        inputs,
        ...(request.onBehalfOf === undefined ? {} : { onBehalfOf: request.onBehalfOf }),
        ...(request.runId === undefined ? {} : { runId: request.runId }),
        ...(request.callId === undefined ? {} : { callId: request.callId }),
      },
    };
  }

  /** The declared inputs for a tool: glob declarations merged, a literal tool name's last. */
  #declared(tool: string): Record<string, InputType> {
    const merged: Record<string, InputType> = {};
    const literal = this.#inputGlobs.filter(([glob, key]) => glob.literal && key === tool);
    for (const [glob, , declared] of this.#inputGlobs) {
      if (!glob.literal && glob.matches(tool)) Object.assign(merged, declared);
    }
    for (const [, , declared] of literal) Object.assign(merged, declared);
    return merged;
  }
}

/** A canonical path, or undefined when it escapes with `..` or carries control characters. */
export function canonicalPath(path: string): string | undefined {
  // An empty path is the root, as workspaces read it.
  if (/%2e%2e/i.test(path)) return undefined;
  for (const char of path) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  const absolute = path.startsWith('/') || path.startsWith('\\');
  const segments: string[] = [];
  for (const segment of path.split(/[/\\]+/)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') return undefined;
    segments.push(segment);
  }
  const joined = segments.join('/');
  return absolute ? `/${joined}` : joined === '' ? '.' : joined;
}

function reasonsFor(outcome: Outcome, code: string, tool: string): string[] {
  if (outcome === 'allow') return [`${tool} is permitted.`];
  if (outcome === 'escalate') return [`${tool} needs approval.`];
  switch (code) {
    case 'forbidden':
      return [`${tool} is forbidden by policy.`];
    case 'agent_revoked':
      return ['This agent has been revoked.'];
    case 'tool_revoked':
      return [`${tool} has been revoked.`];
    case 'no_matching_rule':
      return [`No rule permits ${tool}.`];
    default:
      return [`${tool} is not allowed (${code}).`];
  }
}
