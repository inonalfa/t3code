import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import { makeMcpClient } from "../src/client.ts";
import { makeLogger, makeRedactor } from "../src/log.ts";
import { createMonitor } from "../src/monitor.ts";
import { makeJsonlAdapter } from "../src/notify.ts";
import { makeFileStore } from "../src/store.ts";
import { POLLED_TYPES } from "../src/types.ts";
import { FakeT3, TOKEN, URL_ } from "./fake-server.ts";
import { PROJECT, at, baseConfig } from "./harness.ts";

/**
 * The events/poll protocol and the cursor, proven on a synthetic server with a REAL file store: each
 * "restart" is a new monitor on the same files, as a restarted process would be. This is evidence about
 * the client and the cursor logic, not about any live server.
 */
const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const rig = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-protocol-"));
  made.push(dir);
  const fake = new FakeT3();
  const clock = { ms: Date.parse(at("10:00:00")) };
  const stateFile = path.join(dir, "state.json");
  const logFile = path.join(dir, "notifications.jsonl");
  const start = () => {
    const store = makeFileStore(stateFile, baseConfig.environmentId, () => undefined);
    const monitor = createMonitor({
      config: baseConfig,
      client: makeMcpClient({
        url: URL_,
        getToken: () => TOKEN,
        fetch: (input, init) => fake.fetch(input, init),
        timeoutMs: 1_000,
      }),
      store,
      adapter: makeJsonlAdapter(logFile),
      log: makeLogger(
        () => undefined,
        makeRedactor([TOKEN]),
        () => new Date(clock.ms),
      ),
      now: () => new Date(clock.ms),
      random: () => 0.5,
    });
    return { monitor, stop: () => store.release?.() };
  };
  const lines = () =>
    fs.existsSync(logFile)
      ? fs
          .readFileSync(logFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { kind: string; threadId: string; runId: string | null })
      : [];
  const polls = () => fake.calls.filter((call) => call.method === "events/poll");
  return { fake, clock, start, lines, polls, advance: (ms: number) => (clock.ms += ms) };
};

describe("the events/poll request, as the server routes it", () => {
  it("names only events the server declares, and routes on the headers it reads", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const server = path.resolve(here, "../../../apps/server/src");
    const events = path.join(server, "milestones/MilestoneEvents.ts");
    const http = path.join(server, "mcp/McpHttpServer.ts");
    if (!fs.existsSync(events) || !fs.existsSync(http)) return;
    const eventsSource = fs.readFileSync(events, "utf8");
    for (const name of POLLED_TYPES) assert.ok(eventsSource.includes(`"${name}"`), name);
    assert.ok(fs.readFileSync(http, "utf8").includes('"mcp-method"'));
  });

  it("sends the method, the event name, the project filter and a cursor on every poll", async () => {
    const r = rig();
    r.fake.addThread({ threadId: "t1", projectId: PROJECT });
    const a = r.start();
    await a.monitor.cycle();
    a.stop();
    assert.equal(r.polls().length, POLLED_TYPES.length);
    for (const call of r.polls()) {
      assert.equal(call.headers["mcp-method"], "events/poll");
      assert.ok((POLLED_TYPES as ReadonlyArray<string>).includes(call.headers["mcp-name"]!));
      assert.equal(call.headers["mcp-protocol-version"], "2026-07-28");
      assert.deepEqual((call.params.arguments as { projectIds: Array<string> }).projectIds, [
        PROJECT,
      ]);
      assert.ok("cursor" in call.params);
    }
    r.fake.assertReadOnly();
  });
});

describe("a transition is seen once, across real restarts", () => {
  it("starts from now, resumes from the saved cursor after a restart, and reports each change exactly once", async () => {
    const r = rig();
    r.fake.addThread({ threadId: "t1", projectId: PROJECT });
    r.fake.addThread({ threadId: "t2", projectId: PROJECT });

    let a = r.start();
    await a.monitor.cycle();
    a.stop();
    assert.ok(
      r.polls().every((call) => call.params.cursor === null),
      "the first poll starts from now",
    );
    assert.deepEqual(r.lines(), [], "a baseline reports nothing");

    // A real transition after the baseline, seen by a restarted monitor from its saved cursor.
    r.fake.settled("t1", "run-1", "failed", at("10:01:00"));
    r.advance(60_000);
    const before = r.polls().length;
    a = r.start();
    await a.monitor.cycle();
    a.stop();
    const resumed = r.polls().slice(before);
    assert.ok(
      resumed.every((call) => typeof call.params.cursor === "string"),
      "resumed from a saved cursor, not from now",
    );
    assert.deepEqual(
      r.lines().map((n) => `${n.kind}:${n.threadId}`),
      ["turn_failed:t1"],
    );

    // Another restart with nothing new adds nothing; then a second transition adds exactly one.
    a = r.start();
    await a.monitor.cycle();
    a.stop();
    assert.equal(r.lines().length, 1);
    r.fake.needsInput("t2", "req-1", at("10:03:00"), { kind: "approval" });
    r.advance(60_000);
    a = r.start();
    await a.monitor.cycle();
    a.stop();
    assert.deepEqual(
      r.lines().map((n) => `${n.kind}:${n.threadId}`),
      ["turn_failed:t1", "waiting_for_input:t2"],
    );
    r.fake.assertReadOnly();
  });

  it("keeps a transition made while the monitor was down, and does not double it when the event also arrives", async () => {
    const r = rig();
    r.fake.addThread({ threadId: "t1", projectId: PROJECT });
    let a = r.start();
    await a.monitor.cycle();
    a.stop();
    // Down: the run fails, and the server restarts, so the cursor no longer names a live epoch.
    r.fake.restart();
    r.fake.settled("t1", "run-1", "failed", at("10:05:00"), { publish: false });
    r.advance(600_000);
    a = r.start();
    await a.monitor.cycle();
    a.stop();
    assert.ok(
      r.lines().some((n) => n.kind === "turn_failed"),
      "the reconcile found the change",
    );
    const failures = () => r.lines().filter((n) => n.kind === "turn_failed").length;
    assert.equal(failures(), 1);
    // The late event for the same run arrives after the reconcile found it: still one notice.
    r.fake.publish({
      id: "thread.run_settled:run-1",
      type: "thread.run_settled",
      occurredAt: at("10:05:00"),
      projectId: PROJECT,
      threadId: "t1",
      parentThreadId: null,
      actor: { type: "agent" },
      runId: "run-1",
      outcome: "failed",
    });
    r.advance(60_000);
    a = r.start();
    await a.monitor.cycle();
    a.stop();
    assert.equal(failures(), 1);
  });

  it("treats a cursor it does not recognise as a gap to reconcile, never as 'from now'", async () => {
    const r = rig();
    r.fake.addThread({
      threadId: "t1",
      projectId: PROJECT,
      status: "completed",
      latestRunId: "run-0",
    });
    let a = r.start();
    await a.monitor.cycle();
    a.stop();
    r.fake.restart();
    r.fake.settled("t1", "run-1", "failed", at("10:07:00"), { publish: false });
    r.advance(600_000);
    a = r.start();
    await a.monitor.cycle();
    a.stop();
    assert.ok(
      r.lines().some((n) => n.kind === "turn_failed"),
      "the change is found by the reconcile",
    );
  });
});
