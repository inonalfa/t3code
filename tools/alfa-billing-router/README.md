# ALFA billing router

Policy and ledger for the owner's own use of Claude Code through T3 Code: **use the Claude subscription first; use the existing Anthropic API key second, only after confirmed subscription quota exhaustion, never silently.**

It decides and records. It makes no model call, starts no thread, and changes no T3 Code setting. A caller (the Control Tower) asks it for a plan, dispatches only an authorised plan, and reports how the run ended.

Node ≥ 24, no dependencies, not part of the pnpm workspace. `npm test` runs the suite.

## Scope and terms

This is the owner's ordinary individual use of unmodified Claude Code, each instance signing in through Anthropic's own flow ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance): OAuth is for the subscription holder's own use, and a developer may not "collect, store, or intermediate Claude.ai credentials or session tokens"). Accordingly:

- No OAuth token is read, stored, forwarded, refreshed, or imported. Login is the native `claude auth login`, done by the owner.
- A credential-shaped value in the config file is rejected; a credential variable there may only be an explicit empty string.
- Nothing here offers or relays subscription access to anyone else. Do not extend it to do so.

## What works now (tested with mock providers)

| Requirement                                                                                     | State                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Verified billing identity per instance (subscription vs API key), fail closed                   | Works. From `claude auth status` JSON, which also shows the process environment. T3's snapshot (`factsFromT3Snapshot`) cannot show the environment, so it alone never verifies                                                                   |
| Confirmed quota exhaustion vs network / server / permission / auth / validation / ambiguous 429 | Works. Only a structured `rateLimit.status = "rejected"` on a window Claude Code reports, with overage not being served, on a run verified as subscription. Wording and T3's `usage_limit` class (T3 assigns it to every HTTP 429) never confirm |
| No silent paid fallback                                                                         | Works. Every paid run needs its own notice that is durably recorded, delivered, and independently verified before the plan is authorised                                                                                                         |
| Notification failure blocks paid use                                                            | Works, including "accepted but not verifiable", and a bounded attempt count                                                                                                                                                                      |
| Durable outbox, idempotent by event ID, audit hash chain                                        | Works (file-backed, atomic writes, cross-process lock)                                                                                                                                                                                           |
| No ALFA monthly cap                                                                             | `apiMonthlyCapUsd` is `null` and no other value is accepted. Provider-side caps are classified as terminal (`api_cap_exhausted`), not retried                                                                                                    |
| Bounded retries, backoff, cooldown, deduplication, per-task lock                                | Works                                                                                                                                                                                                                                            |
| No duplicate concurrent work / no double dispatch                                               | Works: one outstanding plan per task, `commitDispatch` succeeds once, identity re-checked at dispatch                                                                                                                                            |
| Active runs never switched or restarted                                                         | Works: planning is refused while a run is active; the router only acts at a settled-run boundary                                                                                                                                                 |
| Context handoff                                                                                 | Works: bounded, redacted checkpoint plus a do-not-replay list; same config dir resumes in thread, different config dirs get a new thread from the checkpoint                                                                                     |
| Return to subscription                                                                          | Works at the next run boundary, after a cooldown **and** verified recovery (`recoveryFromUsage`, or an optional free trial run on the subscription)                                                                                              |
| Shadow mode / readiness gate                                                                    | Works. Default `disabled`; `shadow` reports decisions and authorises nothing                                                                                                                                                                     |
| `verify` CLI                                                                                    | Works against a fake `claude`; not yet run against a real subscription login                                                                                                                                                                     |

## Not done, or not verified

- **Wired only in `tools/alfa-control-tower`, with a mock executor.** Live active mode is disabled in that build; production fallback does not run.
- **Real subscription output shape is assumed.** The owner has not logged in natively, so the subscription fixtures (`subscriptionType`, `authMethod`) are assumptions. The API-key and signed-out shapes were captured from Claude Code 2.1.332.
- **Claude's real quota-exhaustion signal is not captured.** Classification is structure-first (`rateLimit.status = "rejected"` on a known window) and treats unknown shapes as not confirmed, so a shape mismatch makes it block, not spend. Wording patterns are unverified against live output.
- **No real notice destination exists.** A channel declares what its receipt proves: `durable_record` (the file channel) or `human_receipt` (a destination that confirms a person was reached). Paid use needs `human_receipt` and the owner's standing consent (`ConsentGrant`); neither is available live yet.
- **Cost is a caller-supplied estimate, or `null`.** No price table is built in; spend is not tracked.
- **Recovery probe is a port.** `recoveryFromUsage` judges a usage snapshot (what T3's Usage → Limits reads); fetching that snapshot from T3 is not implemented.
- **T3 UI behaviour not verified here:** whether the instance form accepts an empty environment value (the contract does).

## What was verified about T3 Code 0.1.13 and Claude Code 2.1.332

- T3's instance environment merge preserves an explicitly empty value (`packages/provider-core/src/server/instanceEnvironment.test.ts` asserts `ANTHROPIC_API_KEY: ""`), and the contract's value is a plain string.
- Claude Code 2.1.332 treats an empty `ANTHROPIC_API_KEY` as absent. In a fresh config dir, `claude auth status` printed `authMethod: "api_key"` with the variable inherited, and `loggedIn: false, authMethod: "none"` with it set empty. No model call was made.
- T3 docs: threads can only switch between Claude instances sharing a config directory; API keys and endpoint overrides go in **Environment variables**.

## Setting up the two instances

Do this only when ready; nothing here changes live settings. The existing `claudeAgent` instance (API key) stays as it is.

1. **Native login, in your own PowerShell.** This signs in through Anthropic's flow; the scoped lines keep the API key out of this one shell and do not persist:
   ```powershell
   $dir = "$HOME\.claude_subscription"
   New-Item -ItemType Directory -Force $dir | Out-Null
   $env:CLAUDE_CONFIG_DIR = $dir
   $env:ANTHROPIC_API_KEY = ''
   claude auth login        # finish in the browser
   claude auth status       # expect loggedIn true and a subscription plan, not api_key
   ```
   Close that shell afterwards (or run `Remove-Item Env:ANTHROPIC_API_KEY, Env:CLAUDE_CONFIG_DIR`).
2. **T3 Code → Settings → Providers → add a Claude instance**, named e.g. `Claude (subscription)`:
   - **CLAUDE_CONFIG_DIR path:** the directory from step 1.
   - **Environment variables:** add `ANTHROPIC_API_KEY` with an empty value, not sensitive. If the form refuses an empty value, stop and report it; do not paste a key.
3. **Check what T3 shows.** The new instance's card should say a Claude subscription plan (Max, Pro, …), not **Claude API Key**. The existing instance should still say **Claude API Key**.
4. **Copy `router.example.json`** outside the repo, fill in the real paths and instance ids, keep `mode: "disabled"`, and run:
   ```
   node src/cli.ts verify --config <your-router.json>
   ```
   Exit code 0 means both identities verified. Run it from an environment that has the same variables the T3 server has, since the API instance reads the key from there.
5. Move `mode` to `shadow` first. Only after the owner has seen both instances verified and the shadow decisions look right, move to `active`.

New development threads should be created with runtime mode `auto`. That is a per-thread setting and is not changed by this module.

## Using it

```ts
const router = new BillingRouter({
  store,
  channel,
  policy,
  environmentId,
  instances,
  probeAuth,
  probeRecovery,
  clock,
});

const plan = await router.planRun({ requestId, logicalTaskId, projectId, threadId, model });
if (plan.status === "authorized") {
  const go = await router.commitDispatch(plan.plan.planId); // exactly one caller gets ok: true
  // run on plan.plan.provider; use plan.plan.handoff.prompt when present
  await router.settleRun({ logicalTaskId, runId: plan.plan.runId, outcome, failure, checkpoint });
}
```

Use `claimSideEffect(logicalTaskId, key)` to guard anything that must not happen twice.

## Interface with the Event Monitor

Kept separate on purpose: the monitor (`tools/alfa-event-monitor`, PR #2) is read-only and polls T3's MCP events; this module writes a ledger. They share one explicit contract and no code.

- **Out of this module:** a JSONL file (`makeFileChannel`) of `{ notification, digest, receiptId, deliveredAt }`. `notification` has the same shape as the monitor's `Notification` (`id`, `kind`, `severity`, `environmentId`, `threadId`, `projectId`, `runId`, `title`, `summary`, `occurredAt`, `source`, `taskSuccessVerified: false`, `detail`) with `source: "router"` and kinds `paid_*` / `subscription_recovered`. Tail it with the same consumer; dedupe on `id`.
- **Into this module:** `settleRun` takes a run's outcome. Quota evidence is recorded with `recordRunEvidence` while the run is active, only from a structured source; `tools/alfa-control-tower` validates it and does the join.

## First-contact checklist (non-production, no paid calls)

1. `verify` against both instances after native login; confirm the subscription shape the code assumes (`subscriptionType` present, no `apiKeySource`).
2. Capture what a real subscription limit looks like in T3's run failure (or `rate_limit_event`) and add it to the classifier tests. Until then an unrecognised shape blocks rather than spends.
3. Confirm the empty `ANTHROPIC_API_KEY` is accepted by the instance form and the instance reports a subscription.
4. Run in `shadow` for a while and read `audit.jsonl` and the decisions before `active`.

## Also in this version

- **Launch is a durable intent.** `commitDispatch` records `launch.state = intent` (key = plan id) before anything is sent. `confirmLaunch`, `markLaunchAmbiguous` and `abandonLaunch` record the outcome. An unresolved launch keeps the task blocked; an ambiguous one is released only by a named operator. `unresolvedLaunches()` lists what a restart must reconcile. Nothing here sends anything.
- **Plans cannot go stale.** A plan is written only while its caller still holds the task lock and the task has not moved on, and is re-checked (stale run, withdrawn consent, subscription no longer exhausted) at dispatch.
- **State is validated on read.** A damaged state file makes every call throw, so nothing is dispatched; the lock is released only by its holder.
- `requireHumanReceiptForPaid` and `requirePaidConsent` can be read from a config file but not turned off.
