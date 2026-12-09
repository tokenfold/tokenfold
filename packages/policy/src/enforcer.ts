import { type Clock, Glob, type Json, requireInteger, SystemClock } from '@tokenfold/util';
import type { DecisionLog } from './decision-log.ts';
import type { Policy } from './policy.ts';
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
  readonly #o: EnforcerOptions;
  readonly #clock: Clock;
  readonly #grants = new Map<string, number>();
  readonly #maxGrants: number;

  constructor(options: EnforcerOptions) {
    if (typeof options?.policy?.decide !== 'function')
      throw new TypeError('policy must be a Policy.');
    if (typeof options.log?.append !== 'function')
      throw new TypeError('log must be a DecisionLog.');
    this.mode = options.mode ?? 'enforce';
    if (this.mode !== 'enforce' && this.mode !== 'shadow')
      throw new TypeError('mode must be enforce or shadow.');
    this.approvalTimeoutMs = requireInteger(
      options.approvalTimeoutMs ?? 600_000,
      'approvalTimeoutMs',
      { min: 1 },
    );
    this.#maxGrants = requireInteger(options.maxGrants ?? 1000, 'maxGrants', { min: 1 });
    this.#o = options;
    this.#clock = options.clock ?? new SystemClock();
  }

  async enforce(
    request: DecisionRequest,
    options: { args?: Json; principal?: PolicyPrincipal; signal?: AbortSignal } = {},
  ): Promise<Enforcement> {
    const { policy } = this.#o;
    const signal = options.signal ?? new AbortController().signal;
    const decision = policy.decide(request);
    const shadow = this.#o.shadow?.decide(request);
    const recorded = policy.recordable(request).request;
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
    } else if (decision.outcome === 'escalate') {
      key = grantKey(recorded, options.principal);
      ({ allowed, code, approval } = await this.#escalate(
        decision,
        recorded,
        key,
        options.args,
        signal,
      ));
    }

    const final: FinalOutcome = this.mode === 'shadow' || allowed ? 'allow' : 'deny';
    const finalCode = this.mode === 'shadow' ? `shadow:${code}` : code;
    const body: DecisionBody = {
      schema: 'tokenfold.decision.v1',
      ts: this.#clock.now(),
      mode: this.mode,
      request: recorded,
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
    const record = await this.#o.log.append(body, signal.aborted ? undefined : signal);
    if (key !== undefined && expiresAt !== undefined && expiresAt > this.#clock.now()) {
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
        if (until > this.#clock.now()) return { allowed: true, code: 'approval_granted_earlier' };
        this.#grants.delete(key);
      }
    }
    const approver = this.#o.approver;
    if (approver === undefined) return { allowed: false, code: 'approval_unavailable' };
    let approval: ApprovalOutcome;
    const timeout = AbortSignal.timeout(this.approvalTimeoutMs);
    try {
      const waiting = AbortSignal.any([signal, timeout]);
      approval = await raceSignal(
        approver.approve({ decision, request, ...(args === undefined ? {} : { args }) }, waiting),
        waiting,
      );
      if (typeof approval?.approved !== 'boolean')
        return { allowed: false, code: 'approval_error' };
    } catch {
      if (signal.aborted) return { allowed: false, code: 'approval_cancelled' };
      // A timeout is a denial, and so is an approver that fails.
      return { allowed: false, code: timeout.aborted ? 'approval_timeout' : 'approval_error' };
    }
    if (!approval.approved) return { allowed: false, code: 'approval_declined', approval };
    // The wait may have been long: a revocation made meanwhile still applies.
    const revoked = this.#revoked(request);
    if (revoked !== undefined)
      return { allowed: false, code: `${revoked}_during_approval`, approval };
    return { allowed: true, code: 'approved', approval };
  }

  #revoked(request: DecisionRequest): string | undefined {
    const source = this.#o.revoked;
    if (source === undefined) return undefined;
    let current: ReturnType<RevocationSource>;
    try {
      current = source();
    } catch {
      return 'revocation_check_failed';
    }
    if ((current.agents ?? []).some((g) => new Glob(g).matches(request.agent)))
      return 'agent_revoked';
    if ((current.tools ?? []).some((g) => new Glob(g).matches(request.tool))) return 'tool_revoked';
    return undefined;
  }
}

function grantKey(
  request: DecisionRequest,
  principal: PolicyPrincipal | undefined,
): string | undefined {
  const identity = [principal?.subject, principal?.tenant, principal?.onBehalfOf];
  for (const value of identity) {
    if (value !== undefined && (typeof value !== 'string' || value.length > 256)) return undefined;
  }
  return JSON.stringify([request.agent, request.tool, request.onBehalfOf, ...identity]);
}

function withoutArgs(approval: ApprovalOutcome): Omit<ApprovalOutcome, 'args'> {
  const { args: _args, ...rest } = approval;
  return rest;
}

function raceSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  work.then(
    (v) => {
      signal.removeEventListener('abort', onAbort);
      resolve(v);
    },
    (e: unknown) => {
      signal.removeEventListener('abort', onAbort);
      reject(e);
    },
  );
  return promise;
}
