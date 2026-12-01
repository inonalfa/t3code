import * as crypto from "node:crypto";

import { parseMonitorNotification, type Scope } from "./evidence.ts";
import type { RunEvent, RunState } from "./shadow-input.ts";

/**
 * Turns the event monitor's append-only notification log into the run-event input the Shadow
 * preflight reads. It is a translation with a filter, not a source of truth:
 *
 * - A notification is admitted only by `parseMonitorNotification` (right environment, allowed
 *   project, a verified read, `taskSuccessVerified: false`, from the monitor's own `event` or
 *   `reconcile` source). Titles, summaries and details are never copied: the output has no field
 *   that could carry free text.
 * - A turn report becomes a run state and nothing more. "completed" means the agent's turn ended;
 *   it says nothing about whether the task's goal was met, so nothing here can move a task to Done.
 * - Threads are named by T3's canonical ids and mapped to tasks later, by the preflight, from the
 *   board's own session link or an explicit ownership file. This module never guesses.
 */

const EVENT_ID = /^[A-Za-z0-9:_.-]{1,128}$/u;
const MAX_SEEN = 20_000;
const MAX_EVENTS = 5_000;
const MAX_HELD = 200;
const MAX_LINE_BYTES = 64 * 1024;
/** Server and local clocks differ; an event this far ahead is held, not trusted and not dropped. */
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60_000;
/** A held event still ahead of the clock after this long is a clock fault, not skew. */
export const HELD_EXPIRY_MS = 24 * 3_600_000;

const MONITOR_STATUS_KINDS = new Set([
  "monitor_gap_reconciled",
  "monitor_state_reset",
  "monitor_degraded",
  "monitor_recovered",
  "monitor_auth_required",
  "monitor_protocol_error",
]);

const RUN_STATE: Readonly<Record<string, RunState>> = {
  turn_failed: "failed",
  turn_completed: "completed",
  recovered: "completed",
  // Background work is still open: the run is not finished.
  pending_subagents: "pending",
  // Native fields say background work, a thread wait or a watch holds the thread: still in progress.
  waiting_on_background: "pending",
  // An answered request means the run carries on: this supersedes an earlier "blocked".
  waiting_ended: "pending",
  waiting_for_input: "blocked",
  turn_interrupted: "blocked",
  turn_cancelled: "blocked",
};

export interface HeldEvent {
  readonly event: RunEvent;
  readonly heldSince: string;
}

export const FEED_STATE_VERSION = 2;

export interface FeedState {
  readonly version: 2;
  /** Bytes of the source log already consumed. */
  readonly offset: number;
  /** Fingerprint of the log's first line; a different one means the log was replaced. */
  readonly anchor: string | null;
  /** Fingerprint of the bytes just before the cursor; a mismatch means the log was rewritten under it. */
  readonly tailAnchor: string | null;
  /** The scope this state was built under. A different scope rebuilds from the log. */
  readonly scopeKey: string | null;
  readonly seen: ReadonlyArray<string>;
  readonly events: ReadonlyArray<RunEvent>;
  readonly held: ReadonlyArray<HeldEvent>;
  readonly lastIngestAt: string | null;
  readonly lastEventAt: string | null;
  /** Monitor status notifications seen, by kind; they are health facts, never run events. */
  readonly monitorStatus: Readonly<Record<string, number>>;
}

export const emptyFeedState = (): FeedState => ({
  version: FEED_STATE_VERSION,
  offset: 0,
  anchor: null,
  tailAnchor: null,
  scopeKey: null,
  seen: [],
  events: [],
  held: [],
  lastIngestAt: null,
  lastEventAt: null,
  monitorStatus: {},
});

export interface IngestReport {
  readonly linesRead: number;
  readonly accepted: number;
  readonly duplicates: number;
  readonly released: number;
  readonly held: number;
  readonly heldExpired: number;
  readonly malformedLines: number;
  readonly oversizedLines: number;
  readonly rejected: Readonly<Record<string, number>>;
  readonly monitorStatus: Readonly<Record<string, number>>;
}

const bump = (counts: Record<string, number>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const byTime = (a: RunEvent, b: RunEvent) =>
  Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.id.localeCompare(b.id);

/**
 * Applies complete lines (one JSON object each, no trailing newline) to the state. Pure: the clock
 * is an argument, and the input state is not changed.
 */
export const ingestLines = (
  state: FeedState,
  lines: ReadonlyArray<string>,
  scope: Scope,
  now: Date,
): { readonly state: FeedState; readonly report: IngestReport } => {
  const seen = new Set(state.seen);
  const events = new Map(state.events.map((event) => [event.id, event]));
  const rejected: Record<string, number> = {};
  const monitorStatus: Record<string, number> = { ...state.monitorStatus };
  let held: Array<HeldEvent> = [...state.held];
  const counts = {
    accepted: 0,
    duplicates: 0,
    released: 0,
    held: 0,
    heldExpired: 0,
    malformed: 0,
    oversized: 0,
  };
  const horizon = now.getTime() + CLOCK_SKEW_TOLERANCE_MS;

  const admit = (event: RunEvent) => {
    if (events.has(event.id)) {
      counts.duplicates += 1;
      return;
    }
    events.set(event.id, event);
  };

  // Events held for skew come first, so a later line sees them as already known.
  const stillHeld: Array<HeldEvent> = [];
  for (const entry of held) {
    if (Date.parse(entry.event.occurredAt) <= horizon) {
      admit(entry.event);
      counts.released += 1;
    } else if (now.getTime() - Date.parse(entry.heldSince) > HELD_EXPIRY_MS) {
      counts.heldExpired += 1;
    } else {
      stillHeld.push(entry);
    }
  }
  held = stillHeld;

  for (const line of lines) {
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      counts.oversized += 1;
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      counts.malformed += 1;
      continue;
    }
    if (!isRecord(raw)) {
      counts.malformed += 1;
      continue;
    }
    if (typeof raw.kind === "string" && MONITOR_STATUS_KINDS.has(raw.kind)) {
      // A status line from another environment or one that claims success is not the monitor's.
      if (raw.environmentId === scope.environmentId && raw.taskSuccessVerified === false) {
        bump(monitorStatus, raw.kind);
      } else {
        bump(rejected, "status_line_not_from_this_monitor");
      }
      continue;
    }
    const admitted = parseMonitorNotification(raw, scope);
    if (!admitted.ok) {
      bump(rejected, admitted.reason);
      continue;
    }
    const { evidence } = admitted;
    // A bare "waiting" is not a person asked. Only an explicit request may block; a waiting the monitor
    // could not classify yields no run event at all.
    if (evidence.kind === "waiting_for_input" && !evidence.explicitRequest) {
      bump(rejected, "waiting_without_explicit_request");
      continue;
    }
    // A watched pull request alone does not show work is under way, and an unknown basis shows nothing:
    // only awaited tasks or a thread wait may say the run is still in progress.
    if (
      evidence.kind === "waiting_on_background" &&
      evidence.waitBasis !== "background_tasks" &&
      evidence.waitBasis !== "thread_wait"
    ) {
      bump(rejected, "waiting_on_watch_or_unstated_basis");
      continue;
    }
    if (evidence.kind === "waiting_ended" && !evidence.resumed) {
      bump(rejected, "waiting_ended_not_resumed");
      continue;
    }
    if (evidence.kind === "waiting_unclassified") {
      bump(rejected, "waiting_unclassified");
      continue;
    }
    const runState = RUN_STATE[evidence.kind];
    const id = `n-${evidence.notificationId}`;
    if (
      runState === undefined ||
      !EVENT_ID.test(id) ||
      !/^[A-Za-z0-9:_.-]{1,200}$/u.test(evidence.threadId)
    ) {
      bump(rejected, "id_not_representable");
      continue;
    }
    if (seen.has(id) || events.has(id) || held.some((entry) => entry.event.id === id)) {
      counts.duplicates += 1;
      continue;
    }
    seen.add(id);
    const event: RunEvent = {
      id,
      threadId: evidence.threadId,
      runState,
      occurredAt: new Date(Date.parse(evidence.occurredAt)).toISOString(),
    };
    if (Date.parse(event.occurredAt) > horizon) {
      if (held.length >= MAX_HELD) bump(rejected, "held_events_full");
      else {
        held.push({ event, heldSince: now.toISOString() });
        counts.held += 1;
      }
      continue;
    }
    admit(event);
    counts.accepted += 1;
  }

  const kept = [...events.values()].toSorted(byTime).slice(-MAX_EVENTS);
  const seenList = [...seen, ...kept.map((event) => event.id)];
  const uniqueSeen = [...new Set(seenList)].slice(-MAX_SEEN);
  const last = kept.at(-1);
  return {
    state: {
      version: FEED_STATE_VERSION,
      offset: state.offset,
      anchor: state.anchor,
      tailAnchor: state.tailAnchor,
      scopeKey: state.scopeKey,
      seen: uniqueSeen,
      events: kept,
      held,
      lastIngestAt: now.toISOString(),
      lastEventAt: last?.occurredAt ?? state.lastEventAt,
      monitorStatus,
    },
    report: {
      linesRead: lines.length,
      accepted: counts.accepted,
      duplicates: counts.duplicates,
      released: counts.released,
      held: held.length,
      heldExpired: counts.heldExpired,
      malformedLines: counts.malformed,
      oversizedLines: counts.oversized,
      rejected,
      monitorStatus,
    },
  };
};

/** The file the Shadow preflight reads. Only plain facts; the schema has no place for free text. */
/** How long a thread's latest evidence may be a "blocked" before it is reported as an unresolved, stale ask. */
export const BLOCKED_STALE_MS = 48 * 3_600_000;

/**
 * Threads whose LATEST evidence is a blocked run older than the limit. Such a run is never dropped: dropping
 * it would let an older "pending" for the same thread become the latest state and move a task. It stays in
 * the output, where the preflight keeps reporting it, and is counted here so readiness can say so. A newer
 * verified state for the thread supersedes it, and an event ahead of the clock is never stale.
 */
export const staleBlockedThreads = (events: ReadonlyArray<RunEvent>, now: Date): number => {
  const latest = new Map<string, RunEvent>();
  for (const event of events) {
    const previous = latest.get(event.threadId);
    if (previous === undefined || byTime(previous, event) < 0) latest.set(event.threadId, event);
  }
  let count = 0;
  for (const event of latest.values()) {
    if (
      event.runState === "blocked" &&
      now.getTime() - Date.parse(event.occurredAt) > BLOCKED_STALE_MS
    ) {
      count += 1;
    }
  }
  return count;
};

export const toEventsFile = (events: ReadonlyArray<RunEvent>, synthetic: boolean) => ({
  version: 1 as const,
  ...(synthetic ? { synthetic: true as const } : {}),
  events,
});

/** What the state was built under. Changing any part means earlier decisions no longer apply. */
export const scopeKeyOf = (scope: Scope): string =>
  crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        scope.environmentId,
        scope.allowedProjectIds.toSorted(),
        scope.excludedProjectIds.toSorted(),
        scope.excludedThreadIds.toSorted(),
      ]),
    )
    .digest("hex")
    .slice(0, 32);

export const scopeFrom = (input: {
  readonly environmentId: string;
  readonly allowedProjectIds: ReadonlyArray<string>;
  readonly excludedProjectIds?: ReadonlyArray<string>;
  readonly excludedThreadIds?: ReadonlyArray<string>;
}): Scope => ({
  environmentId: input.environmentId,
  allowedProjectIds: input.allowedProjectIds,
  excludedProjectIds: input.excludedProjectIds ?? [],
  excludedThreadIds: input.excludedThreadIds ?? [],
});

const KEYS = new Set([
  "version",
  "offset",
  "anchor",
  "tailAnchor",
  "scopeKey",
  "seen",
  "events",
  "held",
  "lastIngestAt",
  "lastEventAt",
  "monitorStatus",
]);
const EVENT_KEYS = new Set(["id", "threadId", "runState", "occurredAt"]);
const RUN_STATES = new Set(["pending", "blocked", "completed", "failed"]);
const isEvent = (value: unknown): value is RunEvent =>
  isRecord(value) &&
  Object.keys(value).every((key) => EVENT_KEYS.has(key)) &&
  typeof value.id === "string" &&
  EVENT_ID.test(value.id) &&
  typeof value.threadId === "string" &&
  typeof value.runState === "string" &&
  RUN_STATES.has(value.runState) &&
  typeof value.occurredAt === "string" &&
  Number.isFinite(Date.parse(value.occurredAt));

/** Strict: a state file that is not exactly this shape is treated as corrupt by the caller. */
export const parseFeedState = (raw: unknown): FeedState | undefined => {
  if (!isRecord(raw) || raw.version !== FEED_STATE_VERSION) return undefined;
  if (!Object.keys(raw).every((key) => KEYS.has(key))) return undefined;
  const {
    offset,
    anchor,
    tailAnchor,
    scopeKey,
    seen,
    events,
    held,
    lastIngestAt,
    lastEventAt,
    monitorStatus,
  } = raw;
  if (
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (anchor !== null && typeof anchor !== "string") ||
    (tailAnchor !== null && typeof tailAnchor !== "string") ||
    (scopeKey !== null && typeof scopeKey !== "string") ||
    !Array.isArray(seen) ||
    !seen.every((id) => typeof id === "string" && EVENT_ID.test(id)) ||
    !Array.isArray(events) ||
    !events.every(isEvent) ||
    !Array.isArray(held) ||
    !held.every(
      (entry) =>
        isRecord(entry) &&
        isEvent(entry.event) &&
        typeof entry.heldSince === "string" &&
        Number.isFinite(Date.parse(entry.heldSince)),
    ) ||
    (lastIngestAt !== null && typeof lastIngestAt !== "string") ||
    (lastEventAt !== null && typeof lastEventAt !== "string") ||
    !isRecord(monitorStatus) ||
    !Object.values(monitorStatus).every((count) => typeof count === "number")
  ) {
    return undefined;
  }
  return {
    version: FEED_STATE_VERSION,
    offset,
    anchor,
    tailAnchor,
    scopeKey,
    seen: seen as ReadonlyArray<string>,
    events: events as ReadonlyArray<RunEvent>,
    held: held as ReadonlyArray<HeldEvent>,
    lastIngestAt,
    lastEventAt,
    monitorStatus: monitorStatus as Readonly<Record<string, number>>,
  };
};
