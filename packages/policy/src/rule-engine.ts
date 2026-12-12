import { Glob, requireInteger } from '@tokenfold/util';
import type {
  Constraint,
  DecisionRequest,
  EngineVerdict,
  PolicyDocument,
  PolicyEngine,
  Rule,
} from './types.ts';

interface CompiledRule {
  readonly rule: Rule;
  readonly tools: readonly Glob[];
  readonly agents: readonly Glob[] | undefined;
  readonly onBehalfOf: readonly Glob[] | undefined;
  readonly denyGlobs: ReadonlyMap<string, readonly Glob[]>;
}

interface Compiled {
  readonly rules: readonly CompiledRule[];
  readonly revokedAgents: readonly Glob[];
  readonly revokedTools: readonly Glob[];
}

const matchesAny = (globs: readonly Glob[], value: string): boolean =>
  globs.some((g) => g.matches(value));

/**
 * The built-in engine, with Cedar's semantics: deny by default, any matching `forbid` wins, an
 * `escalate` needs approval even when a `permit` also matches, and a constraint that cannot be
 * evaluated (its input missing or of the wrong type) is an error, which the policy turns into a
 * denial. Compiled glob patterns are reused across evaluations.
 */
export class RuleEngine implements PolicyEngine {
  readonly #patterns = new Map<string, Glob>();
  readonly #maxPatterns: number;

  constructor(options: { maxPatterns?: number } = {}) {
    this.#maxPatterns = requireInteger(options.maxPatterns ?? 1024, 'maxPatterns', { min: 1 });
  }

  evaluate(doc: PolicyDocument, request: DecisionRequest): EngineVerdict {
    const compiled = this.#compile(doc);
    if (matchesAny(compiled.revokedAgents, request.agent))
      return verdict('deny', 'agent_revoked', []);
    if (matchesAny(compiled.revokedTools, request.tool)) return verdict('deny', 'tool_revoked', []);
    const errors: string[] = [];
    const matched: Record<Rule['effect'], string[]> = { permit: [], forbid: [], escalate: [] };
    for (const entry of compiled.rules) {
      if (!this.#applies(entry, request)) continue;
      const result = this.#constraintsHold(entry, request);
      if (typeof result === 'string') {
        errors.push(result);
        continue;
      }
      if (result) matched[entry.rule.effect].push(entry.rule.id);
    }
    if (errors.length > 0)
      return { outcome: 'deny', code: 'evaluation_error', ruleIds: [], errors };
    if (matched.forbid.length > 0) return verdict('deny', 'forbidden', matched.forbid);
    if (matched.escalate.length > 0)
      return verdict('escalate', 'approval_required', matched.escalate);
    if (matched.permit.length > 0) return verdict('allow', 'permitted', matched.permit);
    return verdict('deny', 'no_matching_rule', []);
  }

  #applies(entry: CompiledRule, request: DecisionRequest): boolean {
    if (!matchesAny(entry.tools, request.tool)) return false;
    if (entry.agents !== undefined && !matchesAny(entry.agents, request.agent)) return false;
    if (entry.onBehalfOf !== undefined) {
      if (request.onBehalfOf === undefined || !matchesAny(entry.onBehalfOf, request.onBehalfOf))
        return false;
    }
    return true;
  }

  /** True when every constraint holds, false when one does not, or an error message. */
  #constraintsHold(entry: CompiledRule, request: DecisionRequest): boolean | string {
    for (const c of entry.rule.constraints ?? []) {
      const value = request.inputs[c.input];
      const held = this.#holds(c, value, entry.denyGlobs.get(c.id));
      if (typeof held === 'string') return `${entry.rule.id}/${c.id}: ${held}`;
      if (!held) return false;
    }
    return true;
  }

  #holds(
    c: Constraint,
    value: string | number | undefined,
    denyGlobs: readonly Glob[] | undefined,
  ): boolean | string {
    if (value === undefined) return `input ${c.input} is missing or not declared`;
    switch (c.kind) {
      case 'prefix':
        if (typeof value !== 'string') return `input ${c.input} must be a string`;
        // Canonical paths drop a trailing slash, so `secrets/` also matches the directory itself.
        return c.values.some(
          (p) =>
            value.startsWith(p) || (p.length > 1 && p.endsWith('/') && value === p.slice(0, -1)),
        );
      case 'deny_glob':
        if (typeof value !== 'string') return `input ${c.input} must be a string`;
        return !matchesAny(denyGlobs ?? [], value);
      case 'one_of':
        return c.values.includes(String(value));
      case 'min':
      case 'max': {
        if (typeof value !== 'number') return `input ${c.input} must be a number`;
        return c.kind === 'min' ? value >= c.value : value <= c.value;
      }
    }
  }

  #compile(doc: PolicyDocument): Compiled {
    return {
      rules: doc.rules.map((rule) => ({
        rule,
        tools: rule.tools.map((g) => this.#glob(g)),
        agents: rule.agents?.map((g) => this.#glob(g)),
        onBehalfOf: rule.onBehalfOf?.map((g) => this.#glob(g)),
        denyGlobs: new Map(
          (rule.constraints ?? [])
            .filter((c) => c.kind === 'deny_glob')
            .map((c) => [
              c.id,
              c.values.map((g) => this.#glob(g, c.kind === 'deny_glob' && c.ignoreCase === true)),
            ]),
        ),
      })),
      revokedAgents: (doc.revoked?.agents ?? []).map((g) => this.#glob(g)),
      revokedTools: (doc.revoked?.tools ?? []).map((g) => this.#glob(g)),
    };
  }

  #glob(pattern: string, ignoreCase = false): Glob {
    const key = (ignoreCase ? 'i' : 's') + pattern;
    const cached = this.#patterns.get(key);
    if (cached !== undefined) return cached;
    const glob = new Glob(pattern, { ignoreCase });
    if (this.#patterns.size >= this.#maxPatterns)
      this.#patterns.delete(this.#patterns.keys().next().value!);
    this.#patterns.set(key, glob);
    return glob;
  }
}

function verdict(
  outcome: EngineVerdict['outcome'],
  code: string,
  ruleIds: readonly string[],
): EngineVerdict {
  return { outcome, code, ruleIds, errors: [] };
}
