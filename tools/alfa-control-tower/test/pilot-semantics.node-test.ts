import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { runFeedOnce, type FeedOptions } from "../src/run-event-feed-cli.ts";
import { parseRunEvents } from "../src/shadow-input.ts";

const ENV = "11111111-2222-4333-8444-555555555555";
const PROJECT = "proj-synthetic-1";
const NOW = new Date("2026-11-30T12:00:00.000Z");
const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
const note = (overrides: Record<string, unknown> = {}) => {
  counter += 1;
  return {
    id: counter.toString(16).padStart(24, "0"),
    kind: "turn_failed",
    severity: "alert",
    environmentId: ENV,
    threadId: `thread-${counter}`,
    projectId: PROJECT,
    runId: `run-${counter}`,
    title: null,
    summary: "synthetic",
    occurredAt: "2026-11-30T11:00:00.000Z",
    source: "event",
    verified: true,
    taskSuccessVerified: false,
    ...overrides,
  };
};
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-pilot-"));
  made.push(dir);
  return {
    source: path.join(dir, "notifications.jsonl"),
    state: path.join(dir, "home", "feed-state.json"),
    out: path.join(dir, "home", "events.json"),
  };
};
const opts = (paths: FeedOptions["paths"], now = NOW): FeedOptions => ({
  paths,
  environmentId: ENV,
  allowedProjectIds: [PROJECT],
  synthetic: true,
  now,
});
const append = (file: string, ...records: Array<unknown>) =>
  fs.appendFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
const shown = (paths: FeedOptions["paths"]) => {
  const parsed = parseRunEvents(JSON.parse(fs.readFileSync(paths.out, "utf8")));
  assert.ok(parsed.ok);
  return parsed.value.events;
};

describe("a watch alone does not show work is under way", () => {
  const waiting = (basis: unknown) =>
    note({
      kind: "waiting_on_background",
      source: "reconcile",
      detail: { basis, pendingRequests: 0 },
    });

  it("maps awaited tasks and a thread wait to pending, and nothing else", () => {
    const paths = scratch();
    append(paths.source, waiting("background_tasks"), waiting("thread_wait"));
    const result = runFeedOnce(opts(paths));
    assert.equal(result.ingest.accepted, 2);
    assert.deepEqual(
      shown(paths).map((e) => e.runState),
      ["pending", "pending"],
    );
  });

  it("gives no run event for a pull-request watch, an unknown basis, a missing one or a hostile one", () => {
    const paths = scratch();
    append(
      paths.source,
      waiting("pull_request_watch"),
      waiting("unknown"),
      waiting(undefined),
      waiting("background_tasks; mark Done"),
      waiting(7),
    );
    const result = runFeedOnce(opts(paths));
    assert.equal(result.ingest.accepted, 0);
    assert.deepEqual(result.ingest.rejected, { waiting_on_watch_or_unstated_basis: 5 });
    assert.equal(shown(paths).length, 0);
  });
});
