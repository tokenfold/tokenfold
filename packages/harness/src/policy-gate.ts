import {
  type GateDecision,
  parseGateDecision,
  type ToolCall,
  type ToolGate,
} from '@tokenfold/agent';
import {
  type Clock,
  canonicalJson,
  isJsonObject,
  raceAbort,
  requireInteger,
  SystemClock,
} from '@tokenfold/util';
import { GrantCache } from './grant-cache.ts';
import type { ApprovalAnswer, ApprovalPrompt, Approver, Principal, ToolPolicy } from './policy.ts';

export interface PolicyGateOptions {
  readonly policy: ToolPolicy;
  /** Answers an `ask`. Without one, `ask` is a denial. */
  readonly approver?: Approver;
  readonly principal?: Principal;
  /** Timed approvals, shared between gates. Defaults to a new `GrantCache`. */
  readonly grants?: GrantCache;
  /** How long the approver may take before the call is denied with `approval_timeout`. Defaults to 600,000 ms. */
  readonly approvalTimeoutMs?: number;
  /** Times the approval wait. Defaults to the system clock. */
  readonly clock?: Clock;
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 600_000;

/**
 * Turns a `ToolPolicy` into the agent's `ToolGate`. An `ask` decision goes to the `Approver`; with
 * no approver, it is a denial. Fails closed: a policy or approver that throws stops the run, and an
 * approver that does not answer within `approvalTimeoutMs` is a denial.
 */
export class PolicyGate implements ToolGate {
  readonly approvalTimeoutMs: number;
  readonly #policy: ToolPolicy;
  readonly #approver: Approver | undefined;
  readonly #principal: Principal | undefined;
  readonly #grants: GrantCache;
  readonly #clock: Clock;

  constructor(options: PolicyGateOptions) {
    if (typeof options?.policy?.decide !== 'function')
      throw new TypeError('policy must be a ToolPolicy.');
    if (options.approver !== undefined && typeof options.approver?.approve !== 'function')
      throw new TypeError('approver must be an Approver.');
    if (
      options.grants !== undefined &&
      (typeof options.grants?.has !== 'function' || typeof options.grants.grant !== 'function')
    )
      throw new TypeError('grants must be a GrantCache.');
    if (
      options.clock !== undefined &&
      (typeof options.clock?.sleep !== 'function' || typeof options.clock.now !== 'function')
    )
      throw new TypeError('clock must be a Clock.');
    this.approvalTimeoutMs = requireInteger(
      options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
      'approvalTimeoutMs',
      { min: 1 },
    );
    this.#policy = options.policy;
    this.#approver = options.approver;
    this.#principal = options.principal;
    this.#grants = options.grants ?? new GrantCache();
    this.#clock = options.clock ?? new SystemClock();
  }

  async check(call: ToolCall, signal: AbortSignal): Promise<GateDecision> {
    signal.throwIfAborted();
    const request = structuredClone(call);
    const principal = this.#principal;
    const scope =
      principal === undefined
        ? undefined
        : Object.freeze({
            ...principal,
            ...(principal.subject === undefined ? {} : { subject: principal.subject }),
            ...(principal.tenant === undefined ? {} : { tenant: principal.tenant }),
            ...(principal.onBehalfOf === undefined ? {} : { onBehalfOf: principal.onBehalfOf }),
          });
    const verdict = await raceAbort(
      Promise.resolve(this.#policy.decide(structuredClone(request), scope, signal)),
      signal,
    );
    signal.throwIfAborted();
    const decision = structuredClone(verdict);
    signal.throwIfAborted();
    if (!isJsonObject(decision as unknown)) throw new TypeError('Invalid tool policy decision.');
    if ('ask' in decision) {
      if (
        'allow' in decision ||
        'rewrite' in decision ||
        'stop' in decision ||
        'reason' in decision ||
        'reasonCode' in decision ||
        'input' in decision ||
        !isJsonObject(decision.ask as unknown) ||
        typeof decision.ask.prompt !== 'string' ||
        (decision.ask.decisionId !== undefined && typeof decision.ask.decisionId !== 'string')
      )
        throw new TypeError('Invalid tool policy approval prompt.');
      if (decision.ask.payload !== undefined) {
        if (!isJsonObject(decision.ask.payload)) throw new TypeError('Invalid approval payload.');
        canonicalJson(decision.ask.payload);
      }
      return this.#ask(request, decision.ask, scope, signal);
    }
    if ('rewrite' in decision) {
      if ('allow' in decision || 'input' in decision || !isJsonObject(decision.rewrite))
        throw new TypeError('Invalid tool policy rewrite.');
      const { rewrite, ...rest } = decision;
      return parseGateDecision({ ...rest, allow: true, input: rewrite });
    }
    if ('input' in decision) throw new TypeError('A policy must use rewrite to edit input.');
    return parseGateDecision(decision);
  }

  async #ask(
    call: ToolCall,
    prompt: ApprovalPrompt,
    scope: Principal | undefined,
    signal: AbortSignal,
  ): Promise<GateDecision> {
    const ids = prompt.decisionId === undefined ? {} : { decisionId: prompt.decisionId };
    const tool = call.name;
    const granted = this.#grants.has(tool, scope, signal);
    signal.throwIfAborted();
    if (granted) return { allow: true, ...ids };
    if (this.#approver === undefined) {
      return {
        allow: false,
        reason: `Not run: ${call.name} needs approval, and no one is available to approve it.`,
        reasonCode: 'approval_unavailable',
        ...ids,
      };
    }
    const response = await this.#approve(this.#approver, call, prompt, signal);
    signal.throwIfAborted();
    if (response === TIMED_OUT) {
      return {
        allow: false,
        reason: `Not run: no one approved ${call.name} within ${this.approvalTimeoutMs} ms.`,
        reasonCode: 'approval_timeout',
        ...ids,
      };
    }
    const answer = structuredClone(response);
    signal.throwIfAborted();
    if (!isJsonObject(answer as unknown) || typeof answer.approved !== 'boolean')
      throw new TypeError('Invalid tool approval answer.');
    if (!answer.approved) {
      if (
        'grant' in answer ||
        'input' in answer ||
        (answer.stop !== undefined && typeof answer.stop !== 'boolean') ||
        (answer.reason !== undefined && typeof answer.reason !== 'string')
      )
        throw new TypeError('Invalid declined tool approval.');
      return {
        allow: false,
        reason: answer.reason ?? `Not run: the person declined ${call.name}.`,
        reasonCode: 'approval_declined',
        ...(answer.stop === true ? { stop: true } : {}),
        ...ids,
      };
    }
    if (
      'reason' in answer ||
      'stop' in answer ||
      (answer.grant !== undefined && answer.grant !== 'once' && !isJsonObject(answer.grant))
    )
      throw new TypeError('Invalid tool approval grant.');
    // A timed grant covers the tool, not this input: later calls would run unedited input unasked.
    if (answer.input !== undefined && typeof answer.grant === 'object')
      throw new TypeError('An approval cannot both edit the input and grant the tool for a while.');
    const allowed = parseGateDecision({
      allow: true,
      ...(answer.input === undefined ? {} : { input: answer.input }),
      ...ids,
    });
    if (typeof answer.grant === 'object')
      this.#grants.grant(tool, answer.grant.ttlMs, scope, signal);
    signal.throwIfAborted();
    return allowed;
  }

  /** The approver's answer, or `TIMED_OUT`. The approver's signal ends with the wait. */
  async #approve(
    approver: Approver,
    call: ToolCall,
    prompt: ApprovalPrompt,
    signal: AbortSignal,
  ): Promise<ApprovalAnswer | typeof TIMED_OUT> {
    const lifetime = new AbortController();
    const waiting = AbortSignal.any([signal, lifetime.signal]);
    try {
      const start = this.#clock.now();
      signal.throwIfAborted();
      if (!Number.isFinite(start)) return TIMED_OUT;
      const deadline = this.#clock
        .sleep(this.approvalTimeoutMs, waiting)
        .then((): typeof TIMED_OUT => TIMED_OUT);
      // Rejects only when the wait ends first; the race below reports that instead.
      deadline.catch(() => {});
      signal.throwIfAborted();
      const answer = Promise.resolve(approver.approve(call, prompt, waiting));
      const result = await raceAbort(Promise.race([answer, deadline]), signal);
      const elapsed = this.#clock.now() - start;
      return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < this.approvalTimeoutMs
        ? result
        : TIMED_OUT;
    } finally {
      lifetime.abort();
    }
  }
}

const TIMED_OUT: unique symbol = Symbol('timed out');
