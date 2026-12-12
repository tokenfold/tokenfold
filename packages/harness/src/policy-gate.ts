import {
  type GateDecision,
  parseGateDecision,
  type ToolCall,
  type ToolGate,
} from '@tokenfold/agent';
import { canonicalJson, isJsonObject, raceAbort } from '@tokenfold/util';
import { GrantCache } from './grant-cache.ts';
import type { ApprovalPrompt, Approver, Principal, ToolPolicy } from './policy.ts';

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
    if (this.#grants.has(tool, scope)) return { allow: true, ...ids };
    if (this.#approver === undefined) {
      return {
        allow: false,
        reason: `Not run: ${call.name} needs approval, and no one is available to approve it.`,
        reasonCode: 'approval_unavailable',
        ...ids,
      };
    }
    const response = await raceAbort(
      Promise.resolve(this.#approver.approve(call, prompt, signal)),
      signal,
    );
    signal.throwIfAborted();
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
    const allowed = parseGateDecision({
      allow: true,
      ...(answer.input === undefined ? {} : { input: answer.input }),
      ...ids,
    });
    if (typeof answer.grant === 'object') this.#grants.grant(tool, answer.grant.ttlMs, scope);
    return allowed;
  }
}
