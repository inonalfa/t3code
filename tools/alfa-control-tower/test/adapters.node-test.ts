import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BillingNotification } from "../../alfa-billing-router/src/types.ts";
import { makeT3ExecutionAdapter, type T3ExecutionClient } from "../src/execution-real.ts";
import type { LaunchIntent } from "../src/execution.ts";
import {
  ackContentDigest,
  ackSigningPayload,
  makeSignedWebhookChannel,
  type WebhookAck,
} from "../src/transport.ts";
import * as crypto from "node:crypto";

const SECRET = "synthetic-secret-0123456789";
const ENDPOINT = "https://example.invalid/hook";
const T0 = new Date("2026-01-01T00:00:00.000Z");

const notification = (id: string, summary = "s"): BillingNotification => ({
  id,
  kind: "paid_fallback_started",
  severity: "attention",
  environmentId: "e",
  threadId: "t",
  projectId: "p",
  runId: "r",
  title: null,
  summary,
  occurredAt: T0.toISOString(),
  source: "router",
  taskSuccessVerified: false,
  detail: {},
});

const signedAck = (
  target: BillingNotification,
  overrides: Partial<Omit<WebhookAck, "signature">> = {},
  secret = SECRET,
): WebhookAck => {
  const body: Omit<WebhookAck, "signature"> = {
    notificationId: target.id,
    contentDigest: ackContentDigest(target),
    accepted: true,
    delivered: true,
    humanAcknowledged: true,
    ackedAt: T0.toISOString(),
    ...overrides,
  };
  return {
    ...body,
    signature: crypto.createHmac("sha256", secret).update(ackSigningPayload(body)).digest("hex"),
  };
};

const makeChannel = (enabled = true) =>
  makeSignedWebhookChannel({ secret: SECRET, endpoint: ENDPOINT, enabled, now: () => T0 });

describe("signed transport", () => {
  it("is disabled unless constructed enabled, and cannot be switched on later", async () => {
    const channel = makeChannel(false);
    await assert.rejects(() => channel.deliver(notification("n1")), /transport_disabled/);
    assert.equal("setEnabled" in channel, false);
  });

  it("refuses a weak secret and a non-https or credentialed endpoint", () => {
    assert.throws(() => makeSignedWebhookChannel({ secret: "k", endpoint: ENDPOINT }), /secret/);
    for (const endpoint of ["http://example.invalid", "https://u:p@example.invalid", "nope"]) {
      assert.throws(() => makeSignedWebhookChannel({ secret: SECRET, endpoint }));
    }
  });

  it("treats acceptance as not delivered until a signed human ack arrives", async () => {
    const channel = makeChannel();
    const n = notification("n2");
    const receipt = await channel.deliver(n);
    assert.equal(await channel.verify(n, receipt), false, "accepted is not delivered");
    assert.deepEqual(channel.verifyAck(signedAck(n)), { ok: true });
    assert.equal(await channel.verify(n, receipt), true);
  });

  it("does not downgrade an acknowledged delivery when the router redelivers", async () => {
    const channel = makeChannel();
    const n = notification("n3");
    const first = await channel.deliver(n);
    channel.verifyAck(signedAck(n));
    const again = await channel.deliver(n);
    assert.deepEqual(again, first);
    assert.equal(await channel.verify(n, again), true);
  });

  it("verifies only the issued receipt for the same text", async () => {
    const channel = makeChannel();
    const n = notification("n4");
    const receipt = await channel.deliver(n);
    channel.verifyAck(signedAck(n));
    assert.equal(await channel.verify(n, { ...receipt, receiptId: "FORGED" }), false);
    assert.equal(await channel.verify(n, { ...receipt, channel: "other" }), false);
    assert.equal(await channel.verify(notification("n4", "different text"), receipt), false);
    await assert.rejects(
      () => channel.deliver(notification("n4", "different text")),
      /reused_with_different_content/,
    );
  });

  it("binds an ack to the whole notification, not just its id and summary", async () => {
    const channel = makeChannel();
    const n = notification("n6");
    const cheaper: BillingNotification = { ...n, detail: { estimatedCostUsd: 1 } };
    const dearer: BillingNotification = { ...n, detail: { estimatedCostUsd: 500 } };
    await channel.deliver(cheaper);
    await assert.rejects(() => channel.deliver(dearer), /reused_with_different_content/);
    assert.notEqual(ackContentDigest(cheaper), ackContentDigest(dearer));
    assert.notEqual(ackContentDigest(n), ackContentDigest({ ...n, severity: "alert" }));
    const reordered: BillingNotification = { ...cheaper, detail: { estimatedCostUsd: 1 } };
    assert.equal(ackContentDigest(cheaper), ackContentDigest(reordered));
    assert.equal(channel.verifyAck(signedAck(dearer)).ok, false);
    assert.deepEqual(channel.verifyAck(signedAck(cheaper)), { ok: true });
    assert.equal(await channel.verify(dearer, await channel.deliver(cheaper)), false);
  });

  it("rejects forged, mismatched, stale, partial and wrongly typed acks", async () => {
    const channel = makeChannel();
    const n = notification("n5");
    await channel.deliver(n);
    const reason = (ack: WebhookAck) => {
      const result = channel.verifyAck(ack);
      return result.ok ? "ok" : result.reason;
    };
    assert.equal(reason(signedAck(n, {}, "another-secret-0123456789")), "bad_signature");
    assert.equal(reason({ ...signedAck(n), signature: "" }), "bad_signature");
    assert.equal(reason({ ...signedAck(n), humanAcknowledged: false }), "bad_signature");
    assert.equal(
      reason(signedAck(n, { contentDigest: ackContentDigest(notification("n5", "x")) })),
      "content_mismatch",
    );
    assert.equal(reason(signedAck(n, { ackedAt: "2025-01-01T00:00:00.000Z" })), "ack_not_fresh");
    assert.equal(reason(signedAck(n, { ackedAt: "not a time" })), "ack_not_fresh");
    // fresh against the clock but an hour before the notice was accepted
    const late = makeSignedWebhookChannel({
      secret: SECRET,
      endpoint: ENDPOINT,
      enabled: true,
      now: () => new Date(T0.getTime() + 60 * 60 * 1000),
    });
    await late.deliver(n);
    assert.deepEqual(late.verifyAck(signedAck(n, { ackedAt: T0.toISOString() })), {
      ok: false,
      reason: "ack_before_delivery",
    });
    assert.equal(reason(signedAck(n, { accepted: false })), "transport_rejected");
    assert.equal(reason(signedAck(n, { delivered: false })), "not_delivered");
    assert.equal(reason(signedAck(n, { humanAcknowledged: false })), "not_human_acknowledged");
    assert.equal(
      reason(signedAck(n, { humanAcknowledged: "yes" as unknown as boolean })),
      "not_human_acknowledged",
    );
    assert.equal(reason(signedAck(notification("unknown"))), "unknown_notification");
    assert.equal(await channel.verify(n, await channel.deliver(n)), false, "no failed ack counts");
  });
});

const intent: LaunchIntent = {
  idempotencyKey: "plan-1",
  runId: "run-1",
  logicalTaskId: "task-1",
  projectId: "project-1",
  instanceId: "inst-1",
  provider: "subscription",
  model: "claude-sonnet-5-5",
  runtimeMode: "auto",
  prompt: "hello",
};

describe("execution adapter", () => {
  it("forwards the instance and provider the router chose, with the key as clientRequestId", async () => {
    const seen: Array<Parameters<T3ExecutionClient["launch"]>[0]> = [];
    const adapter = makeT3ExecutionAdapter({
      launch: async (input) => {
        seen.push(input);
        return { status: "launched", threadId: "child-1" };
      },
    });
    assert.deepEqual(await adapter.launch(intent), { status: "launched", threadId: "child-1" });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.clientRequestId, "plan-1");
    assert.equal(seen[0]?.instanceId, "inst-1");
    assert.equal(seen[0]?.provider, "subscription");
    assert.equal(seen[0]?.runtimeMode, "auto");
  });

  it("answers a definite rejection, without calling the client, for an unusable intent", async () => {
    let calls = 0;
    const adapter = makeT3ExecutionAdapter({
      launch: async () => {
        calls += 1;
        return { status: "launched", threadId: "x" };
      },
    });
    const bad: Array<Partial<LaunchIntent>> = [
      { runtimeMode: "full-access" as unknown as "auto" },
      { idempotencyKey: " " },
      { idempotencyKey: "has space" },
      { projectId: "" },
      { instanceId: "" },
      { provider: "other" as unknown as "api" },
      { model: " " },
      { prompt: "" },
      { prompt: "x".repeat(120_001) },
    ];
    for (const override of bad) {
      const outcome = await adapter.launch({ ...intent, ...override });
      assert.equal(outcome.status, "rejected", JSON.stringify(override).slice(0, 60));
    }
    assert.equal(calls, 0);
  });

  it("never reports a launch from a reply that is not exactly a known shape", async () => {
    for (const reply of [
      null,
      {},
      { status: "launched", threadId: "" },
      { status: "launched" },
      { status: "rejected", reason: "" },
      "launched",
    ]) {
      const adapter = makeT3ExecutionAdapter({ launch: async () => reply });
      await assert.rejects(() => adapter.launch(intent), /malformed_launch_reply/);
    }
  });

  it("reports lookup as unknown unless a real lookup exists and answers a known shape", async () => {
    assert.deepEqual(await makeT3ExecutionAdapter({ launch: async () => null }).lookup("plan-1"), {
      found: "unknown",
    });
    const answer = (value: unknown) =>
      makeT3ExecutionAdapter({
        launch: async () => null,
        lookupByClientRequestId: async () => value,
      }).lookup("plan-1");
    assert.deepEqual(await answer({ found: true, threadId: "t-1" }), {
      found: true,
      threadId: "t-1",
    });
    assert.deepEqual(await answer({ found: false }), { found: false });
    assert.deepEqual(await answer({ found: true, threadId: "" }), { found: "unknown" });
    assert.deepEqual(await answer({ found: "yes" }), { found: "unknown" });
    assert.deepEqual(await answer(undefined), { found: "unknown" });
  });
});
