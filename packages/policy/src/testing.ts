import { canonicalJson, type Json, TokenfoldError } from '@tokenfold/util';
import { type ConformanceCase, conformanceCases } from '@tokenfold/util/testing';
import { DecisionLog, type DecisionSink, GENESIS } from './decision-log.ts';
import type {
  ApprovalOutcome,
  DecisionBody,
  DecisionRecord,
  Outcome,
  PolicyApprover,
  PolicyDocument,
  PolicyEngine,
  Rule,
} from './types.ts';

export interface DecisionSinkFixture {
  readonly sink: DecisionSink;
  read(signal?: AbortSignal): readonly DecisionRecord[] | Promise<readonly DecisionRecord[]>;
}

export type { ConformanceCase } from '@tokenfold/util/testing';

function body(id: string): DecisionBody {
  return {
    schema: 'tokenfold.decision.v1',
    ts: 100,
    mode: 'enforce',
    request: { agent: 'sample', tool: 'lookup', inputs: {} },
    decision: {
      id,
      outcome: 'allow',
      code: 'permitted',
      digest: GENESIS,
      reasons: [],
      ruleIds: [],
    },
    final: 'allow',
    finalCode: 'permitted',
  };
}

function contents(records: readonly DecisionRecord[]): string {
  return canonicalJson(records as unknown as Json);
}

/** Supply an empty sink and a reader observing its committed records for each case. */
export function decisionSinkConformance(
  create: (signal?: AbortSignal) => DecisionSinkFixture | Promise<DecisionSinkFixture>,
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'persists independent decision records in append order',
      async run(signal) {
        const { sink, read } = await create(signal);
        const chain = new DecisionLog({ append: async () => {} });
        const first = await chain.append(body('first'), signal);
        const second = await chain.append(body('second'), signal);
        const expected = contents([first, second]);
        await sink.append(first, signal);
        Reflect.set(first.request, 'tool', 'changed');
        await sink.append(second, signal);
        if (contents(await read(signal)) !== expected)
          throw new TokenfoldError(
            'conformance_failed',
            'Appended decisions must retain their contents and order.',
          );
      },
    },
    {
      name: 'rejects an aborted append and preserves the existing decision chain',
      async run(signal) {
        const { sink, read } = await create(signal);
        const chain = new DecisionLog({ append: async () => {} });
        const first = await chain.append(body('first'), signal);
        const second = await chain.append(body('second'), signal);
        const expected = contents([first]);
        await sink.append(first, signal);
        const aborted = AbortSignal.abort();
        try {
          await sink.append(second, aborted);
        } catch (cause) {
          if (cause === aborted.reason && contents(await read(signal)) === expected) return;
          throw new TokenfoldError(
            'conformance_failed',
            'A cancelled append must preserve the chain and reject with the abort reason.',
            { cause },
          );
        }
        throw new TokenfoldError('conformance_failed', 'An aborted decision append must reject.');
      },
    },
  ]);
}

/** Checks the precedence of the policy language against a fresh engine per case. */
export function policyEngineConformance(
  create: (signal?: AbortSignal) => PolicyEngine,
): ConformanceCase[] {
  const cases: readonly { name: string; effects: readonly Rule['effect'][]; outcome: Outcome }[] = [
    { name: 'denies a request without a matching permit', effects: [], outcome: 'deny' },
    { name: 'allows a matching permit', effects: ['permit'], outcome: 'allow' },
    {
      name: 'escalates when a matching permit also needs approval',
      effects: ['escalate', 'permit'],
      outcome: 'escalate',
    },
    {
      name: 'denies when a forbid matches alongside other rules',
      effects: ['forbid', 'escalate', 'permit'],
      outcome: 'deny',
    },
  ];
  return conformanceCases(
    cases.map(({ name, effects, outcome }) => ({
      name,
      async run(signal: AbortSignal): Promise<void> {
        signal?.throwIfAborted();
        const doc: PolicyDocument = {
          schema: 'tokenfold.policy.v1',
          version: '1',
          rules: effects.map((effect) => ({ id: effect, effect, tools: ['lookup'] })),
        };
        const result = create(signal).evaluate(doc, {
          agent: 'sample',
          tool: 'lookup',
          inputs: {},
        });
        if (result.outcome !== outcome || result.errors.length !== 0)
          throw new TokenfoldError('conformance_failed', name);
      },
    })),
  );
}

/** An already cancelled request can be declined or rejected, but can never be approved. */
export function policyApproverConformance(
  create: (signal?: AbortSignal) => PolicyApprover,
): ConformanceCase[] {
  return conformanceCases([
    {
      name: 'refuses an approval request whose signal is already aborted',
      async run(signal: AbortSignal): Promise<void> {
        const sample = body('cancelled');
        const request = {
          request: sample.request,
          decision: { ...sample.decision, outcome: 'escalate' as const, code: 'approval_required' },
        };
        const approver = create(signal);
        let response: ApprovalOutcome;
        try {
          response = await approver.approve(request, AbortSignal.abort());
        } catch {
          return;
        }
        if (response.approved !== false)
          throw new TokenfoldError(
            'conformance_failed',
            'A cancelled approval request must be refused.',
          );
      },
    },
  ]);
}
