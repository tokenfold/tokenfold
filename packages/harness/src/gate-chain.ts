import {
  type GateDecision,
  parseGateDecision,
  type ToolCall,
  type ToolGate,
} from '@tokenfold/agent';
import { raceAbort } from '@tokenfold/util';

/** Runs gates in order: each must allow, and a rewrite from one is what the next sees. */
export class GateChain implements ToolGate {
  readonly #gates: readonly ToolGate[];

  constructor(gates: readonly ToolGate[]) {
    this.#gates = [...gates];
  }

  async check(call: ToolCall, signal: AbortSignal): Promise<GateDecision> {
    signal.throwIfAborted();
    let current = structuredClone(call);
    let rewritten = false;
    let decisionId: string | undefined;
    for (const gate of this.#gates) {
      const verdict = await raceAbort(
        Promise.resolve(gate.check(structuredClone(current), signal)),
        signal,
      );
      signal.throwIfAborted();
      const decision = parseGateDecision(verdict);
      signal.throwIfAborted();
      if (!decision.allow) return decision;
      decisionId = decision.decisionId ?? decisionId;
      if (decision.input !== undefined) {
        current = { ...current, input: decision.input };
        rewritten = true;
      }
    }
    return {
      allow: true,
      ...(rewritten ? { input: current.input } : {}),
      ...(decisionId === undefined ? {} : { decisionId }),
    };
  }
}
