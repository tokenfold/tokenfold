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
`evaluation_error`, `engine_error`). `RuleEngine` reads the current document on every evaluation and caches up to 1,024 compiled glob patterns per instance. Set `maxPatterns` in its constructor to adjust that limit. A `PolicyEngine` can replace the built-in `RuleEngine`, to plug
in Cedar for example.

| Constraint | Holds when |
|---|---|
| `prefix` | the input starts with one of `values`, compared in Unicode NFC; `secrets/` also matches `secrets` itself (`ignoreCase` optional) |
| `deny_glob` | the input matches none of the globs in `values` (`ignoreCase` optional) |
| `one_of` | the input is one of `values` |
| `min` / `max` | the numeric input is at least / at most `value` |

Globs use `*` (within one path segment), `**` (across segments) and `?`. A `**/` segment also
matches zero directories, so `**/.env` covers a root-level `.env` as well as `a/b/.env`. This
applies everywhere a glob appears: in `deny_glob`, where it widens what is refused, and in tool,
agent and principal globs, where it widens what a rule covers.

## Declared inputs

Only inputs declared in `inputs` (per tool glob, typed `string`, `path` or `int`) are evaluated and
logged. Everything else in a call is dropped, so secrets in arguments don't reach the audit log.
Paths are made canonical and normalized to Unicode NFC (an empty path is the root, `.`), and a path that escapes with `..`, an encoded `..`, or a control
character is denied as `path_traversal`. A constraint on an undeclared input is an
`evaluation_error`, which is a denial. `__proto__`, `constructor` and `prototype` cannot name a
tool glob or an input.

## Enforcement and approvals

`Enforcer.enforce(request, { args, signal })` decides, resolves escalations, and appends a record to
the decision log before returning:

- **Escalations** go to the `PolicyApprover`, with `approvalTimeoutMs`. With no approver, or if it
  declines, throws or times out, the call is denied (`approval_unavailable`, `approval_declined`,
  `approval_error`, `approval_timeout`). The configured clock drives the deadline. A reply at or after the deadline cannot create a grant.
- **Edited arguments:** an approver may return edited `args`. They are evaluated again as a new
  request, built by the `mapArgs` option (by default, the original request with inputs taken from
  the edited arguments' top-level strings and numbers; it must keep the agent and tool). The call
  goes ahead only if the policy allows the edited request, or escalates it under exactly the rules
  just approved; otherwise it is denied as `approval_edit_denied`. The record holds the edited
  request's decision as `edit` and `approval.argsDigest`, the sha256 of the edited arguments as
  canonical JSON, but never the arguments. `EnforcerToolPolicy` maps edited input with the same
  mapper and returns it as `rewrite` only when it is allowed.
  An approver returning edited `args` must omit `grant.ttlMs`. Combining the two yields `approval_error` and installs no grant. To migrate a timed approval that edits arguments, omit the TTL so the edit applies only to the reviewed call.
- **Revocations** come from an optional `revoked()` source. They're checked again after an approval
  wait, so a revocation made meanwhile still applies (`tool_revoked_during_approval`). Each list accepts up to `maxRevocationPatterns` entries (default 100). An oversized or unreadable list produces `revocation_check_failed`.
- **Grants:** an approval with `grant: { ttlMs }` approves the same agent, tool and principal for a
  while. A clock reading outside the grant’s validity interval requires fresh approval. An unavailable audit timestamp rejects the call with `audit_clock_failed` before the log is written.
  `grant: { once: true }` approves only this call.
- **Shadow mode** (`mode: 'shadow'`) allows every call but records what the policy would have done.
  It never asks the approver: an escalation is recorded as `shadow:approval_required`.
  A `shadow` candidate policy can be evaluated beside the real one, with its decision recorded for
  comparison.

## Decision log

`DecisionLog` chains each record to the one before it: the record's hash covers its body, its
sequence number and the previous hash. `DecisionLog.verify(records)` checks continuity from
sequence 1 and recomputes each hash. To verify a later segment, pass `{ last: checkpoint }` with
the trusted sequence number and hash immediately preceding that segment.

Verification accepts a cancellation `signal` and a `maxRecords` limit (default 100,000). A longer input rejects with `log_limit`. Invalid iterator results and reader exceptions reject with `log_read_failed`. An unreadable row or a row without a valid sequence number reports the expected sequence in `brokenAt`.

Set `maxWaiting` on the log to limit queued appends (default 10,000). A full queue rejects with `queue_full`. A queued append releases its slot when its signal aborts.

To detect a missing tail, pass `expectedHead` with the final sequence number and hash saved
independently of the records being checked. A short segment reports the first missing sequence in
`brokenAt`. An extra record or mismatched final hash also fails verification. For a trusted empty
log, use `{ seq: 0, hash: GENESIS }`.

The testing entry point also exports `policyEngineConformance(() => engine)` for rule precedence and default denial, and `policyApproverConformance(() => approver)` for cancellation.

Run `decisionSinkConformance` from `@tokenfold/policy/testing` against a fresh sink for each case.
Supply a reader for the stored records so the suite can check persistence, append order and cancellation.

```ts
for (const check of decisionSinkConformance(() => {
  const sink = new MemoryDecisionSink();
  return { sink, read: () => sink.records };
})) await check.run();
```

A `DecisionSink` must not resolve `append` until the record is durable. If it fails, the call is
rejected and the chain is unchanged, so `EnforcerToolPolicy` stops the run rather than act
without a record.

## Replay

Replay accepts an optional `{ maxRecords }` second argument (default 100,000). It throws `log_limit` if another record is present.

`new PolicyReplayer(candidate).replay(records)` evaluates the declared inputs retained by the
original policy. The report lists outcome changes in `changed`. If validation discarded the
original inputs, the record's sequence number appears in `unreplayable` and counts toward
`total`.

Older records have no `requestValid` marker. Replay conservatively skips denials with code
`invalid_input`, `invalid_request`, or `path_traversal`, including custom engines that reused
those codes.

`Policy.create(document, { signal })` checks cancellation before parsing and during hashing. Direct calls to `DenyAllApprover.approve(request?, signal?)` honor cancellation too.

`EnforcerToolPolicy.decide` propagates caller cancellation after the enforcer records its decision.

Closing or disposing a `MemoryDecisionSink` releases its in-memory audit records. Further appends reject with code `closed`.

Conformance cases from `/testing` accept `run(signal?, timeoutMs?)` with a 5,000 ms default deadline per case.

## Entry points

| Import | Contains |
|---|---|
| `@tokenfold/policy` | `Policy`, `Enforcer`, `DecisionLog`, `PolicyReplayer`, `EnforcerToolPolicy` |
| `@tokenfold/policy/testing` | `decisionSinkConformance`, `policyEngineConformance`, `policyApproverConformance` |

## Related

- [Approve a write before it changes the workspace](../../docs/how-to/approve-a-write.md)
- [Use the packages together](../../docs/using-the-packages.md), for how this package connects to the others and the conventions all packages share
