# @tokenfold/policy

Rule-based authorization for agent tool calls, with Cedar's semantics and no dependencies besides
`@tokenfold/util`. Covers approvals, a hash-chained decision log, shadow mode, and replay of
logged decisions against a candidate policy. Runs unchanged on Node 24+, Deno, Bun, Cloudflare
Workers and browsers.

```sh
pnpm add @tokenfold/policy
```

```ts
import { DecisionLog, Enforcer, EnforcerToolPolicy, MemoryDecisionSink, Policy } from '@tokenfold/policy';

const policy = await Policy.create({
  schema: 'tokenfold.policy.v1',
  version: '2026-12-01',
  inputs: { 'fs_*': { path: 'path' }, pay: { amount: 'int', currency: 'string' } },
  rules: [
    { id: 'reads', effect: 'permit', tools: ['fs_read*', 'search'] },
    { id: 'no-secrets', effect: 'forbid', tools: ['fs_*'], constraints: [{ id: 'secrets', input: 'path', kind: 'prefix', values: ['secrets/'] }] },
    { id: 'payments', effect: 'escalate', tools: ['pay'], onBehalfOf: ['*@example.com'] },
  ],
});

const enforcer = new Enforcer({
  policy,
  log: new DecisionLog(new MemoryDecisionSink()), // or your own durable DecisionSink
  approver: { approve: async (request, signal) => askAPerson(request, signal) },
  approvalTimeoutMs: 5 * 60_000,
});

// As @tokenfold/harness's tool policy:
const harness = new Harness({ agent, store, policy: new EnforcerToolPolicy(enforcer, { agent: 'support-bot' }) });
```

## Decisions

A rule applies when its tool globs match, its `agents` globs match (if given), its `onBehalfOf`
globs match the principal (if given), and all its `constraints` hold. Then:

1. A matching `forbid` denies. Any forbid wins.
2. Otherwise a matching `escalate` needs approval, even if a `permit` also matches.
3. Otherwise a matching `permit` allows.
4. Otherwise the request is denied (`no_matching_rule`).

Revoked agents and tools are denied first. Every `Decision` carries an `outcome`, a reason `code`,
the `ruleIds` behind it and the policy's `digest`, which is the sha256 of its canonical JSON.

`decide` never throws: a bad request, an invalid input, a constraint that can't be evaluated, or an
engine that throws all become denials with their own code (`invalid_request`, `path_traversal`,
`evaluation_error`, `engine_error`). A `PolicyEngine` can replace the built-in `RuleEngine`, to plug
in Cedar for example.

| Constraint | Holds when |
|---|---|
| `prefix` | the input starts with one of `values`; `secrets/` also matches `secrets` itself |
| `deny_glob` | the input matches none of the globs in `values` (`ignoreCase` optional) |
| `one_of` | the input is one of `values` |
| `min` / `max` | the numeric input is at least / at most `value` |

## Declared inputs

Only inputs declared in `inputs` (per tool glob, typed `string`, `path` or `int`) are evaluated and
logged. Everything else in a call is dropped, so secrets in arguments don't reach the audit log.
Paths are made canonical (an empty path is the root, `.`), and a path that escapes with `..`, an encoded `..`, or a control
character is denied as `path_traversal`. A constraint on an undeclared input is an
`evaluation_error`, which is a denial.

## Enforcement and approvals

`Enforcer.enforce(request, { args, signal })` decides, resolves escalations, and appends a record to
the decision log before returning:

- **Escalations** go to the `PolicyApprover`, with `approvalTimeoutMs`. With no approver, or if it
  declines, throws or times out, the call is denied (`approval_unavailable`, `approval_declined`,
  `approval_error`, `approval_timeout`).
- **Revocations** come from an optional `revoked()` source. They're checked again after an approval
  wait, so a revocation made meanwhile still applies (`tool_revoked_during_approval`).
- **Grants:** an approval with `grant: { ttlMs }` approves the same agent, tool and principal for a
  while. `grant: { once: true }` approves only this call.
- **Shadow mode** (`mode: 'shadow'`) allows every call but records what the policy would have done.
  It never asks the approver: an escalation is recorded as `shadow:approval_required`.
  A `shadow` candidate policy can be evaluated beside the real one, with its decision recorded for
  comparison.

## Decision log

`DecisionLog` chains each record to the one before it: the record's hash covers its body, its
sequence number and the previous hash. `DecisionLog.verify(records)` checks continuity from
sequence 1 and recomputes each hash. To verify a later segment, pass `{ last: checkpoint }` with
the trusted sequence number and hash immediately preceding that segment.

To detect a missing tail, pass `expectedHead` with the final sequence number and hash saved
independently of the records being checked. A short segment reports the first missing sequence in
`brokenAt`. An extra record or mismatched final hash also fails verification. For a trusted empty
log, use `{ seq: 0, hash: GENESIS }`.

A `DecisionSink` must not resolve `append` until the record is durable. If it fails, the call is
rejected and the chain is unchanged, so `EnforcerToolPolicy` stops the run rather than act
without a record.

## Replay

`new PolicyReplayer(candidate).replay(records)` evaluates the declared inputs retained by the
original policy. The report lists outcome changes in `changed`. If validation discarded the
original inputs, the record's sequence number appears in `unreplayable` and counts toward
`total`.

Older records have no `requestValid` marker. Replay conservatively skips denials with code
`invalid_input`, `invalid_request`, or `path_traversal`, including custom engines that reused
those codes.
