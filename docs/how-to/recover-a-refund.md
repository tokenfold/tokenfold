# Recover an interrupted refund

A payment service accepts a refund, then the agent process stops before saving the tool
result. The transcript contains the request to issue the refund. Only the payment service
can say whether the money moved.

## Run the crash and retry

From a tokenfold checkout, use Node 24+ and run `pnpm install` at the repository root.
Run the offline demonstration there:

```sh
node examples/durable/src/main.ts
```

The demo creates a new `RefundProcess` for each attempt. They share an in-memory
transcript, step records and payment service to simulate what survives a restart.
Watch three points in the output.

| Point in the run | What to look for | What happened |
|---|---|---|
| Before the crash | The first `look_up_order` returns an empty `refunds` array. | `issue_refund` then moves $40. Storage throws while saving the result of call `c2`. |
| After restart | The tool result for `c2` says its outcome is unknown. The next lookup returns `{"amount":40,"key":"req-7f3a:c2"}` in the order's refunds. | The refund tool is not marked `replaySafe`. The scripted model asks for the order again and sees the existing refund. |
| After retrying the completed request | `Retried request: model asked 0 more times.` and `Refunds that moved money: 1` | The durable step returns the recorded summary for the same request. |

## Keep the request and the tool call identifiable

The request ID `req-7f3a` names the durable prompt. The example supplies it again on
restart, so `DurableAgent` can continue from the transcript. Replaying a completed
prompt with that name retrieves the same summary. Give each new prompt a unique name
within its transcript.

The tool's `context.operationId` identifies one call within that request. The refund
tool passes it to the payment service as the idempotency key. The service records that
key with the refund and recognizes another submission with the same key. A newly issued
tool call can have a different ID, which is why the recovery turn looks up the order
before deciding what to do. See the [refund tool and payment service](../../examples/durable/src/refunds.ts).

## Use persistent storage

To carry this behavior across real process restarts, persist the durable step result and
the transcript. Implement `appendOnce` so the message and its operation ID commit in the
same transaction. The transcript's `promptLock` must coordinate workers and preserve
the reserved request name across a crash. A different request can receive
`prompt_pending` until the original one finishes recovery. The [runtime reference](../../packages/runtime/README.md#durable-steps)
describes the storage contract.

Run the [refund tests](../../examples/durable/test/refunds.test.ts) to check the interruption
point directly. They verify that the payment was recorded before recovery started, the
transcript contains one user message after recovery, and a completed retry returns the
same summary.

```sh
node --test examples/durable/test/refunds.test.ts
```
