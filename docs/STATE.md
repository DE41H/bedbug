# Run State

Omega records agent execution; SQLite records Bedbug's domain state. They are separate stores with no shared transaction. SQLite is authoritative for the user-visible run, stages, findings, and external-action records. Omega is authoritative for agent attempts, leases, and execution results.

## Lifecycle

```text
queued -> running -> succeeded
                  -> failed
                  -> cancelled
                  -> recovering -> running
                               -> needs_attention
```

Track each stage independently: `pending -> running -> succeeded | failed | blocked`. Alpha and Epsilon may run concurrently; Beta waits for both. `blocked` and `unverified` are finding/check statuses, not run terminal states. A stage is complete only after its versioned output and status are committed to SQLite.

Create the SQLite run row and a dispatch intent before submitting work to Omega. Correlate every Omega run and stage with a stable Bedbug `runId` and stage key. Use SQLite transactions for stage result plus finding/outbox writes. Consumers must be idempotent on those keys.

## Recovery

On startup, reconcile every nonterminal SQLite run against Omega:

- If Omega is queued or running, synchronize its status and do not start a duplicate.
- If Omega has a result, persist that result and complete the SQLite stage idempotently.
- If Omega failed or a lease is stale, follow the retry policy and preserve the attempt history.
- If a submit may have succeeded but its Omega ID was not recorded, search by correlation key; if its outcome cannot be established, stop at `needs_attention` rather than submit blindly.

External effects such as opening a pull request or sending a notification are at-least-once. Persist intent before the call, use a stable finding/action key, and inspect for an existing result before retrying. Do not claim exactly-once behavior across SQLite, Omega, GitHub, or webhooks.

Use Omega's documented `FileDurableRunStore` under `runs/` until a supported shared store is selected. Keep one local worker against that file; do not assume multi-process locking or SQLite-store support. A future store change must preserve the same correlation and reconciliation rules.

See [Omega durable runs](https://docs.futureagi.com/docs/omega/orchestration/durable-runs) and [agent contracts](CONTRACT.md).