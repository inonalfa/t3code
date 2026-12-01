import type { Notification } from "../../alfa-event-monitor/src/types.ts";
import type { FailureEvidence } from "../../alfa-billing-router/src/types.ts";

export interface Scope {
  readonly environmentId: string;
  readonly allowedProjectIds: ReadonlyArray<string>;
  readonly excludedProjectIds: ReadonlyArray<string>;
  readonly excludedThreadIds: ReadonlyArray<string>;
}

export type Rejected = { readonly ok: false; readonly reason: string };

// One printable line, bounded. Everything that reaches a decision passes this.
const ID = /^[^\p{Cc}]{1,200}$/u;
const isId = (value: unknown): value is string => typeof value === "string" && ID.test(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const inScope = (scope: Scope, projectId: string, threadId?: string): boolean =>
  scope.allowedProjectIds.includes(projectId) &&
  !scope.excludedProjectIds.includes(projectId) &&
  (threadId === undefined || !scope.excludedThreadIds.includes(threadId));

/** What the monitor said happened to a run's turn. It is a report, never a quota signal. */
export type TurnReport =
  | "turn_completed"
  | "turn_failed"
  | "turn_interrupted"
  | "turn_cancelled"
  | "recovered"
  | "pending_subagents"
  | "waiting_for_input"
  | "waiting_on_background"
  | "waiting_unclassified"
  | "waiting_ended";

const TURN_REPORTS: ReadonlySet<string> = new Set<TurnReport>([
  "turn_completed",
  "turn_failed",
  "turn_interrupted",
  "turn_cancelled",
  "recovered",
  "pending_subagents",
  "waiting_for_input",
  "waiting_on_background",
  "waiting_unclassified",
  "waiting_ended",
]);

export interface MonitorEvidence {
  readonly notificationId: string;
  readonly kind: TurnReport;
  readonly threadId: string;
  readonly projectId: string;
  readonly occurredAt: string;
  /**
   * Whether the notice rests on T3's own record of an open approval or question: a `needs_input`
   * event, or a thread read's pending-request count. A bare "waiting" is not one.
   */
  readonly explicitRequest: boolean;
  /** A request ended with an answer, or a read saw the thread running again. */
  readonly resumed: boolean;
  /** For background waiting, what T3's own fields said held the thread; null otherwise. */
  readonly waitBasis: string | null;
}

/**
 * Admits a monitor notification only as a plain report about a thread in scope. The thread title,
 * summary and detail are never copied out: they are free text from a thread and decide nothing.
 */
export const parseMonitorNotification = (
  raw: unknown,
  scope: Scope,
): { readonly ok: true; readonly evidence: MonitorEvidence } | Rejected => {
  if (!isRecord(raw)) return { ok: false, reason: "not_an_object" };
  const n = raw as Partial<Notification> & Record<string, unknown>;
  if (!isId(n.id)) return { ok: false, reason: "bad_id" };
  if (typeof n.kind !== "string" || !TURN_REPORTS.has(n.kind))
    return { ok: false, reason: "not_a_turn_report" };
  if (n.environmentId !== scope.environmentId) return { ok: false, reason: "wrong_environment" };
  // The monitor never claims task success; anything that does is not the monitor's output.
  if (n.taskSuccessVerified !== false) return { ok: false, reason: "claims_task_success" };
  if (n.source !== "event" && n.source !== "reconcile")
    return { ok: false, reason: "not_from_the_monitor" };
  // A report the monitor could not confirm with a read of the thread moves nothing.
  if (n.verified !== true) return { ok: false, reason: "unverified" };
  if (!isId(n.threadId) || !isId(n.projectId)) return { ok: false, reason: "no_thread_or_project" };
  if (!inScope(scope, n.projectId, n.threadId)) return { ok: false, reason: "out_of_scope" };
  if (typeof n.occurredAt !== "string" || !Number.isFinite(Date.parse(n.occurredAt))) {
    return { ok: false, reason: "bad_time" };
  }
  const detail = isRecord(n.detail) ? n.detail : {};
  const basis = detail.requestBasis;
  // A notice from before requestBasis existed counts only if an event raised it (it names the request kind).
  const explicitRequest =
    n.kind === "waiting_for_input" &&
    (basis === "needs_input_event" ||
      basis === "pending_request_count" ||
      (basis === undefined && n.source === "event" && typeof detail.requestKind === "string"));
  const resumed =
    n.kind === "waiting_ended" &&
    (detail.resolution === "resolved" || detail.resolution === "observed_running");
  const waitBasis =
    n.kind === "waiting_on_background" && typeof detail.basis === "string" ? detail.basis : null;
  return {
    ok: true,
    evidence: {
      explicitRequest,
      resumed,
      waitBasis,
      notificationId: n.id,
      kind: n.kind as TurnReport,
      threadId: n.threadId,
      projectId: n.projectId,
      occurredAt: n.occurredAt,
    },
  };
};

/** The windows Claude Code reports for subscription plans. */
const WINDOWS: ReadonlySet<string> = new Set([
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
  "seven_day_overage_included",
  "overage",
]);

const QUOTA_KEYS = new Set([
  "schema",
  "source",
  "logicalTaskId",
  "runId",
  "instanceId",
  "observedAt",
  "attestedBy",
  "rateLimit",
]);
const RATE_KEYS = new Set(["status", "type", "resetsAt", "overageAllowed"]);

export interface RunFacts {
  readonly logicalTaskId: string;
  readonly provider: "subscription" | "api";
  readonly settled: boolean;
  readonly intentAt: string;
}

/**
 * Explicit, structured evidence that the subscription refused a run. It is produced only by the
 * component that launched the run and read the provider's own rate-limit frame
 * (`provider_stream`), or by a named person (`operator_attestation`). A monitor notification, a
 * thread title, a log line or a message body can never be turned into this.
 */
export const parseQuotaEvidence = (
  raw: unknown,
  context: {
    readonly runId: string;
    readonly run: RunFacts | undefined;
    readonly subscriptionInstanceId: string;
    readonly now: number;
  },
): { readonly ok: true; readonly evidence: FailureEvidence } | Rejected => {
  if (!isRecord(raw) || !Object.keys(raw).every((key) => QUOTA_KEYS.has(key))) {
    return { ok: false, reason: "unexpected_fields" };
  }
  if (raw.schema !== "alfa.quota-evidence.v1") return { ok: false, reason: "wrong_schema" };
  if (raw.source !== "provider_stream" && raw.source !== "operator_attestation") {
    return { ok: false, reason: "untrusted_source" };
  }
  if (raw.source === "operator_attestation" && !isId(raw.attestedBy)) {
    return { ok: false, reason: "attestation_needs_a_name" };
  }
  const { run } = context;
  if (run === undefined) return { ok: false, reason: "unknown_run" };
  if (raw.runId !== context.runId || raw.logicalTaskId !== run.logicalTaskId) {
    return { ok: false, reason: "run_mismatch" };
  }
  if (run.provider !== "subscription" || raw.instanceId !== context.subscriptionInstanceId) {
    return { ok: false, reason: "not_the_subscription_instance" };
  }
  if (run.settled) return { ok: false, reason: "run_already_settled" };
  const observed = typeof raw.observedAt === "string" ? Date.parse(raw.observedAt) : NaN;
  if (
    !Number.isFinite(observed) ||
    observed < Date.parse(run.intentAt) - 60_000 ||
    observed > context.now + 60_000
  ) {
    return { ok: false, reason: "observed_outside_the_run" };
  }
  const limit = raw.rateLimit;
  if (!isRecord(limit) || !Object.keys(limit).every((key) => RATE_KEYS.has(key))) {
    return { ok: false, reason: "bad_rate_limit" };
  }
  if (limit.status !== "rejected") return { ok: false, reason: "not_a_rejection" };
  if (typeof limit.type !== "string" || !WINDOWS.has(limit.type))
    return { ok: false, reason: "unknown_window" };
  if (typeof limit.overageAllowed !== "boolean")
    return { ok: false, reason: "overage_state_missing" };
  let resetsAt: number | undefined;
  if (limit.resetsAt !== undefined) {
    if (typeof limit.resetsAt !== "number" || !Number.isFinite(limit.resetsAt)) {
      return { ok: false, reason: "bad_reset_time" };
    }
    resetsAt = limit.resetsAt;
  }
  return {
    ok: true,
    evidence: {
      providerClass: "usage_limit",
      rateLimit: {
        status: "rejected",
        type: limit.type,
        overageAllowed: limit.overageAllowed,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      },
    },
  };
};
