import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { describe, it } from "node:test";

import { makeT3ExecutionAdapter } from "../src/execution-real.ts";
import type { LaunchIntent } from "../src/execution.ts";
import { computeShadowProjectSync } from "../src/github-project-sync.ts";
import { makeSignedWebhookChannel } from "../src/transport.ts";

const signAck = (secret: string, body: Record<string, unknown>) =>
  crypto.createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex");

describe("signed transport", () => {
  it("stays disabled by default and requires signed human ack", async () => {
    const channel = makeSignedWebhookChannel({ secret: "k", endpoint: "https://example.invalid" });
    await assert.rejects(() =>
      channel.deliver({
        id: "n1",
        kind: "paid_fallback_blocked",
        severity: "attention",
        environmentId: "e",
        threadId: "t",
        projectId: "p",
        runId: "r",
        title: null,
        summary: "s",
        occurredAt: new Date(0).toISOString(),
        source: "router",
        taskSuccessVerified: false,
        detail: {},
      }),
    );
    channel.setEnabled(true);
    const notification = {
      id: "n2",
      kind: "paid_fallback_started",
      severity: "attention",
      environmentId: "e",
      threadId: "t",
      projectId: "p",
      runId: "r",
      title: null,
      summary: "s",
      occurredAt: new Date(0).toISOString(),
      source: "router" as const,
      taskSuccessVerified: false as const,
      detail: {},
    };
    const receipt = await channel.deliver(notification);
    assert.equal(await channel.verify(notification, receipt), false, "accepted is not delivered");
    const ackBody = {
      notificationId: "n2",
      accepted: true,
      delivered: true,
      humanAcknowledged: true,
      ackedAt: new Date(0).toISOString(),
    };
    const ack = { ...ackBody, signature: signAck("k", ackBody) };
    assert.equal(channel.verifyAck(ack).ok, true);
    assert.equal(await channel.verify(notification, receipt), true);
  });
});

describe("execution adapter", () => {
  it("uses idempotencyKey as durable clientRequestId and enforces runtime auto", async () => {
    const calls: Array<string> = [];
    const adapter = makeT3ExecutionAdapter({
      launch: async (input) => {
        calls.push(input.clientRequestId);
        return { status: "launched", threadId: "child-1" };
      },
      lookupByClientRequestId: async (clientRequestId) => ({ found: true, threadId: clientRequestId }),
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
    const launched = await adapter.launch(intent);
    assert.equal(launched.status, "launched");
    assert.deepEqual(calls, ["plan-1"]);
    const lookup = await adapter.lookup("plan-1");
    assert.equal(lookup.found, true);
  });
});

describe("github project shadow sync", () => {
  it("computes proposals without writes and blocks on unknown mapping", () => {
    const result = computeShadowProjectSync({
      allowedIssueNodeIds: new Set(["I_1"]),
      knownStatuses: new Set(["Todo", "In Progress"]),
      boardItems: [{ itemNodeId: "PVTI_1", issueNodeId: "I_1", issueNumber: 27, status: "Todo" }],
      runs: [
        { issueNodeId: "I_1", expectedHeadSha: "1".repeat(40), runState: "pending", proposalStatus: "In Progress" },
      ],
    });
    assert.equal(result.blocked, false);
    assert.equal(result.changes.length, 1);
    const blocked = computeShadowProjectSync({
      allowedIssueNodeIds: new Set(["I_1"]),
      knownStatuses: new Set(["Todo"]),
      boardItems: [{ itemNodeId: "PVTI_1", issueNodeId: "I_1", issueNumber: 27, status: "Todo" }],
      runs: [{ issueNodeId: "I_1", expectedHeadSha: "1".repeat(40), runState: "pending", proposalStatus: "Done" }],
    });
    assert.equal(blocked.blocked, true);
  });
});
