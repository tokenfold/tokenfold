import { isJsonObject, type JsonObject, requireString } from '@tokenfold/util';
import { type Enforcer, scalarInputs } from './enforcer.ts';
import type { DecisionRequest } from './types.ts';

/** A tool call as the harness presents it. */
export interface PolicyToolCall {
  readonly callId: string;
  readonly name: string;
  readonly input: JsonObject;
}

/** Who a run acts for, as the harness presents it. */
export interface PolicyPrincipal {
  readonly subject?: string;
  readonly onBehalfOf?: string;
  readonly tenant?: string;
}

/** The answer in the shape of `@tokenfold/harness`'s `PolicyDecision`. */
export type ToolPolicyDecision =
  | { readonly allow: true; readonly decisionId: string }
  | { readonly rewrite: JsonObject; readonly decisionId: string }
  | {
      readonly allow: false;
      readonly reason: string;
      readonly reasonCode: string;
      readonly decisionId: string;
    };

export type RequestMapper = (
  call: PolicyToolCall,
  principal: PolicyPrincipal | undefined,
) => DecisionRequest;

/**
 * An `Enforcer` as the harness's `ToolPolicy`. Escalations are resolved inside the enforcer (with its
 * approver), so the harness only ever sees allow, deny, or a rewrite when an approver edited the
 * input and the policy allows the edited call. Fails closed: if the decision log cannot be written, `decide` rejects and the run stops.
 */
export class EnforcerToolPolicy {
  readonly #enforcer: Enforcer;
  readonly #map: RequestMapper;

  /**
   * `agent` names the agent in decision requests. `map` overrides how a call becomes a request; by
   * default every top-level string or number input is offered and the policy keeps what it declares.
   */
  constructor(enforcer: Enforcer, options: { agent: string; map?: RequestMapper }) {
    if (typeof enforcer?.enforce !== 'function')
      throw new TypeError('enforcer must be an Enforcer.');
    const agent = requireString(options.agent, 'agent', { maxLength: 256 });
    this.#enforcer = enforcer;
    const map = options.map;
    this.#map =
      map === undefined
        ? (call, principal) => {
            return {
              agent,
              tool: call.name,
              inputs: scalarInputs(call.input),
              callId: call.callId,
              ...(principal?.onBehalfOf === undefined ? {} : { onBehalfOf: principal.onBehalfOf }),
            };
          }
        : (call, principal) => map(structuredClone(call), structuredClone(principal));
  }

  async decide(
    call: PolicyToolCall,
    principal: PolicyPrincipal | undefined,
    signal: AbortSignal,
  ): Promise<ToolPolicyDecision> {
    const who = principal === undefined ? undefined : structuredClone(principal);
    if (who && principal) {
      for (const field of ['subject', 'tenant', 'onBehalfOf'] as const) {
        if (!Object.hasOwn(who, field)) {
          const value = principal[field];
          if (value !== undefined) Object.assign(who, { [field]: value });
        }
      }
    }
    const { name, callId, input } = call;
    const args = structuredClone(input);
    const mapped = this.#map({ name, callId, input: args }, who);
    const result = await this.#enforcer.enforce(mapped, {
      args,
      ...(who === undefined ? {} : { principal: who }),
      signal,
      // Edited arguments are mapped exactly as the original call was, then evaluated again.
      mapArgs: (edited) => this.#map({ name, callId, input: edited }, who),
    });
    signal.throwIfAborted();
    const decisionId = result.decision.id;
    if (!result.allowed) {
      return {
        allow: false,
        reason:
          result.decision.outcome === 'deny'
            ? (result.decision.reasons[0] ?? 'Not allowed by policy.')
            : denialText(result.code, name),
        reasonCode: result.code,
        decisionId,
      };
    }
    const edited = result.approval?.args;
    return isJsonObject(edited) ? { rewrite: edited, decisionId } : { allow: true, decisionId };
  }
}

function denialText(code: string, tool: string): string {
  switch (code) {
    case 'approval_declined':
      return `Not run: the approver declined ${tool}.`;
    case 'approval_timeout':
      return `Not run: no one approved ${tool} in time.`;
    case 'approval_edit_denied':
      return `Not run: the policy does not allow ${tool} with the approver's edits.`;
    case 'approval_unavailable':
      return `Not run: ${tool} needs approval, and no one is available to approve it.`;
    default:
      return `Not run: ${tool} is not allowed (${code}).`;
  }
}
