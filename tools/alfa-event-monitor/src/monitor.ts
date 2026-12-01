import * as crypto from "node:crypto";

import { backoffDelay, type BackoffOptions } from "./backoff.ts";
import { McpFailure, type McpClient } from "./client.ts";
import type { Logger } from "./log.ts";
import type { StateStore } from "./store.ts";
import { applyEvent, applySnapshot, newThread, parseMilestone, withPhase } from "./tracker.ts";
import {
  POLLED_TYPES,
  type Milestone,
  type Notification,
  type NotificationAdapter,
  type NotificationKind,
  type PersistedState,
  type Severity,
  type ThreadSnapshot,
  type ThreadState,
} from "./types.ts";

const LINK_ENVIRONMENT = /^t3-thread:\/\/v2\/([0-9a-f-]{36})\//u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MAX_SEEN = 10_000;
const MAX_OUTBOX = 500;
const MAX_PAGES = 20;
const MAX_POLL_EVENTS = 1_000;
const MAX_DELIVERY_ATTEMPTS = 8;
const MAX_DEAD_LETTERS = 100;

export interface MonitorConfig {
  readonly environmentId: string;
  /** Required and never defaulted: a project not named here is never polled, listed or read. */
  readonly projectIds: ReadonlyArray<string>;
  readonly excludeThreadIds: ReadonlyArray<string>;
  readonly reconcileIntervalMs: number;
  readonly minPollMs: number;
  readonly maxPollMs: number;
  readonly degradedAfterFailures: number;
  readonly backoff: BackoffOptions;
}

export interface MonitorDeps {
  readonly config: MonitorConfig;
  readonly client: McpClient;
  readonly store: StateStore;
  readonly adapter: NotificationAdapter;
  readonly log: Logger;
  readonly now: () => Date;
  readonly random: () => number;
}

export interface CycleResult {
  readonly halted: boolean;
  /** True only when every poll (and any due reconcile) completed: not halted, not a transient failure. */
  readonly ok: boolean;
  readonly delayMs: number;
}

const OUTCOME_KIND = {
  failed: "turn_failed",
  interrupted: "turn_interrupted",
  cancelled: "turn_cancelled",
} as const;

const SEVERITY: Record<NotificationKind, Severity> = {
  turn_completed: "info",
  pending_subagents: "info",
  turn_failed: "alert",
  turn_interrupted: "attention",
  turn_cancelled: "attention",
  waiting_for_input: "attention",
  waiting_on_background: "info",
  waiting_unclassified: "info",
  waiting_ended: "info",
  recovered: "info",
  monitor_gap_reconciled: "info",
  monitor_state_reset: "alert",
  monitor_degraded: "alert",
  monitor_recovered: "info",
  monitor_auth_required: "alert",
  monitor_protocol_error: "alert",
};

export const createMonitor = (deps: MonitorDeps) => {
  const { config, client, store, adapter, log, now, random } = deps;
  const projects = new Set(config.projectIds);
  const excluded = new Set(config.excludeThreadIds);
  if (projects.size === 0) {
    throw new Error("At least one project id must be named; the monitor has no default scope.");
  }

  let state: PersistedState = store.load();
  const seen = new Set(state.seen);
  let outbox: Array<Notification> = [...state.outbox];
  let threads: Record<string, ThreadState> = { ...state.threads };
  let cursors: Record<string, string | null> = { ...state.cursors };
  // A halt ended the last process; starting again is the person saying the cause is fixed.
  let health: PersistedState["health"] =
    state.health.status === "halted"
      ? { status: "ok", consecutiveFailures: 0, haltedReason: null }
      : state.health;
  let deadLetters: Array<Notification> = [...state.deadLetters];
  let attempts: Record<string, number> = { ...state.attempts };
  let stateReset = state.stateReset;
  let dropped = state.droppedNotifications;
  let lastReconcileAt = state.lastReconcileAt;
  let lastPollOkAt = state.lastPollOkAt;
  const counters = { duplicates: 0, skipped: 0, stale: 0, gaps: 0 };

  const persist = () => {
    while (seen.size > MAX_SEEN) seen.delete(seen.values().next().value!);
    state = {
      version: 1,
      environmentId: config.environmentId,
      cursors,
      seen: [...seen],
      threads,
      outbox,
      deadLetters,
      attempts,
      stateReset,
      droppedNotifications: dropped,
      lastReconcileAt,
      lastPollOkAt,
      health,
    };
    store.save(state);
  };

  const idOf = (key: string) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 24);

  /** Queues a notification once per key; the key says what happened, not how it was learned. */
  const enqueue = (
    key: string,
    notification: Omit<
      Notification,
      "id" | "environmentId" | "taskSuccessVerified" | "severity" | "titleUntrusted"
    > & {
      readonly severity?: Severity;
    },
  ) => {
    const marker = `n:${key}`;
    if (seen.has(marker)) return;
    seen.add(marker);
    outbox.push({
      ...notification,
      ...(notification.title === null ? {} : { titleUntrusted: true as const }),
      id: idOf(key),
      environmentId: config.environmentId,
      severity: notification.severity ?? SEVERITY[notification.kind],
      taskSuccessVerified: false,
    });
    if (outbox.length > MAX_OUTBOX) {
      // Informational news goes first; a failure or a question is kept as long as possible.
      const at = outbox.findIndex((item) => item.severity === "info");
      outbox.splice(at === -1 ? 0 : at, 1);
      dropped += 1;
      log.warn("outbox_overflow", { dropped });
    }
  };

  const enqueueMonitor = (
    kind: NotificationKind,
    summary: string,
    detail?: Notification["detail"],
  ) =>
    enqueue(`monitor|${kind}|${now().getTime()}`, {
      kind,
      threadId: null,
      projectId: null,
      runId: null,
      title: null,
      summary,
      occurredAt: now().toISOString(),
      source: "monitor",
      ...(detail === undefined ? {} : { detail }),
    });

  const deliverOne = async (notification: Notification): Promise<boolean> => {
    try {
      await adapter.deliver(notification);
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Delivers in order. A notification the adapter keeps refusing blocks the queue only until the
   * adapter is shown to work: once the one behind it is accepted, the refused one is set aside
   * as a dead letter (kept in the state file) so a poison message cannot silence everything after it.
   */
  const flush = async () => {
    while (outbox.length > 0) {
      const next = outbox[0]!;
      if (await deliverOne(next)) {
        outbox = outbox.slice(1);
        delete attempts[next.id];
        persist();
        continue;
      }
      attempts = { ...attempts, [next.id]: (attempts[next.id] ?? 0) + 1 };
      log.warn("delivery_failed", { adapter: adapter.name, pending: outbox.length });
      const poisoned = (attempts[next.id] ?? 0) >= MAX_DELIVERY_ATTEMPTS && outbox.length > 1;
      if (!poisoned || !(await deliverOne(outbox[1]!))) {
        persist();
        return;
      }
      deadLetters = [...deadLetters, next].slice(-MAX_DEAD_LETTERS);
      delete attempts[next.id];
      delete attempts[outbox[1]!.id];
      outbox = outbox.slice(2);
      log.error("dead_lettered", { id: next.id, kind: next.kind });
      persist();
    }
  };

  const inScope = (projectId: string, threadId: string) =>
    projects.has(projectId) && !excluded.has(threadId);

  const verify = async (threadId: string): Promise<ThreadSnapshot | null> => {
    try {
      return await client.readThread(threadId);
    } catch (error) {
      // A grant or a protocol that is wrong stays wrong; a read that merely failed is skipped.
      if (error instanceof McpFailure && error.kind !== "transient") throw error;
      log.warn("verify_skipped", { threadId });
      return null;
    }
  };

  const settledKind = (
    outcome: "completed" | "failed" | "interrupted" | "cancelled",
    recovered: boolean,
    pendingTasks: number,
  ): NotificationKind =>
    outcome === "completed"
      ? recovered
        ? "recovered"
        : pendingTasks > 0
          ? "pending_subagents"
          : "turn_completed"
      : OUTCOME_KIND[outcome];

  const settleSummary = (kind: NotificationKind, pendingTasks: number): string => {
    switch (kind) {
      case "turn_failed":
        return "Run failed.";
      case "turn_interrupted":
        return "Run was interrupted.";
      case "turn_cancelled":
        return "Run was cancelled.";
      case "recovered":
        return "Run completed after an earlier failure. The turn ended; the task result is not verified.";
      case "pending_subagents":
        return `Turn completed but ${pendingTasks} background task(s) are still pending. Not done yet.`;
      default:
        return "Turn completed. The turn ended without error; the task result is not verified.";
    }
  };

  const processEvent = async (eventId: string, data: unknown) => {
    const milestone: Milestone | null = parseMilestone(data);
    if (milestone === null) {
      counters.skipped += 1;
      log.warn("event_skipped", { eventId });
      return;
    }
    if (milestone.isSubagentChild || !inScope(milestone.projectId, milestone.threadId)) return;
    const subject = milestone.type === "thread.run_settled" ? milestone.runId : milestone.requestId;
    const key = `e:${config.environmentId}|${milestone.threadId}|${subject}|${eventId}`;
    if (seen.has(key)) {
      counters.duplicates += 1;
      return;
    }
    const wasOpen =
      milestone.type === "thread.input_resolved" &&
      threads[milestone.threadId]?.openRequests.includes(milestone.requestId) === true;
    const effect = applyEvent(threads[milestone.threadId], milestone);
    let next = effect.state;
    if (effect.stale) counters.stale += 1;

    const snapshot =
      milestone.type === "thread.input_resolved" && !wasOpen
        ? null
        : await verify(milestone.threadId);
    if (snapshot !== null) {
      next = withPhase({
        ...next,
        pendingTasks: snapshot.pendingBackgroundTasks.length,
        paused: snapshot.snoozed || snapshot.archived,
      });
    }
    // Marked only now: a halt while verifying leaves the event to be replayed, not lost.
    seen.add(key);
    threads[milestone.threadId] = next;
    if (next.paused) return;

    const common = {
      threadId: milestone.threadId,
      projectId: milestone.projectId,
      title: snapshot?.title ?? null,
      occurredAt: milestone.occurredAt,
      source: "event" as const,
      verified: snapshot !== null,
    };
    if (milestone.type === "thread.run_settled") {
      // A late failure is still news; a late success is not, and neither moves the thread back.
      if (effect.stale && milestone.outcome === "completed") return;
      const kind = settledKind(milestone.outcome, effect.recovered, next.pendingTasks);
      enqueue(`${config.environmentId}|${milestone.threadId}|${milestone.runId}|${kind}`, {
        ...common,
        kind,
        runId: milestone.runId,
        summary: settleSummary(kind, next.pendingTasks),
        ...(effect.stale ? { detail: { late: true } } : {}),
      });
    } else if (milestone.type === "thread.input_resolved" && wasOpen) {
      // The request that made the thread "waiting for a person" is over; whoever tracks it must not
      // keep showing it as open. Only an answered request means the run carries on.
      enqueue(
        `${config.environmentId}|${milestone.threadId}|${milestone.requestId}|waiting_ended`,
        {
          ...common,
          kind: "waiting_ended",
          runId: next.lastRun?.runId ?? null,
          summary:
            milestone.resolution === "resolved"
              ? "The open request was answered. The run continues; not finished."
              : "The open request ended without an answer. The run's outcome is not known from this.",
          detail: { resolution: milestone.resolution },
        },
      );
    } else if (milestone.type === "thread.needs_input" && !effect.alreadyResolved) {
      enqueue(
        `${config.environmentId}|${milestone.threadId}|${milestone.requestId}|waiting_for_input`,
        {
          ...common,
          kind: "waiting_for_input",
          runId: next.lastRun?.runId ?? null,
          summary: `Waiting for a person (${milestone.kind === "approval" ? "approval" : "answer"}). Not failed.`,
          detail: { requestKind: milestone.kind, requestBasis: "needs_input_event" },
        },
      );
    }
  };

  /** Compares every in-scope thread with what the monitor believes. Returns the threads seen. */
  const reconcile = async (reason: "startup" | "gap" | "periodic") => {
    const at = now().toISOString();
    const listed = new Set<string>();
    let complete = true;
    for (const projectId of config.projectIds) {
      let cursor: number | undefined;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await client.listThreads({
          projectId,
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const snapshot of result.threads) {
          if (
            snapshot.isSubagentChild ||
            !inScope(snapshot.projectId || projectId, snapshot.threadId)
          ) {
            continue;
          }
          listed.add(snapshot.threadId);
          // Only the documented link form names its environment. A row that names another one is from
          // a different server than the one this state belongs to.
          const linkedEnvironment =
            snapshot.link === null ? null : LINK_ENVIRONMENT.exec(snapshot.link)?.[1];
          if (
            linkedEnvironment !== undefined &&
            linkedEnvironment !== null &&
            UUID.test(config.environmentId) &&
            linkedEnvironment !== config.environmentId
          ) {
            throw new McpFailure("protocol", "environment_id_mismatch", "environment differs");
          }
          // A list row cannot say whether a person is asked, only a read can. Without one, a
          // `waiting` status is classified as nothing.
          let row = snapshot;
          let read = snapshot.pendingRequestCount !== null;
          if (snapshot.status === "waiting" && !read && !snapshot.snoozed && !snapshot.archived) {
            const detailed = await verify(snapshot.threadId);
            if (detailed !== null && detailed.pendingRequestCount !== null) {
              row = {
                ...snapshot,
                pendingRequestCount: detailed.pendingRequestCount,
                blockedOnThreadWait: detailed.blockedOnThreadWait,
                watchedPullRequests: detailed.watchedPullRequests ?? snapshot.watchedPullRequests,
                pendingBackgroundTasks: detailed.pendingBackgroundTasks,
              };
              read = true;
            }
          }
          const effect = applySnapshot(threads[snapshot.threadId], row);
          threads[snapshot.threadId] = effect.state;
          if (effect.state.paused) continue;
          const common = {
            threadId: snapshot.threadId,
            projectId: snapshot.projectId,
            title: snapshot.title,
            occurredAt: at,
            source: "reconcile" as const,
            verified: true,
          };
          const runId = effect.state.lastRun?.runId ?? snapshot.latestRunId;
          if (effect.becameWaiting) {
            // A distinct key from earlier versions, whose reconcile notice was a guess from the status.
            enqueue(
              `${config.environmentId}|${snapshot.threadId}|${runId ?? "none"}|read-confirmed|waiting_for_input`,
              {
                ...common,
                kind: "waiting_for_input",
                runId,
                summary: "Waiting for a person: an approval or question is open. Not failed.",
                detail: {
                  requestBasis: "pending_request_count",
                  pendingRequests: row.pendingRequestCount,
                },
              },
            );
          } else if (effect.requestEnded !== null) {
            enqueue(
              `${config.environmentId}|${snapshot.threadId}|${effect.requestEnded}|waiting_ended`,
              {
                ...common,
                kind: "waiting_ended",
                runId,
                summary: "The open request is gone and the thread is running again; not finished.",
                detail: { resolution: "observed_running" },
              },
            );
          } else if (effect.waitingWithoutRequest && read && !effect.firstSight) {
            const basis = row.blockedOnThreadWait
              ? "thread_wait"
              : row.pendingBackgroundTasks.length > 0
                ? "background_tasks"
                : (row.watchedPullRequests ?? 0) > 0
                  ? "pull_request_watch"
                  : null;
            const kind = basis === null ? "waiting_unclassified" : "waiting_on_background";
            enqueue(`${config.environmentId}|${snapshot.threadId}|${runId ?? "none"}|${kind}`, {
              ...common,
              kind,
              runId,
              summary:
                basis === null
                  ? "Waiting for a reason T3 does not state. No person is confirmed to be asked; no action needed."
                  : "Waiting on background work or a watch. No person is asked; no action needed.",
              detail: { basis: basis ?? "unknown", pendingRequests: 0 },
            });
          }
          if (effect.newSettle !== null) {
            const outcome = effect.state.lastRun!.outcome;
            const kind = settledKind(outcome, effect.recovered, effect.state.pendingTasks);
            enqueue(
              `${config.environmentId}|${snapshot.threadId}|${effect.newSettle.runId}|${kind}`,
              {
                ...common,
                kind,
                runId: effect.newSettle.runId,
                summary: settleSummary(kind, effect.state.pendingTasks),
              },
            );
          }
          if (effect.pendingCleared) {
            enqueue(`${config.environmentId}|${snapshot.threadId}|${runId}|turn_completed`, {
              ...common,
              kind: "turn_completed",
              runId,
              summary: settleSummary("turn_completed", 0),
            });
          }
        }
        if (result.nextCursor === null) break;
        if (page === MAX_PAGES - 1) complete = false;
        cursor = result.nextCursor;
      }
    }
    // A thread no longer listed was archived, snoozed or removed; it is not followed silently.
    // When paging stopped early, an unlisted thread may only be unread, so none is forgotten.
    if (complete) {
      for (const id of Object.keys(threads)) {
        if (!listed.has(id)) delete threads[id];
      }
    } else {
      log.warn("reconcile_incomplete", { listed: listed.size });
    }
    lastReconcileAt = at;
    log.info("reconciled", { reason, threads: listed.size });
  };

  const pollType = async (type: (typeof POLLED_TYPES)[number]) => {
    let gap = false;
    let nextPollMs = config.maxPollMs;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const before = cursors[type] ?? null;
      const result = await client.pollEvents({
        name: type,
        cursor: before,
        projectIds: config.projectIds,
        maxEvents: MAX_POLL_EVENTS,
      });
      // With no cursor the poll starts from now, so there is nothing to have missed.
      if (before !== null && result.truncated) gap = true;
      for (const event of result.events) await processEvent(event.eventId, event.data);
      cursors = { ...cursors, [type]: result.cursor };
      persist();
      await flush();
      nextPollMs = Math.min(nextPollMs, result.nextPollMs);
      if (!result.hasMore) break;
    }
    return { gap, nextPollMs };
  };

  const recoverHealth = () => {
    if (health.status === "degraded") {
      enqueueMonitor("monitor_recovered", "Monitoring resumed after an outage.");
    }
    health = { status: "ok", consecutiveFailures: 0, haltedReason: null };
  };

  const halt = async (
    kind: "monitor_auth_required" | "monitor_protocol_error",
    failure: McpFailure,
  ) => {
    health = {
      status: "halted",
      consecutiveFailures: health.consecutiveFailures,
      haltedReason: failure.code,
    };
    enqueueMonitor(
      kind,
      kind === "monitor_auth_required"
        ? "The MCP credential was rejected or expired. Monitoring stopped; a person must issue a new read-only sign-in."
        : "The server rejected the monitor's request. Monitoring stopped; the event protocol or URL needs checking.",
      { code: failure.code },
    );
    persist();
    await flush();
    log.error("halted", { code: failure.code });
  };

  /** One pass over the three event types, then reconciliation if one is due. */
  const cycle = async (): Promise<CycleResult> => {
    if (health.status === "halted") return { halted: true, ok: false, delayMs: config.maxPollMs };
    try {
      if (stateReset) {
        stateReset = false;
        enqueueMonitor(
          "monitor_state_reset",
          "The monitor's saved state was unusable and was set aside. Threads were re-baselined, so a change made while it was lost may not be reported; check the threads.",
        );
        persist();
      }
      await flush();
      let gap = false;
      let nextPollMs = config.maxPollMs;
      for (const type of POLLED_TYPES) {
        const polled = await pollType(type);
        gap ||= polled.gap;
        nextPollMs = Math.min(nextPollMs, polled.nextPollMs);
      }
      // Every poll succeeded: this, not the process having run, is contact with the server.
      lastPollOkAt = now().toISOString();
      const due =
        lastReconcileAt === null ||
        now().getTime() - Date.parse(lastReconcileAt) >= config.reconcileIntervalMs;
      if (gap) {
        counters.gaps += 1;
        await reconcile("gap");
        enqueueMonitor(
          "monitor_gap_reconciled",
          "Some events may have been missed (server restart or buffer overflow); thread states were re-read.",
        );
      } else if (due) {
        await reconcile(lastReconcileAt === null ? "startup" : "periodic");
      }
      recoverHealth();
      persist();
      await flush();
      return {
        halted: false,
        ok: true,
        delayMs: Math.min(config.maxPollMs, Math.max(config.minPollMs, nextPollMs)),
      };
    } catch (error) {
      if (!(error instanceof McpFailure)) throw error;
      if (error.kind === "auth") {
        await halt("monitor_auth_required", error);
        return { halted: true, ok: false, delayMs: config.maxPollMs };
      }
      if (error.kind === "protocol") {
        await halt("monitor_protocol_error", error);
        return { halted: true, ok: false, delayMs: config.maxPollMs };
      }
      const failures = health.consecutiveFailures + 1;
      const degraded = failures >= config.degradedAfterFailures;
      if (degraded && health.status !== "degraded") {
        enqueueMonitor("monitor_degraded", "The MCP server has been unreachable; still retrying.", {
          code: error.code,
        });
      }
      health = {
        status: degraded ? "degraded" : health.status,
        consecutiveFailures: failures,
        haltedReason: null,
      };
      persist();
      await flush();
      log.warn("cycle_failed", { code: error.code, failures });
      return { halted: false, ok: false, delayMs: backoffDelay(failures, config.backoff, random) };
    }
  };

  const run = async (
    sleep: (ms: number, signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
  ): Promise<"stopped" | "halted"> => {
    while (!signal.aborted) {
      const result = await cycle();
      if (result.halted) return "halted";
      await sleep(result.delayMs, signal);
    }
    return "stopped";
  };

  return {
    cycle,
    run,
    reconcile,
    snapshot: () => ({ state, counters: { ...counters }, outbox: outbox.length }),
    thread: (id: string) => threads[id] ?? newThread(id, ""),
  };
};

export type Monitor = ReturnType<typeof createMonitor>;
