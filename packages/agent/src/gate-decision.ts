import { canonicalJson, isJsonObject } from '@tokenfold/util';
import type { GateDecision } from './types.ts';

/** Validates a gate's answer before its caller can authorize execution or apply edited input. */
export function parseGateDecision(value: unknown): GateDecision {
  const decision: unknown = structuredClone(value);
  if (
    !isJsonObject(decision) ||
    typeof decision.allow !== 'boolean' ||
    'ask' in decision ||
    'rewrite' in decision ||
    (decision.decisionId !== undefined && typeof decision.decisionId !== 'string')
  ) {
    throw new TypeError('ToolGate.check must return { allow: true } or { allow: false, reason }.');
  }
  const id = decision.decisionId === undefined ? {} : { decisionId: decision.decisionId };
  if (decision.allow) {
    if ('reason' in decision || 'reasonCode' in decision || 'stop' in decision)
      throw new TypeError('An allowing gate decision contains denial fields.');
    if (decision.input === undefined) return { allow: true, ...id };
    if (!isJsonObject(decision.input))
      throw new TypeError('Gate replacement input must be a JSON object.');
    canonicalJson(decision.input);
    return { allow: true, input: decision.input, ...id };
  }
  if (
    'input' in decision ||
    typeof decision.reason !== 'string' ||
    decision.reason.trim() === '' ||
    (decision.reasonCode !== undefined && typeof decision.reasonCode !== 'string') ||
    (decision.stop !== undefined && typeof decision.stop !== 'boolean')
  )
    throw new TypeError('A denying gate decision needs a reason and valid denial fields.');
  return {
    allow: false,
    reason: decision.reason,
    ...id,
    ...(decision.reasonCode === undefined ? {} : { reasonCode: decision.reasonCode }),
    ...(decision.stop === undefined ? {} : { stop: decision.stop }),
  };
}
