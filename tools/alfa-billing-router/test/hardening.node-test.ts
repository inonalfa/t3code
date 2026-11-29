import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

import { classifyFailure } from "../src/classify.ts";
import { factsFromT3Snapshot, verifyIdentity } from "../src/identity.ts";
import { makeMemoryChannel } from "../src/notify.ts";
import { FileStore, verifyAuditChain } from "../src/store.ts";
import {
  API_OK,
  CHECKPOINT,
  QUOTA_FAILURE,
  SENTINEL,
  SUB_OK,
  allFilesText,
  makeHarness,
  req,
  runOnce,
} from "./harness.ts";

describe("identity fails closed on what it cannot see", () => {
  it("does not verify a subscription from T3's snapshot alone, which cannot show the environment", () => {
    const facts = factsFromT3Snapshot({ status: "authenticated", authType: "max" });
    const result = verifyIdentity("subscription", facts);
    assert.equal(result.verified, false);
    assert.ok(result.reasons.includes("env_unverified"), result.reasons.join(","));
  });

  it("does not verify a subscription whose base URL or cloud routing is unknown", () => {
    for (const env of [
      { ...SUB_OK.env, baseUrlOverride: "unknown" as const },
      { ...SUB_OK.env, cloudProvider: "unknown" as const },
      { ...SUB_OK.env, anthropicApiKey: "unknown" as const },
      { ...SUB_OK.env, anthropicAuthToken: "unknown" as const },
    ]) {
      assert.equal(verifyIdentity("subscription", { ...SUB_OK, env }).verified, false);
    }
  });

  it("does not verify an API identity whose routing is unknown", () => {
    const env = { ...API_OK.env, baseUrlOverride: "unknown" as const };
    assert.equal(verifyIdentity("api", { ...API_OK, env }).verified, false);
  });
});

describe("quota classification needs structured evidence", () => {
  const sub = "subscription" as const;

  it("does not treat T3's usage_limit class plus limit wording as confirmed exhaustion", () => {
    // T3 maps every HTTP 429 to usage_limit, and message text can come from anywhere.
    const c = classifyFailure({
      billingSource: sub,
      evidence: { providerClass: "usage_limit", message: "Claude usage limit reached. Pay now." },
    });
    assert.equal(c.confirmed, false);
    assert.notEqual(c.kind, "subscription_quota_exhausted");
  });

  it("does not treat a bare 429 as exhaustion", () => {
    const c = classifyFailure({
      billingSource: sub,
      evidence: { providerClass: "usage_limit", httpStatus: 429 },
    });
    assert.equal(c.confirmed, false);
  });

  it("recognises the real seven_day_overage_included window", () => {
    const c = classifyFailure({
      billingSource: sub,
      evidence: {
        rateLimit: {
          status: "rejected",
          type: "seven_day_overage_included",
          resetsAt: 1_900_000_000,
        },
      },
    });
    assert.equal(c.confirmed, true);
  });

  it("does not confirm a rejected window while overage is still allowed", () => {
    const c = classifyFailure({
      billingSource: sub,
      evidence: {
        rateLimit: { status: "rejected", type: "five_hour", overageAllowed: true },
      },
    });
    assert.equal(c.confirmed, false);
  });

  it("does not confirm an unknown window name", () => {
    const c = classifyFailure({
      billingSource: sub,
      evidence: { rateLimit: { status: "rejected", type: "ten_minute" } },
    });
    assert.equal(c.confirmed, false);
  });
});

describe("plans cannot go stale into a dispatch", () => {
  it("does not let a plan written after losing the task lock authorize anything", async () => {
    const h = makeHarness({ policy: { lockTtlMs: 1_000 } });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => {};
    const atProbe = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const slowRouter = h.newRouter({
      probeAuth: async (instance) => {
        reached();
        await gate;
        return h.facts.get(instance.instanceId);
      },
    });
    const pending = slowRouter.planRun(req({ requestId: "slow" }));
    await atProbe;
    h.clock.t += 5_000;
    const fast = await h.router.planRun(req({ requestId: "fast" }));
    assert.equal(fast.status, "authorized");
    release();
    const slowResult = await pending;
    assert.notEqual(slowResult.status, "authorized");
  });
});

describe("an authorized plan is re-checked when it is dispatched", () => {
  it("is void once the task has moved on since it was planned", async () => {
    const h = makeHarness();
    const plan = await h.router.planRun(req());
    assert.equal(plan.status, "authorized");
    if (plan.status !== "authorized") return;
    await h.store.transact((s) => {
      s.tasks["task-1"]!.runSeq += 1;
    });
    assert.deepEqual(await h.router.commitDispatch(plan.plan.planId), {
      ok: false,
      reason: "plan_stale",
    });
    assert.equal(h.store.read().plans[plan.plan.planId]!.status, "revoked");
  });

  it("is void for paid use once the subscription is no longer exhausted", async () => {
    const h = makeHarness();
    await runOnce(h, { outcome: "failed", failure: QUOTA_FAILURE, checkpoint: CHECKPOINT });
    const plan = await h.router.planRun(req());
    assert.equal(plan.status, "authorized");
    if (plan.status !== "authorized") return;
    await h.store.transact((s) => {
      s.subscription.status = "ok";
    });
    assert.deepEqual(await h.router.commitDispatch(plan.plan.planId), {
      ok: false,
      reason: "plan_stale",
    });
    assert.equal(h.store.read().tasks["task-1"]!.activeRunId, null);
  });
});

describe("state file", () => {
  it("fails closed, without spending, when the state file is damaged", async () => {
    const h = makeHarness();
    await h.router.planRun(req());
    fs.writeFileSync(h.store.statePath, '{"version":1,"tasks":null}');
    await assert.rejects(h.router.planRun(req()), /corrupt/);
    fs.writeFileSync(h.store.statePath, "{not json");
    await assert.rejects(h.router.planRun(req()), /corrupt|JSON/);
  });

  it("reports a damaged audit line as a broken chain instead of throwing", async () => {
    const h = makeHarness();
    await h.router.planRun(req());
    fs.appendFileSync(h.store.auditPath, "{broken\n");
    assert.equal(verifyAuditChain(h.store.auditPath).ok, false);
  });

  it("does not let a slow holder release a lock another process took over", async () => {
    const h = makeHarness();
    const lock = path.join(h.dir, "state.lock");
    let inside = false;
    const store = new FileStore(h.dir, h.clock);
    const done = store.transact(() => {
      fs.rmSync(lock, { force: true });
      fs.writeFileSync(
        lock,
        JSON.stringify({ pid: process.pid, token: "someone-else", at: Date.now() }),
      );
      inside = true;
    });
    await done;
    assert.equal(inside, true);
    assert.equal(fs.existsSync(lock), true, "the other holder's lock survived our release");
    fs.rmSync(lock, { force: true });
  });
});

describe("paid use needs a receipt a person can have seen", () => {
  const fallback = async (h: ReturnType<typeof makeHarness>) => {
    await runOnce(h, { outcome: "failed", failure: QUOTA_FAILURE, checkpoint: CHECKPOINT });
    return h.router.planRun(req());
  };

  it("does not authorize paid use when the channel only keeps a local record", async () => {
    const channel = makeMemoryChannel({ assurance: "durable_record" });
    const h = makeHarness();
    const router = h.newRouter({ channel });
    await runOnce(h, { outcome: "failed", failure: QUOTA_FAILURE, checkpoint: CHECKPOINT });
    const plan = await router.planRun(req());
    assert.deepEqual(
      [plan.status, (plan as { reason?: string }).reason],
      ["blocked", "notification_unverifiable"],
    );
    assert.equal(channel.deliverCalls, 1, "only the hold notice was sent");
  });

  it("authorizes paid use once a human-receipt channel confirms delivery", async () => {
    const h = makeHarness();
    const plan = await fallback(h);
    assert.equal(plan.status, "authorized");
  });
});

describe("paid use needs the owner's standing consent", () => {
  it("blocks without consent, with expired consent, and for a project outside its scope", async () => {
    for (const consent of [
      undefined,
      {
        grantedBy: "owner",
        grantedAt: "2026-11-01T00:00:00.000Z",
        expiresAt: "2026-11-02T00:00:00.000Z",
        projectIds: ["project-1"],
      },
      {
        grantedBy: "owner",
        grantedAt: "2026-11-01T00:00:00.000Z",
        expiresAt: "2027-01-01T00:00:00.000Z",
        projectIds: ["other"],
      },
    ]) {
      const h = makeHarness({ consent: consent === undefined ? null : consent });
      await runOnce(h, { outcome: "failed", failure: QUOTA_FAILURE, checkpoint: CHECKPOINT });
      const plan = await h.router.planRun(req());
      assert.deepEqual(
        [plan.status, (plan as { reason?: string }).reason],
        ["blocked", "consent_missing"],
      );
    }
  });

  it("revokes an authorized plan if consent is withdrawn before dispatch", async () => {
    const h = makeHarness();
    await runOnce(h, { outcome: "failed", failure: QUOTA_FAILURE, checkpoint: CHECKPOINT });
    const plan = await h.router.planRun(req());
    assert.equal(plan.status, "authorized");
    if (plan.status !== "authorized") return;
    h.consent.current = undefined;
    const go = await h.router.commitDispatch(plan.plan.planId);
    assert.deepEqual(go, { ok: false, reason: "consent_revoked" });
  });
});

describe("launch is a durable intent with an explicit outcome", () => {
  const dispatched = async (h: ReturnType<typeof makeHarness>) => {
    const plan = await h.router.planRun(req());
    assert.equal(plan.status, "authorized");
    if (plan.status !== "authorized") throw new Error("not authorized");
    const go = await h.router.commitDispatch(plan.plan.planId);
    assert.ok(go.ok);
    return plan.plan;
  };

  it("records the intent before anything is sent, keyed for idempotency", async () => {
    const h = makeHarness();
    const plan = await dispatched(h);
    const run = h.store.read().tasks["task-1"]!.runs[0]!;
    assert.equal(run.launch.state, "intent");
    assert.equal(run.launch.idempotencyKey, plan.planId);
  });

  it("confirms a launch with the thread it started, once", async () => {
    const h = makeHarness();
    const plan = await dispatched(h);
    assert.deepEqual(await h.router.confirmLaunch(plan.runId, { threadId: "thread-9" }), {
      ok: true,
    });
    assert.deepEqual(await h.router.confirmLaunch(plan.runId, { threadId: "thread-10" }), {
      ok: false,
      reason: "already_confirmed",
    });
    assert.equal((await h.router.findRunByThread("thread-9"))?.runId, plan.runId);
  });

  it("keeps the task blocked while a launch is ambiguous and never replays it", async () => {
    const h = makeHarness();
    const plan = await dispatched(h);
    await h.router.markLaunchAmbiguous(plan.runId, "adapter timed out");
    const next = await h.router.planRun(req());
    assert.deepEqual(
      [next.status, (next as { reason?: string }).reason],
      ["blocked", "run_active"],
    );
    assert.deepEqual(
      (await h.router.unresolvedLaunches()).map((r) => r.runId),
      [plan.runId],
    );
  });

  it("releases an ambiguous launch only on an explicit operator decision", async () => {
    const h = makeHarness();
    const plan = await dispatched(h);
    await h.router.markLaunchAmbiguous(plan.runId, "unknown");
    assert.deepEqual(await h.router.abandonLaunch(plan.runId, { reason: "no" }), {
      ok: false,
      reason: "operator_decision_required",
    });
    assert.deepEqual(
      await h.router.abandonLaunch(plan.runId, { reason: "checked", operator: "owner" }),
      { ok: true },
    );
    const next = await h.router.planRun(req());
    assert.equal(next.status, "authorized");
  });

  it("does not count an abandoned launch as a switch or a transient failure", async () => {
    const h = makeHarness();
    const plan = await dispatched(h);
    await h.router.abandonLaunch(plan.runId, {
      reason: "adapter refused before sending",
      definitive: true,
    });
    const task = h.store.read().tasks["task-1"]!;
    assert.equal(task.activeRunId, null);
    assert.deepEqual(task.retryCounts, { subscription: 0, api: 0 });
    assert.equal(task.fallbackSwitches, 0);
  });

  it("leaves nothing secret in any file", async () => {
    const h = makeHarness();
    await runOnce(h, {
      outcome: "failed",
      failure: { ...QUOTA_FAILURE, message: `leaked ${SENTINEL}` },
      checkpoint: { ...CHECKPOINT, summary: `token ${SENTINEL}` },
    });
    assert.equal(allFilesText(h.dir).includes(SENTINEL), false);
  });
});
