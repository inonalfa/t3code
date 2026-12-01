import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { buildReadiness } from "../src/readiness-cli.ts";
import { runFeedOnce, type FeedOptions } from "../src/run-event-feed-cli.ts";
import { BLOCKED_STALE_MS, staleBlockedThreads } from "../src/run-event-feed.ts";
import { runShadowCli } from "../src/shadow-cli.ts";
import { parseRunEvents, type RunEvent } from "../src/shadow-input.ts";
import { ENVIRONMENT, REPO, THREAD_A, makeMappingRaw, makeSnapshotRaw } from "./board-fixtures.ts";

/**
 * A blocked run is an unresolved ask. Dropping it once it is old would let an OLDER "pending" for the same thread
 * become the latest state and advance a task. It is kept, counted, and surfaced; only a NEWER verified state
 * for the thread supersedes it.
 */
const NOW = new Date("2026-12-01T12:00:00.000Z");
const PROJECT = "proj-synthetic-1";
const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

let counter = 0;
const note = (overrides: Record<string, unknown>) => {
  counter += 1;
  return {
    id: counter.toString(16).padStart(24, "0"),
    kind: "turn_failed",
    severity: "alert",
    environmentId: ENVIRONMENT,
    threadId: `thread-${counter}`,
    projectId: PROJECT,
    runId: `run-${counter}`,
    title: null,
    summary: "synthetic",
    occurredAt: hoursAgo(1),
    source: "event",
    verified: true,
    taskSuccessVerified: false,
    ...overrides,
  };
};
const ASK = { detail: { requestBasis: "needs_input_event", requestKind: "approval" } };
const BACKGROUND = {
  source: "reconcile",
  detail: { basis: "background_tasks", pendingRequests: 0 },
};

const rig = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-stale-"));
  made.push(dir);
  const paths = {
    source: path.join(dir, "notifications.jsonl"),
    state: path.join(dir, "home", "feed-state.json"),
    out: path.join(dir, "home", "events.json"),
  };
  const options = (now = NOW): FeedOptions => ({
    paths,
    environmentId: ENVIRONMENT,
    allowedProjectIds: [PROJECT],
    synthetic: true,
    now,
  });
  const append = (...records: Array<unknown>) =>
    fs.appendFileSync(paths.source, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
  const events = (): ReadonlyArray<RunEvent> => {
    const parsed = parseRunEvents(JSON.parse(fs.readFileSync(paths.out, "utf8")));
    assert.ok(parsed.ok);
    return parsed.value.events;
  };
  /** The real Shadow CLI on the synthetic board, reading what the feed wrote. */
  const shadow = () => {
    fs.writeFileSync(path.join(dir, "mapping.json"), JSON.stringify(makeMappingRaw()));
    fs.writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify(makeSnapshotRaw()));
    let out = "";
    runShadowCli(
      [
        "--mapping",
        path.join(dir, "mapping.json"),
        "--snapshot",
        path.join(dir, "snapshot.json"),
        "--events",
        paths.out,
        "--allow-repo",
        REPO,
        "--environment",
        ENVIRONMENT,
      ],
      { ALFA_CONTROL_TOWER_HOME: dir },
      { out: (t) => (out += t), err: () => undefined },
    );
    const report = JSON.parse(out) as {
      proposals: Array<{ from: string; to: string }>;
      notes: Array<string>;
    };
    return {
      moves: report.proposals
        .map((p) => `${p.from}->${p.to}`)
        .filter((m) => m !== "In Progress->Done"),
      notes: report.notes,
    };
  };
  return { dir, paths, options, append, events, shadow };
};

describe("a stale blocked run is kept, counted and surfaced, never dropped", () => {
  it("does not let an older pending resurface as the latest state (the reproduced regression)", () => {
    const r = rig();
    r.append(
      note({
        threadId: THREAD_A,
        kind: "waiting_on_background",
        occurredAt: hoursAgo(200),
        ...BACKGROUND,
      }),
      note({ threadId: THREAD_A, kind: "waiting_for_input", occurredAt: hoursAgo(100), ...ASK }),
    );
    const result = runFeedOnce(r.options());
    assert.equal(result.events.staleBlockedThreads, 1);
    assert.ok(result.notes.includes("stale_blocked_unresolved:1"));
    assert.deepEqual(
      r
        .events()
        .map((e) => e.runState)
        .toSorted(),
      ["blocked", "pending"],
      "the audit trail keeps both",
    );
    const shadow = r.shadow();
    assert.deepEqual(shadow.moves, [], "no Todo -> In Progress from the older pending");
    assert.ok(
      shadow.notes.some((n) => n.startsWith("run_blocked_needs_person")),
      "Shadow still says a person is needed",
    );
  });

  it("the same thread without the stale blocked does advance, so the check above is meaningful", () => {
    const r = rig();
    r.append(
      note({
        threadId: THREAD_A,
        kind: "waiting_on_background",
        occurredAt: hoursAgo(2),
        ...BACKGROUND,
      }),
    );
    runFeedOnce(r.options());
    assert.deepEqual(r.shadow().moves, ["Todo->In Progress"]);
  });

  it("a newer verified state supersedes the stale blocked", () => {
    const r = rig();
    r.append(
      note({ threadId: THREAD_A, kind: "waiting_for_input", occurredAt: hoursAgo(100), ...ASK }),
      note({
        threadId: THREAD_A,
        kind: "waiting_ended",
        occurredAt: hoursAgo(1),
        detail: { resolution: "resolved" },
      }),
    );
    const result = runFeedOnce(r.options());
    assert.equal(result.events.staleBlockedThreads, 0);
    assert.equal(result.events.retained, 2, "the old ask is still in the audit trail");
    assert.deepEqual(r.shadow().moves, ["Todo->In Progress"]);
  });

  it("counts every thread whose latest evidence is a stale ask, and no other thread", () => {
    const r = rig();
    r.append(
      note({ threadId: "t-1", kind: "waiting_for_input", occurredAt: hoursAgo(60), ...ASK }),
      note({ threadId: "t-2", kind: "turn_cancelled", occurredAt: hoursAgo(80) }),
      note({ threadId: "t-3", kind: "turn_interrupted", occurredAt: hoursAgo(300) }),
      note({ threadId: "t-4", kind: "waiting_for_input", occurredAt: hoursAgo(5), ...ASK }),
      note({ threadId: "t-5", kind: "turn_failed", occurredAt: hoursAgo(500) }),
      note({ threadId: "t-6", kind: "turn_completed", occurredAt: hoursAgo(500) }),
      note({ threadId: "t-7", kind: "waiting_for_input", occurredAt: hoursAgo(90), ...ASK }),
      note({ threadId: "t-7", kind: "turn_completed", occurredAt: hoursAgo(10) }),
    );
    const result = runFeedOnce(r.options());
    assert.equal(result.events.staleBlockedThreads, 3);
    assert.equal(result.events.retained, 8);
  });

  it("ages with the clock, and an event ahead of the clock is never stale", () => {
    const r = rig();
    r.append(
      note({ threadId: "t-1", kind: "waiting_for_input", occurredAt: hoursAgo(47), ...ASK }),
    );
    assert.equal(runFeedOnce(r.options()).events.staleBlockedThreads, 0);
    const later = new Date(NOW.getTime() + 2 * 3_600_000 + 60_000);
    assert.equal(runFeedOnce(r.options(later)).events.staleBlockedThreads, 1);
    // A clock that is behind the event (skew): negative age is not stale.
    const behind = new Date(NOW.getTime() - 10 * 24 * 3_600_000);
    assert.equal(runFeedOnce(r.options(behind)).events.staleBlockedThreads, 0);
    // An event a little ahead of this clock (within tolerance) is not stale either.
    const ahead = rig();
    ahead.append(
      note({
        threadId: "t-9",
        kind: "waiting_for_input",
        occurredAt: new Date(NOW.getTime() + 2 * 60_000).toISOString(),
        ...ASK,
      }),
    );
    assert.equal(runFeedOnce(ahead.options()).events.staleBlockedThreads, 0);
  });

  it("is a pure function of the retained events: ties and equal times do not hide a blocked run", () => {
    const at = hoursAgo(100);
    const events: Array<RunEvent> = [
      { id: "n-a", threadId: "t", runState: "pending", occurredAt: at },
      { id: "n-b", threadId: "t", runState: "blocked", occurredAt: at },
    ];
    assert.equal(
      staleBlockedThreads(events, NOW),
      1,
      "same instant: the later id wins, deterministically",
    );
    assert.equal(staleBlockedThreads([], NOW), 0);
    assert.ok(BLOCKED_STALE_MS === 48 * 3_600_000);
  });
});

describe("readiness says so", () => {
  const readyInput = (r: ReturnType<typeof rig>) => ({
    environmentId: ENVIRONMENT,
    mcpUrl: "https://t3.example.invalid/mcp",
    credentialFile: path.join(r.dir, "none.json"),
    monitorState: path.join(r.dir, "none-state.json"),
    feedState: r.paths.state,
    events: r.paths.out,
    maxAgeMin: 30,
    now: NOW,
  });

  it("blocks while the latest evidence is a stale ask, and clears when a newer state arrives", () => {
    const r = rig();
    r.append(
      note({ threadId: "t-1", kind: "waiting_for_input", occurredAt: hoursAgo(100), ...ASK }),
    );
    runFeedOnce(r.options());
    const report = buildReadiness(readyInput(r));
    assert.ok(report.blockers.includes("blocked_run_unresolved_over_limit"));
    assert.equal((report.stages.feed as { staleBlockedThreads: number }).staleBlockedThreads, 1);

    r.append(note({ threadId: "t-1", kind: "turn_completed", occurredAt: hoursAgo(0.5) }));
    runFeedOnce(r.options());
    assert.equal(
      buildReadiness(readyInput(r)).blockers.includes("blocked_run_unresolved_over_limit"),
      false,
    );
  });

  it("holds the same line for a feed state written long ago and read now", () => {
    const r = rig();
    r.append(note({ threadId: "t-1", kind: "waiting_for_input", occurredAt: hoursAgo(1), ...ASK }));
    runFeedOnce(r.options());
    const later = {
      ...readyInput(r),
      now: new Date(NOW.getTime() + 3 * 24 * 3_600_000),
      maxAgeMin: 100_000,
    };
    assert.ok(buildReadiness(later).blockers.includes("blocked_run_unresolved_over_limit"));
  });
});
