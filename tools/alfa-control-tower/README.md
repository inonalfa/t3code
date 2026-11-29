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

## Contract adapters (shadow-safe, none is live)

- `makeT3ExecutionAdapter` is a port, not a client: no implementation exists. It refuses an unusable intent as a definite `rejected`, forwards the router-chosen `instanceId` and `provider`, always sends `runtimeMode: "auto"`, and treats any reply that is not exactly a known shape as an unknown outcome. Two T3 facts block live use: MCP idempotency is scoped to the sign-in session (`client:<sessionId>`), so the same `clientRequestId` after a re-sign-in does not dedupe; and no MCP call looks a launch up by `clientRequestId`, so lookup stays "unknown" unless a client supplies one that really sees every launch.
- `makeSignedWebhookChannel` models a signed accepted → delivered → human-ack flow and does no network I/O. It is enabled only at construction, redelivery never downgrades an acknowledged delivery, and `verify` needs the issued receipt, the same text and a fresh signed ack that names a content digest. Acceptance alone is never a human receipt. It is `simulated`: do not wire it as a production channel.
- `parseReadonlyTokenResponse` and `buildMcpAuthorizationUrl` (in `alfa-event-monitor/src/oauth.ts`) are pure helpers for T3's MCP sign-in, not a flow. The server ignores any requested scope; the person picks the access level on the approval page, so the only enforcement is accepting a token whose scope is exactly `orchestration:read`.

## Shadow preflight (board proposals, no writes)

```sh
cd tools/alfa-control-tower
node src/shadow-cli.ts --allow-repo OWNER/REPO [--mapping P] [--snapshot P] [--environment ENV_UUID] [--ownership P] [--events P] [--exclude-repo R] [--reveal]
```

It reads local files, opens no socket, starts no process, writes nothing, and prints one JSON report: what is a synthetic fixture and what is operator-supplied (origin is not authenticated), blockers, drift, scope, notes, and the status changes it _would_ propose with field and option ids. Exit 0 ready, 2 blocked, 1 bad usage. Output is sanitized by default (`item-1`, `repo-1`); `--reveal` prints real refs and ids for local use.

Inputs, by default under `$ALFA_CONTROL_TOWER_HOME` or `~/.alfa-control-tower` (outside any repository; private files inside a git worktree are refused):

- `mapping.json`: the mapping contract (a UTF-8 BOM is fine). Validated for schema, id formats, private board, duplicates, and that every item value is a real option of its field.
- `snapshot.json`: the raw response of a read-only query, so a real board is compared with the contract (project, field and option ids, item identity, values) and an incomplete read is refused:

  ```sh
  gh api graphql -F login=OWNER -F number=N -f query="$(cat board-snapshot.graphql)" > snapshot.json
  ```

- `ownership.json` (optional): `{"version":1,"tasks":[{"threadId":"…","contentNodeId":"…"}]}`. The contract carries no per-task ownership, so a thread counts only if the board's own "Session link" names it in the exact `t3-thread://v2/<environment>/<thread>` form **for the environment given with `--environment`** (without the flag, or for another environment, no link is read), or this file says so. A run event from any other thread is a blocker, never a guess.
- `events.json` (optional): `{"version":1,"events":[{"id","threadId","runState","occurredAt","headSha?"}]}`; unknown keys, including any free text, are refused.

Rules that always hold: a finished, failed or blocked run never moves a task; **Done comes only from the source issue/PR** (closed as completed, or merged); a pending run moves only Todo → In Progress and never moves a task off Done; pull-request runs need a head SHA equal to the live head; any blocker withholds every proposal. Fixtures in `test/` are synthetic; mark any fixture `"synthetic": true`.

## Read-only MCP first contact (owner steps; nothing here does it)

1. In T3 Code, approve a new MCP sign-in for the monitor and choose **Read-only** on the approval page (it grants only `orchestration:read`). The client registers itself at `/oauth/mcp/register`; its `client_id` is a signed value the server returns.
2. Keep the resulting token in the monitor's own user-only secret location. This package never reads, mints or stores it.
3. If the approval page shows any broader level, decline; `parseReadonlyTokenResponse` rejects such a token.

## Owner action checklist (no live side effects in this package)

1. Complete the read-only sign-in above for the monitor.
2. Decide where run events come from; nothing feeds `events.json` yet.
3. Provide a separately authorised operation credential for execution writes, and a launch lookup T3 does not offer today.
4. Choose and validate a real human-receipt channel.
5. Approve scoped paid fallback consent per project.
6. Keep active mode disabled until all of that is built and reviewed.

## Verification

```sh
cd tools && npm ci --ignore-scripts && npm run typecheck && npm run lint && npm run fmt:check && npm test
```

Everything is proven against synthetic fixtures and fakes only: no real launch, no paid call, no board write, no external side effect.
