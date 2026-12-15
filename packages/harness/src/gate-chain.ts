import {
  type GateDecision,
  parseGateDecision,
  type ToolCall,
  type ToolGate,
} from '@tokenfold/agent';
import { raceAbort, requireInteger } from '@tokenfold/util';

/** Runs gates in order: each must allow, and a rewrite from one is what the next sees. */
export class GateChain implements ToolGate {
  readonly #gates: readonly ToolGate[];

  /** Needs at least one gate: an empty chain would allow everything. */
  constructor(gates: readonly ToolGate[], options: { readonly maxGates?: number } = {}) {
    if (!Array.isArray(gates)) throw new TypeError('gates must be an array of ToolGates.');
    const maxGates = requireInteger(options.maxGates ?? 1024, 'maxGates', { min: 1 });
    const count = gates.length;
    if (count > maxGates) throw new RangeError(`A gate chain holds at most ${maxGates} gates.`);
    if (count === 0) throw new RangeError('A gate chain needs at least one gate.');
    const snapshot: ToolGate[] = [];
    for (let i = 0; i < count; i++) {
      const gate = gates[i];
      if (typeof gate?.check !== 'function')
        throw new TypeError('Every gate needs a check method.');
      snapshot.push(gate);
    }
    this.#gates = snapshot;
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
