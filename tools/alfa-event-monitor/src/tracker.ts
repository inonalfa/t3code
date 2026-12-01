import type { Milestone, Phase, RunOutcome, ThreadSnapshot, ThreadState } from "./types.ts";

const MAX_RESOLVED = 50;
const SETTLED_STATUSES = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
]);
const RUNNING_STATUSES = new Set(["preparing", "queued", "starting", "running"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
// An id is short, printable and one line: it is stored, hashed and shown, so it is bounded here.
const ID = /^[^\p{Cc}]{1,200}$/u;
const text = (value: unknown): string | undefined =>
  typeof value === "string" && ID.test(value) ? value : undefined;

/** Accepts only the three milestone shapes the monitor polls for; anything else is skipped. */
export const parseMilestone = (data: unknown): Milestone | null => {
  if (!isObject(data)) return null;
  const id = text(data.id);
  const occurredAt = text(data.occurredAt);
  const projectId = text(data.projectId);
  const threadId = text(data.threadId);
  if (
    id === undefined ||
    occurredAt === undefined ||
    projectId === undefined ||
    threadId === undefined ||
    Number.isNaN(Date.parse(occurredAt))
  ) {
    return null;
  }
  const base = {
    id,
    occurredAt,
    projectId,
    threadId,
    isSubagentChild: data.isSubagentChild === true,
  };
  const kind = data.kind === "approval" ? "approval" : "user_input";
  switch (data.type) {
    case "thread.run_settled": {
      const runId = text(data.runId);
      const outcome = data.outcome;
      if (
        runId === undefined ||
        (outcome !== "completed" &&
          outcome !== "failed" &&
          outcome !== "interrupted" &&
          outcome !== "cancelled")
      ) {
        return null;
      }
      return { ...base, type: "thread.run_settled", runId, outcome };
    }
    case "thread.needs_input": {
      const requestId = text(data.requestId);
      return requestId === undefined
        ? null
        : { ...base, type: "thread.needs_input", requestId, kind };
    }
    case "thread.input_resolved": {
      const requestId = text(data.requestId);
      const resolution = data.resolution;
      if (
        requestId === undefined ||
        (resolution !== "resolved" && resolution !== "expired" && resolution !== "cancelled")
      ) {
        return null;
      }
      return { ...base, type: "thread.input_resolved", requestId, kind, resolution };
    }
    default:
      return null;
  }
};

export const newThread = (threadId: string, projectId: string): ThreadState => ({
  threadId,
  projectId,
  phase: "unknown",
  lastRun: null,
  openRequests: [],
  resolvedRequests: [],
  running: false,
  pendingTasks: 0,
  failedRunId: null,
  paused: false,
});

const phaseOf = (state: Omit<ThreadState, "phase">): Phase => {
  if (state.openRequests.length > 0) return "waiting_for_input";
  if (state.running) return "running";
  switch (state.lastRun?.outcome) {
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "cancelled":
      return "cancelled";
    case "completed":
      return state.pendingTasks > 0 ? "completed_pending_work" : "turn_completed";
    case undefined:
      return "unknown";
  }
};

export const withPhase = (state: Omit<ThreadState, "phase">): ThreadState => ({
  ...state,
  phase: phaseOf(state),
});

export interface EventEffect {
  readonly state: ThreadState;
  /** An older settle than the one already applied: reported if it failed, never allowed to rewind. */
  readonly stale: boolean;
  /** A need whose resolution was seen first: nothing waits. */
  readonly alreadyResolved: boolean;
  /** The run before this one failed and this one completed. */
  readonly recovered: boolean;
}

export const applyEvent = (previous: ThreadState | undefined, event: Milestone): EventEffect => {
  const prev = previous ?? newThread(event.threadId, event.projectId);
  switch (event.type) {
    case "thread.run_settled": {
      const stale =
        prev.lastRun !== null &&
        prev.lastRun.at !== null &&
        Date.parse(event.occurredAt) < Date.parse(prev.lastRun.at);
      if (stale) return { state: prev, stale: true, alreadyResolved: false, recovered: false };
      const recovered =
        event.outcome === "completed" &&
        prev.failedRunId !== null &&
        prev.failedRunId !== event.runId;
      const failedRunId =
        event.outcome === "failed"
          ? event.runId
          : event.outcome === "completed"
            ? null
            : prev.failedRunId;
      return {
        state: withPhase({
          ...prev,
          lastRun: { runId: event.runId, outcome: event.outcome, at: event.occurredAt },
          running: false,
          failedRunId,
        }),
        stale: false,
        alreadyResolved: false,
        recovered,
      };
    }
    case "thread.needs_input": {
      if (prev.resolvedRequests.includes(event.requestId)) {
        return { state: prev, stale: false, alreadyResolved: true, recovered: false };
      }
      const openRequests = prev.openRequests.includes(event.requestId)
        ? prev.openRequests
        : [...prev.openRequests, event.requestId];
      return {
        state: withPhase({ ...prev, openRequests }),
        stale: false,
        alreadyResolved: false,
        recovered: false,
      };
    }
    case "thread.input_resolved": {
      const resolvedRequests = [...prev.resolvedRequests, event.requestId].slice(-MAX_RESOLVED);
      return {
        state: withPhase({
          ...prev,
          resolvedRequests,
          openRequests: prev.openRequests.filter((id) => id !== event.requestId),
        }),
        stale: false,
        alreadyResolved: false,
        recovered: false,
      };
    }
  }
};

export interface SnapshotEffect {
  readonly state: ThreadState;
  readonly firstSight: boolean;
  /** A read confirmed an open approval or question that was not already known. */
  readonly becameWaiting: boolean;
  /** The thread's status is `waiting` but no open request is known: background work, a watch, or unknown. */
  readonly waitingWithoutRequest: boolean;
  /** A request an event or an earlier read named is gone, and the thread is running again. */
  readonly requestEnded: string | null;
  /** A run settled that no event told of. */
  readonly newSettle: { readonly runId: string; readonly outcome: string } | null;
  readonly recovered: boolean;
  /** The turn completed with work pending and none is now. */
  readonly pendingCleared: boolean;
}

/**
 * Applies what a read of the thread says. Reads are the truth: they close requests and runs
 * whose events never arrived.
 */
export const applySnapshot = (
  previous: ThreadState | undefined,
  snapshot: ThreadSnapshot,
): SnapshotEffect => {
  const prev = previous ?? newThread(snapshot.threadId, snapshot.projectId);
  const waiting = snapshot.status === "waiting";
  const settled = SETTLED_STATUSES.has(snapshot.status);
  // Only read when `settled`, where the status is one of the four outcomes or `rolled_back`.
  const outcome = (snapshot.status === "rolled_back" ? "cancelled" : snapshot.status) as RunOutcome;
  const runId = snapshot.latestRunId;
  const isNewSettle = settled && runId !== null && prev.lastRun?.runId !== runId;
  const lastRun = isNewSettle ? { runId, outcome, at: null } : prev.lastRun;
  const recovered = isNewSettle && outcome === "completed" && prev.failedRunId !== null;
  const failedRunId = !isNewSettle
    ? prev.failedRunId
    : outcome === "failed"
      ? runId
      : outcome === "completed"
        ? null
        : prev.failedRunId;
  // `status: "waiting"` also means awaited background work, so it never says a person is asked.
  // Only a request an event named, or a read's own count of open requests, does. An entry an earlier
  // version made up from the status alone (`reconciled:`) is dropped, not trusted.
  const named = prev.openRequests.filter((id) => !id.startsWith("reconciled:"));
  const requestCount = snapshot.pendingRequestCount;
  const openRequests = !waiting
    ? []
    : requestCount === null
      ? named
      : requestCount > 0
        ? named.length > 0
          ? named
          : [`read-confirmed:${runId ?? snapshot.threadId}`]
        : [];
  const next = withPhase({
    ...prev,
    projectId: snapshot.projectId || prev.projectId,
    lastRun,
    openRequests,
    running: RUNNING_STATUSES.has(snapshot.status),
    pendingTasks: snapshot.pendingBackgroundTasks.length,
    failedRunId,
    paused: snapshot.snoozed || snapshot.archived,
  });
  return {
    state: next,
    firstSight: previous === undefined,
    // New when no request was already named by an event or an earlier read, whatever the old phase says.
    becameWaiting: openRequests.length > 0 && named.length === 0,
    waitingWithoutRequest: waiting && openRequests.length === 0,
    requestEnded:
      previous !== undefined &&
      named.length > 0 &&
      openRequests.length === 0 &&
      RUNNING_STATUSES.has(snapshot.status)
        ? named[0]!
        : null,
    newSettle: isNewSettle && previous !== undefined ? { runId, outcome } : null,
    recovered: recovered && previous !== undefined,
    pendingCleared:
      prev.phase === "completed_pending_work" &&
      next.phase === "turn_completed" &&
      prev.lastRun?.runId === next.lastRun?.runId,
  };
};
