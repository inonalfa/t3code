import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { makeMcpClient } from "../../alfa-event-monitor/src/client.ts";
import { makeLogger, makeRedactor } from "../../alfa-event-monitor/src/log.ts";
import { createMonitor, type MonitorConfig } from "../../alfa-event-monitor/src/monitor.ts";
import { makeJsonlAdapter } from "../../alfa-event-monitor/src/notify.ts";
import { writePrivateFile } from "../../alfa-event-monitor/src/private-file.ts";
import { makeFileStore } from "../../alfa-event-monitor/src/store.ts";
import { FakeT3, TOKEN, URL_ } from "../../alfa-event-monitor/test/fake-server.ts";
import { buildReadiness } from "../src/readiness-cli.ts";
import { runFeedOnce, type FeedOptions } from "../src/run-event-feed-cli.ts";
import { parseRunEvents } from "../src/shadow-input.ts";

/**
 * Replay and dedupe, proven end to end on isolated synthetic data: real monitor, real notification
 * log on disk, real feed state, real restarts. A cursor test alone would not show dedupe, so each case
 * appends, rotates, restores or rewrites the log and checks what the feed concluded.
 */
const ENV = "11111111-2222-4333-8444-555555555555";
const PROJECT = "proj-synthetic-1";
const OTHER = "proj-synthetic-2";
const NOW = new Date("2026-11-29T12:00:00.000Z");

const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-replay-"));
  made.push(dir);
  return {
    dir,
    paths: {
      source: path.join(dir, "notifications.jsonl"),
      state: path.join(dir, "home", "feed-state.json"),
      out: path.join(dir, "home", "events.json"),
    },
  };
};

let counter = 0;
const note = (overrides: Record<string, unknown> = {}) => {
  counter += 1;
  return {
    id: counter.toString(16).padStart(24, "0"),
    kind: "turn_failed",
    severity: "alert",
    environmentId: ENV,
    threadId: `thread-${counter % 5}`,
    projectId: PROJECT,
    runId: `run-${counter}`,
    title: null,
    summary: "synthetic",
    occurredAt: "2026-11-29T11:00:00.000Z",
    source: "event",
    verified: true,
    taskSuccessVerified: false,
    ...overrides,
  };
};

const opts = (paths: FeedOptions["paths"], extra: Partial<FeedOptions> = {}): FeedOptions => ({
  paths,
  environmentId: ENV,
  allowedProjectIds: [PROJECT],
  synthetic: true,
  now: NOW,
  ...extra,
});
const line = (record: unknown) => `${JSON.stringify(record)}\n`;
const append = (file: string, ...records: Array<unknown>) =>
  fs.appendFileSync(file, records.map(line).join(""));
const events = (paths: FeedOptions["paths"]) => {
  const parsed = parseRunEvents(JSON.parse(fs.readFileSync(paths.out, "utf8")));
  assert.ok(parsed.ok);
  return parsed.value.events;
};

describe("a bare waiting never becomes a blocked run", () => {
  it("rejects a reconcile waiting_for_input that rests on no explicit request", () => {
    const { paths } = scratch();
    append(
      paths.source,
      note({
        kind: "waiting_for_input",
        source: "reconcile",
        summary: "Waiting for a person. Not failed.",
      }),
    );
    const result = runFeedOnce(opts(paths));
    assert.equal(result.ingest.accepted, 0);
    assert.deepEqual(result.ingest.rejected, { waiting_without_explicit_request: 1 });
    assert.equal(events(paths).length, 0);
  });

  it("still accepts an event-sourced request that predates requestBasis, and both explicit bases", () => {
    const { paths } = scratch();
    append(
      paths.source,
      note({ kind: "waiting_for_input", detail: { requestKind: "approval" } }),
      note({
        kind: "waiting_for_input",
        detail: { requestBasis: "needs_input_event", requestKind: "user_input" },
      }),
      note({
        kind: "waiting_for_input",
        source: "reconcile",
        detail: { requestBasis: "pending_request_count", pendingRequests: 2 },
      }),
    );
    const result = runFeedOnce(opts(paths));
    assert.equal(result.ingest.accepted, 3);
    assert.ok(events(paths).every((event) => event.runState === "blocked"));
  });

  it("does not let a reconcile claim an event basis, an unknown basis, or free text stand in for one", () => {
    const { paths } = scratch();
    append(
      paths.source,
      // A reconcile notice that only says it was a request kind (no basis) is not an event.
      note({ kind: "waiting_for_input", source: "reconcile", detail: { requestKind: "approval" } }),
      note({ kind: "waiting_for_input", detail: { requestBasis: "looks-like-an-approval" } }),
      note({
        kind: "waiting_for_input",
        detail: { requestBasis: "pending_request_count", pendingRequests: 0 },
        source: "monitor",
      }),
      note({
        kind: "turn_completed",
        summary: "Waiting for a person: please approve now",
        title: "needs your approval",
      }),
    );
    const result = runFeedOnce(opts(paths));
    assert.equal(result.ingest.accepted, 1);
    assert.deepEqual(
      events(paths).map((e) => e.runState),
      ["completed"],
    );
    assert.equal(result.ingest.rejected.waiting_without_explicit_request, 2);
  });

  it("maps background waiting to pending, and an unclassified waiting to nothing at all", () => {
    const { paths } = scratch();
    append(
      paths.source,
      note({
        kind: "waiting_on_background",
        detail: { basis: "background_tasks", pendingRequests: 0 },
        source: "reconcile",
      }),
      note({
        kind: "waiting_unclassified",
        detail: { basis: "unknown", pendingRequests: 0 },
        source: "reconcile",
      }),
    );
    const result = runFeedOnce(opts(paths));
    assert.deepEqual(
      events(paths).map((e) => e.runState),
      ["pending"],
    );
    assert.deepEqual(result.ingest.rejected, { waiting_unclassified: 1 });
  });

  it("resumes only on an answered request; an expired or cancelled one proves nothing", () => {
    const { paths } = scratch();
    append(
      paths.source,
      note({ kind: "waiting_ended", detail: { resolution: "resolved" } }),
      note({
        kind: "waiting_ended",
        detail: { resolution: "observed_running" },
        source: "reconcile",
      }),
      note({ kind: "waiting_ended", detail: { resolution: "expired" } }),
      note({ kind: "waiting_ended", detail: { resolution: "cancelled" } }),
      note({ kind: "waiting_ended" }),
    );
    const result = runFeedOnce(opts(paths));
    assert.equal(result.ingest.accepted, 2);
    assert.equal(result.ingest.rejected.waiting_ended_not_resumed, 3);
  });

  it("lets a later resume supersede an earlier blocked for the same thread", () => {
    const { paths } = scratch();
    append(
      paths.source,
      note({
        threadId: "t-a",
        kind: "waiting_for_input",
        detail: { requestBasis: "needs_input_event", requestKind: "approval" },
        occurredAt: "2026-11-29T10:00:00.000Z",
      }),
      note({
        threadId: "t-a",
        kind: "waiting_ended",
        detail: { resolution: "resolved" },
        occurredAt: "2026-11-29T10:05:00.000Z",
      }),
    );
    runFeedOnce(opts(paths));
    const byTime = events(paths).toSorted(
      (a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt),
    );
    assert.deepEqual(
      byTime.map((e) => e.runState),
      ["blocked", "pending"],
    );
  });
});

describe("replay: the same evidence never counts twice", () => {
  it("a log rotated by rename, with the old lines copied forward, adds nothing already seen", () => {
    const { paths } = scratch();
    const early = [note(), note({ kind: "turn_completed" })];
    append(paths.source, ...early);
    runFeedOnce(opts(paths));
    fs.renameSync(paths.source, `${paths.source}.1`);
    append(paths.source, ...early, note({ kind: "turn_completed" }));
    const result = runFeedOnce(opts(paths));
    // The copied-forward lines start with the same first line and the bytes before the cursor match, so
    // the feed resumes at its cursor and reads only the new line; replaying them would change nothing.
    assert.equal(result.ingest.accepted, 1);
    assert.equal(result.ingest.linesRead, 1);
    assert.equal(events(paths).length, 3);
  });

  it("a log rotated to a new file that is larger than the old cursor is read from its start", () => {
    const { paths } = scratch();
    append(paths.source, note(), note());
    runFeedOnce(opts(paths));
    fs.renameSync(paths.source, `${paths.source}.1`);
    append(paths.source, ...Array.from({ length: 6 }, () => note({ kind: "turn_completed" })));
    assert.ok(fs.statSync(paths.source).size > fs.statSync(`${paths.source}.1`).size);
    const result = runFeedOnce(opts(paths));
    assert.equal(result.ingest.accepted, 6);
    assert.ok(result.notes.includes("notification_log_replaced_reread_from_start"));
  });

  it("a log truncated and refilled under the cursor, with the same first line, is still re-read", () => {
    const { paths } = scratch();
    const first = note();
    append(paths.source, first, note(), note());
    runFeedOnce(opts(paths));
    // copytruncate: the same file, emptied, then refilled starting with the same first notification,
    // and now longer than the old cursor. Without a check on the bytes before the cursor, the new
    // lines that sit before it would be skipped.
    fs.writeFileSync(paths.source, "");
    append(
      paths.source,
      first,
      ...Array.from({ length: 8 }, () => note({ kind: "turn_completed" })),
    );
    assert.ok(
      fs.statSync(paths.source).size > JSON.parse(fs.readFileSync(paths.state, "utf8")).offset,
    );
    const result = runFeedOnce(opts(paths));
    assert.equal(result.ingest.accepted, 8);
    assert.ok(result.notes.includes("notification_log_rewritten_before_cursor_reread_from_start"));
  });

  it("copying the whole log onto itself again adds nothing", () => {
    const { paths } = scratch();
    append(paths.source, note(), note({ kind: "turn_completed" }));
    runFeedOnce(opts(paths));
    const text = fs.readFileSync(paths.source, "utf8");
    fs.appendFileSync(paths.source, text);
    const result = runFeedOnce(opts(paths));
    assert.equal(result.ingest.accepted, 0);
    assert.equal(result.ingest.duplicates, 2);
    assert.equal(events(paths).length, 2);
  });

  it("a feed lost between its output and its cursor, then a duplicated tail, still counts each once", () => {
    const { paths } = scratch();
    append(paths.source, note(), note({ kind: "turn_completed" }));
    runFeedOnce(opts(paths));
    const before = events(paths);
    fs.rmSync(paths.state);
    append(
      paths.source,
      ...fs
        .readFileSync(paths.source, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    );
    runFeedOnce(opts(paths));
    assert.deepEqual(events(paths), before);
  });
});

describe("scope changes rebuild from the log", () => {
  const seed = (paths: FeedOptions["paths"]) =>
    append(
      paths.source,
      note({ threadId: "t-in", projectId: PROJECT }),
      note({ threadId: "t-out", projectId: OTHER }),
      note({ threadId: "t-skip", projectId: PROJECT }),
    );
  const threads = (paths: FeedOptions["paths"]) =>
    events(paths)
      .map((e) => e.threadId)
      .toSorted();

  it("keeps the cursor when the scope is unchanged", () => {
    const { paths } = scratch();
    seed(paths);
    runFeedOnce(opts(paths));
    const again = runFeedOnce(opts(paths));
    assert.equal(again.ingest.linesRead, 0);
    assert.equal(again.notes.includes("scope_changed_rebuilt_from_log"), false);
  });

  it("narrowing the scope drops events it no longer allows", () => {
    const { paths } = scratch();
    seed(paths);
    runFeedOnce(opts(paths, { allowedProjectIds: [PROJECT, OTHER] }));
    assert.deepEqual(threads(paths), ["t-in", "t-out", "t-skip"]);
    const narrowed = runFeedOnce(opts(paths, { allowedProjectIds: [PROJECT] }));
    assert.ok(narrowed.notes.includes("scope_changed_rebuilt_from_log"));
    assert.deepEqual(threads(paths), ["t-in", "t-skip"]);
  });

  it("widening the scope admits events that were skipped as out of scope earlier", () => {
    const { paths } = scratch();
    seed(paths);
    runFeedOnce(opts(paths));
    assert.deepEqual(threads(paths), ["t-in", "t-skip"]);
    runFeedOnce(opts(paths, { allowedProjectIds: [PROJECT, OTHER] }));
    assert.deepEqual(threads(paths), ["t-in", "t-out", "t-skip"]);
  });

  it("excluding a project or a thread drops it, and re-allowing brings it back", () => {
    const { paths } = scratch();
    seed(paths);
    runFeedOnce(opts(paths));
    runFeedOnce(opts(paths, { excludedThreadIds: ["t-skip"] }));
    assert.deepEqual(threads(paths), ["t-in"]);
    runFeedOnce(opts(paths, { excludedProjectIds: [PROJECT] }));
    assert.deepEqual(threads(paths), []);
    runFeedOnce(opts(paths));
    assert.deepEqual(threads(paths), ["t-in", "t-skip"]);
  });

  it("a different environment id rebuilds and takes nothing from the old one", () => {
    const { paths } = scratch();
    seed(paths);
    runFeedOnce(opts(paths));
    const other = "99999999-2222-4333-8444-555555555555";
    const result = runFeedOnce(opts(paths, { environmentId: other }));
    assert.equal(events(paths).length, 0);
    assert.equal(result.ingest.rejected.wrong_environment, 3);
  });
});

describe("state from the earlier rules is not trusted", () => {
  it("sets aside a version 1 state and rebuilds, so a blocked run it kept from a bare waiting is gone", () => {
    const { paths } = scratch();
    append(
      paths.source,
      note({ threadId: "t-w", kind: "waiting_for_input", source: "reconcile" }),
      note({ threadId: "t-f" }),
    );
    fs.mkdirSync(path.dirname(paths.state), { recursive: true });
    // What the earlier version would have written: a blocked event kept from the bare waiting notice.
    // Written as the earlier version wrote it: privately.
    writePrivateFile(
      paths.state,
      JSON.stringify({
        version: 1,
        offset: fs.statSync(paths.source).size,
        anchor: null,
        seen: ["n-old"],
        events: [
          {
            id: "n-old",
            threadId: "t-w",
            runState: "blocked",
            occurredAt: "2026-11-29T11:00:00.000Z",
          },
        ],
        held: [],
        lastIngestAt: null,
        lastEventAt: null,
        monitorStatus: {},
      }),
    );
    const result = runFeedOnce(opts(paths));
    assert.ok(result.notes.includes("feed_state_rebuilt_for_updated_rules"));
    assert.deepEqual(
      events(paths).map((e) => e.threadId),
      ["t-f"],
    );
    assert.ok(fs.readdirSync(path.dirname(paths.state)).some((name) => name.includes(".v1-")));
  });

  it("readiness reports an outdated feed state instead of calling it readable", () => {
    const { dir, paths } = scratch();
    fs.mkdirSync(path.dirname(paths.state), { recursive: true });
    fs.writeFileSync(paths.state, JSON.stringify({ version: 1 }));
    const report = buildReadiness({
      environmentId: ENV,
      mcpUrl: URL_,
      credentialFile: path.join(dir, "none.json"),
      monitorState: path.join(dir, "none-state.json"),
      feedState: paths.state,
      events: paths.out,
      maxAgeMin: 30,
      now: NOW,
    });
    assert.ok(report.blockers.includes("feed_state_outdated_rerun_the_feed"));
  });
});

describe("one writer at a time", () => {
  it("is blocked, and writes nothing, while a live process holds the lock", () => {
    const { paths } = scratch();
    append(paths.source, note());
    runFeedOnce(opts(paths));
    const before = fs.readFileSync(paths.state, "utf8");
    fs.writeFileSync(`${paths.state}.lock`, String(process.pid));
    const blocked = runFeedOnce(opts(paths));
    assert.deepEqual(blocked.blockers, ["feed_already_running"]);
    assert.equal(blocked.sideEffects.filesWritten, 0);
    assert.equal(fs.readFileSync(paths.state, "utf8"), before);
    assert.ok(fs.existsSync(`${paths.state}.lock`), "a lock this run did not take is left alone");
  });

  it("takes over a lock left by a process that no longer exists", () => {
    const { paths } = scratch();
    append(paths.source, note());
    fs.mkdirSync(path.dirname(paths.state), { recursive: true });
    fs.writeFileSync(`${paths.state}.lock`, "2147483646");
    const result = runFeedOnce(opts(paths));
    assert.equal(result.ready, true);
    assert.equal(fs.existsSync(`${paths.state}.lock`), false);
  });

  it("releases the lock after a run and after a failure", () => {
    const { paths } = scratch();
    append(paths.source, note());
    runFeedOnce(opts(paths));
    assert.equal(fs.existsSync(`${paths.state}.lock`), false);
    fs.mkdirSync(path.join(path.dirname(paths.out), "events.json.d"), { recursive: true });
    // An output path that cannot be written: the run throws, and must still let go of the lock.
    fs.rmSync(paths.out, { force: true });
    fs.mkdirSync(paths.out);
    assert.throws(() => runFeedOnce(opts(paths)));
    assert.equal(fs.existsSync(`${paths.state}.lock`), false);
  });
});

describe("monitor to feed, through real files and a real restart", () => {
  const CONFIG: MonitorConfig = {
    environmentId: ENV,
    projectIds: [PROJECT],
    excludeThreadIds: [],
    reconcileIntervalMs: 300_000,
    minPollMs: 5_000,
    maxPollMs: 120_000,
    degradedAfterFailures: 3,
    backoff: { baseMs: 1_000, maxMs: 60_000 },
  };
  const T0 = Date.parse("2026-11-29T10:00:00.000Z");
  const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

  const rig = () => {
    const { dir, paths } = scratch();
    const fake = new FakeT3();
    const clock = { ms: T0 };
    const stateFile = path.join(dir, "monitor-state.json");
    const build = () => {
      const store = makeFileStore(stateFile, ENV, () => undefined);
      const monitor = createMonitor({
        config: CONFIG,
        client: makeMcpClient({
          url: URL_,
          getToken: () => TOKEN,
          fetch: (i, n) => fake.fetch(i, n),
          timeoutMs: 1_000,
        }),
        store,
        adapter: makeJsonlAdapter(paths.source),
        log: makeLogger(
          () => undefined,
          makeRedactor([TOKEN]),
          () => new Date(clock.ms),
        ),
        now: () => new Date(clock.ms),
        random: () => 0.5,
      });
      return { monitor, release: () => store.release?.() };
    };
    return { dir, paths, fake, clock, stateFile, build, advance: (ms: number) => (clock.ms += ms) };
  };
  const readLog = (file: string) =>
    fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  it("an event and a reconcile that describe the same run produce one notice and one run event", async () => {
    const r = rig();
    r.fake.addThread({ threadId: "t1", projectId: PROJECT });
    let a = r.build();
    await a.monitor.cycle();
    // The event arrives and is reported; a later reconcile sees the same settled run and adds nothing.
    r.fake.settled("t1", "run-1", "failed", at(1));
    r.advance(60_000);
    await a.monitor.cycle();
    r.advance(301_000);
    await a.monitor.cycle();
    a.release();
    // And the other order: a restart that lost the event, found only by the reconcile, then the late event.
    r.fake.addThread({ threadId: "t2", projectId: PROJECT });
    a = r.build();
    await a.monitor.cycle();
    r.fake.restart();
    r.fake.settled("t2", "run-2", "failed", at(10), { publish: false });
    r.advance(600_000);
    await a.monitor.cycle();
    r.fake.publish({
      id: "thread.run_settled:run-2",
      type: "thread.run_settled",
      occurredAt: at(10),
      projectId: PROJECT,
      threadId: "t2",
      parentThreadId: null,
      actor: { type: "agent" },
      runId: "run-2",
      outcome: "failed",
    });
    r.advance(60_000);
    await a.monitor.cycle();
    a.release();

    const lines = readLog(r.paths.source);
    assert.equal(lines.filter((n) => n.runId === "run-1" && n.kind === "turn_failed").length, 1);
    assert.equal(lines.filter((n) => n.runId === "run-2" && n.kind === "turn_failed").length, 1);
    const fed = runFeedOnce(opts(r.paths));
    assert.equal(fed.ingest.accepted, 2);
    assert.equal(events(r.paths).length, 2);
  });

  it("a monitor that crashes after writing a notice and before saving its state repeats it; the feed counts it once", async () => {
    const r = rig();
    r.fake.addThread({ threadId: "t1", projectId: PROJECT });
    let a = r.build();
    await a.monitor.cycle();
    a.release();
    const savedState = fs.readFileSync(r.stateFile, "utf8");
    r.fake.settled("t1", "run-1", "failed", at(1));
    r.advance(60_000);
    a = r.build();
    await a.monitor.cycle();
    a.release();
    assert.equal(readLog(r.paths.source).length, 1);
    // The crash: the notice reached the log, but the state on disk is from before it.
    fs.writeFileSync(r.stateFile, savedState);
    a = r.build();
    r.advance(60_000);
    await a.monitor.cycle();
    a.release();
    const lines = readLog(r.paths.source);
    assert.ok(lines.length >= 2, "the restarted monitor appended the same notice again");
    assert.equal(new Set(lines.map((n) => n.id)).size, 1, "with the same id");
    const fed = runFeedOnce(opts(r.paths));
    assert.equal(fed.ingest.accepted, 1);
    assert.ok(fed.ingest.duplicates >= 1);
    assert.equal(events(r.paths).length, 1);
  });

  it("a thread waiting on background work reaches the feed as pending, never as blocked", async () => {
    const r = rig();
    r.fake.addThread({
      threadId: "t1",
      projectId: PROJECT,
      status: "completed",
      latestRunId: "run-1",
    });
    const a = r.build();
    await a.monitor.cycle();
    r.fake.thread("t1").status = "waiting";
    r.fake.thread("t1").pendingBackgroundTasks = [{ kind: "command" }];
    r.advance(301_000);
    await a.monitor.cycle();
    a.release();
    const fed = runFeedOnce(opts(r.paths));
    assert.equal(fed.ingest.accepted, 1);
    assert.deepEqual(
      events(r.paths).map((e) => e.runState),
      ["pending"],
    );
  });

  it("an open request is blocked, and answering it clears the block through the feed", async () => {
    const r = rig();
    r.fake.addThread({ threadId: "t1", projectId: PROJECT });
    const a = r.build();
    await a.monitor.cycle();
    r.fake.needsInput("t1", "req-1", at(1), { kind: "approval" });
    r.advance(60_000);
    await a.monitor.cycle();
    r.fake.inputResolved("t1", "req-1", at(2));
    r.advance(60_000);
    await a.monitor.cycle();
    a.release();
    runFeedOnce(opts(r.paths));
    const ordered = events(r.paths).toSorted(
      (x, y) => Date.parse(x.occurredAt) - Date.parse(y.occurredAt),
    );
    assert.deepEqual(
      ordered.map((e) => e.runState),
      ["blocked", "pending"],
    );
  });
});
