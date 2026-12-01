# ALFA event monitor (read-only MVP)

A small, dependency-free Node process that watches T3 Code agents through the server's MCP
`events/poll` endpoint and writes notifications to a local file (or any adapter you plug in). It
reads. It never launches, messages, interrupts or retries a thread.

It lives outside the pnpm workspace (`tools/` is not a workspace glob), so it adds no
dependencies and does not touch `pnpm-lock.yaml`.

```sh
cd tools/alfa-event-monitor
npm test          # node --test, Node >= 24, no install step
npm run once      # one poll cycle, for a scheduler; exit 0 ok, 2 bad config, 3 halted, 4 cycle failed (unreachable)
npm start         # loop until SIGINT/SIGTERM or a halt
```

## What it does

| Concern       | Behavior                                                                                                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transport     | Outbound HTTPS `POST <env>/mcp`, JSON-RPC, `events/poll` once per event type. No listener, no webhook, no public endpoint.                                                                                 |
| Events        | `thread.run_settled`, `thread.needs_input`, `thread.input_resolved`, filtered **server-side** to the project ids you name.                                                                                 |
| Cursors       | One persisted cursor per event type. First run polls from `null` (from now) and baselines with `t3_thread_list`.                                                                                           |
| Dedupe        | Durable. Events by `environment / thread / run-or-request / eventId`; notifications by `environment / thread / run-or-request / kind`. Bounded to 10,000 keys.                                             |
| Gaps          | `truncated: true` on a poll that had a cursor (server restart, or more than 1,000 milestones buffered) triggers a reconcile with `t3_thread_list`. A periodic reconcile (default 5 min) is the safety net. |
| Ordering      | A late, older `run_settled` can report a failure but never rewinds a thread. A resolution that arrives before its request is remembered, so nothing is shown as waiting.                                   |
| Backoff       | Transient failures: 2 s doubling to 5 min, half jitter. "Degraded" alert after 5 consecutive failures, "recovered" when it clears.                                                                         |
| Halts         | Credential rejected/expired (401, 403, `-32024`) or protocol rejected (404/400/406, `-32023`, `-32026`, `-32602`): one alert, then stop. It does not hammer the server.                                    |
| Notifications | Written to a durable outbox first, then delivered. A failing adapter keeps them and retries on the next cycle, in order. Each has a stable `id` to use as an idempotency key.                              |

### Reading the notifications

No milestone says whether a task's goal was met, so the monitor never claims it. Every
notification carries `taskSuccessVerified: false`.

| `kind`                                            | Meaning                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `turn_completed`                                  | The agent's turn ended without error and nothing is pending. **Not** "the task succeeded".                               |
| `pending_subagents`                               | The turn ended but background tasks (subagents, commands, monitors) are still open. Not done.                            |
| `turn_failed` (alert)                             | The run failed.                                                                                                          |
| `waiting_for_input` (attention)                   | An approval or question is **open**, from a `needs_input` event or a thread read's `pendingRequestCount`. Not a failure. |
| `waiting_on_background` (info)                    | Status `waiting` with no open request, held by a thread wait, awaited tasks or a PR watch. No person is asked.           |
| `waiting_unclassified` (info)                     | Status `waiting`, no open request, no stated reason. No person is confirmed; no action.                                  |
| `waiting_ended` (info)                            | An open request was answered, or a read sees the thread running again.                                                   |
| `turn_interrupted`, `turn_cancelled`              | Stopped by someone or something.                                                                                         |
| `recovered`                                       | A run completed after an earlier failure on the same thread.                                                             |
| `monitor_gap_reconciled`                          | Events may have been missed; states were re-read. Individual changes are reported as their own notifications.            |
| `monitor_degraded` / `monitor_recovered`          | The server was unreachable for a while / is back.                                                                        |
| `monitor_auth_required`, `monitor_protocol_error` | The monitor stopped. A person must act.                                                                                  |

Fields: `id, kind, severity (info|attention|alert), environmentId, threadId, projectId, runId, title,
summary, occurredAt, source (event|reconcile|monitor), verified, taskSuccessVerified, detail`.
`verified` says a read of the thread confirmed the state; the title is a read of the thread's title
(up to 120 characters) and is **never logged**, only written to the notification.

## Protocol facts this relies on

Read from this repo's source (not from a live server):

- `events/poll` is stateless: it takes `{ name, cursor, arguments, maxEvents }` and returns
  `{ events, cursor, truncated, hasMore, nextPollMs }`. `cursor: null` means "from now".
  Headers: `mcp-method`, `mcp-name` (the event type), `mcp-protocol-version: 2026-07-28`, and a
  bearer token. ([`MilestoneEvents.ts`](../../apps/server/src/milestones/MilestoneEvents.ts),
  [`MilestoneHub.ts`](../../apps/server/src/milestones/MilestoneHub.ts),
  [`MilestoneEvents.test.ts`](../../apps/server/src/milestones/MilestoneEvents.test.ts))
- Cursors are `epoch.sequence`. The buffer is memory only and holds 1,000 milestones; an old
  epoch or an evicted position answers `truncated: true`. After a server restart the buffer is
  empty, so a restart is always a gap.
- **Leases exist only for webhook `events/subscribe`** (default 15 min, maximum 1 hour, with
  `refreshBefore`). Polling has no lease to renew. This monitor does not use webhooks: they need a
  public HTTPS callback, which has not been approved.
- `t3_thread_list` and `t3_thread_read` are declared `reads` and are allowed to a read-only
  grant; write tools are refused server-side with `capability_denied`
  ([`McpToolAccess.ts`](../../apps/server/src/mcp/McpToolAccess.ts)). `t3_thread_read` is
  annotated `Readonly: false` because it can mark a child's result delivered, but only when the
  caller is itself a T3 thread; an outside client has no thread, so the read has no side effect.
  The monitor still asks for one item of one character per read.
- OAuth sign-ins are authorization-code only, with no refresh token, and last about 30 days
  ([`McpOAuth.ts`](../../apps/server/src/auth/McpOAuth.ts)). Renewal is a person approving a new
  sign-in; the monitor halts and says so when the old one stops working.

Not verified: a run against a live T3 server (none was contacted). The tool-result envelope
(`structuredContent`, `isError`) is taken from how other tests in the repo read tool results;
confirm it on first contact (see the checklist below).

## Safety properties

- **Read-only by construction.** The client has no method that calls anything but `events/poll`,
  `t3_thread_list` and `t3_thread_read`; any other tool name throws before a request is made.
  Tests assert that a full scenario made no other call.
- **Scoped.** `T3_MONITOR_PROJECT_IDS` is required and never defaulted. Only those projects are
  polled, listed or read; events from elsewhere are dropped even if the server sent them. Snoozed
  and archived threads and `T3_MONITOR_EXCLUDE_THREAD_IDS` are skipped silently. Subagent child
  threads are not followed individually; their parent reports pending work.
- **No secrets in output.** The token is read from a file (preferred) or an environment variable,
  sent only to the configured origin, with redirects refused. Logs are one JSON line per event
  with named fields only: ids, counts and short codes. They never contain thread titles, message
  text, response bodies or the token (also redacted by value and by `Bearer …` shape).
- **Never writes to T3.** Every writer (state, log, credential, cursor, output) refuses `.t3/userdata` at any depth, through symlinks and junctions, in any case or Windows name form, and the folder a custom `T3CODE_HOME` names, before it creates anything.
  The default state file is `./.alfa-event-monitor/state.json` (mode 0600, replaced atomically).
- **URL.** `https`, or `http` on `localhost`/`127.0.0.1`, ending `/mcp`, no embedded credentials.

## Configuration

| Variable                                     | Required | Default                                                                          |
| -------------------------------------------- | -------- | -------------------------------------------------------------------------------- |
| `T3_MONITOR_MCP_URL`                         | yes      | — `https://<environment-address>/mcp`                                            |
| `T3_MONITOR_CREDENTIAL_FILE`                 | one of   | `<monitor home>/credential.json` from `auth-cli login` (preferred)               |
| `T3_MONITOR_TOKEN_FILE` / `T3_MONITOR_TOKEN` | one of   | — a token you manage yourself                                                    |
| `T3_MONITOR_PROJECT_IDS`                     | yes      | — comma-separated, no default scope                                              |
| `T3_MONITOR_ENVIRONMENT_ID`                  | yes      | — keys dedupe and state; use the environment UUID (see the control tower README) |
| `T3_MONITOR_STRICT`                          | no       | `1` refuses a bare token and a non-UUID environment id (pilot mode)              |
| `T3_MONITOR_EXCLUDE_THREAD_IDS`              | no       | none                                                                             |
| `T3_MONITOR_STATE_FILE`                      | no       | `./.alfa-event-monitor/state.json`                                               |
| `T3_MONITOR_NOTIFY_FILE`                     | no       | `notifications.jsonl` beside the state file; `-` writes to stdout                |
| `T3_MONITOR_RECONCILE_MS`                    | no       | 300000 (min 30000)                                                               |
| `T3_MONITOR_MIN_POLL_MS` / `MAX_POLL_MS`     | no       | 5000 / 120000 (the server's `nextPollMs` hint is clamped to this)                |
| `T3_MONITOR_DEGRADED_AFTER`                  | no       | 5 consecutive failures                                                           |

One monitor instance watches one environment (the server whose `/mcp` it polls). For another
machine, run another instance with its own state file and `T3_MONITOR_ENVIRONMENT_ID`.

## Getting a read-only credential (needs a person)

`src/auth-cli.ts` runs T3's MCP sign-in as the server implements it (read from
[`McpOAuth.ts`](../../apps/server/src/auth/McpOAuth.ts)): metadata discovery, dynamic client
registration, authorization code with PKCE S256, an `iss` check on the redirect, and a token
exchange. **It never approves anything.** The person opens the printed URL in T3 Code and approves.

```sh
node src/auth-cli.ts discover --mcp-url https://HOST/mcp   # two public GETs; registers nothing
node src/auth-cli.ts login    --mcp-url https://HOST/mcp   # prints a URL; you approve "Read only"
node src/auth-cli.ts status   --mcp-url https://HOST/mcp   # usable? days left? never prints the token
node src/auth-cli.ts logout   --mcp-url https://HOST/mcp   # revokes at the server, deletes the file
```

What it enforces:

- The server picks the token's scope from what the person approved; the client cannot ask for less.
  A token whose scope is anything but exactly `orchestration:read` (or that carries a refresh token) is
  refused, **revoked at the server when it offers revocation**, and never stored.
- Discovery is refused unless the issuer, resource and every endpoint share the MCP URL's origin, PKCE
  S256 is offered, the redirect carries `iss`, and the read-only scope is on offer.
- `software_id` is never sent (the server reserves it for linking another T3 environment).
- The redirect is received by one single-use listener on `127.0.0.1` (random port), open only while
  `login` runs. It checks `state` (constant time), `iss` and the Host header before it believes a code
  or a denial, and reflects nothing back. The authorization code lives 60 seconds on the server.
- The credential file holds the token, its resource and expiry. It is created empty and locked
  **before** the token is written: mode 0600 in a 0700 directory on POSIX, and on Windows a protected
  ACL with one grant to your account (`icacls`, called by absolute path). Every read re-checks the
  protection, the exact scope, the resource and expiry, and refuses otherwise. It is refused inside any
  git worktree. A monitor that cannot read it halts with an auth alert instead of retrying.
- Tokens last about 30 days and cannot be refreshed; renewal is a person approving again.

Set `T3_MONITOR_CREDENTIAL_FILE` (default `<monitor home>/credential.json`, where the monitor home is
`$ALFA_EVENT_MONITOR_HOME` or `~/.alfa-event-monitor`) and the monitor uses it. Keep
`T3_MONITOR_STATE_FILE` and `T3_MONITOR_NOTIFY_FILE` in the same directory: a directory this tool
created is user-only on Windows, so those files inherit that. `T3_MONITOR_TOKEN_FILE` and
`T3_MONITOR_TOKEN` still work for a token you manage yourself, without these checks.

### Approving on the T3 page

The approval page decides the access level, and the token's scope follows it. Two behaviours matter
(see `ConnectAgentSurface.logic.ts` and `EnvironmentAuth.consumeMcpApprovalCode`):

- **Typing a pairing code switches the page's level to Auto** unless you have clicked a level yourself. After
  pasting a code, **click "Read only" yourself** and check the button says **Approve Read only**. If it says
  Auto, Edits, Supervised or Full, do not approve.
- A code made with the default scopes (`t3 auth pairing create`) can grant every level, so your click is the only
  guard: an Auto approval yields a broad token, which this tool refuses and revokes. A code made with
  `t3 auth pairing create --scope orchestration:read --ttl 5m` can only grant Read only; the page refuses it
  ("That pairing code cannot grant this access") if the level on the page is anything else, and nothing is issued.
- With no code, a browser already signed in to T3 Code approves with its own session, and the page defaults to
  Read only. A code from **Use T3 Code in another app (MCP)** set to Read only names its own level.

### If login fails

`login` prints one JSON result. It contains only fixed labels, booleans, counts and HTTP status numbers: never the
token, code, state, client id, a URL, a raw response, or any scope name outside T3's own list. It is safe to share.

| `code`                                                                                                                                  | Meaning                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `callback_timeout`                                                                                                                      | No redirect arrived. If the page showed an error, the approval was refused there; nothing issued.             |
| `authorization_access_denied`                                                                                                           | The approval was denied in T3 Code.                                                                           |
| `token_scope_not_exact_read_only`                                                                                                       | The server issued more than read-only. `diagnostics.scope.shape` says what (for example `read_plus_operate`). |
| `token_refresh_token_present`                                                                                                           | The server also issued a refresh token, which is not accepted.                                                |
| `token_access_token_missing`, `token_type_not_bearer`, `token_expires_in_invalid`, `token_scope_absent`, `token_response_not_an_object` | The token response broke the contract in that one way; `diagnostics.fields` shows which field.                |
| `token_exchange_invalid_grant`, `token_exchange_refused`                                                                                | The token endpoint refused the code; `diagnostics` has the HTTP status and a standard error name.             |

`stage` says where it failed (`discovery`, `registration`, `callback`, `exchange`). For any rejected token,
`diagnostics.revocation` says whether the issued session was ended (`revoked`), could not be
(`revocation_failed`, `server_offers_no_revocation`), or did not exist (`no_token_to_revoke`). If it is not `revoked`,
check **Settings → Sharing & access** and revoke the "ALFA event monitor" client yourself.

Not verified end to end against a live server: this was built from the server source and exercised against a
synthetic server. A first real attempt found the page defaulting to Auto after a code was pasted (above), which is why
the failure output is now specific. Run `discover` once against your install; it is read-only and tells you whether the
real server matches.

### First-contact checklist

Against a non-production environment, with one test project:

1. `npm run once` with an empty project: expect exit 0 and no notifications.
2. Let a throwaway thread fail, wait, and `npm run once`: expect one `turn_failed`, and that the
   thread was not touched.
3. Confirm the poll's `nextPollMs`, and that `t3_thread_read` and `t3_thread_list` return
   `structuredContent` as assumed.
4. Restart the T3 server; expect `monitor_gap_reconciled` on the next cycle.

## Integrating with Control Tower

The supported integration is local and pull-based:

- **Tail the JSONL file** (`notifications.jsonl`). One JSON object per line, append-only. After a
  crash between delivery and bookkeeping a line can appear twice; drop repeats by `id`.
- **Or embed it**: `createMonitor({ …, adapter })` takes any
  `{ name, deliver(notification): Promise<void> }`. Throw to refuse; the notification is kept and
  offered again. `makeMemoryAdapter`, `makeStdoutAdapter` and `makeJsonlAdapter` are in
  [`src/notify.ts`](./src/notify.ts).
- Treat `taskSuccessVerified: false` literally. Whether a turn's work is acceptable is a judgment
  Control Tower or a person makes, from the thread itself.

**ChatGPT push is not part of this.** No mechanism for a local process to push into a ChatGPT
session has been verified, so none is promised or built. Anything that sends data off this
machine (a webhook, a public endpoint, a tunnel) is a separate decision that needs explicit
approval, and its own design. The hourly ChatGPT read-only automation remains an independent
backup; this monitor shares no state or code with it.

## Known limits

- Polling latency is up to `nextPollMs` (30 s by default, clamped to 5–120 s).
- Pending-subagent completion is noticed at the next reconcile (default 5 min), because child
  threads are muted from events by default.
- An outbox over 500 entries drops informational notifications first, then the oldest; the count is
  kept in the state file (`droppedNotifications`).
- A server restart loses the in-memory milestone buffer; the reconcile covers changes in thread
  state, but not a failure that was fixed and followed by a newer run while the server was down.
- First contact with a thread is silent (a baseline), except that a thread already waiting on a
  person is announced once.
- Linked environments are not followed through one connection; run one instance per environment.

## Hardening added in the integration review

- The state file is validated in full. An unusable file is set aside, its undelivered notifications are kept, and a `monitor_state_reset` alert is sent once (threads are re-baselined, so a change made while state was lost may go unreported).
- One monitor per state file (a pid lock); the file is flushed before the rename.
- A notification the adapter keeps refusing is set aside as a dead letter once the adapter accepts the one behind it; an adapter outage keeps everything.
- Reconcile never forgets a thread it merely could not page to. A settle seen only by reconcile carries no monitor clock, so server clock skew cannot drop a later completion.
- Ids are bounded and printable, response bodies are capped at 5 MiB, and titles are stripped of control characters and marked `titleUntrusted`: a title is free text from a thread and must never be treated as an instruction by whatever reads the notification.
- The JSONL adapter is a durable local record. It is **not** a notification to a person.
