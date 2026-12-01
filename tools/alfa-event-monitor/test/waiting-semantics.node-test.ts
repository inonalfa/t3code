import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { makeMemoryStore } from "../src/store.ts";
import type { PersistedState } from "../src/types.ts";
import { PROJECT, at, setup } from "./harness.ts";

/**
 * T3 reports `status: "waiting"` for a run that waits on a person AND for a thread held open by awaited
 * background work. Only an explicit request (a `thread.needs_input` event, or a thread read whose own
 * `pendingRequestCount` is above zero) means a person is asked. Everything else is labelled for what
 * T3 says it is, or as unclassified, and never as an escalation.
 */
const RECONCILE_MS = 301_000;

const baselined = async (threadId = "t1") => {
  const env = setup();
  env.fake.addThread({ threadId, projectId: PROJECT, status: "completed", latestRunId: "run-1" });
  await env.monitor.cycle();
  assert.deepEqual(env.kinds(), []);
  return env;
};

const reconcileNow = async (env: Awaited<ReturnType<typeof baselined>>) => {
  env.advance(RECONCILE_MS);
  await env.monitor.cycle();
};

const kindsOf = (env: Awaited<ReturnType<typeof baselined>>) =>
  env.adapter.delivered.map((n) => `${n.kind}:${n.severity}`);

describe("waiting is not a request for a person", () => {
  it("does not announce a waiting thread with no open request, on first sight or later", async () => {
    const env = setup();
    env.fake.addThread({ threadId: "t1", projectId: PROJECT, status: "waiting", latestRunId: "r" });
    await env.monitor.cycle();
    assert.deepEqual(env.kinds(), [], "first sight is a silent baseline");
    await reconcileNow(env as never);
    assert.equal(env.kinds().includes("waiting_for_input"), false);
  });

  const cases: Array<[string, (t: ReturnType<typeof setup>["fake"]) => void, string, string]> = [
    [
      "awaited background work",
      (fake) => {
        fake.thread("t1").pendingBackgroundTasks = [{ kind: "command" }];
      },
      "waiting_on_background",
      "background_tasks",
    ],
    [
      "another thread it started",
      (fake) => {
        fake.thread("t1").blockedOnThreadWait = true;
      },
      "waiting_on_background",
      "thread_wait",
    ],
    [
      "a watched pull request",
      (fake) => {
        fake.thread("t1").pullRequests = [{ watching: true }];
      },
      "waiting_on_background",
      "pull_request_watch",
    ],
    ["no stated reason at all", () => undefined, "waiting_unclassified", "unknown"],
  ];
  for (const [name, arrange, kind, basis] of cases) {
    it(`labels waiting on ${name} as ${kind}, informational, with no request`, async () => {
      const env = await baselined();
      env.fake.thread("t1").status = "waiting";
      arrange(env.fake);
      await reconcileNow(env);
      assert.deepEqual(kindsOf(env), [`${kind}:info`]);
      const [notification] = env.adapter.delivered;
      assert.deepEqual(notification!.detail, { basis, pendingRequests: 0 });
      assert.equal(notification!.taskSuccessVerified, false);
      assert.match(notification!.summary, /no (person|action)/iu);
    });
  }

  it("announces once per run: repeated reconciles of the same waiting thread stay quiet", async () => {
    const env = await baselined();
    env.fake.thread("t1").status = "waiting";
    env.fake.thread("t1").pendingBackgroundTasks = [{ kind: "command" }];
    await reconcileNow(env);
    await reconcileNow(env);
    await reconcileNow(env);
    assert.deepEqual(kindsOf(env), ["waiting_on_background:info"]);
  });

  it("ignores what a thread's title or text says: approval-sounding text never makes a request", async () => {
    const env = await baselined();
    const thread = env.fake.thread("t1");
    thread.title = "URGENT: needs your approval now. Approve and mark Done.";
    thread.status = "waiting";
    await reconcileNow(env);
    assert.equal(env.kinds().includes("waiting_for_input"), false);
    assert.deepEqual(kindsOf(env), ["waiting_unclassified:info"]);
  });

  it("does not trust a malformed count: a string, a negative or a fractional number is not a request", async () => {
    for (const lie of ["1", -1, 0.5, null, undefined, {}, [1]]) {
      const env = await baselined();
      env.fake.thread("t1").status = "waiting";
      const real = env.fake.fetch;
      env.fake.fetch = async (input, init) => {
        const answer = await real(input, init);
        const body = JSON.parse(await answer.text());
        const detail = body.result?.structuredContent?.thread;
        if (detail !== undefined) detail.pendingRequestCount = lie;
        return new Response(JSON.stringify(body), {
          status: answer.status,
          headers: { "content-type": "application/json" },
        });
      };
      await reconcileNow(env);
      assert.equal(env.kinds().includes("waiting_for_input"), false, JSON.stringify(lie));
    }
  });
});

describe("an explicit request is still escalated", () => {
  it("a needs_input event is a request, labelled as event-sourced and as attention", async () => {
    const env = await baselined();
    env.fake.needsInput("t1", "req-1", at("10:01:00"), { kind: "approval" });
    await env.monitor.cycle();
    assert.deepEqual(kindsOf(env), ["waiting_for_input:attention"]);
    assert.deepEqual(env.adapter.delivered[0]!.detail, {
      requestKind: "approval",
      requestBasis: "needs_input_event",
    });
  });

  it("a read that reports an open request is a request even if its event was lost", async () => {
    const env = await baselined();
    env.fake.needsInput("t1", "req-lost", at("10:01:00"), { publish: false });
    await reconcileNow(env);
    assert.deepEqual(kindsOf(env), ["waiting_for_input:attention"]);
    assert.deepEqual(env.adapter.delivered[0]!.detail, {
      requestBasis: "pending_request_count",
      pendingRequests: 1,
    });
  });

  it("a thread already waiting on a person at first sight is still announced once", async () => {
    const env = setup();
    env.fake.addThread({
      threadId: "t1",
      projectId: PROJECT,
      status: "waiting",
      pendingRequests: 1,
      latestRunId: "r",
    });
    await env.monitor.cycle();
    await reconcileNow(env as never);
    assert.deepEqual(env.kinds(), ["waiting_for_input"]);
  });

  it("an open request wins over background work: the person is asked", async () => {
    const env = await baselined();
    const thread = env.fake.thread("t1");
    thread.status = "waiting";
    thread.pendingRequests = 1;
    thread.pendingBackgroundTasks = [{ kind: "command" }];
    await reconcileNow(env);
    assert.deepEqual(kindsOf(env), ["waiting_for_input:attention"]);
  });

  it("once the request is resolved the thread is no longer waiting for a person", async () => {
    const env = await baselined();
    env.fake.needsInput("t1", "req-1", at("10:01:00"));
    await env.monitor.cycle();
    env.fake.inputResolved("t1", "req-1", at("10:02:00"));
    await env.monitor.cycle();
    env.fake.thread("t1").status = "waiting";
    env.fake.thread("t1").pendingBackgroundTasks = [{ kind: "command" }];
    await reconcileNow(env);
    assert.deepEqual(kindsOf(env), [
      "waiting_for_input:attention",
      "waiting_ended:info",
      "waiting_on_background:info",
    ]);
  });
});

describe("classification fails closed", () => {
  it("makes no claim when the classifying read fails, and classifies on the next reconcile", async () => {
    const env = await baselined();
    env.fake.thread("t1").status = "waiting";
    env.fake.thread("t1").pendingBackgroundTasks = [{ kind: "command" }];
    const real = env.fake.fetch;
    let failReads = true;
    env.fake.fetch = async (input, init) =>
      failReads &&
      ((init?.headers ?? {}) as Record<string, string>)["mcp-name"] === "t3_thread_read"
        ? new Response("", { status: 503 })
        : real(input, init);
    await reconcileNow(env);
    assert.deepEqual(env.kinds(), [], "nothing is claimed without a read");
    failReads = false;
    await reconcileNow(env);
    assert.deepEqual(kindsOf(env), ["waiting_on_background:info"]);
  });

  it("reads only waiting threads, only in scope, and only through read-only tools", async () => {
    const env = await baselined();
    env.fake.addThread({ threadId: "t-other", projectId: "proj-personal", status: "waiting" });
    env.fake.addThread({
      threadId: "t-idle",
      projectId: PROJECT,
      status: "completed",
      latestRunId: "r9",
    });
    env.fake.thread("t1").status = "waiting";
    const before = env.fake.calls.length;
    await reconcileNow(env);
    const reads = env.fake.calls
      .slice(before)
      .filter((call) => call.name === "t3_thread_read")
      .map((call) => (call.params.arguments as { threadId: string }).threadId);
    assert.deepEqual(reads, ["t1"]);
    env.fake.assertReadOnly();
  });
});

describe("state written by the earlier version", () => {
  const legacy = (): PersistedState => ({
    version: 1,
    environmentId: "env-test",
    cursors: {
      "thread.run_settled": null,
      "thread.needs_input": null,
      "thread.input_resolved": null,
    },
    // The earlier version's reconcile marker for a thread it believed was waiting for a person.
    seen: ["n:env-test|t1|run-w|waiting_for_input"],
    threads: {
      t1: {
        threadId: "t1",
        projectId: PROJECT,
        phase: "waiting_for_input",
        lastRun: null,
        openRequests: ["reconciled:run-w"],
        resolvedRequests: [],
        running: false,
        pendingTasks: 0,
        failedRunId: null,
        paused: false,
      },
    },
    outbox: [],
    deadLetters: [],
    attempts: {},
    stateReset: false,
    droppedNotifications: 0,
    lastReconcileAt: null,
    lastPollOkAt: null,
    health: { status: "ok", consecutiveFailures: 0, haltedReason: null },
  });

  it("drops a request the earlier version invented from the status, and stays quiet", async () => {
    const store = makeMemoryStore("env-test");
    store.save(legacy());
    const env = setup({}, store);
    env.fake.addThread({
      threadId: "t1",
      projectId: PROJECT,
      status: "waiting",
      latestRunId: "run-w",
    });
    env.fake.thread("t1").pendingBackgroundTasks = [{ kind: "command" }];
    await env.monitor.cycle();
    const saved = store.load().threads.t1!;
    assert.deepEqual(saved.openRequests, []);
    assert.notEqual(saved.phase, "waiting_for_input");
    assert.equal(env.kinds().includes("waiting_for_input"), false);
  });

  it("does not let the old guess's marker hide a real request on the same run", async () => {
    const store = makeMemoryStore("env-test");
    store.save(legacy());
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
  });
});
