import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { makeMemoryStore } from "../src/store.ts";
import { PERSONAL, PROJECT, at, baseConfig, setup } from "./harness.ts";

const withThreads = (...ids: Array<string>) => {
  const env = setup();
  for (const id of ids) env.fake.addThread({ threadId: id, projectId: PROJECT });
  return env;
};

describe("baseline and scope", () => {
  it("baselines silently, announces a thread already waiting, and never touches other projects", async () => {
    const env = setup();
    env.fake.addThread({
      threadId: "t-done",
      projectId: PROJECT,
      status: "completed",
      latestRunId: "run-old",
    });
    env.fake.addThread({
      threadId: "t-wait",
      projectId: PROJECT,
      status: "waiting",
      pendingRequests: 1,
      latestRunId: "run-w",
    });
    env.fake.addThread({
      threadId: "t-personal",
      projectId: PERSONAL,
      status: "failed",
      latestRunId: "run-p",
    });

    await env.monitor.cycle();

    assert.deepEqual(env.kinds(), ["waiting_for_input"]);
    assert.equal(env.adapter.delivered[0]!.threadId, "t-wait");
    for (const call of env.fake.calls) {
      const args = (call.params.arguments ?? {}) as {
        projectIds?: Array<string>;
        projectId?: string;
        threadId?: string;
      };
      if (call.method === "events/poll") assert.deepEqual(args.projectIds, [PROJECT]);
      // A read to classify a waiting thread names a thread; only the in-scope one is ever read.
      else if (call.name === "t3_thread_read") assert.equal(args.threadId, "t-wait");
      else assert.equal(args.projectId, PROJECT);
    }
    env.fake.assertReadOnly();
  });

  it("ignores events outside scope even if the server hands them over", async () => {
    const env = setup({ excludeThreadIds: ["t-excluded"] });
    env.fake.ignoreProjectFilter = true;
    env.fake.addThread({ threadId: "t-personal", projectId: PERSONAL });
    env.fake.addThread({ threadId: "t-excluded", projectId: PROJECT });
    await env.monitor.cycle();
    env.fake.settled("t-personal", "run-1", "failed", at("10:01:00"));
    env.fake.settled("t-excluded", "run-2", "failed", at("10:01:00"));
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), []);
    const read = env.fake.calls.filter((call) => call.name === "t3_thread_read");
    assert.equal(read.length, 0);
  });

  it("stays quiet about a snoozed (paused) thread", async () => {
    const env = withThreads("t-paused");
    await env.monitor.cycle();
    env.fake.thread("t-paused").snoozed = true;
    env.fake.settled("t-paused", "run-1", "failed", at("10:01:00"));
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), []);
  });

  it("refuses to start without an explicit project list", () => {
    assert.throws(() => setup({ projectIds: [] }), /no default scope/);
  });
});

describe("what a milestone means", () => {
  it("reports a completed turn without claiming the task succeeded", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.fake.settled("t1", "run-1", "completed", at("10:01:00"));
    await env.monitor.cycle();
    const [note] = env.adapter.delivered;
    assert.equal(note!.kind, "turn_completed");
    assert.equal(note!.severity, "info");
    assert.equal(note!.taskSuccessVerified, false);
    assert.match(note!.summary, /not verified/);
    assert.equal(note!.verified, true);
    assert.equal(env.monitor.thread("t1").phase, "turn_completed");
  });

  it("separates a failure (alert) from waiting on a person (attention, not failed)", async () => {
    const env = withThreads("t-fail", "t-wait");
    await env.monitor.cycle();
    env.fake.settled("t-fail", "run-1", "failed", at("10:01:00"));
    env.fake.needsInput("t-wait", "req-1", at("10:01:30"), { kind: "approval" });
    await env.monitor.cycle();
    const byThread = Object.fromEntries(env.adapter.delivered.map((n) => [n.threadId, n]));
    assert.equal(byThread["t-fail"]!.kind, "turn_failed");
    assert.equal(byThread["t-fail"]!.severity, "alert");
    assert.equal(byThread["t-wait"]!.kind, "waiting_for_input");
    assert.equal(byThread["t-wait"]!.severity, "attention");
    assert.match(byThread["t-wait"]!.summary, /Not failed/);
    assert.equal(env.monitor.thread("t-wait").phase, "waiting_for_input");
    env.fake.inputResolved("t-wait", "req-1", at("10:02:00"));
    await env.monitor.cycle();
    assert.notEqual(env.monitor.thread("t-wait").phase, "waiting_for_input");
    // The answered request is announced as over, so nothing keeps showing the thread as blocked.
    assert.deepEqual(
      env.adapter.delivered.map((n) => n.kind),
      ["turn_failed", "waiting_for_input", "waiting_ended"],
    );
  });

  it("does not call a turn done while subagents are pending, then says so once they clear", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.fake.thread("t1").pendingBackgroundTasks = [{ kind: "subagent", childThreadId: "child-1" }];
    env.fake.settled("t1", "run-1", "completed", at("10:01:00"));
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), ["pending_subagents"]);
    assert.equal(env.monitor.thread("t1").phase, "completed_pending_work");
    assert.match(env.adapter.delivered[0]!.summary, /Not done yet/);

    env.fake.thread("t1").pendingBackgroundTasks = [];
    env.advance(301_000);
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), ["pending_subagents", "turn_completed"]);
    assert.equal(env.monitor.thread("t1").phase, "turn_completed");
    env.advance(301_000);
    await env.monitor.cycle();
    assert.equal(env.adapter.delivered.length, 2);
  });

  it("reports recovery when a run completes after a failure, by event or by reconcile", async () => {
    const env = withThreads("t1", "t2");
    await env.monitor.cycle();
    env.fake.settled("t1", "run-1a", "failed", at("10:01:00"));
    env.fake.settled("t2", "run-1b", "failed", at("10:01:00"));
    await env.monitor.cycle();
    env.fake.settled("t1", "run-2a", "completed", at("10:05:00"));
    env.fake.settled("t2", "run-2b", "completed", at("10:05:00"), { publish: false });
    env.advance(301_000);
    await env.monitor.cycle();
    const recovered = env.adapter.delivered.filter((n) => n.kind === "recovered");
    assert.deepEqual(recovered.map((n) => [n.threadId, n.source]).sort(), [
      ["t1", "event"],
      ["t2", "reconcile"],
    ]);
  });
});

describe("duplicates and ordering", () => {
  it("delivers one notification for an event repeated within a page", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.fake.duplicateEvents = true;
    env.fake.settled("t1", "run-1", "failed", at("10:01:00"));
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), ["turn_failed"]);
    assert.equal(env.monitor.snapshot().counters.duplicates, 1);
  });

  it("does not notify again when a crash replays events from an older cursor", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    const before = env.store.load().cursors;
    env.fake.settled("t1", "run-1", "failed", at("10:01:00"));
    await env.monitor.cycle();
    assert.equal(env.adapter.delivered.length, 1);

    env.store.save({ ...env.store.load(), cursors: before });
    const restarted = env.rebuild();
    await restarted.cycle();
    assert.equal(env.adapter.delivered.length, 1);
    assert.equal(restarted.snapshot().counters.duplicates, 1);
  });

  it("lets an older settle report a failure without rewinding the thread", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.fake.settled("t1", "run-2", "completed", at("10:05:00"));
    await env.monitor.cycle();
    env.fake.settled("t1", "run-1", "failed", at("10:01:00"), { mutate: false });
    env.fake.settled("t1", "run-0", "completed", at("10:00:30"), { mutate: false });
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), ["turn_completed", "turn_failed"]);
    assert.equal(env.adapter.delivered[1]!.detail?.late, true);
    assert.equal(env.monitor.thread("t1").phase, "turn_completed");
    assert.equal(env.monitor.thread("t1").lastRun?.runId, "run-2");
  });

  it("does not wait on a request whose resolution was seen first", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.fake.inputResolved("t1", "req-1", at("10:02:00"));
    await env.monitor.cycle();
    env.fake.needsInput("t1", "req-1", at("10:01:00"), { mutate: false });
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), []);
    assert.notEqual(env.monitor.thread("t1").phase, "waiting_for_input");
  });

  it("pages through hasMore without loss or repeats", async () => {
    const env = withThreads("t1", "t2", "t3", "t4", "t5");
    await env.monitor.cycle();
    env.fake.pageLimit = 2;
    for (const [i, id] of ["t1", "t2", "t3", "t4", "t5"].entries()) {
      env.fake.settled(id, `run-${i}`, "failed", at(`10:0${i + 1}:00`));
    }
    await env.monitor.cycle();
    assert.equal(env.adapter.delivered.length, 5);
    assert.equal(new Set(env.adapter.delivered.map((n) => n.id)).size, 5);
    const polls = env.fake.calls.filter(
      (c) => c.method === "events/poll" && c.name === "thread.run_settled",
    );
    // One baseline poll, then pages of 2, 2 and 1.
    assert.equal(polls.length, 4);
  });
});

describe("gaps", () => {
  it("reconciles after the server buffer overflowed, without repeating what did arrive", async () => {
    const env = withThreads("t1", "t2", "t3", "t4", "t5");
    env.fake.keptLimit = 3;
    await env.monitor.cycle();
    for (const [i, id] of ["t1", "t2", "t3", "t4", "t5"].entries()) {
      env.fake.settled(id, `run-${i + 1}`, "failed", at(`10:0${i + 1}:00`));
    }
    await env.monitor.cycle();
    const failed = env.adapter.delivered.filter((n) => n.kind === "turn_failed");
    assert.deepEqual(failed.map((n) => n.threadId).sort(), ["t1", "t2", "t3", "t4", "t5"]);
    assert.equal(failed.filter((n) => n.source === "reconcile").length, 2);
    assert.equal(env.kinds().filter((k) => k === "monitor_gap_reconciled").length, 1);
    assert.equal(env.monitor.snapshot().counters.gaps, 1);
  });

  it("announces one meaning once when reconcile reports it first and its event arrives later", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.fake.settled("t1", "run-1", "failed", at("10:01:00"), { publish: false });
    env.fake.restart();
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), ["turn_failed", "monitor_gap_reconciled"]);

    env.fake.publish({
      id: "thread.run_settled:run-1",
      type: "thread.run_settled",
      occurredAt: at("10:01:00"),
      projectId: PROJECT,
      threadId: "t1",
      runId: "run-1",
      outcome: "failed",
    });
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), ["turn_failed", "monitor_gap_reconciled"]);
  });

  it("reconciles after a server restart lost the in-memory buffer", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.fake.settled("t1", "run-1", "failed", at("10:01:00"), { publish: false });
    env.fake.restart();
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), ["turn_failed", "monitor_gap_reconciled"]);
    assert.equal(env.adapter.delivered[0]!.source, "reconcile");
    await env.monitor.cycle();
    assert.equal(env.adapter.delivered.length, 2);
  });
});

describe("offline, credential expiry and recovery", () => {
  it("backs off within bounds, flags degraded once, replays what happened offline on reconnect", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.fake.offline = true;
    const delays: Array<number> = [];
    for (let i = 0; i < 4; i += 1) delays.push((await env.monitor.cycle()).delayMs);
    assert.deepEqual(delays, [750, 1_500, 3_000, 6_000]);
    for (let i = 0; i < 12; i += 1) delays.push((await env.monitor.cycle()).delayMs);
    assert.ok(delays.every((ms) => ms <= 60_000));
    assert.equal(delays.at(-1), 45_000);

    env.fake.settled("t1", "run-1", "failed", at("10:03:00"));
    env.fake.offline = false;
    const back = await env.monitor.cycle();
    assert.equal(back.halted, false);
    assert.deepEqual(env.kinds(), ["monitor_degraded", "turn_failed", "monitor_recovered"]);
    assert.equal(env.monitor.snapshot().counters.gaps, 0);
  });

  it("halts once on a rejected or expired credential and stops asking", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.fake.rejectCredential = true;
    const first = await env.monitor.cycle();
    assert.equal(first.halted, true);
    assert.deepEqual(env.kinds(), ["monitor_auth_required"]);
    assert.equal(env.adapter.delivered[0]!.severity, "alert");
    const calls = env.fake.calls.length;
    assert.equal((await env.monitor.cycle()).halted, true);
    assert.equal(env.fake.calls.length, calls);
    assert.equal(env.store.load().health.status, "halted");

    env.fake.rejectCredential = false;
    env.fake.settled("t1", "run-1", "failed", at("10:03:00"));
    const restarted = env.rebuild();
    assert.equal((await restarted.cycle()).halted, false);
    assert.deepEqual(env.kinds(), ["monitor_auth_required", "turn_failed"]);
  });

  it("does not lose an event whose verification hit an auth halt", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.fake.settled("t1", "run-1", "failed", at("10:01:00"));
    const original = env.fake.fetch;
    env.fake.fetch = async (input, init) =>
      (init?.headers as Record<string, string> | undefined)?.["mcp-method"] === "tools/call"
        ? new Response("", { status: 403 })
        : original(input, init);
    assert.equal((await env.monitor.cycle()).halted, true);
    env.fake.fetch = original;
    const restarted = env.rebuild();
    await restarted.cycle();
    assert.deepEqual(env.kinds(), ["monitor_auth_required", "turn_failed"]);
  });

  it("halts, without retrying, when the server does not speak the event protocol", async () => {
    const env = withThreads("t1");
    env.fake.forceStatus = 404;
    assert.equal((await env.monitor.cycle()).halted, true);
    assert.deepEqual(env.kinds(), ["monitor_protocol_error"]);
  });

  it("follows the server's poll hint within the configured bounds", async () => {
    const env = withThreads("t1");
    env.fake.nextPollMs = 500;
    assert.equal((await env.monitor.cycle()).delayMs, baseConfig.minPollMs);
    env.fake.nextPollMs = 9_999_999;
    assert.equal((await env.monitor.cycle()).delayMs, baseConfig.maxPollMs);
    env.fake.nextPollMs = 30_000;
    assert.equal((await env.monitor.cycle()).delayMs, 30_000);
  });

  it("run() stops on abort and returns halted on a halt", async () => {
    const env = withThreads("t1");
    const controller = new AbortController();
    const slept: Array<number> = [];
    const stopped = await env.monitor.run(async (ms) => {
      slept.push(ms);
      if (slept.length === 2) controller.abort();
    }, controller.signal);
    assert.equal(stopped, "stopped");
    assert.deepEqual(slept, [30_000, 30_000]);

    env.fake.rejectCredential = true;
    const halted = await env.rebuild().run(async () => {}, new AbortController().signal);
    assert.equal(halted, "halted");
  });
});

describe("notification delivery", () => {
  it("keeps notifications the adapter refused and delivers them once it recovers, in order", async () => {
    const env = withThreads("t1", "t2");
    await env.monitor.cycle();
    env.adapter.failing = true;
    env.fake.settled("t1", "run-1a", "failed", at("10:01:00"));
    env.fake.settled("t2", "run-1b", "failed", at("10:02:00"));
    const result = await env.monitor.cycle();
    assert.equal(result.halted, false);
    assert.equal(env.adapter.delivered.length, 0);
    assert.equal(env.store.load().outbox.length, 2);

    env.adapter.failing = false;
    await env.monitor.cycle();
    assert.deepEqual(
      env.adapter.delivered.map((n) => n.threadId),
      ["t1", "t2"],
    );
    await env.monitor.cycle();
    assert.equal(env.adapter.delivered.length, 2);
  });

  it("delivers a stored outbox after a restart, with stable ids", async () => {
    const env = withThreads("t1");
    await env.monitor.cycle();
    env.adapter.failing = true;
    env.fake.settled("t1", "run-1", "failed", at("10:01:00"));
    await env.monitor.cycle();
    const stored = env.store.load().outbox[0]!;
    env.adapter.failing = false;
    await env.rebuild().cycle();
    assert.equal(env.adapter.delivered.length, 1);
    assert.equal(env.adapter.delivered[0]!.id, stored.id);
  });

  it("drops informational notifications first when the outbox overflows", async () => {
    const env = setup();
    await env.monitor.cycle();
    env.adapter.failing = true;
    for (let i = 0; i < 515; i += 1) env.fake.addThread({ threadId: `t${i}`, projectId: PROJECT });
    env.advance(301_000);
    await env.monitor.cycle();
    for (let i = 0; i < 515; i += 1) {
      env.fake.settled(`t${i}`, `run-${i}`, i < 10 ? "completed" : "failed", at("10:30:00"));
    }
    await env.monitor.cycle();
    const stored = env.store.load();
    assert.equal(stored.outbox.length, 500);
    assert.equal(stored.droppedNotifications, 15);
    assert.equal(
      stored.outbox.some((n) => n.severity === "info"),
      false,
    );
  });
});

describe("safety", () => {
  it("keeps the token and thread titles out of logs and notifications, and only ever reads", async () => {
    const env = setup();
    env.fake.addThread({ threadId: "t1", projectId: PROJECT, title: "private-title-xyz" });
    await env.monitor.cycle();
    env.fake.settled("t1", "run-1", "failed", at("10:01:00"));
    env.fake.offline = true;
    await env.monitor.cycle();
    env.fake.offline = false;
    await env.monitor.cycle();
    env.fake.rejectCredential = true;
    await env.monitor.cycle();

    const logs = env.logs.join("\n");
    assert.ok(logs.length > 0);
    assert.equal(logs.includes("synthetic-test-token"), false);
    assert.equal(logs.includes("private-title-xyz"), false);
    assert.equal(JSON.stringify(env.adapter.delivered).includes("synthetic-test-token"), false);
    env.fake.assertReadOnly();
    assert.ok(env.fake.redirectModes.every((mode) => mode === "error"));
    assert.ok(
      env.fake.calls.every((c) => c.authorization === "Bearer synthetic-test-token-0123456789"),
    );
  });

  it("persists durably: a fresh monitor on the same store resumes without re-announcing", async () => {
    const store = makeMemoryStore("env-test");
    const env = setup({}, store);
    env.fake.addThread({
      threadId: "t1",
      projectId: PROJECT,
      status: "waiting",
      pendingRequests: 1,
      latestRunId: "run-w",
    });
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), ["waiting_for_input"]);
    assert.equal(Object.keys(store.load().cursors).length, 3);
    await env.rebuild().cycle();
    assert.deepEqual(env.kinds(), ["waiting_for_input"]);
  });
});
