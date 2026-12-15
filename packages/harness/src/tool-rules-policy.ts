import type { ToolCall } from '@tokenfold/agent';
import { Glob, requireInteger } from '@tokenfold/util';
import type { PolicyDecision, Principal, ToolPolicy } from './policy.ts';

export interface ToolRules {
  /** Maximum total globs across allow, ask and deny. Defaults to 10,000. */
  readonly maxPatterns?: number;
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
    const maxPatterns = requireInteger(rules.maxPatterns ?? 10_000, 'maxPatterns');
    const { allow = [], ask = [], deny = [] } = rules;
    if (!Array.isArray(allow) || !Array.isArray(ask) || !Array.isArray(deny))
      throw new TypeError('Tool rule patterns must be arrays.');
    const allowCount = allow.length;
    const askCount = ask.length;
    const denyCount = deny.length;
    if (allowCount + askCount + denyCount > maxPatterns)
      throw new RangeError(`A tool policy accepts at most ${maxPatterns} patterns.`);
    this.#allow = compilePatterns(allow, allowCount);
    this.#ask = compilePatterns(ask, askCount);
    this.#deny = compilePatterns(deny, denyCount);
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

function compilePatterns(patterns: readonly string[], count: number): Glob[] {
  const compiled: Glob[] = [];
  for (let i = 0; i < count; i++) compiled.push(new Glob(patterns[i]!));
  return compiled;
}
