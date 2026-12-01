/**
 * Decides what a bounded pilot proves. A count of `source: "event"` notices is not success: contact must be
 * shown on every poll, nothing may have gone wrong, and a transition must be a verified event notice from a
 * poll AFTER the baseline, that happened after the baseline, and that the feed accepted under the same id.
 *
 * Pure: it reads parsed data and returns labels, counts and reason codes. It never returns an id, a title,
 * a path or any text from a thread.
 */
export const EXIT_VERIFIED = 0;
export const EXIT_UNVERIFIED = 10;
export const EXIT_ERROR = 20;

export type Outcome = "verified" | "unverified" | "error";

export interface PollEvidence {
  /** 1 is the baseline. */
  readonly index: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly exitCode: number;
  /** The monitor's state file as it stood right after this poll; null if unreadable or absent. */
  readonly stateAfter: unknown;
  /** The notice lines this poll appended to the log, raw. */
  readonly notices: ReadonlyArray<string>;
}

export interface PilotEvidenceInput {
  readonly environmentId: string;
  readonly polls: ReadonlyArray<PollEvidence>;
  readonly logExists: boolean;
  readonly feedExitCode: number | null;
  readonly feedReport: unknown;
  /** Ids of the feed's retained run events (`n-<notification id>`); null if its state was unreadable. */
  readonly feedEventIds: ReadonlyArray<string> | null;
  readonly readinessExitCode: number | null;
  readonly readiness: unknown;
}

export interface PilotVerdict {
  readonly outcome: Outcome;
  readonly exitCode: number;
  readonly reasons: ReadonlyArray<string>;
  readonly counts: {
    readonly polls: number;
    readonly pollsWithContact: number;
    readonly noticesTotal: number;
    readonly eventSourceNotices: number;
    readonly baselineEventNotices: number;
    readonly transitionCandidates: number;
    readonly transitionsMatchedInFeed: number;
    readonly reconcileNotices: number;
    readonly monitorStatusNotices: number;
  };
}

const CLOCK_TOLERANCE_MS = 5_000;
const BASELINE_TOLERANCE_MS = 2 * 60_000;
/** Notice kinds the feed turns into run events: the only ones whose absence from the feed is a fault. */
const FEED_MAPPED = new Set([
  "turn_failed",
  "turn_completed",
  "recovered",
  "pending_subagents",
  "waiting_for_input",
  "waiting_ended",
  "turn_interrupted",
  "turn_cancelled",
]);
const FATAL_STATUS = new Set([
  "monitor_auth_required",
  "monitor_protocol_error",
  "monitor_state_reset",
  "monitor_degraded",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const time = (iso: unknown) => (typeof iso === "string" ? Date.parse(iso) : Number.NaN);

interface Notice {
  readonly id: string;
  readonly kind: string;
  readonly source: string;
  readonly verified: boolean;
  readonly taskSuccessVerified: unknown;
  readonly occurredAt: string;
  readonly poll: number;
}

const parseNotices = (poll: PollEvidence, reasons: Set<string>): Array<Notice> => {
  const out: Array<Notice> = [];
  for (const line of poll.notices) {
    if (line.trim() === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      reasons.add("error:malformed_notice_line");
      continue;
    }
    if (
      !isRecord(raw) ||
      typeof raw.id !== "string" ||
      typeof raw.kind !== "string" ||
      typeof raw.source !== "string" ||
      typeof raw.occurredAt !== "string"
    ) {
      reasons.add("error:malformed_notice_line");
      continue;
    }
    out.push({
      id: raw.id,
      kind: raw.kind,
      source: raw.source,
      verified: raw.verified === true,
      taskSuccessVerified: raw.taskSuccessVerified,
      occurredAt: raw.occurredAt,
      poll: poll.index,
    });
  }
  return out;
};

export const evaluatePilot = (input: PilotEvidenceInput): PilotVerdict => {
  const reasons = new Set<string>();
  const polls = input.polls;
  if (polls.length < 2) reasons.add("error:fewer_than_two_polls");

  let pollsWithContact = 0;
  const notices: Array<Notice> = [];
  for (const poll of polls) {
    const label = `poll_${poll.index}`;
    // Each exit code means something different; none of them is success except 0.
    if (poll.exitCode !== 0) {
      reasons.add(
        `error:${label}_exit_${poll.exitCode}${poll.exitCode === 4 ? "_server_unreachable" : poll.exitCode === 3 ? "_halted" : poll.exitCode === 2 ? "_bad_config_or_credential" : ""}`,
      );
    }
    const state = isRecord(poll.stateAfter) ? poll.stateAfter : null;
    if (state === null) {
      reasons.add(`error:${label}_monitor_state_unreadable`);
    } else {
      const health = isRecord(state.health) ? state.health : {};
      const cursors = isRecord(state.cursors) ? Object.values(state.cursors) : [];
      const polledOk = time(state.lastPollOkAt);
      const contact =
        poll.exitCode === 0 &&
        state.environmentId === input.environmentId &&
        health.status === "ok" &&
        health.consecutiveFailures === 0 &&
        cursors.filter((cursor) => typeof cursor === "string").length >= 3 &&
        Number.isFinite(polledOk) &&
        polledOk >= Date.parse(poll.startedAt) - CLOCK_TOLERANCE_MS &&
        polledOk <= Date.parse(poll.endedAt) + CLOCK_TOLERANCE_MS;
      if (contact) pollsWithContact += 1;
      else if (poll.exitCode === 0) reasons.add(`error:${label}_no_contact_recorded`);
      if (state.environmentId !== input.environmentId)
        reasons.add(`error:${label}_wrong_environment`);
      if (health.status === "degraded" || health.status === "halted") {
        reasons.add(`error:${label}_monitor_${String(health.status)}`);
      }
    }
    notices.push(...parseNotices(poll, reasons));
  }

  // A log that a verified baseline should have created, but did not, is a fault, not a quiet state.
  if (polls[0] !== undefined && polls[0].exitCode === 0 && !input.logExists) {
    reasons.add("error:notification_log_missing_after_verified_contact");
  }

  const monitorStatus = notices.filter((n) => n.kind.startsWith("monitor_"));
  for (const n of monitorStatus) {
    if (FATAL_STATUS.has(n.kind)) reasons.add(`error:${n.kind}`);
    if (n.kind === "monitor_gap_reconciled" && n.poll >= 2) {
      reasons.add("unverified:gap_reconciled_events_may_have_been_missed");
    }
  }

  const runNotices = notices.filter((n) => !n.kind.startsWith("monitor_"));
  const ids = runNotices.map((n) => n.id);
  if (new Set(ids).size !== ids.length) reasons.add("unverified:duplicate_notice_ids");
  const eventNotices = runNotices.filter((n) => n.source === "event");
  const baselineEvent = eventNotices.filter((n) => n.poll === 1);
  const baselineEnd = polls[0] === undefined ? Number.NaN : Date.parse(polls[0].endedAt);
  const candidates = eventNotices.filter(
    (n) =>
      n.poll >= 2 &&
      n.verified &&
      n.taskSuccessVerified === false &&
      FEED_MAPPED.has(n.kind) &&
      Date.parse(n.occurredAt) >= baselineEnd - BASELINE_TOLERANCE_MS,
  );

  const feed = isRecord(input.feedReport) ? input.feedReport : null;
  if (feed === null || input.feedExitCode === null) {
    reasons.add("error:feed_did_not_produce_a_report");
  } else {
    if (input.feedExitCode !== 0 || feed.ready !== true) {
      const blockers = Array.isArray(feed.blockers)
        ? feed.blockers.filter((b) => typeof b === "string")
        : [];
      reasons.add(`error:feed_not_ready:${blockers.join("+") || `exit_${input.feedExitCode}`}`);
    }
    const ingest = isRecord(feed.ingest) ? feed.ingest : {};
    const rejected = isRecord(ingest.rejected) ? Object.keys(ingest.rejected) : [];
    if (rejected.length > 0) reasons.add("unverified:feed_rejected_lines");
    if (typeof ingest.held === "number" && ingest.held > 0)
      reasons.add("unverified:events_held_for_clock_skew");
    if (typeof ingest.duplicates === "number" && ingest.duplicates > 0) {
      reasons.add("unverified:feed_saw_duplicate_notices");
    }
    if (
      (typeof ingest.malformedLines === "number" && ingest.malformedLines > 0) ||
      (typeof ingest.oversizedLines === "number" && ingest.oversizedLines > 0)
    ) {
      reasons.add("error:feed_found_malformed_lines");
    }
  }

  let matched = 0;
  if (input.feedEventIds === null) {
    reasons.add("error:feed_state_unreadable");
  } else {
    const have = new Set(input.feedEventIds);
    for (const candidate of candidates) {
      if (have.has(`n-${candidate.id}`)) matched += 1;
      else reasons.add("error:event_notice_missing_from_feed");
    }
  }

  const readiness = isRecord(input.readiness) ? input.readiness : null;
  if (readiness === null || input.readinessExitCode === null) {
    reasons.add("error:readiness_did_not_produce_a_report");
  } else if (input.readinessExitCode !== 0 || readiness.ready !== true) {
    const blockers = Array.isArray(readiness.blockers)
      ? readiness.blockers.filter((b) => typeof b === "string")
      : [];
    reasons.add(
      `error:readiness_not_ready:${blockers.join("+") || `exit_${input.readinessExitCode}`}`,
    );
  }

  if (candidates.length === 0) reasons.add("unverified:no_transition_after_baseline");
  if (pollsWithContact < polls.length) reasons.add("error:not_every_poll_made_contact");

  const list = [...reasons].toSorted();
  const outcome: Outcome = list.some((r) => r.startsWith("error:"))
    ? "error"
    : list.length > 0
      ? "unverified"
      : "verified";
  return {
    outcome,
    exitCode:
      outcome === "verified"
        ? EXIT_VERIFIED
        : outcome === "unverified"
          ? EXIT_UNVERIFIED
          : EXIT_ERROR,
    reasons: list.map((r) => r.replace(/^(error|unverified):/u, "")),
    counts: {
      polls: polls.length,
      pollsWithContact,
      noticesTotal: notices.length,
      eventSourceNotices: eventNotices.length,
      baselineEventNotices: baselineEvent.length,
      transitionCandidates: candidates.length,
      transitionsMatchedInFeed: matched,
      reconcileNotices: runNotices.filter((n) => n.source === "reconcile").length,
      monitorStatusNotices: monitorStatus.length,
    },
  };
};
