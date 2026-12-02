import type { Policy } from './policy.ts';
import type { DecisionRecord, Outcome } from './types.ts';

export interface ReplayChange {
  /** The original decision's id. */
  readonly id: string;
  readonly seq: number;
  readonly tool: string;
  readonly from: Outcome;
  readonly to: Outcome;
  /** The candidate's reason code. */
  readonly code: string;
}

export interface ReplayReport {
  readonly total: number;
  readonly changed: readonly ReplayChange[];
}

/**
 * Re-decides logged requests under a candidate policy, to see what a change would do before it
 * ships. Uses the logged (declared-only, canonical) requests, so it sees what the original saw.
 */
export class PolicyReplayer {
  readonly #candidate: Policy;

  constructor(candidate: Policy) {
    if (typeof candidate?.decide !== 'function') throw new TypeError('candidate must be a Policy.');
    this.#candidate = candidate;
  }

  replay(records: Iterable<DecisionRecord>): ReplayReport {
    let total = 0;
    const changed: ReplayChange[] = [];
    for (const record of records) {
      total++;
      const next = this.#candidate.decide(record.request);
      if (next.outcome !== record.decision.outcome) {
        changed.push({
          id: record.decision.id,
          seq: record.seq,
          tool: record.request.tool,
          from: record.decision.outcome,
          to: next.outcome,
          code: next.code,
        });
      }
    }
    return { total, changed };
  }
}
