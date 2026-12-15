import { requireInteger } from '@tokenfold/util';
import { DecisionLogError } from './errors.ts';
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
  /** Sequence numbers whose original inputs could not be replayed. */
  readonly unreplayable?: readonly number[];
  readonly changed: readonly ReplayChange[];
}

/**
 * Re-decides logged requests under a candidate policy, to see what a change would do before it
 * ships. Evaluates the declared inputs retained in each record.
 */
export class PolicyReplayer {
  readonly #candidate: Policy;

  constructor(candidate: Policy) {
    if (typeof candidate?.decide !== 'function') throw new TypeError('candidate must be a Policy.');
    this.#candidate = candidate;
  }

  replay(records: Iterable<DecisionRecord>, options: { maxRecords?: number } = {}): ReplayReport {
    const limit = requireInteger(options.maxRecords ?? 100_000, 'maxRecords', { min: 1 });
    let total = 0;
    const changed: ReplayChange[] = [];
    const unreplayable: number[] = [];
    for (const record of records) {
      if (total >= limit) throw new DecisionLogError('log_limit', 'Too many records to replay.');
      total++;
      const valid =
        record.requestValid ??
        !(
          record.decision.outcome === 'deny' &&
          ['invalid_request', 'invalid_input', 'path_traversal'].includes(record.decision.code)
        );
      if (!valid) {
        unreplayable.push(record.seq);
        continue;
      }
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
    return unreplayable.length ? { total, changed, unreplayable } : { total, changed };
  }
}
