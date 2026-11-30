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
- T3 MCP sign-in now lives in `alfa-event-monitor` (`auth-cli`, `oauth-flow.ts`). The server ignores any requested scope; the person picks the access level on the approval page, so the only enforcement is accepting a token whose scope is exactly `orchestration:read` and revoking one that is not.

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

## Live read-only event path (Shadow only)

```
T3 server ──OAuth read-only token──> auth-cli ──> user-only credential file
T3 server <──events/poll, t3_thread_list/read (reads only)── alfa-event-monitor ──> notifications.jsonl
notifications.jsonl ──> run-event-feed-cli ──> events.json ──> shadow-cli (unchanged: reads, prints, writes nothing)
```

Everything is Shadow: nothing launches, writes to the board, sends a notice or calls a paid model, and active mode stays hard-disabled.

### Commands

Run each from its package directory.

| Step      | Package              | Command                                                                           | Effect                                                                   |
| --------- | -------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Check     | `alfa-event-monitor` | `node src/auth-cli.ts discover --mcp-url URL`                                     | two public GETs of OAuth metadata; registers nothing                     |
| Sign in   | `alfa-event-monitor` | `node src/auth-cli.ts login --mcp-url URL`                                        | **you** approve "Read only" in T3 Code; stores a user-only credential    |
| Monitor   | `alfa-event-monitor` | `node src/cli.ts --once` (omit `--once` to loop)                                  | read-only polling and reconcile; appends `notifications.jsonl`           |
| Feed      | `alfa-control-tower` | `node src/run-event-feed-cli.ts --environment UUID --allow-project ID`            | validates the log, writes `events.json` and its cursor; no network       |
| Shadow    | `alfa-control-tower` | `node src/shadow-cli.ts --allow-repo OWNER/REPO --environment UUID --events PATH` | the existing preflight: reads files, prints proposals, writes nothing    |
| Readiness | `alfa-control-tower` | `node src/readiness-cli.ts --environment UUID --mcp-url URL`                      | health of every stage, and what is live versus fixture; reads files only |

The environment UUID is the first id in any `t3-thread://v2/<environment>/<thread>` session link. Use it as
`T3_MONITOR_ENVIRONMENT_ID`, as `--environment`, and in the board's session links, so one canonical id joins every stage.

### Owner steps (a person must do 2 and 3)

1. Note the T3 MCP URL (`https://HOST/mcp`, or `http://127.0.0.1:PORT/mcp` on this machine), the environment UUID, and
   the T3 project ids to watch. Keep the monitor's files in one directory (`ALFA_EVENT_MONITOR_HOME`).
2. Run `auth-cli login`. Open the printed URL **in a browser on this machine**, sign in to T3 Code, click
   **Read only** yourself (pasting a pairing code makes the page switch to Auto), confirm the button says **Approve Read only**, then approve.
   If it says anything else, decline. A broader approval is
   refused and revoked by the tool, but you should not have granted it.
3. Run the monitor once and compare its first notification with the thread in T3 Code. This is the only step that
   proves a real server was reached; no local file can.
4. Run the feed, then `shadow-cli`, then `readiness-cli`, and read `liveEventVerification` in the last one.

```powershell
$env:ALFA_EVENT_MONITOR_HOME = "$HOME\.alfa-event-monitor"
$env:T3_MONITOR_MCP_URL = "https://HOST/mcp"
$env:T3_MONITOR_CREDENTIAL_FILE = "$env:ALFA_EVENT_MONITOR_HOME\credential.json"
$env:T3_MONITOR_STATE_FILE = "$env:ALFA_EVENT_MONITOR_HOME\state.json"
$env:T3_MONITOR_NOTIFY_FILE = "$env:ALFA_EVENT_MONITOR_HOME\notifications.jsonl"
$env:T3_MONITOR_ENVIRONMENT_ID = "ENVIRONMENT-UUID"
$env:T3_MONITOR_PROJECT_IDS = "PROJECT-ID"
```

### What the feed guarantees

- Only monitor notifications that pass `parseMonitorNotification`: right environment, allowed project, thread not
  excluded, a verified read, `taskSuccessVerified: false`, from the monitor's `event` or `reconcile` source.
- Four fields per event: id, thread, run state, time. Titles, summaries and details are never copied, so a thread's
  text cannot reach a decision. `turn_completed` becomes `completed`, meaning only that a turn ended. **No task is ever
  inferred complete**: Done still comes only from the source issue or pull request.
- Cursor, dedupe and retention persist in `feed-state.json` (a byte offset, a first-line anchor, a bounded id set).
  It is idempotent across restarts and crashes (output is written before the cursor), rereads from the start if the log
  shrinks or is replaced, and sets aside a corrupt cursor and rebuilds from the log.
- An event ahead of the local clock by more than 5 minutes is held and released when the clock catches up; held for
  24 hours it is dropped as a clock fault. Malformed and oversized lines are counted; a mostly malformed log blocks.
- A run is `blocked` only on an explicit open request (see "What waiting means"); a bare waiting never is.
- Mapping to tasks stays in the preflight: a thread counts only through the board's own session link or an explicit
  ownership file. A run on any other thread is a blocker, never a guess.

### Rollback

Nothing here changes T3, the board or the repository, so rollback removes only what was added:

1. Stop the monitor (Ctrl+C, or remove the scheduled task you created).
2. `node src/auth-cli.ts logout --mcp-url URL` revokes the token at the server and deletes the credential file
   (`--local-only` skips the server call). You can also revoke it in T3 Code under **Settings → Sharing & access**.
3. Delete `feed-state.json`, `events.json`, `state.json` and `notifications.jsonl`, or leave them; nothing reads them unprompted.

### Verified, and not

| Claim                                                                        | Status                                                                                |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| OAuth flow, credential storage, monitor, feed and Shadow behave as described | proven by the tests below against a **synthetic** server and fixtures                 |
| Windows ACL lock; refusing a file another account can read                   | exercised against the real OS on Windows; scripted `icacls` and POSIX modes elsewhere |
| The flow matches T3's server contract                                        | read from `McpOAuth.ts` and `environmentHttp.ts`; **not** run against a live server   |
| A real server's events are accepted by this monitor and feed                 | **not verified**: needs the person's read-only sign-in above, then `--once`           |
| The installed T3 version matches this repository's source                    | **not verified**; `discover` against your install is the read-only check              |

`readiness-cli` reports `liveEventVerification` as `blocked_no_usable_credential`, `fixture_only`,
`credential_present_but_no_monitor_contact_recorded`, or `monitor_state_shows_contact_unauthenticated_local_file`. The
last is evidence, not proof: it is read from local files that anyone could have written.

### What "waiting" means

T3 reports `status: "waiting"` for a run waiting on a person **and** for a thread held open by awaited background
work, so the status alone says nothing about a person. The monitor therefore announces a person only on T3's own
record of an open approval or question: a `thread.needs_input` event, or a `t3_thread_read` whose
`pendingRequestCount` is above zero (`t3_thread_list` rows do not carry it, so a waiting row is read first).

| Notice                  | Basis                                                                   | Severity  | Feed run state |
| ----------------------- | ----------------------------------------------------------------------- | --------- | -------------- |
| `waiting_for_input`     | `needs_input` event, or a read's `pendingRequestCount > 0`              | attention | `blocked`      |
| `waiting_on_background` | no open request, and `blockedOnThreadWait`, awaited tasks or a PR watch | info      | `pending`*     |
| `waiting_unclassified`  | no open request and no stated reason                                    | info      | none           |
| `waiting_ended`         | the open request was answered, or a read sees the thread running        | info      | `pending`      |

*Only awaited tasks or a thread wait yield `pending`; a watched pull request alone, or an unstated basis, yields no run event.

Free text is never read. A `waiting_for_input` without one of the two explicit bases (including every notice an
earlier version wrote from the status alone) yields no run event. An answered request clears an earlier `blocked`;
an expired or cancelled one proves nothing and clears nothing.

## Continuous pilot runbook (prepared, not activated)

Nothing here is scheduled, started or installed by this package. It is the plan for a person to follow.

**Shape.** One monitor in loop mode plus the feed run on a timer you own. Both are read-only: no notice is sent, no
board or T3 write happens, and the hourly watch stays as the fallback. The pilot sends nothing, so it cannot double a
notice; if its output is ever bridged into the private inbox, use the policy's key `threadId + runId + kind`, which
every notice carries, and keep one deliverer per event.

**Before starting.** `readiness-cli` must be ready for the real inputs, and the Shadow CLI must run clean with the
real mapping, board snapshot and an explicit ownership source. A thread with no explicit owner stays a blocker; do not
add one on a guess.

| Concern             | What to do                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scope               | Name the exact projects (`T3_MONITOR_PROJECT_IDS`, feed `--allow-project`). Changing the feed's scope rebuilds it from the log, so a narrowed scope drops events and a widened one recovers skipped ones.                |
| Freshness           | `readiness-cli --max-age-min N` blocks on a stale monitor or feed. Re-run it before trusting a Shadow report; a monitor that has not reconciled within N minutes is not watching.                                        |
| Auth expiry         | Tokens last about 30 days and cannot refresh. Readiness notes under 3 days left; the monitor halts with `monitor_auth_required` at expiry. Renew with `auth-cli login`, which revokes the old token.                     |
| Locks, concurrency  | One monitor per state file (pid lock) and one feed per cursor (`feed-state.json.lock`; an overlapping run exits blocked as `feed_already_running`; a dead holder's lock is taken over).                                  |
| Local file security | Keep every file in one user-only directory. Credential, state, log, cursor and output are refused inside a git worktree; do not set `T3_MONITOR_TOKEN` or `T3_MONITOR_TOKEN_FILE` (unchecked; readiness blocks on them). |
| Environment         | `T3_MONITOR_ENVIRONMENT_ID` must be the environment UUID. A row whose `t3-thread://v2/<env>/…` link names another environment halts the monitor. The hosted link form is not checked.                                    |
| Upgrading           | A feed state from an earlier version is set aside and rebuilt from the log; the monitor drops any request an earlier version guessed from the status. Nothing else is migrated.                                          |

**Stop and roll back.** Stop the timer and the monitor; `auth-cli logout` revokes the token and deletes the credential;
delete the local state, log, cursor and output files, or leave them (nothing reads them unprompted). Re-enable the
hourly watch if it was paused. Nothing in T3, the board or this repo changes either way.

**Limits.** Feed events carry no `headSha`, so every pull-request board item stays blocked (`missing_head_sha`) until a
source supplies it. The first live `events/poll` transition, as opposed to a baseline or reconcile, has not been
observed on a real server.

### One-shot manual pilot (bounded, not scheduled)

`pilot/one-shot.ps1` is the only thing meant to touch a real server, and only when you run it. It watches **one**
allowlisted project, makes a few `--once` polls, runs the feed and the readiness report, and prints counts and
labels only. It never opens your credential (the monitor reads it through its own checks), sends nothing, schedules
nothing, and writes only inside a fresh user-only directory it creates through the shared guard (which refuses
`.t3/userdata` and any git worktree).

```powershell
cd tools\alfa-control-tower\pilot
.\one-shot.ps1 -McpUrl https://HOST/mcp -EnvironmentId ENV-UUID -ProjectId PROJECT-ID `
  -CredentialFile C:\path\to\your\existing\credential.json -DryRun      # validate and print the plan
.\one-shot.ps1 -McpUrl https://HOST/mcp -EnvironmentId ENV-UUID -ProjectId PROJECT-ID `
  -CredentialFile C:\path\to\your\existing\credential.json -Polls 3 -WaitSeconds 60
```

- Run it while something real happens in that project (an agent finishes, fails or asks for approval). Poll 1 is a
  baseline; only later polls can see a transition. Strict mode is on: a bare token, or an environment id that is not the
  UUID, is refused before anything runs.
- **Share only its printed evidence block.** It holds counts (`from_events_poll` versus `from_reconcile`), kinds, the
  feed's accepted/retained/rejected counts and the readiness labels. It prints no ids, titles, URLs or credential data.
- **Read the result strictly.** `RESULT: UNVERIFIED` means no `events/poll` transition was recorded: a baseline and a
  reconcile prove contact, not that live transitions work. A recorded transition is one data point, not production evidence.
- **Rollback.** `-Cleanup` deletes the run directory, or delete it yourself; it holds thread ids, so keep it private.
  Nothing else changed. Pass `-Cleanup` only after you have copied the evidence block.

### Runbook: what to do, in order

1. **Refresh the mapping, read-only.** Take the board snapshot with this package's own `board-snapshot.graphql` (the
   command is under "Shadow preflight"), not a thinner query: the preflight refuses a snapshot without field and option
   ids, paging information or pull-request head SHAs, and that is correct. Write it to a user-only directory outside
   any repository. Check each pull-request item's head SHA against the authoritative repository before trusting it.
2. **Ownership is approved, not proposed.** Only the board's own `Session link` (in the exact `t3-thread://v2/<env>/<thread>`
   form, for the environment you pass) or an ownership file a person wrote counts. A proposal from a mapping pass, a title,
   a label or a completed run is not ownership. A thread with no owner stays a blocker (`unowned_thread`); never add a link
   to clear it.
3. **Identity.** `T3_MONITOR_ENVIRONMENT_ID`, `--environment` and the board's session links all carry the same environment UUID.
4. **Scope.** One allowlisted project at first. A run's project must be on the allowlist and its thread not excluded.
5. **Replay.** Re-running the feed or the monitor, copying or rotating the log, or restoring older state never double counts:
   every notice has a stable id and the feed dedupes by it, and it re-reads from the start if the log is replaced or rewritten.
6. **Freshness and clock.** `readiness-cli --max-age-min N` blocks on a stale monitor or feed. An event more than five
   minutes ahead of the local clock is held, then dropped after a day. A `blocked` run nobody followed for 48 hours is no
   longer shown to the preflight (the feed counts it in `staleBlockedOmitted`); the evidence is kept.
7. **Credential expiry.** About 30 days, no refresh. Readiness notes under 3 days left; at expiry the monitor halts with
   `monitor_auth_required`. Renew with `auth-cli login` (which ends the old token), or revoke with `auth-cli logout`.
8. **No duplicate notices.** The pilot sends none. Keep the hourly watch as the fallback; if the pilot's output is later bridged
   into the private inbox, use the policy's key `threadId + runId + kind` and a single deliverer.
9. **No sends, no Make writes, no board writes.** Nothing in this package can; keep it that way until each is separately approved.

A background wait held only by a **watched pull request** gives no run event: a watch alone is not evidence that work is under
way, so it never advances a Todo item. Awaited background tasks and a wait on another thread do.

## Owner action checklist (no live side effects in this package)

1. Complete the read-only sign-in above and the first `--once` comparison.
2. Provide a separately authorised operation credential for execution writes, and a launch lookup T3 does not offer today.
3. Choose and validate a real human-receipt channel.
4. Approve scoped paid fallback consent per project.
5. Keep active mode disabled until all of that is built and reviewed.

## Verification

```sh
cd tools && npm ci --ignore-scripts && npm run typecheck && npm run lint && npm run fmt:check && npm test
```

Everything is proven against synthetic fixtures and fakes only: no real launch, no paid call, no board write, no external side effect.
