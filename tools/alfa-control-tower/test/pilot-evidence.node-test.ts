import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import {
  EXIT_ERROR,
  EXIT_UNVERIFIED,
  EXIT_VERIFIED,
  evaluatePilot,
  type PilotEvidenceInput,
  type PollEvidence,
} from "../src/pilot-evidence.ts";
import { runEvidenceCli } from "../src/pilot-evidence-cli.ts";

const ENV = "11111111-2222-4333-8444-555555555555";
const T = (minutes: number) =>
  new Date(Date.parse("2026-12-01T10:00:00.000Z") + minutes * 60_000).toISOString();

const state = (pollEnd: string, over: Record<string, unknown> = {}) => ({
  environmentId: ENV,
  cursors: { a: "e.1", b: "e.1", c: "e.1" },
  health: { status: "ok", consecutiveFailures: 0, haltedReason: null },
  lastPollOkAt: pollEnd,
  ...over,
});
const notice = (id: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id,
    kind: "turn_failed",
    source: "event",
    verified: true,
    taskSuccessVerified: false,
    occurredAt: T(2.5),
    ...over,
  });

const poll = (index: number, over: Partial<PollEvidence> = {}): PollEvidence => ({
  index,
  startedAt: T(index * 2),
  endedAt: T(index * 2 + 0.5),
  exitCode: 0,
  stateAfter: state(T(index * 2 + 0.25)),
  notices: [],
  ...over,
});

const good = (): PilotEvidenceInput => ({
  environmentId: ENV,
  polls: [poll(1), poll(2, { notices: [notice("a1")] }), poll(3)],
  logExists: true,
  feedExitCode: 0,
  feedReport: {
    ready: true,
    blockers: [],
    ingest: {
      accepted: 1,
      duplicates: 0,
      held: 0,
      rejected: {},
      malformedLines: 0,
      oversizedLines: 0,
    },
  },
  feedEventIds: ["n-a1"],
  readinessExitCode: 0,
  readiness: { ready: true, blockers: [] },
});

const check = (input: PilotEvidenceInput, outcome: string, reason?: string) => {
  const verdict = evaluatePilot(input);
  assert.equal(verdict.outcome, outcome, JSON.stringify(verdict.reasons));
  assert.equal(
    verdict.exitCode,
    outcome === "verified"
      ? EXIT_VERIFIED
      : outcome === "unverified"
        ? EXIT_UNVERIFIED
        : EXIT_ERROR,
  );
  if (reason !== undefined) {
    assert.ok(
      verdict.reasons.some((r) => r.includes(reason)),
      `expected a reason containing ${reason}, got ${JSON.stringify(verdict.reasons)}`,
    );
  }
  return verdict;
};

describe("a pilot is verified only by a matched, verified transition after a healthy baseline", () => {
  it("verifies the good case, with exact counts", () => {
    const verdict = check(good(), "verified");
    assert.deepEqual(verdict.reasons, []);
    assert.deepEqual(verdict.counts, {
      polls: 3,
      pollsWithContact: 3,
      noticesTotal: 1,
      eventSourceNotices: 1,
      baselineEventNotices: 0,
      transitionCandidates: 1,
      transitionsMatchedInFeed: 1,
      reconcileNotices: 0,
      monitorStatusNotices: 0,
    });
  });

  it("no event: healthy but unverified, with its own exit code", () => {
    const input = { ...good(), polls: [poll(1), poll(2), poll(3)], feedEventIds: [] };
    check(input, "unverified", "no_transition_after_baseline");
  });

  it("a source:event count alone is not success", () => {
    const base = good();
    // Present and counted, but: unverified, from the baseline, before the baseline, a reconcile, not in the feed.
    const cases: Array<[string, PilotEvidenceInput, string]> = [
      [
        "unverified notice",
        {
          ...base,
          polls: [poll(1), poll(2, { notices: [notice("a1", { verified: false })] }), poll(3)],
        },
        "no_transition_after_baseline",
      ],
      [
        "claims task success",
        {
          ...base,
          polls: [
            poll(1),
            poll(2, { notices: [notice("a1", { taskSuccessVerified: true })] }),
            poll(3),
          ],
        },
        "no_transition_after_baseline",
      ],
      [
        "from the baseline poll",
        { ...base, polls: [poll(1, { notices: [notice("a1")] }), poll(2), poll(3)] },
        "no_transition_after_baseline",
      ],
      [
        "happened before the baseline",
        {
          ...base,
          polls: [poll(1), poll(2, { notices: [notice("a1", { occurredAt: T(-60) })] }), poll(3)],
        },
        "no_transition_after_baseline",
      ],
      [
        "a reconcile, not an event",
        {
          ...base,
          polls: [poll(1), poll(2, { notices: [notice("a1", { source: "reconcile" })] }), poll(3)],
        },
        "no_transition_after_baseline",
      ],
      [
        "not a run notice the feed maps",
        {
          ...base,
          polls: [
            poll(1),
            poll(2, { notices: [notice("a1", { kind: "waiting_unclassified" })] }),
            poll(3),
          ],
        },
        "no_transition_after_baseline",
      ],
    ];
    for (const [name, input, reason] of cases) {
      const verdict = check(input, "unverified", reason);
      assert.equal(verdict.counts.transitionCandidates, 0, name);
    }
    const baseline = evaluatePilot({
      ...base,
      polls: [poll(1, { notices: [notice("a1")] }), poll(2), poll(3)],
    });
    assert.equal(baseline.counts.baselineEventNotices, 1);
    const reconcile = evaluatePilot({
      ...base,
      polls: [poll(1), poll(2, { notices: [notice("a1", { source: "reconcile" })] }), poll(3)],
    });
    assert.equal(reconcile.counts.reconcileNotices, 1);
  });

  it("an event notice the feed did not accept is a fault, not a pass", () => {
    check({ ...good(), feedEventIds: [] }, "error", "event_notice_missing_from_feed");
    check({ ...good(), feedEventIds: null }, "error", "feed_state_unreadable");
  });
});

describe("contact, health and exit codes are checked on every poll", () => {
  it("an unreachable server: exit 4 on a poll is an error, never an ok", () => {
    const input = {
      ...good(),
      polls: [
        poll(1),
        poll(2, {
          exitCode: 4,
          stateAfter: state(T(0), {
            health: { status: "ok", consecutiveFailures: 1, haltedReason: null },
          }),
        }),
        poll(3),
      ],
    };
    check(input, "error", "poll_2_exit_4_server_unreachable");
  });

  it("each distinct exit code is named, and none but 0 passes", () => {
    for (const [code, label] of [
      [2, "bad_config_or_credential"],
      [3, "halted"],
      [4, "server_unreachable"],
      [1, "exit_1"],
    ] as const) {
      const input = { ...good(), polls: [poll(1), poll(2, { exitCode: code }), poll(3)] };
      check(input, "error", label);
    }
  });

  it("a process that exited 0 without recording contact is not contact", () => {
    const stale = state(T(-30));
    const input = {
      ...good(),
      polls: [poll(1), poll(2, { stateAfter: stale, notices: [notice("a1")] }), poll(3)],
    };
    check(input, "error", "poll_2_no_contact_recorded");
    check(
      {
        ...good(),
        polls: [poll(1), poll(2, { stateAfter: state(T(4), { lastPollOkAt: null }) }), poll(3)],
      },
      "error",
      "no_contact_recorded",
    );
  });

  it("any failure count, degraded or halted health, missing cursors or another environment is an error", () => {
    const bad = (over: Record<string, unknown>, reason: string) =>
      check(
        {
          ...good(),
          polls: [
            poll(1),
            poll(2, { stateAfter: state(T(4.25), over), notices: [notice("a1")] }),
            poll(3),
          ],
        },
        "error",
        reason,
      );
    bad(
      { health: { status: "ok", consecutiveFailures: 2, haltedReason: null } },
      "no_contact_recorded",
    );
    bad(
      { health: { status: "degraded", consecutiveFailures: 5, haltedReason: null } },
      "monitor_degraded",
    );
    bad(
      { health: { status: "halted", consecutiveFailures: 0, haltedReason: "x" } },
      "monitor_halted",
    );
    bad({ cursors: { a: "e.1", b: null, c: "e.1" } }, "no_contact_recorded");
    bad({ environmentId: "99999999-2222-4333-8444-555555555555" }, "wrong_environment");
  });

  it("an unreadable monitor state, or fewer than two polls, is an error", () => {
    check(
      { ...good(), polls: [poll(1), poll(2, { stateAfter: null }), poll(3)] },
      "error",
      "monitor_state_unreadable",
    );
    check({ ...good(), polls: [poll(1)] }, "error", "fewer_than_two_polls");
  });

  it("auth, protocol, reset or degraded notices are errors; a gap after the baseline is unverified", () => {
    for (const kind of [
      "monitor_auth_required",
      "monitor_protocol_error",
      "monitor_state_reset",
      "monitor_degraded",
    ]) {
      check(
        {
          ...good(),
          polls: [
            poll(1),
            poll(2, { notices: [notice("a1"), notice("m1", { kind, source: "monitor" })] }),
            poll(3),
          ],
        },
        "error",
        kind,
      );
    }
    check(
      {
        ...good(),
        polls: [
          poll(1),
          poll(2, {
            notices: [
              notice("a1"),
              notice("m1", { kind: "monitor_gap_reconciled", source: "monitor" }),
            ],
          }),
          poll(3),
        ],
      },
      "unverified",
      "gap_reconciled",
    );
  });
});

describe("the log, the feed and readiness must agree", () => {
  it("a log missing after a verified baseline is a fault; its absence is never papered over", () => {
    check(
      { ...good(), logExists: false },
      "error",
      "notification_log_missing_after_verified_contact",
    );
  });

  it("a baseline that never made contact does not blame a missing log", () => {
    const input = {
      ...good(),
      logExists: false,
      polls: [poll(1, { exitCode: 4 }), poll(2), poll(3)],
    };
    const verdict = evaluatePilot(input);
    assert.ok(!verdict.reasons.includes("notification_log_missing_after_verified_contact"));
  });

  it("a duplicated event notice, or a feed that saw duplicates, is not clean evidence", () => {
    const dup = {
      ...good(),
      polls: [poll(1), poll(2, { notices: [notice("a1")] }), poll(3, { notices: [notice("a1")] })],
    };
    check(dup, "unverified", "duplicate_notice_ids");
    const feedDup = {
      ...good(),
      feedReport: {
        ...(good().feedReport as object),
        ingest: { accepted: 1, duplicates: 1, held: 0, rejected: {} },
      },
    };
    check(feedDup, "unverified", "feed_saw_duplicate_notices");
  });

  it("rejected, held or malformed lines are surfaced, never ignored", () => {
    const withIngest = (ingest: Record<string, unknown>) => ({
      ...good(),
      feedReport: {
        ready: true,
        blockers: [],
        ingest: { accepted: 1, duplicates: 0, held: 0, rejected: {}, ...ingest },
      },
    });
    check(withIngest({ rejected: { unverified: 1 } }), "unverified", "feed_rejected_lines");
    check(withIngest({ held: 2 }), "unverified", "events_held_for_clock_skew");
    check(withIngest({ malformedLines: 1 }), "error", "feed_found_malformed_lines");
    check(
      { ...good(), polls: [poll(1), poll(2, { notices: [notice("a1"), "{not json"] }), poll(3)] },
      "error",
      "malformed_notice_line",
    );
  });

  it("a feed that failed or produced nothing is an error", () => {
    check(
      {
        ...good(),
        feedExitCode: 2,
        feedReport: { ready: false, blockers: ["notification_log_not_found"], ingest: {} },
      },
      "error",
      "feed_not_ready:notification_log_not_found",
    );
    check(
      { ...good(), feedExitCode: null, feedReport: null },
      "error",
      "feed_did_not_produce_a_report",
    );
  });

  it("stale or blocked readiness is an error that names the blockers", () => {
    check(
      {
        ...good(),
        readinessExitCode: 2,
        readiness: { ready: false, blockers: ["monitor_stale", "feed_stale"] },
      },
      "error",
      "readiness_not_ready:monitor_stale+feed_stale",
    );
    check(
      { ...good(), readinessExitCode: null, readiness: null },
      "error",
      "readiness_did_not_produce_a_report",
    );
  });

  it("returns labels and counts only: no id, no text from a thread", () => {
    const input = {
      ...good(),
      polls: [
        poll(1),
        poll(2, { notices: [notice("SECRET-ID-123", { title: "SECRET-TITLE" })] }),
        poll(3),
      ],
      feedEventIds: ["n-SECRET-ID-123"],
    };
    const text = JSON.stringify(evaluatePilot(input));
    assert.equal(text.includes("SECRET"), false);
  });
});

describe("the evidence command reads a run directory", () => {
  const made: Array<string> = [];
  after(() => {
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  });
  const write = (dir: string, input: PilotEvidenceInput) => {
    fs.writeFileSync(
      path.join(dir, "polls.json"),
      JSON.stringify(
        input.polls.map(({ index, startedAt, endedAt, exitCode }) => ({
          index,
          startedAt,
          endedAt,
          exitCode,
        })),
      ),
    );
    for (const p of input.polls) {
      const pollDir = path.join(dir, `poll-${p.index}`);
      fs.mkdirSync(pollDir, { recursive: true });
      fs.writeFileSync(path.join(pollDir, "state-after.json"), `﻿${JSON.stringify(p.stateAfter)}`);
      fs.writeFileSync(
        path.join(pollDir, "notices.jsonl"),
        p.notices.map((l) => `${l}\r\n`).join(""),
      );
    }
    if (input.logExists) fs.writeFileSync(path.join(dir, "notifications.jsonl"), "");
    fs.writeFileSync(
      path.join(dir, "steps.json"),
      JSON.stringify({
        feedExitCode: input.feedExitCode,
        readinessExitCode: input.readinessExitCode,
      }),
    );
    fs.writeFileSync(path.join(dir, "feed-report.json"), JSON.stringify(input.feedReport));
    fs.writeFileSync(path.join(dir, "readiness.json"), JSON.stringify(input.readiness));
    fs.writeFileSync(
      path.join(dir, "feed-state.json"),
      JSON.stringify({
        version: 2,
        offset: 0,
        anchor: null,
        tailAnchor: null,
        scopeKey: "k",
        seen: [],
        events: (input.feedEventIds ?? []).map((id) => ({
          id,
          threadId: "t",
          runState: "failed",
          occurredAt: T(3),
        })),
        held: [],
        lastIngestAt: null,
        lastEventAt: null,
        monitorStatus: {},
      }),
    );
  };
  const run = (input: PilotEvidenceInput) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-evidence-"));
    made.push(dir);
    write(dir, input);
    let out = "";
    const code = runEvidenceCli(["--dir", dir, "--environment", ENV], {
      out: (t) => (out += t),
      err: () => undefined,
    });
    return { code, report: JSON.parse(out) as { outcome: string; reasons: Array<string> } };
  };

  it("maps verified, unverified and error to 0, 10 and 20, tolerating a BOM and CRLF", () => {
    assert.equal(run(good()).code, 0);
    assert.equal(run({ ...good(), polls: [poll(1), poll(2), poll(3)], feedEventIds: [] }).code, 10);
    assert.equal(run({ ...good(), polls: [poll(1), poll(2, { exitCode: 4 }), poll(3)] }).code, 20);
  });

  it("treats missing artifacts as errors, not as a quiet state", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-evidence-"));
    made.push(dir);
    let out = "";
    const code = runEvidenceCli(["--dir", dir, "--environment", ENV], {
      out: (t) => (out += t),
      err: () => undefined,
    });
    assert.equal(code, 20);
    assert.ok(JSON.parse(out).reasons.includes("fewer_than_two_polls"));
  });

  it("rejects bad usage with exit 1", () => {
    assert.equal(runEvidenceCli([], { out: () => undefined, err: () => undefined }), 1);
    assert.equal(
      runEvidenceCli(["--dir", "x", "--environment", "nope"], {
        out: () => undefined,
        err: () => undefined,
      }),
      1,
    );
  });
});
