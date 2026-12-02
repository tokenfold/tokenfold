import type { GateDecision, ToolCall, ToolGate } from '@tokenfold/agent';
import { type Clock, Glob, type JsonObject, requireInteger, SystemClock } from '@tokenfold/util';

/** Who a run acts for. Set by the application's authentication, never by the model. */
export interface Principal {
  readonly subject?: string;
  readonly onBehalfOf?: string;
  readonly tenant?: string;
}

/** What to ask a person before a call runs. */
export interface ApprovalPrompt {
  readonly prompt: string;
  readonly payload?: JsonObject;
  readonly decisionId?: string;
}

/** A policy's answer for one call. */
export type PolicyDecision =
  | { readonly allow: true; readonly decisionId?: string }
  | {
      readonly allow: false;
      readonly reason: string;
      readonly reasonCode?: string;
      readonly decisionId?: string;
      readonly stop?: boolean;
    }
  | { readonly ask: ApprovalPrompt }
  | { readonly rewrite: JsonObject; readonly decisionId?: string };

/** Decides what happens to a call. `@tokenfold/policy` provides a rules engine that satisfies this. */
export interface ToolPolicy {
  decide(
    call: ToolCall,
    principal: Principal | undefined,
    signal: AbortSignal,
  ): Promise<PolicyDecision>;
}

/** A person's answer to an approval prompt. */
export type ApprovalAnswer =
  | {
      readonly approved: true;
      /** Edited input to run instead. */
      readonly input?: JsonObject;
      /** `once` (default) approves this call; `{ ttlMs }` approves the same tool for a while. */
      readonly grant?: 'once' | { readonly ttlMs: number };
    }
  | { readonly approved: false; readonly reason?: string; readonly stop?: boolean };

/** Asks a person to approve a call. */
export interface Approver {
  approve(call: ToolCall, prompt: ApprovalPrompt, signal: AbortSignal): Promise<ApprovalAnswer>;
}

/** Allows every call. */
export class AllowAllPolicy implements ToolPolicy {
  async decide(): Promise<PolicyDecision> {
    return { allow: true };
  }
}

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

  async decide(call: ToolCall): Promise<PolicyDecision> {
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

/** Time-limited approvals by tool name. Bounded. */
export class GrantCache {
  readonly maxGrants: number;
  readonly #clock: Clock;
  readonly #grants = new Map<string, number>();

  constructor(options: { clock?: Clock; maxGrants?: number } = {}) {
    this.#clock = options.clock ?? new SystemClock();
    this.maxGrants = requireInteger(options.maxGrants ?? 256, 'maxGrants', { min: 1 });
  }

  grant(tool: string, ttlMs: number): void {
    requireInteger(ttlMs, 'ttlMs', { min: 1 });
    this.#grants.delete(tool);
    if (this.#grants.size >= this.maxGrants) this.#grants.delete(this.#grants.keys().next().value!);
    this.#grants.set(tool, this.#clock.now() + ttlMs);
  }

  has(tool: string): boolean {
    const until = this.#grants.get(tool);
    if (until === undefined) return false;
    if (until > this.#clock.now()) return true;
    this.#grants.delete(tool);
    return false;
  }

  clear(): void {
    this.#grants.clear();
  }
}

/**
 * Turns a `ToolPolicy` into the agent's `ToolGate`. An `ask` decision goes to the `Approver`; with
 * no approver, it is a denial. Fails closed: a policy or approver that throws stops the run.
 */
export class PolicyGate implements ToolGate {
  readonly #policy: ToolPolicy;
  readonly #approver: Approver | undefined;
  readonly #principal: Principal | undefined;
  readonly #grants: GrantCache;

  constructor(options: {
    policy: ToolPolicy;
    approver?: Approver;
    principal?: Principal;
    grants?: GrantCache;
  }) {
    if (typeof options.policy?.decide !== 'function')
      throw new TypeError('policy must be a ToolPolicy.');
    this.#policy = options.policy;
    this.#approver = options.approver;
    this.#principal = options.principal;
    this.#grants = options.grants ?? new GrantCache();
  }

  async check(call: ToolCall, signal: AbortSignal): Promise<GateDecision> {
    const decision = await this.#policy.decide(call, this.#principal, signal);
    if ('ask' in decision) return this.#ask(call, decision.ask, signal);
    if ('rewrite' in decision) {
      return {
        allow: true,
        input: decision.rewrite,
        ...(decision.decisionId === undefined ? {} : { decisionId: decision.decisionId }),
      };
    }
    if (decision.allow)
      return {
        allow: true,
        ...(decision.decisionId === undefined ? {} : { decisionId: decision.decisionId }),
      };
    return decision;
  }

  async #ask(call: ToolCall, prompt: ApprovalPrompt, signal: AbortSignal): Promise<GateDecision> {
    const ids = prompt.decisionId === undefined ? {} : { decisionId: prompt.decisionId };
    if (this.#grants.has(call.name)) return { allow: true, ...ids };
    if (this.#approver === undefined) {
      return {
        allow: false,
        reason: `Not run: ${call.name} needs approval, and no one is available to approve it.`,
        reasonCode: 'approval_unavailable',
        ...ids,
      };
    }
    const answer = await this.#approver.approve(call, prompt, signal);
    if (!answer.approved) {
      return {
        allow: false,
        reason: answer.reason ?? `Not run: the person declined ${call.name}.`,
        reasonCode: 'approval_declined',
        ...(answer.stop === true ? { stop: true } : {}),
        ...ids,
      };
    }
    if (typeof answer.grant === 'object') this.#grants.grant(call.name, answer.grant.ttlMs);
    return { allow: true, ...(answer.input === undefined ? {} : { input: answer.input }), ...ids };
  }
}

/** Runs gates in order: each must allow, and a rewrite from one is what the next sees. */
export class GateChain implements ToolGate {
  readonly #gates: readonly ToolGate[];

  constructor(gates: readonly ToolGate[]) {
    this.#gates = [...gates];
  }

  async check(call: ToolCall, signal: AbortSignal): Promise<GateDecision> {
    let current = call;
    let rewritten = false;
    for (const gate of this.#gates) {
      const decision = await gate.check(current, signal);
      if (!decision.allow) return decision;
      if (decision.input !== undefined) {
        current = { ...current, input: decision.input };
        rewritten = true;
      }
    }
    return rewritten ? { allow: true, input: current.input } : { allow: true };
  }
}
