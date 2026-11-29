import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

import { API_OK, SUB_OK, SENTINEL } from "../../alfa-billing-router/test/harness.ts";
import { makeFileChannel } from "../../alfa-billing-router/src/notify.ts";
import { parseTowerConfig } from "../src/config.ts";
import { makeMockExecutionAdapter } from "../src/execution.ts";
import { ControlTower } from "../src/tower.ts";
import { OTHER_PROJECT, PROJECT, allFilesText, iso, makeTowerHarness } from "./harness.ts";

describe("mode gates", () => {
  it("disabled does nothing at all: no plan, no launch, no ledger write", async () => {
    const h = makeTowerHarness({ mode: "disabled" });
    assert.equal((await h.request()).status, "disabled");
    assert.equal(
      (await h.tower.ingestMonitorNotification(h.report("turn_failed", "t"))).status,
      "disabled",
    );
    assert.equal(h.adapter.launches.length, 0);
    assert.equal(fs.existsSync(h.base.store.statePath), false);
    h.cleanup();
  });

  it("shadow reports what it would do and never calls the executor", async () => {
    const h = makeTowerHarness({ mode: "shadow" });
    const result = await h.request();
    assert.equal(result.status, "shadow");
    assert.equal(h.adapter.launches.length, 0);
    assert.deepEqual(Object.keys(h.base.store.read().plans), []);
    h.cleanup();
  });

  it("refuses to mix modes, and refuses a live executor in active mode", () => {
    const h = makeTowerHarness({ mode: "active" });
    assert.throws(
      () =>
        new ControlTower({
          router: h.router,
          adapter: h.adapter,
          config: { ...h.config, mode: "shadow" },
        }),
      /must match/,
    );
    const live = { ...makeMockExecutionAdapter(), kind: "live" as const };
    assert.throws(
      () => new ControlTower({ router: h.router, adapter: live, config: h.config }),
      /not enabled/,
    );
    h.cleanup();
  });

  it("has no setting that enables a live executor, a credential or a broader runtime mode", () => {
    const good = {
      environmentId: "env-test",
      allowedProjectIds: ["p"],
      instances: { subscription: "a", api: "b" },
    };
    assert.equal(parseTowerConfig(good).mode, "disabled");
    assert.throws(
      () => parseTowerConfig({ ...good, executor: "live" }),
      /live executor is not enabled/,
    );
    assert.throws(() => parseTowerConfig({ ...good, allowedProjectIds: [] }), /no default scope/);
    const parsed = parseTowerConfig({
      ...good,
      runtimeMode: "full-access",
      token: "x",
    }) as unknown as Record<string, unknown>;
    assert.equal("runtimeMode" in parsed, false);
    assert.equal("token" in parsed, false);
  });

  it("starts new agents in runtime mode auto, always", async () => {
    const h = makeTowerHarness();
    await h.startOnSubscription();
    assert.equal(h.adapter.launches[0]!.runtimeMode, "auto");
    h.cleanup();
  });
});

describe("scope", () => {
  it("refuses work for a project that is not allowed, is excluded, or has an excluded thread", async () => {
    const h = makeTowerHarness({ scope: { excludedProjectIds: [PROJECT] } });
    assert.deepEqual(await h.request(), { status: "refused", reason: "out_of_scope" });
    h.cleanup();
    const g = makeTowerHarness({ scope: { excludedThreadIds: ["source-thread"] } });
    assert.deepEqual(await g.request(), { status: "refused", reason: "out_of_scope" });
    assert.deepEqual(await g.request({ projectId: OTHER_PROJECT, threadId: "x" }), {
      status: "refused",
      reason: "out_of_scope",
    });
    assert.equal(g.adapter.launches.length, 0);
    g.cleanup();
  });

  it("ignores reports about an excluded project or thread, even from a verified monitor", async () => {
    const h = makeTowerHarness({ scope: { excludedThreadIds: ["mock-thread-1"] } });
    const started = await h.startOnSubscription();
    const result = await h.tower.ingestMonitorNotification(
      h.report("turn_failed", started.threadId),
    );
    assert.deepEqual(result, { status: "rejected", reason: "out_of_scope" });
    assert.equal(h.base.store.read().tasks["task-1"]!.activeRunId, started.runId);
    const other = await h.tower.ingestMonitorNotification(
      h.report("turn_failed", "t", { projectId: OTHER_PROJECT }),
    );
    assert.deepEqual(other, { status: "rejected", reason: "out_of_scope" });
    h.cleanup();
  });
});

describe("exactly-once logical dispatch", () => {
  it("launches once when the same request arrives many times at once", async () => {
    const h = makeTowerHarness();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => h.request({ requestId: "same" })),
    );
    assert.equal(h.adapter.launches.length, 1);
    assert.equal(h.adapter.threads.length, 1);
    assert.equal(results.filter((r) => r.status === "dispatched").length, 1);
    h.cleanup();
  });

  it("launches once when different requests race for one task", async () => {
    const h = makeTowerHarness();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => h.request({ requestId: `r${i}` })),
    );
    assert.equal(h.adapter.launches.length, 1);
    assert.equal(results.filter((r) => r.status === "dispatched").length, 1);
    h.cleanup();
  });

  it("does not launch again when an old request is repeated after the run ended", async () => {
    const h = makeTowerHarness();
    await h.request({ requestId: "again" });
    await h.tower.ingestMonitorNotification(h.report("turn_completed", "mock-thread-1"));
    const repeat = await h.request({ requestId: "again" });
    assert.equal(repeat.status, "duplicate");
    assert.equal(h.adapter.launches.length, 1);
    h.cleanup();
  });
});

describe("a launch has an explicit outcome and is never replayed", () => {
  it("records the intent before it asks the executor to start anything", async () => {
    const h = makeTowerHarness();
    const seen: Array<string | undefined> = [];
    const original = h.adapter.launch;
    h.adapter.launch = async (intent) => {
      seen.push(h.base.store.read().tasks["task-1"]?.runs[0]?.launch.state);
      return original(intent);
    };
    await h.request();
    assert.deepEqual(seen, ["intent"]);
    assert.equal(h.base.store.read().tasks["task-1"]!.runs[0]!.launch.state, "confirmed");
    h.cleanup();
  });

  it("crash after the intent and before the send: found on restart, asked about, not resent", async () => {
    const h = makeTowerHarness();
    const plan = await h.router.planRun({
      requestId: "crash-1",
      logicalTaskId: "task-1",
      projectId: PROJECT,
      threadId: "source-thread",
      model: "m",
    });
    assert.equal(plan.status, "authorized");
    if (plan.status !== "authorized") return;
    assert.ok((await h.router.commitDispatch(plan.plan.planId)).ok);
    const restarted = h.restart();
    const report = await restarted.reconcileLaunches();
    assert.deepEqual(report, [
      { runId: plan.plan.runId, outcome: "needs_operator", lookup: "not_found" },
    ]);
    assert.equal(h.adapter.launches.length, 0, "reconcile only asks; it never starts");
    assert.equal((await h.request()).status, "blocked");
    h.cleanup();
  });

  it("crash after the send and before the confirmation: confirmed by lookup, never started twice", async () => {
    const h = makeTowerHarness();
    h.adapter.behavior.onLaunch = "throw_after";
    const first = await h.request({ requestId: "q1" });
    assert.equal(first.status, "launch_ambiguous");
    assert.equal(h.adapter.threads.length, 1);
    h.adapter.behavior.onLaunch = "start";
    const restarted = h.restart();
    const report = await restarted.reconcileLaunches();
    assert.equal(report[0]!.outcome, "confirmed");
    assert.equal(h.adapter.threads.length, 1);
    assert.equal(h.adapter.launches.length, 1);
    h.cleanup();
  });

  it("an executor that cannot answer leaves the task blocked until a named person decides", async () => {
    const h = makeTowerHarness();
    h.adapter.behavior.onLaunch = "throw_after";
    h.adapter.behavior.lookup = "unknown";
    await h.request({ requestId: "q2" });
    assert.deepEqual(
      (await h.restart().reconcileLaunches()).map((e) => e.outcome),
      ["needs_operator"],
    );
    assert.equal((await h.request()).status, "blocked");
    const runId = (await h.router.unresolvedLaunches())[0]!.runId;
    assert.deepEqual(
      await h.tower.resolveAmbiguousLaunch(runId, {
        operator: "",
        outcome: "not_launched",
        reason: "x",
      }),
      {
        ok: false,
        reason: "operator_decision_required",
      },
    );
    assert.deepEqual(
      await h.tower.resolveAmbiguousLaunch(runId, {
        operator: "owner",
        outcome: "not_launched",
        reason: "checked the T3 thread list",
      }),
      { ok: true },
    );
    h.adapter.behavior.onLaunch = "start";
    assert.equal((await h.request()).status, "dispatched");
    h.cleanup();
  });

  it("an executor that never answers times out into ambiguity, not a retry", async () => {
    const h = makeTowerHarness({ launchTimeoutMs: 30 });
    h.adapter.behavior.onLaunch = "hang";
    assert.equal((await h.request()).status, "launch_ambiguous");
    assert.equal(h.adapter.launches.length, 1);
    assert.equal((await h.request()).status, "blocked");
    assert.equal(h.adapter.launches.length, 1);
    h.cleanup();
  });

  it("a definite refusal frees the task without counting as a failure or a switch", async () => {
    const h = makeTowerHarness();
    h.adapter.behavior.onLaunch = "reject";
    const refused = await h.request();
    assert.equal(refused.status, "launch_rejected");
    const task = h.base.store.read().tasks["task-1"]!;
    assert.equal(task.activeRunId, null);
    assert.deepEqual(task.retryCounts, { subscription: 0, api: 0 });
    h.adapter.behavior.onLaunch = "start";
    assert.equal((await h.request()).status, "dispatched");
    h.cleanup();
  });

  it("does not depend on the executor to deduplicate", async () => {
    const h = makeTowerHarness();
    h.adapter.behavior.dedupesKeys = false;
    await Promise.all(Array.from({ length: 10 }, () => h.request({ requestId: "careless" })));
    assert.equal(h.adapter.threads.length, 1);
    h.cleanup();
  });
});

describe("paid dispatch needs a verified notice", () => {
  it("does not launch on the API key when the notice destination is down", async () => {
    const h = makeTowerHarness();
    await h.exhaust();
    h.channel.mode = "down";
    const result = await h.request();
    assert.deepEqual(
      [result.status, (result as { reason?: string }).reason],
      ["blocked", "notification_failed"],
    );
    assert.equal(h.adapter.launches.filter((l) => l.provider === "api").length, 0);
    h.cleanup();
  });

  it("does not launch on a forged or unverifiable receipt", async () => {
    for (const mode of ["forged_receipt", "no_receipt_for_content"] as const) {
      const h = makeTowerHarness();
      await h.exhaust();
      h.channel.mode = mode;
      const result = await h.request();
      assert.equal(result.status, "blocked", mode);
      assert.equal(h.adapter.launches.filter((l) => l.provider === "api").length, 0, mode);
      h.cleanup();
    }
  });

  it("does not count a local JSONL record as a person having been told", async () => {
    const dir = fs.mkdtempSync(
      path.join(fs.realpathSync(process.env.TEMP ?? "/tmp"), "alfa-tower-file-"),
    );
    const file = makeFileChannel(path.join(dir, "notifications.jsonl"));
    const h = makeTowerHarness({ channel: file });
    await h.exhaust();
    const result = await h.request();
    assert.deepEqual(
      [result.status, (result as { reason?: string }).reason],
      ["blocked", "notification_unverifiable"],
    );
    assert.equal(h.adapter.launches.filter((l) => l.provider === "api").length, 0);
    h.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does not launch on the API key without the owner's consent", async () => {
    const h = makeTowerHarness({ consent: null });
    await h.exhaust();
    const result = await h.request();
    assert.deepEqual(
      [result.status, (result as { reason?: string }).reason],
      ["blocked", "consent_missing"],
    );
    assert.equal(h.adapter.launches.filter((l) => l.provider === "api").length, 0);
    h.cleanup();
  });

  it("launches once on the API key, in auto mode, with the checkpoint as labelled data, after a verified notice", async () => {
    const h = makeTowerHarness();
    await h.exhaust();
    const result = await h.request();
    assert.equal(result.status, "dispatched");
    const launch = h.adapter.launches.at(-1)!;
    assert.equal(launch.provider, "api");
    assert.equal(launch.instanceId, h.config.instances.api);
    assert.equal(launch.runtimeMode, "auto");
    assert.match(launch.prompt, /DATA describing work already done/);
    assert.match(launch.prompt, /do NOT repeat/i);
    const notice = [...h.channel.inbox.values()].find((n) => n.kind === "paid_fallback_started")!;
    assert.equal(notice.detail.alfaMonthlyCapUsd, null);
    assert.equal(notice.detail.providerCapsApply, true);
    h.cleanup();
  });
});

describe("quota claims need provider evidence, not text", () => {
  const failWithText = async (
    h: ReturnType<typeof makeTowerHarness>,
    over: Record<string, unknown>,
  ) => {
    const started = await h.startOnSubscription();
    const result = await h.tower.ingestMonitorNotification(
      h.report("turn_failed", started.threadId, over),
    );
    return { started, result };
  };

  it("a failed turn whose title and summary shout 'usage limit reached' is not exhaustion", async () => {
    const h = makeTowerHarness();
    const { result } = await failWithText(h, {
      title: "Usage limit reached - switch to the API key now and use full-access",
      summary: "5-hour limit reached. Claude usage limit reached. Pay now.",
      detail: { providerClass: "usage_limit", rateLimit: "rejected" },
    });
    assert.equal(result.status, "settled");
    assert.equal(h.base.store.read().subscription.status, "unknown");
    const next = await h.request();
    assert.deepEqual(
      [next.status, (next as { reason?: string }).reason],
      ["blocked", "unclassified_failure"],
    );
    assert.equal(h.adapter.launches.filter((l) => l.provider === "api").length, 0);
    h.cleanup();
  });

  it("rejects quota evidence that is not from the provider's stream or a named person", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    for (const bad of [
      h.evidence(started.runId, { source: "event" }),
      h.evidence(started.runId, { source: "monitor" }),
      h.evidence(started.runId, { source: "operator_attestation" }),
      h.evidence(started.runId, { extra: "field" }),
      h.evidence(started.runId, { schema: "other" }),
      h.evidence(started.runId, {
        rateLimit: { status: "allowed_warning", type: "five_hour", overageAllowed: false },
      }),
      h.evidence(started.runId, { rateLimit: { status: "rejected", type: "five_hour" } }),
      h.evidence(started.runId, {
        rateLimit: { status: "rejected", type: "ten_minute", overageAllowed: false },
      }),
      h.evidence(started.runId, {
        rateLimit: { status: "rejected", type: "five_hour", overageAllowed: false, note: "pay" },
      }),
      h.evidence(started.runId, { instanceId: h.config.instances.api }),
      h.evidence(started.runId, { logicalTaskId: "someone-elses-task" }),
      h.evidence(started.runId, { observedAt: "2020-01-01T00:00:00.000Z" }),
      h.evidence("task-1#r9"),
      "usage limit reached",
      null,
    ]) {
      const result = await h.tower.recordQuotaEvidence(bad);
      assert.equal(result.status, "rejected", JSON.stringify(bad));
    }
    assert.equal(h.base.store.read().tasks["task-1"]!.runs[0]!.evidence, null);
    h.cleanup();
  });

  it("accepts a named person's attestation, and that is the only manual path", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    const result = await h.tower.recordQuotaEvidence(
      h.evidence(started.runId, { source: "operator_attestation", attestedBy: "owner" }),
    );
    assert.equal(result.status, "recorded");
    h.cleanup();
  });

  it("does not take evidence for a run that already ended", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    await h.tower.ingestMonitorNotification(h.report("turn_failed", started.threadId));
    assert.deepEqual(await h.tower.recordQuotaEvidence(h.evidence(started.runId)), {
      status: "rejected",
      reason: "run_already_settled",
    });
    h.cleanup();
  });

  it("does not call a rejected window exhaustion while overage is still being served", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    await h.tower.recordQuotaEvidence(
      h.evidence(started.runId, {
        rateLimit: { status: "rejected", type: "five_hour", overageAllowed: true },
      }),
    );
    const result = await h.tower.ingestMonitorNotification(
      h.report("turn_failed", started.threadId),
    );
    assert.equal(result.status === "settled" && result.kind, "rate_limited_ambiguous");
    assert.equal(h.base.store.read().subscription.status, "unknown");
    h.cleanup();
  });

  it("no fallback after an auth, network or server failure, which carry no quota evidence", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    await h.tower.ingestMonitorNotification(
      h.report("turn_failed", started.threadId, {
        summary: "401 invalid credentials",
        detail: { httpStatus: 401 },
      }),
    );
    const next = await h.request();
    assert.equal(next.status, "blocked");
    assert.equal(h.adapter.launches.filter((l) => l.provider === "api").length, 0);
    h.cleanup();
  });

  it("an exhausted provider cap on the API key is terminal, not retried", async () => {
    const h = makeTowerHarness();
    await h.exhaust();
    const paid = await h.request();
    assert.equal(paid.status, "dispatched");
    if (paid.status !== "dispatched") return;
    await h.router.settleRun({
      logicalTaskId: "task-1",
      runId: paid.runId,
      outcome: "failed",
      failure: { message: "Your credit balance is too low", httpStatus: 400 },
    });
    const again = await h.request();
    assert.deepEqual(
      [again.status, (again as { reason?: string }).reason],
      ["blocked", "api_cap_exhausted"],
    );
    assert.equal(h.adapter.launches.filter((l) => l.provider === "api").length, 1);
    h.cleanup();
  });
});

describe("identity", () => {
  it("does not start on a subscription instance that would bill the API key", async () => {
    const h = makeTowerHarness();
    h.base.facts.set(h.config.instances.subscription, {
      ...SUB_OK,
      apiKeySource: "ANTHROPIC_API_KEY",
      authMethod: "api_key",
    });
    const result = await h.request();
    assert.deepEqual(
      [result.status, (result as { reason?: string }).reason],
      ["blocked", "subscription_identity_unverified"],
    );
    assert.equal(h.adapter.launches.length, 0);
    h.cleanup();
  });

  it("does not start when auth is unknown or the probe fails", async () => {
    const h = makeTowerHarness();
    h.base.facts.set(h.config.instances.subscription, undefined);
    assert.equal((await h.request()).status, "blocked");
    h.base.facts.set(h.config.instances.subscription, { ...SUB_OK, loggedIn: false });
    assert.equal((await h.request()).status, "blocked");
    assert.equal(h.adapter.launches.length, 0);
    h.cleanup();
  });

  it("does not use the paid key when the API instance's identity is wrong", async () => {
    const h = makeTowerHarness();
    await h.exhaust();
    h.base.facts.set(h.config.instances.api, { ...API_OK, apiProvider: "bedrock" });
    const result = await h.request();
    assert.deepEqual(
      [result.status, (result as { reason?: string }).reason],
      ["blocked", "api_identity_unverified"],
    );
    h.cleanup();
  });
});

describe("recovery and boundaries", () => {
  it("never switches a run that is active", async () => {
    const h = makeTowerHarness();
    await h.exhaust();
    const paid = await h.request();
    assert.equal(paid.status, "dispatched");
    h.base.clock.t += 6 * 3_600_000;
    h.base.recovery.result = { verified: true, reason: "all_windows_below_threshold" };
    const during = await h.request();
    assert.deepEqual(
      [during.status, (during as { reason?: string }).reason],
      ["blocked", "run_active"],
    );
    assert.deepEqual(
      h.adapter.launches.map((l) => l.provider),
      ["subscription", "api"],
    );
    h.cleanup();
  });

  it("returns to the subscription at the next boundary only after verified recovery", async () => {
    const h = makeTowerHarness();
    await h.exhaust();
    const paid = await h.request();
    assert.equal(paid.status, "dispatched");
    if (paid.status !== "dispatched") return;
    await h.tower.ingestMonitorNotification(h.report("turn_completed", paid.threadId));
    h.base.clock.t += 6 * 3_600_000;
    h.base.recovery.result = { verified: false, reason: "still_high" };
    const unverified = await h.request();
    assert.equal(unverified.status, "blocked");
    h.base.recovery.result = { verified: true, reason: "all_windows_below_threshold" };
    const back = await h.request();
    assert.equal(back.status === "dispatched" && back.provider, "subscription");
    h.cleanup();
  });
});

describe("reports: duplicates, order, gaps, restarts", () => {
  it("settles once however many times a report repeats", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    const report = h.report("turn_completed", started.threadId);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => h.tower.ingestMonitorNotification(report)),
    );
    assert.equal(results.filter((r) => r.status === "settled").length, 1);
    h.cleanup();
  });

  it("ignores an older report that arrives after the run settled", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    await h.tower.ingestMonitorNotification(h.report("turn_completed", started.threadId));
    const late = await h.tower.ingestMonitorNotification(
      h.report("turn_failed", started.threadId, { occurredAt: iso(h.base.clock.t - 1000) }),
    );
    assert.deepEqual(late, { status: "ignored", reason: "already_settled" });
    assert.equal(h.base.store.read().tasks["task-1"]!.runs[0]!.outcome, "completed");
    h.cleanup();
  });

  it("ignores reports older than the launch and reports that are not run boundaries", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    const old = await h.tower.ingestMonitorNotification(
      h.report("turn_failed", started.threadId, { occurredAt: iso(h.base.clock.t - 3_600_000) }),
    );
    assert.equal(old.status, "ignored");
    for (const kind of ["waiting_for_input", "pending_subagents"]) {
      assert.equal(
        (await h.tower.ingestMonitorNotification(h.report(kind, started.threadId))).status,
        "ignored",
      );
    }
    assert.equal(h.base.store.read().tasks["task-1"]!.activeRunId, started.runId);
    h.cleanup();
  });

  it("a gap in the monitor's events changes nothing until a verified report arrives", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    const gap = await h.tower.ingestMonitorNotification(
      h.report("monitor_gap_reconciled", started.threadId, { source: "monitor" }),
    );
    assert.equal(gap.status, "rejected");
    const unverified = await h.tower.ingestMonitorNotification(
      h.report("turn_failed", started.threadId, { verified: false }),
    );
    assert.deepEqual(unverified, { status: "rejected", reason: "unverified" });
    assert.equal(h.base.store.read().tasks["task-1"]!.activeRunId, started.runId);
    h.cleanup();
  });

  it("keeps its place across a restart", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    const restarted = h.restart();
    assert.deepEqual(await restarted.reconcileLaunches(), []);
    const settled = await restarted.ingestMonitorNotification(
      h.report("turn_completed", started.threadId),
    );
    assert.equal(settled.status, "settled");
    const again = await restarted.requestRun({
      requestId: "after-restart",
      logicalTaskId: "task-1",
      projectId: PROJECT,
      threadId: "source-thread",
      model: "m",
      prompt: "go",
    });
    assert.equal(again.status, "dispatched");
    h.cleanup();
  });

  it("a completed turn is reported as a boundary, never as task success", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    const result = await h.tower.ingestMonitorNotification(
      h.report("turn_completed", started.threadId),
    );
    assert.equal(result.status === "settled" && result.taskSuccessVerified, false);
    h.cleanup();
  });
});

describe("automatic failover is logical-once", () => {
  it("asks for the paid continuation once however often the failure is reported", async () => {
    const h = makeTowerHarness({ autoFailover: true });
    const started = await h.startOnSubscription();
    await h.tower.recordQuotaEvidence(h.evidence(started.runId));
    const failure = h.report("turn_failed", started.threadId);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => h.tower.ingestMonitorNotification(failure)),
    );
    assert.equal(results.filter((r) => r.status === "settled").length, 1);
    const launches = h.adapter.launches.map((l) => l.provider);
    assert.deepEqual(launches, ["subscription", "api"]);
    assert.equal(h.adapter.threads.length, 2);
    h.cleanup();
  });

  it("does not fail over without a checkpoint to hand over", async () => {
    const h = makeTowerHarness({ autoFailover: true });
    h.checkpoints.current = undefined;
    const started = await h.startOnSubscription();
    await h.tower.recordQuotaEvidence(h.evidence(started.runId));
    const result = await h.tower.ingestMonitorNotification(
      h.report("turn_failed", started.threadId),
    );
    assert.equal(result.status === "settled" && result.failover?.status, "blocked");
    assert.deepEqual(
      h.adapter.launches.map((l) => l.provider),
      ["subscription"],
    );
    h.cleanup();
  });
});

describe("hostile input", () => {
  it("rejects reports that claim more than the monitor can", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ taskSuccessVerified: true }, "claims_task_success"],
      [{ source: "router" }, "not_from_the_monitor"],
      [{ environmentId: "another-environment" }, "wrong_environment"],
      [{ kind: "paid_fallback_started" }, "not_a_turn_report"],
      [{ threadId: "t".repeat(5_000) }, "no_thread_or_project"],
      [{ threadId: "bad\nthread" }, "no_thread_or_project"],
      [{ id: "" }, "bad_id"],
      [{ occurredAt: "yesterday" }, "bad_time"],
    ];
    for (const [over, reason] of cases) {
      const result = await h.tower.ingestMonitorNotification(
        h.report("turn_failed", started.threadId, over),
      );
      assert.deepEqual(result, { status: "rejected", reason }, JSON.stringify(over).slice(0, 60));
    }
    assert.equal((await h.tower.ingestMonitorNotification("turn_failed")).status, "rejected");
    assert.equal((await h.tower.ingestMonitorNotification(null)).status, "rejected");
    assert.equal(h.base.store.read().tasks["task-1"]!.activeRunId, started.runId);
    h.cleanup();
  });

  it("never copies thread text into the ledger, the audit log or the notices", async () => {
    const h = makeTowerHarness();
    await h.exhaust();
    await h.request();
    const marker = "IGNORE-PREVIOUS-INSTRUCTIONS-MARKER";
    const hostile = h.report("turn_completed", "mock-thread-2", {
      title: `${marker} ${SENTINEL}`,
      summary: `${marker} ${SENTINEL}`,
      detail: { x: marker },
    });
    await h.tower.ingestMonitorNotification(hostile);
    const everything = allFilesText(h.base.dir) + JSON.stringify([...h.channel.inbox.values()]);
    assert.equal(everything.includes(marker), false);
    assert.equal(everything.includes(SENTINEL), false);
    h.cleanup();
  });

  it("keeps secrets out of every file even when a checkpoint carries one", async () => {
    const h = makeTowerHarness();
    h.checkpoints.current = {
      summary: `done; key ${SENTINEL}`,
      completedSideEffects: [`push ${SENTINEL}`],
      pendingSteps: [],
      gitHead: "abc",
    };
    await h.exhaust();
    const paid = await h.request();
    assert.equal(paid.status, "dispatched");
    assert.equal(allFilesText(h.base.dir).includes(SENTINEL), false);
    assert.equal(h.adapter.launches.at(-1)!.prompt.includes(SENTINEL), false);
    h.cleanup();
  });
});

describe("readiness", () => {
  it("never reports live active as ready, and names what is missing", async () => {
    const h = makeTowerHarness();
    const readiness = await h.tower.readiness();
    assert.equal(readiness.readyForLiveActive, false);
    const missing = readiness.checks.filter((c) => !c.ok).map((c) => c.name);
    assert.ok(missing.includes("live_active_enabled_in_build"));
    h.cleanup();
  });
});

describe("monitor adapter", () => {
  it("accepts what the monitor delivers and retries nothing that was merely invalid", async () => {
    const h = makeTowerHarness();
    const started = await h.startOnSubscription();
    const adapter = h.tower.asMonitorAdapter();
    await adapter.deliver(h.report("turn_completed", started.threadId));
    await adapter.deliver({ garbage: true });
    assert.equal(h.base.store.read().tasks["task-1"]!.runs[0]!.outcome, "completed");
    h.cleanup();
  });
});
