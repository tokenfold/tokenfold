import type { ToolCall } from '@tokenfold/agent';
import { Glob } from '@tokenfold/util';
import type { PolicyDecision, Principal, ToolPolicy } from './policy.ts';

export interface ToolRules {
  /** Tool-name globs that run without asking. */
  readonly allow?: readonly string[];
  /** Tool-name globs that need a person's approval. */
  readonly ask?: readonly string[];
  /** Tool-name globs that never run. */
  readonly deny?: readonly string[];
  /** What happens to a tool no rule names. Defaults to `ask`. */
  readonly otherwise?: 'allow' | 'ask' | 'deny';
}

/** Tool-name rules: `deny` wins over `ask`, which wins over `allow`. */
export class ToolRulesPolicy implements ToolPolicy {
  readonly #allow: Glob[];
  readonly #ask: Glob[];
  readonly #deny: Glob[];
  readonly #otherwise: 'allow' | 'ask' | 'deny';

  constructor(rules: ToolRules) {
    this.#allow = (rules.allow ?? []).map((g) => new Glob(g));
    this.#ask = (rules.ask ?? []).map((g) => new Glob(g));
    this.#deny = (rules.deny ?? []).map((g) => new Glob(g));
    this.#otherwise = rules.otherwise ?? 'ask';
    if (!['allow', 'ask', 'deny'].includes(this.#otherwise))
      throw new TypeError('otherwise must be allow, ask or deny.');
  }

  async decide(
    call: ToolCall,
    _principal?: Principal,
    signal?: AbortSignal,
  ): Promise<PolicyDecision> {
    signal?.throwIfAborted();
    const matches = (globs: Glob[]): boolean => globs.some((g) => g.matches(call.name));
    const verdict = matches(this.#deny)
      ? 'deny'
      : matches(this.#ask)
        ? 'ask'
        : matches(this.#allow)
          ? 'allow'
          : this.#otherwise;
    if (verdict === 'allow') return { allow: true };
    if (verdict === 'deny')
      return {
        allow: false,
        reason: `Not allowed: ${call.name} is blocked by policy.`,
        reasonCode: 'denied_by_rule',
      };
    return { ask: { prompt: `Allow ${call.name} to run?`, payload: call.input } };
  }
}
