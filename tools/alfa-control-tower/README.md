# ALFA control tower integration

Joins the three pieces so that a failed Claude run can, **under explicit conditions**, continue on the existing API key. It is built and tested only against synthetic fixtures and a mock executor. **Live active mode is disabled in this build.**

```
 T3 server ──read-only MCP──> alfa-event-monitor ──reports──> ControlTower ──plans──> alfa-billing-router (ledger)
                                                                  │
                                                                  └──launch intent──> ExecutionAdapter (mock | disabled)
```

- `alfa-event-monitor` only reads. It never gets a credential that can start a thread.
- `alfa-billing-router` makes every billing decision and keeps the durable ledger.
- `ExecutionAdapter` is the only write-capable port. This build ships `makeMockExecutionAdapter` and `makeDisabledExecutionAdapter`. A live adapter would need a separate credential and is not implemented.

Node ≥ 24, no dependencies, outside the pnpm workspace. `npm test` runs the suite.

## Gates

| Gate                 | Behaviour                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disabled` (default) | `requestRun` and `ingest*` return immediately. Nothing is planned, launched or written.                                                                                               |
| `shadow`             | The router reports what it would do. The executor is never called. Router mode must equal tower mode.                                                                                 |
| `active`             | Plans, records the launch intent, calls the executor. Reachable only with a mock executor: `LIVE_ACTIVE_ENABLED` is `false`, and a `kind: "live"` adapter is refused at construction. |

New agents are always launched with `runtimeMode: "auto"`. There is no setting for another mode, a credential, or a live executor.

## What must be true before any paid launch

All of these are enforced in the router, not only here, and each has a test:

1. The subscription instance is verified as a subscription (not billing the API key, first-party, logged in, environment readable).
2. The subscription is **confirmed exhausted** by structured provider evidence (see below), not by text.
3. The API instance is verified as an API key.
4. The owner's standing consent covers the project (`ConsentGrant`: named, scoped, expires within 90 days; only a person writes it).
5. A notice was delivered **and verified by a channel that declares `human_receipt`**. A local JSONL file declares `durable_record` and never qualifies.
6. A checkpoint from the settled run exists to hand over; the new run starts in a new thread unless both instances share a config dir.
7. The previous run is settled. An active run is never switched.

The ALFA monthly cap is `null`: ALFA sets none and tracks no spend. Provider-side caps still apply; hitting one is terminal (`api_cap_exhausted`) and is not retried.

## Evidence

- **Monitor reports** (`parseMonitorNotification`) are admitted only as plain reports: right environment, in-scope project, thread not excluded, `source` `event`/`reconcile`, `verified: true`, `taskSuccessVerified: false`, ids short and printable. Title, summary and detail are never copied. A report can end a run; it can never say why.
- **Quota evidence** (`parseQuotaEvidence`) has its own strict schema: `source` is `provider_stream` (the executor side read the provider's own rate-limit frame) or `operator_attestation` (a named person); unknown keys are refused; the window must be one Claude Code reports; `overageAllowed` must be stated; it must name this run, this task and the subscription instance, and arrive while the run is active. The classifier then confirms only a rejected window with overage not served. T3's own `usage_limit` class is **not** evidence: T3 assigns it to every HTTP 429.

Without evidence a failure is `unknown` and the task is held with a notice; nothing is spent.

## Launch protocol (logical exactly-once, not exactly-once externally)

1. `planRun` (idempotent by `requestId`) → authorised plan, notice verified if paid.
2. `commitDispatch` writes the **launch intent** (`state: intent`, key = plan id) and marks the run active. One caller wins.
3. The executor is called with that key. Answer `launched` → `confirmLaunch(threadId)`. Answer `rejected` (definite) → `abandonLaunch`, which frees the task and counts neither a failure nor a switch.
4. A throw, a timeout, or a failed confirmation → `ambiguous`. The task stays blocked (`run_active`).
5. After a crash or restart, `reconcileLaunches` asks the executor **by key** whether it started anything. Found → confirmed. Not found or unknown → waits for a named person (`resolveAmbiguousLaunch`). **Nothing is ever sent again automatically.**

The executor's own idempotency is not relied on; a test uses an executor that does not deduplicate. Exactly-once external side effects are not claimed: that needs protocol support T3 does not offer today.

## Wiring the monitor

```ts
const tower = new ControlTower({ router, adapter, config, checkpoints });
createMonitor({ config, client, store, log, now, random, adapter: tower.asMonitorAdapter() });
```

A thrown error makes the monitor retry the report (at-least-once; the router makes it idempotent). An invalid report is logged and dropped.

## Known limits

- **No real notice destination exists.** Until one is wired, paid use stays blocked by design. `makeSimulatedReceiptChannel` is a rehearsal double with signed receipts; it must not be used for real.
- **No live executor.** Starting a thread needs an operate-scope credential distinct from the monitor's read-only one, and a way to look a launch up by key. Neither is built.
- Provider evidence is produced by the executor side, which does not exist yet; today it is injected in tests and can be given by a person.
- If the provider frame arrives after the monitor's failure report, the run settles as `unknown` and is held. Late evidence cannot reclassify a settled run. This fails safe.
- `readiness()` lists what stands between this configuration and paid use; `readyForLiveActive` is always `false`.

## Next-phase real adapters (still shadow-safe)

- `makeT3ExecutionAdapter` implements a real execution contract against a separately scoped client and enforces `runtimeMode: "auto"` with a stable `clientRequestId` derived from the launch key.
- `makeSignedWebhookChannel` models a signed accepted/delivered/human-ack flow, keeps transport disabled by default, and refuses to treat acceptance alone as human receipt.
- `computeShadowProjectSync` builds read-only GitHub Projects shadow proposals from native node ids and exact SHA evidence, blocking on missing mappings or unknown statuses.

## Owner action checklist (no live side effects in this package)

1. Complete native T3 read-only OAuth login for monitor use.
2. Provide a separately authorized operation credential for execution writes (not monitor credential).
3. Choose and validate a real human-receipt notification channel.
4. Approve scoped paid fallback consent per project.
5. Keep active mode disabled until all checks are green and manually reviewed.

## Minimal shadow verification command

```sh
cd tools/alfa-control-tower
npm test
```

The tests prove adapter contracts against fixtures and fakes only: no real launch, no paid call, no board write, and no external side effects.
