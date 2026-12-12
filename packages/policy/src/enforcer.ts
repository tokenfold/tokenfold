import {
  type Clock,
  canonicalJson,
  Glob,
  isJsonObject,
  type Json,
  raceAbort,
  requireInteger,
  SystemClock,
} from '@tokenfold/util';
import type { DecisionLog } from './decision-log.ts';
import { LIMITS } from './document.ts';
import { DecisionLogError } from './errors.ts';
import { deniedDecision, type Policy } from './policy.ts';
import type { PolicyPrincipal } from './tool-policy.ts';
import type {
  ApprovalOutcome,
  Decision,
  DecisionBody,
  DecisionRecord,
  DecisionRequest,
  FinalOutcome,
  PolicyApprover,
} from './types.ts';

/** Agents and tools revoked since the policy was loaded, checked before and after an approval wait. */
export type RevocationSource = () => {
  readonly agents?: readonly string[];
  readonly tools?: readonly string[];
};

export interface EnforcerOptions {
  readonly policy: Policy;
  readonly log: DecisionLog;
  /** Asked when a decision escalates. Without one, an escalation is a denial. */
  readonly approver?: PolicyApprover;
  /** Longest wait for an approval. A timeout is a denial. Defaults to 10 minutes. */
  readonly approvalTimeoutMs?: number;
  /**
   * `shadow` allows every call but records what the policy would have done, without ever asking the
   * approver: an escalation is recorded as `shadow:approval_required`. Defaults to `enforce`.
   */
  readonly mode?: 'enforce' | 'shadow';
  /** A candidate policy evaluated beside the real one; its decision is recorded for comparison. */
  readonly shadow?: Policy;
  readonly revoked?: RevocationSource;
  readonly clock?: Clock;
  /** Most time-limited grants remembered. Defaults to 1,000. */
  readonly maxGrants?: number;
  /** Most dynamic revocation patterns per list. Defaults to 100. */
  readonly maxRevocationPatterns?: number;
}

export interface Enforcement {
  readonly allowed: boolean;
  /** Why, as a reason code: the decision's own, or an approval or revocation outcome. */
  readonly code: string;
  readonly decision: Decision;
  readonly approval?: ApprovalOutcome;
  readonly record: DecisionRecord;
}

/**
 * Applies a policy to each call and records the outcome in the decision log before returning, so
 * nothing runs that the log does not show. Escalations go to the approver with a timeout; after an
 * approval, revocations are checked again, since the wait may have been long. Fails closed: an
 * approver that throws or times out is a denial, and a log that cannot be written rejects the call.
 */
export class Enforcer {
  readonly mode: 'enforce' | 'shadow';
  readonly approvalTimeoutMs: number;
  readonly #policy: Policy;
  readonly #log: DecisionLog;
  readonly #approver: PolicyApprover | undefined;
  readonly #shadow: Policy | undefined;
  readonly #revocationSource: RevocationSource | undefined;
  readonly #clock: Clock;
  readonly #grants = new Map<string, number>();
  readonly #maxGrants: number;
  readonly #maxRevocationPatterns: number;

  constructor(options: EnforcerOptions) {
    const { policy, log, approver, shadow, revoked } = options;
    if (typeof policy?.decide !== 'function' || typeof policy.recordable !== 'function')
      throw new TypeError('policy must be a Policy.');
    if (typeof log?.append !== 'function') throw new TypeError('log must be a DecisionLog.');
    this.mode = options.mode ?? 'enforce';
    if (this.mode !== 'enforce' && this.mode !== 'shadow')
      throw new TypeError('mode must be enforce or shadow.');
    this.approvalTimeoutMs = requireInteger(
      options.approvalTimeoutMs ?? 600_000,
      'approvalTimeoutMs',
      { min: 1 },
    );
    this.#maxGrants = requireInteger(options.maxGrants ?? 1000, 'maxGrants', { min: 1 });
    this.#maxRevocationPatterns = requireInteger(
      options.maxRevocationPatterns ?? LIMITS.globsPerList,
      'maxRevocationPatterns',
    );
    this.#policy = policy;
    this.#log = log;
    this.#approver = approver;
    this.#shadow = shadow;
    this.#revocationSource = revoked;
    this.#clock = options.clock ?? new SystemClock();
  }

  async enforce(
    request: DecisionRequest,
    options: { args?: Json; principal?: PolicyPrincipal; signal?: AbortSignal } = {},
  ): Promise<Enforcement> {
    const policy = this.#policy;
    const identity = grantIdentity(options.principal);
    const args = structuredClone(options.args);
    const signal = options.signal ?? new AbortController().signal;
    const { request: recorded, problem } = policy.recordable(request);
    const decision =
      problem === undefined
        ? policy.decide(recorded)
        : deniedDecision(policy.digest, problem[0], [problem[1]]);
    const shadow = this.#shadow?.decide(request);
    let allowed = decision.outcome === 'allow';
    let code = decision.code;
    let approval: ApprovalOutcome | undefined;

    let key: string | undefined;
    const revokedNow = this.#revoked(recorded);
    if (revokedNow !== undefined && decision.outcome !== 'deny') {
      allowed = false;
      code = revokedNow;
    } else if (decision.outcome === 'escalate' && this.mode === 'shadow') {
      // Shadow mode observes; it never asks a person to approve a call it will allow anyway.
      allowed = false;
      code = 'approval_required';
    } else if (decision.outcome === 'escalate' && !signal.aborted) {
      key =
        identity === undefined
          ? undefined
          : JSON.stringify([recorded.agent, recorded.tool, recorded.onBehalfOf, ...identity]);
      ({ allowed, code, approval } = await this.#escalate(decision, recorded, key, args, signal));
    }

    if (signal.aborted) {
      allowed = false;
      code = decision.outcome === 'escalate' ? 'approval_cancelled' : 'cancelled';
    }
    const final: FinalOutcome =
      !signal.aborted && (this.mode === 'shadow' || allowed) ? 'allow' : 'deny';
    const finalCode = this.mode === 'shadow' ? `shadow:${code}` : code;
    const body: DecisionBody = {
      schema: 'tokenfold.decision.v1',
      ts: this.#timestamp(),
      mode: this.mode,
      request: recorded,
      requestValid: problem === undefined,
      decision,
      final,
      finalCode,
      ...(shadow === undefined ? {} : { shadow }),
      ...(approval === undefined ? {} : { approval: withoutArgs(approval) }),
    };
    const ttl = approval?.grant?.ttlMs;
    const expiresAt =
      allowed &&
      approval?.grant?.once !== true &&
      typeof ttl === 'number' &&
      Number.isSafeInteger(ttl) &&
      ttl > 0
        ? body.ts + ttl
        : undefined;
    const record = await this.#log.append(body, signal.aborted ? undefined : signal);
    if (final === 'allow') signal.throwIfAborted();
    if (key !== undefined && expiresAt !== undefined && this.#unexpired(expiresAt)) {
      if (!this.#grants.has(key) && this.#grants.size >= this.#maxGrants)
        this.#grants.delete(this.#grants.keys().next().value!);
      this.#grants.set(key, expiresAt);
    }
    return {
      allowed: final === 'allow',
      code: finalCode,
      decision,
      ...(approval === undefined ? {} : { approval }),
      record,
    };
  }

  #timestamp(): number {
    try {
      const now = this.#clock.now();
      if (!Number.isFinite(now)) throw new RangeError('Expected a finite timestamp.');
      return now;
    } catch (cause) {
      throw new DecisionLogError('audit_clock_failed', 'The audit timestamp is unavailable.', {
        cause,
      });
    }
  }

  #unexpired(expiry: number): boolean {
    try {
      return Number.isFinite(expiry) && this.#timestamp() < expiry;
    } catch {
      return false;
    }
  }

  async #escalate(
    decision: Decision,
    request: DecisionRequest,
    key: string | undefined,
    args: Json | undefined,
    signal: AbortSignal,
  ): Promise<{ allowed: boolean; code: string; approval?: ApprovalOutcome }> {
    if (key !== undefined) {
      const until = this.#grants.get(key);
      if (until !== undefined) {
        if (this.#unexpired(until)) return { allowed: true, code: 'approval_granted_earlier' };
        this.#grants.delete(key);
      }
    }
    const approver = this.#approver;
    if (approver === undefined) return { allowed: false, code: 'approval_unavailable' };
    let approval: ApprovalOutcome;
    const lifetime = new AbortController();
    const waiting = AbortSignal.any([signal, lifetime.signal]);
    const elapsed = Symbol();
    const clockFailed = Symbol();
    try {
      const start = this.#clock.now();
      if (!Number.isFinite(start)) return { allowed: false, code: 'approval_error' };
      const deadline = this.#clock.sleep(this.approvalTimeoutMs, waiting).then(
        () => elapsed,
        () => clockFailed,
      );
      const answer = approver.approve(
        { ...structuredClone({ decision, request }), ...(args === undefined ? {} : { args }) },
        waiting,
      );
      const result = await raceAbort(Promise.race([answer, deadline]), waiting);
      waiting.throwIfAborted();
      if (typeof result === 'symbol')
        return { allowed: false, code: result === elapsed ? 'approval_timeout' : 'approval_error' };
      approval = structuredClone(result);
      if (!validApproval(approval)) return { allowed: false, code: 'approval_error' };
      const duration = this.#clock.now() - start;
      if (!Number.isFinite(duration) || duration < 0)
        return { allowed: false, code: 'approval_error' };
      if (duration >= this.approvalTimeoutMs) return { allowed: false, code: 'approval_timeout' };
    } catch {
      return { allowed: false, code: signal.aborted ? 'approval_cancelled' : 'approval_error' };
    } finally {
      lifetime.abort();
    }
    if (!approval.approved) return { allowed: false, code: 'approval_declined', approval };
    // The wait may have been long: a revocation made meanwhile still applies.
    const revoked = this.#revoked(request);
    if (revoked !== undefined)
      return { allowed: false, code: `${revoked}_during_approval`, approval };
    return { allowed: true, code: 'approved', approval };
  }

  #revoked(request: DecisionRequest): string | undefined {
    const source = this.#revocationSource;
    if (source === undefined) return undefined;
    try {
      const current = source();
      if (!isJsonObject(current)) return 'revocation_check_failed';
      if (typeof current.then === 'function') {
        void Promise.resolve(current).catch(() => undefined);
        return 'revocation_check_failed';
      }
      if (Object.prototype.toString.call(current) !== '[object Object]')
        return 'revocation_check_failed';
      for (const [key, value, code] of [
        ['agents', request.agent, 'agent_revoked'],
        ['tools', request.tool, 'tool_revoked'],
      ] as const) {
        const patterns = current[key];
        if (patterns === undefined) continue;
        if (!Array.isArray(patterns)) return 'revocation_check_failed';
        const count: number = patterns.length;
        if (!Number.isSafeInteger(count) || count < 0 || count > this.#maxRevocationPatterns)
          return 'revocation_check_failed';
        for (let index = 0; index < count; index++) {
          if (!Object.hasOwn(patterns, index)) return 'revocation_check_failed';
          const pattern: unknown = patterns[index];
          if (typeof pattern !== 'string') return 'revocation_check_failed';
          if (new Glob(pattern).matches(value)) return code;
        }
      }
      return undefined;
    } catch {
      return 'revocation_check_failed';
    }
  }
}

function grantIdentity(
  principal: PolicyPrincipal | undefined,
): readonly (string | undefined)[] | undefined {
  try {
    if (principal !== undefined && !isJsonObject(principal as unknown)) return undefined;
    const identity = [principal?.subject, principal?.tenant, principal?.onBehalfOf];
    return identity.every(
      (value) => value === undefined || (typeof value === 'string' && value.length <= 256),
    )
      ? identity
      : undefined;
  } catch {
    return undefined;
  }
}

function withoutArgs(approval: ApprovalOutcome): Omit<ApprovalOutcome, 'args'> {
  const { approved, approver, reason, at, grant } = approval;
  return {
    approved,
    approver,
    reason,
    at,
    ...(grant === undefined
      ? {}
      : {
          grant: {
            ...(grant.once === undefined ? {} : { once: grant.once }),
            ...(grant.ttlMs === undefined ? {} : { ttlMs: grant.ttlMs }),
          },
        }),
  };
}

function validApproval(approval: ApprovalOutcome): boolean {
  if (
    typeof approval?.approved !== 'boolean' ||
    typeof approval.approver !== 'string' ||
    typeof approval.reason !== 'string' ||
    !Number.isFinite(approval.at)
  )
    return false;
  const { args, grant } = approval;
  if (args !== undefined) {
    if (!isJsonObject(args)) return false;
    canonicalJson(args);
  }
  return (
    grant === undefined ||
    (isJsonObject(grant) &&
      (Object.getPrototypeOf(grant) === Object.prototype ||
        Object.getPrototypeOf(grant) === null) &&
      (grant.once === undefined || typeof grant.once === 'boolean') &&
      (grant.ttlMs === undefined || (Number.isSafeInteger(grant.ttlMs) && grant.ttlMs > 0)))
  );
}
