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

export function deniedDecision(digest: Digest, code: string, reasons: readonly string[]): Decision {
  return { id: randomId(12), outcome: 'deny', code, reasons, ruleIds: [], digest };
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
  static async create(
    doc: unknown,
    options: { engine?: PolicyEngine; signal?: AbortSignal } = {},
  ): Promise<Policy> {
    const { signal } = options;
    signal?.throwIfAborted();
    const document = parsePolicyDocument(doc);
    const digest = await sha256(canonicalJson(document as unknown as Json), signal);
    const engine = options.engine ?? new RuleEngine();
    if (typeof engine.evaluate !== 'function')
      throw new TypeError('engine must be a PolicyEngine.');
    return new Policy(document, digest, engine);
  }

  /** The decision for a request. Never throws. */
  decide(request: DecisionRequest): Decision {
    try {
      const { request: canonical, problem } = this.recordable(request);
      if (problem !== undefined) return deniedDecision(this.digest, problem[0], [problem[1]]);
      const tool = canonical.tool;
      const verdict = this.#engine.evaluate(this.document, canonical);
      if (!isJsonObject(verdict as unknown)) throw new TypeError();
      const { outcome, code, errors, ruleIds } = verdict;
      if (
        !OUTCOMES.has(outcome) ||
        typeof code !== 'string' ||
        !Array.isArray(ruleIds) ||
        !Array.isArray(errors)
      )
        throw new TypeError();
      const ids = [...ruleIds];
      const reasons = [...errors];
      if (
        !ids.every((id) => typeof id === 'string') ||
        !reasons.every((reason) => typeof reason === 'string')
      )
        throw new TypeError();
      if (reasons.length) return deniedDecision(this.digest, 'evaluation_error', reasons);
      return {
        id: randomId(12),
        outcome,
        code,
        reasons: reasonsFor(outcome, code, tool),
        ruleIds: ids,
        digest: this.digest,
      };
    } catch {
      return deniedDecision(this.digest, 'engine_error', ['The policy engine failed.']);
    }
  }

  /**
   * The request as it may be evaluated and logged: only the inputs the policy declares for this
   * tool, each checked against its type, and paths made canonical. A path that escapes with `..`
   * is a problem, never silently rewritten.
   */
  recordable(request: DecisionRequest): Recordable {
    const identity = { agent: '', tool: '' };
    const fail = (code: string, reason: string): Recordable => ({
      request: { ...identity, inputs: {} },
      problem: [code, reason],
    });
    try {
      if (!isJsonObject(request as unknown))
        return fail('invalid_request', 'The request must be an object.');
      for (const key of ['agent', 'tool'] as const) {
        const value = request[key];
        if (typeof value === 'string' && value.length <= MAX_NAME_CHARS) identity[key] = value;
      }
      for (const key of ['agent', 'tool'] as const) {
        if (!identity[key]) return fail('invalid_request', `${key} must be a non-empty string.`);
      }
      const metadata: { onBehalfOf?: string; runId?: string; callId?: string } = {};
      for (const key of ['onBehalfOf', 'runId', 'callId'] as const) {
        const value = request[key];
        if (value === undefined) continue;
        if (typeof value !== 'string' || value.length > MAX_NAME_CHARS)
          return fail('invalid_request', `${key} must be a string.`);
        metadata[key] = value;
      }
      const raw = request.inputs;
      if (!isJsonObject(raw as unknown))
        return fail('invalid_request', 'inputs must be an object.');
      const declared = this.#declared(identity.tool);
      const inputs: Record<string, string | number> = {};
      for (const [name, type] of Object.entries(declared)) {
        const value = raw[name];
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
      return { request: { ...identity, inputs, ...metadata } };
    } catch {
      return fail('invalid_request', 'The request could not be read.');
    }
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

/**
 * A canonical path in Unicode NFC, or undefined when it escapes with `..` or carries control
 * characters.
 */
export function canonicalPath(input: string): string | undefined {
  // An empty path is the root, as workspaces read it.
  const path = input.normalize('NFC');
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
