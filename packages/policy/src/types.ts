import type { Digest, Json, JsonObject } from '@tokenfold/util';

/** The type of a declared input. Only declared inputs are evaluated and logged. */
export type InputType = 'string' | 'path' | 'int';

/**
 * A condition on one input. A rule applies only when all its constraints hold (Cedar's `when`).
 * - `prefix`: the value starts with one of `values`. A value ending in `/` also matches the path it
 *   names, so `secrets/` matches `secrets` (canonical paths drop the trailing slash). Both sides
 *   are compared in Unicode NFC; `ignoreCase` also ignores letter case.
 * - `deny_glob`: the value matches none of the globs in `values`.
 * - `one_of`: the value is one of `values`.
 * - `min` / `max`: the numeric value is at least / at most `value`.
 */
export type Constraint =
  | {
      readonly id: string;
      readonly input: string;
      readonly kind: 'prefix';
      readonly values: readonly string[];
      readonly ignoreCase?: boolean;
    }
  | {
      readonly id: string;
      readonly input: string;
      readonly kind: 'deny_glob';
      readonly values: readonly string[];
      readonly ignoreCase?: boolean;
    }
  | {
      readonly id: string;
      readonly input: string;
      readonly kind: 'one_of';
      readonly values: readonly string[];
    }
  | {
      readonly id: string;
      readonly input: string;
      readonly kind: 'min' | 'max';
      readonly value: number;
    };

export type Effect = 'permit' | 'forbid' | 'escalate';

export interface Rule {
  readonly id: string;
  readonly effect: Effect;
  /** Agent-name globs. Absent: every agent. */
  readonly agents?: readonly string[];
  /** Tool-name globs. */
  readonly tools: readonly string[];
  readonly constraints?: readonly Constraint[];
  /** Globs for the person the agent acts for. When set, a request without `onBehalfOf` does not match. */
  readonly onBehalfOf?: readonly string[];
}

export interface PolicyDocument {
  readonly schema: 'tokenfold.policy.v1';
  readonly version: string;
  /** Declared inputs per tool-name glob. A literal tool name wins over globs for the same input. */
  readonly inputs?: Readonly<Record<string, Readonly<Record<string, InputType>>>>;
  readonly rules: readonly Rule[];
  readonly revoked?: { readonly agents?: readonly string[]; readonly tools?: readonly string[] };
}

export interface DecisionRequest {
  readonly agent: string;
  readonly tool: string;
  readonly inputs: Readonly<Record<string, string | number>>;
  readonly onBehalfOf?: string;
  readonly runId?: string;
  readonly callId?: string;
}

export type Outcome = 'allow' | 'deny' | 'escalate';

/** A policy's decision. Every decision carries a reason code, the rules behind it and the policy digest. */
export interface Decision {
  readonly id: string;
  readonly outcome: Outcome;
  readonly code: string;
  readonly reasons: readonly string[];
  readonly ruleIds: readonly string[];
  readonly digest: Digest;
}

/** What a `PolicyEngine` returns. Any error makes the policy deny. */
export interface EngineVerdict {
  readonly outcome: Outcome;
  readonly code: string;
  readonly ruleIds: readonly string[];
  readonly errors: readonly string[];
}

/** Evaluates a document against a request. `RuleEngine` is the built-in one; Cedar can be plugged in here. */
export interface PolicyEngine {
  evaluate(doc: PolicyDocument, request: DecisionRequest): EngineVerdict;
}

export interface ApprovalRequest {
  readonly decision: Decision;
  readonly request: DecisionRequest;
  readonly args?: Json;
}

export interface ApprovalOutcome {
  readonly approved: boolean;
  readonly approver: string;
  readonly reason: string;
  /** Milliseconds since the epoch. */
  readonly at: number;
  /**
   * Edited arguments to run instead. They are evaluated against the policy again: the call runs
   * only if the edited request is allowed, or escalates under exactly the rules just approved.
   * Combining edits with grant.ttlMs is refused.
   */
  readonly args?: JsonObject;
  /** `once` approves this call; `ttlMs` approves the same agent, tool and principal for a while. */
  readonly grant?: { readonly once?: boolean; readonly ttlMs?: number };
}

/** An approval as the decision log keeps it: edited arguments are replaced by their digest. */
export type RecordedApproval = Omit<ApprovalOutcome, 'args'> & {
  /** sha256 of the edited arguments as canonical JSON, when the approver edited them. */
  readonly argsDigest?: Digest;
};

/** Asks a person (or a service) to approve an escalated call. Fails closed: a throw is a denial. */
export interface PolicyApprover {
  approve(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalOutcome>;
}

export type FinalOutcome = 'allow' | 'deny';

/** One entry of the decision log. `hash` chains it to the record before it. */
export interface DecisionRecord {
  readonly schema: 'tokenfold.decision.v1';
  /** Whether validation retained the declared inputs. Absent on older records. */
  readonly requestValid?: boolean;
  readonly seq: number;
  readonly ts: number;
  readonly mode: 'enforce' | 'shadow';
  readonly request: DecisionRequest;
  readonly decision: Decision;
  /** What actually happened. */
  readonly final: FinalOutcome;
  /** Why, when it differs from the decision's code (approval outcomes, revocation, shadow mode). */
  readonly finalCode: string;
  /** A candidate policy's decision, when one runs in shadow beside the enforced one. */
  readonly shadow?: Decision;
  /** The approval, without edited arguments: only their digest is kept. */
  readonly approval?: RecordedApproval;
  /** The policy's decision on the approver's edited arguments, when there were any. */
  readonly edit?: Decision;
  readonly prevHash: Digest;
  readonly hash: Digest;
}

/** A record before it is chained. */
export type DecisionBody = Omit<DecisionRecord, 'seq' | 'prevHash' | 'hash'>;
