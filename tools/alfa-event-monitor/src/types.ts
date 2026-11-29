export const POLLED_TYPES = [
  "thread.run_settled",
  "thread.needs_input",
  "thread.input_resolved",
] as const;
export type PolledType = (typeof POLLED_TYPES)[number];

export type RunOutcome = "completed" | "failed" | "interrupted" | "cancelled";

interface MilestoneBase {
  readonly id: string;
  readonly occurredAt: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly isSubagentChild: boolean;
}

export type Milestone =
  | (MilestoneBase & {
      readonly type: "thread.run_settled";
      readonly runId: string;
      readonly outcome: RunOutcome;
    })
  | (MilestoneBase & {
      readonly type: "thread.needs_input";
      readonly requestId: string;
      readonly kind: "user_input" | "approval";
    })
  | (MilestoneBase & {
      readonly type: "thread.input_resolved";
      readonly requestId: string;
      readonly kind: "user_input" | "approval";
      readonly resolution: "resolved" | "expired" | "cancelled";
    });

export interface EventOccurrence {
  readonly eventId: string;
  readonly timestamp: string;
  readonly data: unknown;
}

export interface PollResult {
  readonly events: ReadonlyArray<EventOccurrence>;
  readonly cursor: string;
  readonly truncated: boolean;
  readonly hasMore: boolean;
  readonly nextPollMs: number;
}

export interface BackgroundTask {
  readonly kind: string;
  readonly childThreadId?: string;
}

/** What `t3_thread_list` / `t3_thread_read` tell us about a thread, reduced to what we use. */
export interface ThreadSnapshot {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: string;
  readonly latestRunId: string | null;
  readonly pendingBackgroundTasks: ReadonlyArray<BackgroundTask>;
  readonly pendingRequestCount: number | null;
  readonly snoozed: boolean;
  readonly archived: boolean;
  readonly isSubagentChild: boolean;
}

/**
 * Where a thread stands as far as this monitor knows. `turn_completed` says the agent's turn
 * ended without error; it does not say the task's goal was met.
 */
export type Phase =
  | "unknown"
  | "running"
  | "waiting_for_input"
  | "completed_pending_work"
  | "turn_completed"
  | "failed"
  | "interrupted"
  | "cancelled";

export interface LastRun {
  readonly runId: string;
  readonly outcome: RunOutcome;
  readonly at: string;
}

export interface ThreadState {
  readonly threadId: string;
  readonly projectId: string;
  readonly phase: Phase;
  readonly lastRun: LastRun | null;
  readonly openRequests: ReadonlyArray<string>;
  /** Requests whose resolution arrived before their need, which separate polls can reorder. */
  readonly resolvedRequests: ReadonlyArray<string>;
  readonly running: boolean;
  readonly pendingTasks: number;
  /** A run that failed and has not been followed by a clean one. */
  readonly failedRunId: string | null;
  readonly paused: boolean;
}

export type NotificationKind =
  | "turn_completed"
  | "pending_subagents"
  | "turn_failed"
  | "turn_interrupted"
  | "turn_cancelled"
  | "waiting_for_input"
  | "recovered"
  | "monitor_gap_reconciled"
  | "monitor_degraded"
  | "monitor_recovered"
  | "monitor_auth_required"
  | "monitor_protocol_error";

export type Severity = "info" | "attention" | "alert";

export interface Notification {
  /** Stable for one meaning, so an adapter can use it as an idempotency key. */
  readonly id: string;
  readonly kind: NotificationKind;
  readonly severity: Severity;
  readonly environmentId: string;
  readonly threadId: string | null;
  readonly projectId: string | null;
  readonly runId: string | null;
  readonly title: string | null;
  readonly summary: string;
  readonly occurredAt: string;
  readonly source: "event" | "reconcile" | "monitor";
  /** Whether a read of the thread confirmed the state. Absent for monitor notifications. */
  readonly verified?: boolean;
  /** Always false: no milestone says whether the task's goal was met. */
  readonly taskSuccessVerified: false;
  readonly detail?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface NotificationAdapter {
  readonly name: string;
  /** Throws when the notification was not accepted; it is then delivered again later. */
  readonly deliver: (notification: Notification) => Promise<void>;
}

export interface MonitorHealth {
  readonly status: "ok" | "degraded" | "halted";
  readonly consecutiveFailures: number;
  readonly haltedReason: string | null;
}

export interface PersistedState {
  readonly version: 1;
  readonly environmentId: string;
  readonly cursors: Readonly<Record<string, string | null>>;
  /** Insertion-ordered, bounded. Event keys start `e:`, notification keys `n:`. */
  readonly seen: ReadonlyArray<string>;
  readonly threads: Readonly<Record<string, ThreadState>>;
  readonly outbox: ReadonlyArray<Notification>;
  readonly droppedNotifications: number;
  readonly lastReconcileAt: string | null;
  readonly health: MonitorHealth;
}
