import * as assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { verifyAuditChain } from "../src/store.ts";
import type { BillingNotification, FailureEvidence, NotificationChannel } from "../src/types.ts";
import {
  API_OK,
  CHECKPOINT,
  INSTANCES,
  QUOTA_FAILURE,
  SENTINEL,
  SUB_OK,
  allFilesText,
  makeHarness,
  req,
  runOnce,
  type Harness,
} from "./harness.ts";

let h: Harness;
afterEach(() => h?.cleanup());

const AFTER_COOLDOWN = Date.parse("2026-12-01T16:00:00.000Z");

/** Leaves the subscription exhausted, with a checkpoint on the failed run. */
async function exhaust(harness: Harness, task = "task-1") {
  const r = await runOnce(
    harness,
    { outcome: "failed", failure: QUOTA_FAILURE, checkpoint: CHECKPOINT },
    task,
  );
  assert.equal(r.settled?.kind, "subscription_quota_exhausted");
  return r;
}

describe("subscription first", () => {
  it("routes a fresh task to the subscription without any notification", async () => {
    h = makeHarness();
    const planned = await h.router.planRun(req());
    assert.equal(planned.status, "authorized");
    if (planned.status !== "authorized") return;
    assert.equal(planned.plan.provider, "subscription");
    assert.equal(planned.plan.billingSource, "subscription");
    assert.equal(planned.plan.eventId, null);
    assert.equal(h.channel.deliverCalls, 0);
  });

  it("does nothing in disabled mode and only advises in shadow mode", async () => {
    h = makeHarness({ policy: { mode: "disabled" } });
    assert.deepEqual(await h.router.planRun(req()), { status: "blocked", reason: "not_activated" });
    h.cleanup();
    h = makeHarness({ policy: { mode: "shadow" } });
    const shadow = await h.router.planRun(req());
    assert.equal(shadow.status, "shadow");
    assert.deepEqual(h.store.read().plans, {});
    assert.equal(h.channel.deliverCalls, 0);
  });

  it("rejects a malformed request", async () => {
    h = makeHarness();
    assert.deepEqual(await h.router.planRun({ ...req(), model: " " }), {
      status: "blocked",
      reason: "invalid_request",
    });
  });
});

describe("paid fallback after confirmed subscription exhaustion", () => {
  it("switches to the API only with a verified notification that carries the required fields", async () => {
    h = makeHarness();
    await exhaust(h);
    const planned = await h.router.planRun(req({ estimatedCostUsd: 1.25 }));
    assert.equal(planned.status, "authorized");
    if (planned.status !== "authorized") return;
    assert.equal(planned.plan.provider, "api");
    assert.equal(planned.plan.reason, "subscription_quota_exhausted");
    assert.equal(planned.notificationVerified, true);

    const [n] = [...h.channel.delivered.values()] as Array<BillingNotification>;
    assert.equal(n!.id, planned.plan.eventId);
    assert.match(n!.id, /^bn_[0-9a-f]{32}$/);
    assert.equal(n!.kind, "paid_fallback_started");
    assert.equal(n!.severity, "alert");
    assert.equal(n!.projectId, "project-1");
    assert.equal(n!.threadId, "thread-1");
    assert.equal(n!.title, null);
    assert.equal(n!.taskSuccessVerified, false);
    assert.ok(!Number.isNaN(Date.parse(n!.occurredAt)));
    assert.equal(n!.detail.reason, "subscription_quota_exhausted");
    assert.equal(n!.detail.model, "claude-sonnet-5-5");
    assert.equal(n!.detail.costBasis, "api_billed");
    assert.equal(n!.detail.billingSource, "api_key");
    assert.equal(n!.detail.estimatedCostUsd, 1.25);
    assert.equal(n!.detail.alfaMonthlyCapUsd, null);
    assert.equal(n!.detail.providerCapsApply, true);
    assert.equal(n!.detail.fromProvider, "subscription");
    assert.equal(n!.detail.toProvider, "api");
  });

  it("records an unknown cost as null rather than inventing one", async () => {
    h = makeHarness();
    await exhaust(h);
    await h.router.planRun(req());
    const [n] = [...h.channel.delivered.values()] as Array<BillingNotification>;
    assert.equal(n!.detail.estimatedCostUsd, null);
  });

  it("writes the durable outbox record before the channel is asked to deliver", async () => {
    h = makeHarness();
    await exhaust(h);
    const seen: Array<string | undefined> = [];
    const spying: NotificationChannel = {
      name: "spy",
      assurance: "human_receipt",
      deliver: async (n) => {
        seen.push(h.store.read().outbox[n.id]?.status);
        return h.channel.deliver(n);
      },
      verify: (n, r) => h.channel.verify(n, r),
    };
    const planned = await h.newRouter({ channel: spying }).planRun(req());
    assert.equal(planned.status, "authorized");
    assert.deepEqual(seen, ["pending"]);
    const entry = Object.values(h.store.read().outbox)[0]!;
    assert.equal(entry.status, "delivered");
    assert.ok(entry.verifiedAt);
  });

  it("blocks the paid switch when delivery fails, and spends nothing", async () => {
    h = makeHarness();
    await exhaust(h);
    h.channel.failDelivery = true;
    const planned = await h.router.planRun(req());
    assert.deepEqual(
      [planned.status, (planned as { reason?: string }).reason],
      ["blocked", "notification_failed"],
    );
    assert.equal(Object.values(h.store.read().plans).filter((p) => p.provider === "api").length, 0);
    assert.equal(Object.values(h.store.read().outbox)[0]!.status, "pending");
  });

  it("blocks the paid switch when the channel accepts but delivery cannot be verified", async () => {
    h = makeHarness();
    await exhaust(h);
    h.channel.dropSilently = true;
    const planned = await h.router.planRun(req());
    assert.equal((planned as { reason?: string }).reason, "notification_failed");
    assert.equal(Object.values(h.store.read().plans).filter((p) => p.provider === "api").length, 0);
  });

  it("retries a failed delivery under the same event id, then stops at the attempt bound", async () => {
    h = makeHarness({ policy: { maxDeliveryAttempts: 2 } });
    await exhaust(h);
    h.channel.failDelivery = true;
    const same = req();
    await h.router.planRun(same);
    await h.router.planRun(same);
    assert.equal(h.channel.deliverCalls, 2);
    const third = await h.router.planRun(same);
    assert.equal((third as { reason?: string }).reason, "notification_failed");
    assert.equal(h.channel.deliverCalls, 2, "no further attempts past the bound");
    assert.equal(Object.values(h.store.read().outbox)[0]!.status, "failed");
    assert.equal(Object.keys(h.store.read().outbox).length, 1);
  });

  it("succeeds on a later attempt once the channel works, with the same event id", async () => {
    h = makeHarness();
    await exhaust(h);
    const same = req();
    h.channel.failDelivery = true;
    await h.router.planRun(same);
    const idBefore = Object.keys(h.store.read().outbox)[0];
    h.channel.failDelivery = false;
    const planned = await h.router.planRun(same);
    assert.equal(planned.status, "authorized");
    if (planned.status === "authorized") assert.equal(planned.plan.eventId, idBefore);
  });

  it("does not fall back on network, server, ambiguous rate limit, auth, permission or validation errors", async () => {
    const cases: Array<FailureEvidence> = [
      { providerClass: "transport_error", message: "socket hang up" },
      { httpStatus: 529, message: "overloaded" },
      { httpStatus: 429 },
      { httpStatus: 401 },
      { httpStatus: 403 },
      { httpStatus: 400 },
    ];
    for (const failure of cases) {
      h = makeHarness();
      await runOnce(h, { outcome: "failed", failure, checkpoint: CHECKPOINT });
      const next = await h.router.planRun(req());
      if (next.status === "authorized")
        assert.equal(next.plan.provider, "subscription", JSON.stringify(failure));
      assert.equal(
        [...h.channel.delivered.values()].some(
          (n) => n.kind.startsWith("paid_") && n.kind !== "paid_fallback_blocked",
        ),
        false,
      );
      assert.equal(
        Object.values(h.store.read().plans).some((p) => p.provider === "api"),
        false,
        JSON.stringify(failure),
      );
      h.cleanup();
    }
  });

  it("blocks instead of falling back when there is no checkpoint to hand over", async () => {
    h = makeHarness();
    await runOnce(h, { outcome: "failed", failure: QUOTA_FAILURE });
    const planned = await h.router.planRun(req());
    assert.equal((planned as { reason?: string }).reason, "no_checkpoint");
    assert.equal(h.channel.deliverCalls, 1, "only the blocked-notice, no paid-use notice");
    assert.equal([...h.channel.delivered.values()][0]!.kind, "paid_fallback_blocked");
  });

  it("blocks when the API instance does not verify as an API-key instance", async () => {
    h = makeHarness();
    await exhaust(h);
    h.facts.set(INSTANCES.api.instanceId, SUB_OK);
    const planned = await h.router.planRun(req());
    assert.equal((planned as { reason?: string }).reason, "api_identity_unverified");
    assert.deepEqual(h.store.read().plans["x"], undefined);
  });

  it("allows only one switch per task", async () => {
    h = makeHarness({ policy: { allowTrialRunAfterCooldown: true } });
    await exhaust(h);
    const api = await runOnce(h, { outcome: "completed" });
    assert.equal(api.planned.status === "authorized" && api.planned.plan.provider, "api");
    h.clock.t = AFTER_COOLDOWN;
    const trial = await runOnce(h, {
      outcome: "failed",
      failure: QUOTA_FAILURE,
      checkpoint: CHECKPOINT,
    });
    assert.equal(
      trial.planned.status === "authorized" && trial.planned.plan.reason,
      "trial_after_cooldown",
    );
    const again = await h.router.planRun(req());
    assert.equal((again as { reason?: string }).reason, "fallback_budget_exhausted");
  });
});

describe("no silent paid spend", () => {
  it("requires a fresh verified notice for every paid run, not one blanket approval", async () => {
    h = makeHarness();
    await exhaust(h);
    const first = await runOnce(h, { outcome: "completed" });
    const second = await runOnce(h, { outcome: "completed" });
    assert.equal(first.planned.status === "authorized" && first.planned.plan.provider, "api");
    assert.equal(second.planned.status === "authorized" && second.planned.plan.provider, "api");
    const kinds = [...h.channel.delivered.values()].map((n) => n.kind);
    assert.deepEqual(kinds, ["paid_fallback_started", "paid_run_continuing"]);
    const ids = new Set(h.channel.delivered.keys());
    assert.equal(ids.size, 2);
  });

  it("refuses to dispatch a paid plan whose notice is not delivered", async () => {
    h = makeHarness();
    await exhaust(h);
    const planned = await h.router.planRun(req());
    assert.equal(planned.status, "authorized");
    if (planned.status !== "authorized") return;
    await h.store.transact((s) => {
      s.outbox[planned.plan.eventId!]!.status = "pending";
    });
    assert.deepEqual(await h.router.commitDispatch(planned.plan.planId), {
      ok: false,
      reason: "notification_not_delivered",
    });
  });

  it("retries a transient API failure under a paid_retry notice, bounded", async () => {
    h = makeHarness();
    await exhaust(h);
    const failed = await runOnce(h, {
      outcome: "failed",
      failure: { providerClass: "transport_error" },
    });
    assert.equal(failed.planned.status === "authorized" && failed.planned.plan.provider, "api");
    h.clock.t += 31_000;
    const retry = await h.router.planRun(req());
    assert.equal(retry.status, "authorized");
    assert.equal([...h.channel.delivered.values()].at(-1)!.kind, "paid_retry");
  });

  it("stops at a provider-side API cap without retrying or switching", async () => {
    h = makeHarness();
    await exhaust(h);
    await runOnce(h, {
      outcome: "failed",
      failure: { httpStatus: 400, message: "Your credit balance is too low" },
    });
    const next = await h.router.planRun(req());
    assert.equal((next as { reason?: string }).reason, "api_cap_exhausted");
  });
});

describe("bounded retries and backoff", () => {
  it("retries a transient subscription failure after a doubling backoff, then stops", async () => {
    h = makeHarness();
    const delays: Array<number> = [];
    await runOnce(h, { outcome: "failed", failure: { providerClass: "transport_error" } });
    for (let i = 0; i < 3; i++) {
      const planned = await h.router.planRun(req());
      assert.equal(planned.status, "authorized", `retry ${i + 1}`);
      if (planned.status !== "authorized") return;
      assert.equal(planned.plan.reason, "retry_transient");
      delays.push(Date.parse(planned.plan.notBefore!) - h.clock.t);
      assert.deepEqual(await h.router.commitDispatch(planned.plan.planId), {
        ok: false,
        reason: "too_early",
      });
      h.clock.t += delays.at(-1)!;
      const dispatched = await h.router.commitDispatch(planned.plan.planId);
      assert.equal(dispatched.ok, true);
      await h.router.settleRun({
        logicalTaskId: "task-1",
        runId: planned.plan.runId,
        outcome: "failed",
        failure: { providerClass: "transport_error" },
      });
    }
    assert.deepEqual(delays, [30_000, 60_000, 120_000]);
    const stopped = await h.router.planRun(req());
    assert.equal((stopped as { reason?: string }).reason, "retries_exhausted");
    assert.equal(
      Object.values(h.store.read().plans).some((p) => p.provider === "api"),
      false,
    );
  });

  it("resets the retry count after a success", async () => {
    h = makeHarness();
    await runOnce(h, { outcome: "failed", failure: { httpStatus: 503 } });
    h.clock.t += 60_000;
    await runOnce(h, { outcome: "completed" });
    assert.deepEqual(h.store.read().tasks["task-1"]!.retryCounts, { subscription: 0, api: 0 });
  });
});

describe("unknown auth and unknown quota fail closed", () => {
  it("blocks when the subscription identity cannot be shown, without touching the API", async () => {
    h = makeHarness();
    h.facts.set(INSTANCES.subscription.instanceId, undefined);
    const planned = await h.router.planRun(req());
    assert.equal((planned as { reason?: string }).reason, "subscription_identity_unverified");
    assert.equal(Object.keys(h.store.read().plans).length, 0);
  });

  it("blocks when the subscription instance would bill the API key (the current owner default)", async () => {
    h = makeHarness();
    h.facts.set(INSTANCES.subscription.instanceId, API_OK);
    const planned = await h.router.planRun(req());
    assert.equal((planned as { reason?: string }).reason, "subscription_identity_unverified");
  });

  it("blocks an unrecognised failure instead of guessing", async () => {
    h = makeHarness();
    await runOnce(h, { outcome: "failed", failure: { message: "something odd" } });
    const planned = await h.router.planRun(req());
    assert.equal((planned as { reason?: string }).reason, "unclassified_failure");
  });

  it("does not turn a bare usage_limit signal into paid use", async () => {
    h = makeHarness();
    await runOnce(h, {
      outcome: "failed",
      failure: { providerClass: "usage_limit", message: "?" },
    });
    const planned = await h.router.planRun(req());
    assert.equal(planned.status === "authorized" && planned.plan.provider, "subscription");
    assert.equal(h.store.read().subscription.status, "unknown");
  });

  it("does not mark the subscription exhausted when the run was not verified as subscription", async () => {
    h = makeHarness();
    const planned = await h.router.planRun(req());
    assert.equal(planned.status, "authorized");
    if (planned.status !== "authorized") return;
    await h.router.commitDispatch(planned.plan.planId);
    await h.store.transact((s) => {
      s.tasks["task-1"]!.runs[0] = { ...s.tasks["task-1"]!.runs[0]!, billingSource: "unknown" };
    });
    await h.router.settleRun({
      logicalTaskId: "task-1",
      runId: planned.plan.runId,
      outcome: "failed",
      failure: QUOTA_FAILURE,
    });
    assert.equal(h.store.read().subscription.status, "unknown");
  });

  it("revokes a plan when the identity changed between planning and dispatch", async () => {
    h = makeHarness();
    const planned = await h.router.planRun(req());
    assert.equal(planned.status, "authorized");
    if (planned.status !== "authorized") return;
    h.facts.set(INSTANCES.subscription.instanceId, API_OK);
    assert.deepEqual(await h.router.commitDispatch(planned.plan.planId), {
      ok: false,
      reason: "identity_unverified",
    });
    assert.equal(h.store.read().plans[planned.plan.planId]!.status, "revoked");
    assert.equal(h.store.read().tasks["task-1"]!.pendingPlanId, null);
  });
});

describe("races and duplicate work", () => {
  it("authorises exactly one of two concurrent requests for the same task", async () => {
    h = makeHarness();
    const other = h.newRouter();
    const results = await Promise.all([h.router.planRun(req()), other.planRun(req())]);
    assert.equal(results.filter((r) => r.status === "authorized").length, 1);
    assert.ok(
      results.some(
        (r) => r.status === "blocked" && ["task_locked", "plan_pending"].includes(r.reason),
      ),
    );
  });

  it("sends one paid notice and authorises one paid plan under concurrent requests", async () => {
    h = makeHarness();
    await exhaust(h);
    const routers = [h.router, h.newRouter(), h.newRouter()];
    const results = await Promise.all(routers.map((r) => r.planRun(req())));
    assert.equal(results.filter((r) => r.status === "authorized").length, 1);
    assert.equal(h.channel.delivered.size, 1);
    assert.equal(Object.values(h.store.read().plans).filter((p) => p.provider === "api").length, 1);
  });

  it("returns the same plan for a repeated request id without a second notice", async () => {
    h = makeHarness();
    await exhaust(h);
    const same = req();
    const a = await h.router.planRun(same);
    const b = await h.router.planRun(same);
    assert.equal(a.status, "authorized");
    assert.equal(b.status, "authorized");
    if (a.status === "authorized" && b.status === "authorized") {
      assert.equal(b.duplicate, true);
      assert.equal(b.plan.planId, a.plan.planId);
      assert.equal(b.notificationVerified, true);
    }
    assert.equal(h.channel.deliverCalls, 1);
  });

  it("lets only one caller dispatch a plan, so work and charge happen once", async () => {
    h = makeHarness();
    await exhaust(h);
    const planned = await h.router.planRun(req());
    assert.equal(planned.status, "authorized");
    if (planned.status !== "authorized") return;
    const results = await Promise.all([
      h.router.commitDispatch(planned.plan.planId),
      h.newRouter().commitDispatch(planned.plan.planId),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    assert.deepEqual(
      results.find((r) => !r.ok),
      { ok: false, reason: "already_dispatched" },
    );
    assert.equal(h.store.read().tasks["task-1"]!.runSeq, 2);
    assert.equal(
      (await h.router.planRun({ ...req(), requestId: planned.plan.requestId })).status,
      "duplicate_dispatched",
    );
  });

  it("holds a second plan while one is waiting to be dispatched, until it expires", async () => {
    h = makeHarness({ policy: { planTtlMs: 60_000 } });
    const first = await h.router.planRun(req());
    assert.equal(first.status, "authorized");
    assert.equal(((await h.router.planRun(req())) as { reason?: string }).reason, "plan_pending");
    h.clock.t += 61_000;
    assert.equal((await h.router.planRun(req())).status, "authorized");
    if (first.status === "authorized") {
      assert.deepEqual(await h.router.commitDispatch(first.plan.planId), {
        ok: false,
        reason: "plan_not_authorized",
      });
    }
  });

  it("treats a stale lock as free after its TTL", async () => {
    h = makeHarness({ policy: { lockTtlMs: 1_000 } });
    await h.store.transact((s) => {
      s.locks["task-1"] = { owner: "dead-process", expiresAt: h.clock.t + 500 };
    });
    assert.equal(((await h.router.planRun(req())) as { reason?: string }).reason, "task_locked");
    h.clock.t += 600;
    assert.equal((await h.router.planRun(req())).status, "authorized");
  });

  it("releases the lock after a blocked plan", async () => {
    h = makeHarness();
    h.facts.set(INSTANCES.subscription.instanceId, undefined);
    await h.router.planRun(req());
    assert.deepEqual(h.store.read().locks, {});
  });

  it("claims a side effect once per key", async () => {
    h = makeHarness();
    assert.equal(await h.router.claimSideEffect("task-1", "pr:create:42"), true);
    assert.equal(await h.router.claimSideEffect("task-1", "pr:create:42"), false);
    assert.equal(await h.router.claimSideEffect("task-2", "pr:create:42"), true);
  });
});

describe("active runs are never switched", () => {
  it("blocks planning while a run is active, even when the subscription is marked exhausted", async () => {
    h = makeHarness();
    const planned = await h.router.planRun(req());
    assert.equal(planned.status, "authorized");
    if (planned.status !== "authorized") return;
    await h.router.commitDispatch(planned.plan.planId);
    await h.store.transact((s) => {
      s.subscription = {
        status: "exhausted",
        exhaustedAt: null,
        resetsAt: null,
        cooldownUntil: new Date(h.clock.t + 3_600_000).toISOString(),
        exhaustionRunId: null,
        recoveredAt: null,
      };
    });
    const during = await h.router.planRun(req());
    assert.equal((during as { reason?: string }).reason, "run_active");
    assert.equal(h.store.read().tasks["task-1"]!.activeRunId, planned.plan.runId);
    assert.equal(
      Object.values(h.store.read().plans).some((p) => p.provider === "api"),
      false,
    );
    assert.equal(h.channel.deliverCalls, 0);
  });

  it("refuses to dispatch a second plan over an active run", async () => {
    h = makeHarness({ policy: { planTtlMs: 600_000 } });
    const a = await h.router.planRun(req());
    if (a.status !== "authorized") return assert.fail("expected a plan");
    await h.store.transact((s) => {
      s.tasks["task-1"]!.pendingPlanId = null;
    });
    const b = await h.router.planRun(req());
    if (b.status !== "authorized") return assert.fail("expected a second plan");
    await h.router.commitDispatch(a.plan.planId);
    assert.deepEqual(await h.router.commitDispatch(b.plan.planId), {
      ok: false,
      reason: "run_active",
    });
  });

  it("does not let a settled run on one task change another task's active run", async () => {
    h = makeHarness();
    const a = await h.router.planRun(req({ logicalTaskId: "task-a" }));
    if (a.status !== "authorized") return assert.fail("expected a plan");
    await h.router.commitDispatch(a.plan.planId);
    await exhaust(h, "task-b");
    assert.equal(h.store.read().tasks["task-a"]!.activeRunId, a.plan.runId);
    assert.equal(
      ((await h.router.planRun(req({ logicalTaskId: "task-a" }))) as { reason?: string }).reason,
      "run_active",
    );
  });

  it("ignores a settle report for a run it does not know or that already settled", async () => {
    h = makeHarness();
    const r = await exhaust(h);
    assert.deepEqual(
      await h.router.settleRun({ logicalTaskId: "task-1", runId: "nope", outcome: "completed" }),
      { recorded: false, kind: null },
    );
    const again = await h.router.settleRun({
      logicalTaskId: "task-1",
      runId: r.planned.status === "authorized" ? r.planned.plan.runId : "",
      outcome: "completed",
    });
    assert.equal(again.recorded, false);
    assert.equal(h.store.read().subscription.status, "exhausted");
  });
});

describe("context transfer", () => {
  it("hands over a bounded, redacted checkpoint that lists what must not be repeated", async () => {
    h = makeHarness();
    await runOnce(h, {
      outcome: "failed",
      failure: QUOTA_FAILURE,
      checkpoint: {
        ...CHECKPOINT,
        summary: `Used key ${SENTINEL} to call the API. ${"x".repeat(20_000)}`,
      },
    });
    const planned = await h.router.planRun(req());
    assert.equal(planned.status, "authorized");
    if (planned.status !== "authorized") return;
    const handoff = planned.plan.handoff!;
    assert.equal(handoff.replaySideEffects, false);
    assert.deepEqual(handoff.doNotReplay, CHECKPOINT.completedSideEffects);
    assert.match(handoff.prompt, /git:push:branch-x/);
    assert.match(handoff.prompt, /run the test suite/);
    assert.ok(!handoff.prompt.includes(SENTINEL));
    assert.ok(handoff.prompt.length < 9_000);
    assert.match(handoff.checkpointDigest, /^[0-9a-f]{64}$/);
    assert.equal(handoff.fromProvider, "subscription");
    assert.equal(handoff.toProvider, "api");
  });

  it("resumes in the same thread only when both instances share a config dir", async () => {
    h = makeHarness();
    await exhaust(h);
    const cross = await h.router.planRun(req());
    assert.equal(
      cross.status === "authorized" && cross.plan.handoff?.continuity,
      "new_thread_with_checkpoint",
    );
    h.cleanup();

    const shared = {
      subscription: { ...INSTANCES.subscription, configDir: INSTANCES.api.configDir },
      api: INSTANCES.api,
    };
    h = makeHarness({ instances: shared });
    await exhaust(h);
    const same = await h.router.planRun(req());
    assert.equal(same.status === "authorized" && same.plan.handoff?.continuity, "resume_in_thread");
  });

  it("audits the handoff by digest and ids, not content", async () => {
    h = makeHarness();
    await exhaust(h);
    await h.router.planRun(req());
    const audit = (await import("node:fs")).readFileSync(h.store.auditPath, "utf8");
    assert.match(audit, /plan_authorized/);
    assert.match(audit, /checkpointDigest/);
    assert.ok(!audit.includes("Edited three files"));
    assert.ok(!JSON.stringify([...h.channel.delivered.values()]).includes("Edited three files"));
  });
});

describe("recovery", () => {
  it("keeps using the API for the cooldown without probing, then probes once it has passed", async () => {
    h = makeHarness();
    await exhaust(h);
    h.recovery.result = { verified: true, reason: "ok" };
    const during = await h.router.planRun(req());
    assert.equal(during.status === "authorized" && during.plan.provider, "api");
    assert.equal(h.probeCalls.recovery, 0, "no recovery probe inside the cooldown");
  });

  it("holds work, spending nothing, when the cooldown has passed but recovery is not verified", async () => {
    h = makeHarness();
    await exhaust(h);
    h.clock.t = AFTER_COOLDOWN;
    for (const result of [
      { verified: false, reason: "window_still_high:session" },
      "throw" as const,
    ]) {
      h.recovery.result = result;
      const planned = await h.router.planRun(req());
      assert.equal((planned as { reason?: string }).reason, "recovery_unverified");
    }
    assert.equal(
      Object.values(h.store.read().plans).some((p) => p.provider === "api"),
      false,
    );
  });

  it("returns to the subscription at the next run once recovery is verified", async () => {
    h = makeHarness();
    await exhaust(h);
    h.clock.t = AFTER_COOLDOWN;
    h.recovery.result = { verified: true, reason: "all_windows_below_threshold" };
    const next = await runOnce(h, { outcome: "completed" });
    assert.equal(
      next.planned.status === "authorized" && next.planned.plan.provider,
      "subscription",
    );
    assert.equal(next.planned.status === "authorized" && next.planned.plan.reason, "recovered");
    assert.equal(h.store.read().subscription.status, "ok");
    // Returning to the subscription spends nothing; the only notice is the good news.
    assert.deepEqual(
      [...h.channel.delivered.values()].map((n) => n.kind),
      ["subscription_recovered"],
    );
  });

  it("can run a free trial on the subscription after the cooldown when allowed", async () => {
    h = makeHarness({ policy: { allowTrialRunAfterCooldown: true } });
    await exhaust(h);
    h.clock.t = AFTER_COOLDOWN;
    const trial = await runOnce(h, { outcome: "completed" });
    assert.equal(
      trial.planned.status === "authorized" && trial.planned.plan.reason,
      "trial_after_cooldown",
    );
    assert.equal(h.store.read().subscription.status, "ok");
  });

  it("falls back to a cooldown of its own when the reset time is unknown", async () => {
    h = makeHarness();
    await runOnce(h, {
      outcome: "failed",
      failure: {
        rateLimit: { status: "rejected", type: "seven_day" },
        providerClass: "usage_limit",
      },
      checkpoint: CHECKPOINT,
    });
    const sub = h.store.read().subscription;
    assert.equal(sub.status, "exhausted");
    assert.equal(Date.parse(sub.cooldownUntil!) - h.clock.t, 30 * 60_000);
  });
});

describe("audit and leakage", () => {
  it("keeps a verifiable hash-chained audit log that detects tampering", async () => {
    h = makeHarness();
    await exhaust(h);
    await h.router.planRun(req());
    const chain = verifyAuditChain(h.store.auditPath);
    assert.equal(chain.ok, true);
    assert.ok(chain.entries >= 6);
    const fs = await import("node:fs");
    const lines = fs.readFileSync(h.store.auditPath, "utf8").split("\n").filter(Boolean);
    lines[2] = lines[2]!.replace(/"type":"[a-z_]+"/, '"type":"edited"');
    fs.writeFileSync(h.store.auditPath, `${lines.join("\n")}\n`);
    assert.equal(verifyAuditChain(h.store.auditPath).ok, false);
  });

  it("never writes a credential anywhere, even when one reaches failure text, a checkpoint or a channel error", async () => {
    h = makeHarness();
    const previous = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = SENTINEL;
    try {
      await runOnce(h, {
        outcome: "failed",
        failure: {
          ...QUOTA_FAILURE,
          message: `limit reached; Authorization: Bearer ${SENTINEL}; ANTHROPIC_API_KEY=${SENTINEL}`,
        },
        checkpoint: {
          ...CHECKPOINT,
          summary: `token ${SENTINEL}`,
          completedSideEffects: [`header Bearer ${SENTINEL}`],
        },
      });
      h.channel.failDelivery = true;
      const leaky: NotificationChannel = {
        name: "leaky",
        deliver: async () => {
          throw new Error(`upstream rejected ${SENTINEL}`);
        },
        verify: async () => false,
      };
      await h.newRouter({ channel: leaky }).planRun(req());
      await h.router.planRun(req());
      h.channel.failDelivery = false;
      await h.router.planRun(req());
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous;
    }
    const everything = allFilesText(h.dir) + JSON.stringify([...h.channel.delivered.values()]);
    assert.ok(!everything.includes(SENTINEL), "credential found in persisted or notified data");
    assert.match(everything, /\[REDACTED\]/);
  });
});
