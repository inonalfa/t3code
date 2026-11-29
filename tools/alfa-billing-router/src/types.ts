export type ProviderRole = "subscription" | "api";
export type BillingSource = "subscription" | "api_key" | "unknown";
export type EnvPresence = "absent" | "empty" | "set" | "unknown";

export interface InstanceConfig {
  readonly instanceId: string;
  readonly role: ProviderRole;
  /** Resolved CLAUDE_CONFIG_DIR the T3 instance runs with. */
  readonly configDir: string;
}

/** Presence only. A value is never read into this structure. */
export interface EnvFacts {
  readonly anthropicApiKey: EnvPresence;
  readonly anthropicAuthToken: EnvPresence;
  readonly oauthTokenEnv: EnvPresence;
  readonly baseUrlOverride: boolean | "unknown";
  readonly cloudProvider: boolean | "unknown";
}

export interface AuthFacts {
  readonly origin: "claude-cli" | "t3-provider-snapshot";
  readonly loggedIn?: boolean;
  readonly authMethod?: string;
  readonly apiProvider?: string;
  readonly apiKeySource?: string;
  readonly subscriptionType?: string;
  readonly env: EnvFacts;
}

export interface IdentityResult {
  readonly role: ProviderRole;
  readonly verified: boolean;
  readonly source: BillingSource;
  readonly reasons: ReadonlyArray<string>;
}

export type FailureKind =
  | "subscription_quota_exhausted"
  | "api_cap_exhausted"
  | "rate_limited_ambiguous"
  | "network"
  | "server"
  | "auth"
  | "permission"
  | "validation"
  | "unknown";

export interface RateLimitEvidence {
  readonly status?: "allowed" | "allowed_warning" | "rejected";
  readonly type?: string;
  /** The provider says extra (overage) usage is still being served, so the window is not a stop. */
  readonly overageAllowed?: boolean;
  /** ISO string or epoch seconds. */
  readonly resetsAt?: string | number;
}

export interface FailureEvidence {
  readonly providerClass?:
    | "usage_limit"
    | "provider_error"
    | "transport_error"
    | "permission_error"
    | "validation_error"
    | "unknown";
  readonly code?: string;
  readonly httpStatus?: number;
  readonly message?: string;
  readonly rateLimit?: RateLimitEvidence;
}

export interface Classification {
  readonly kind: FailureKind;
  /** True only for structured evidence plus a verified billing source. */
  readonly confirmed: boolean;
  readonly retryable: boolean;
  readonly resetsAt: string | null;
  readonly reason: string;
}

export type RunOutcome = "completed" | "failed" | "interrupted" | "cancelled";

export interface CheckpointInput {
  readonly summary: string;
  /** Keys of side effects that already happened; the next run must not repeat them. */
  readonly completedSideEffects: ReadonlyArray<string>;
  readonly pendingSteps: ReadonlyArray<string>;
  readonly gitHead?: string;
}

export interface Checkpoint {
  readonly summary: string;
  readonly completedSideEffects: ReadonlyArray<string>;
  readonly pendingSteps: ReadonlyArray<string>;
  readonly gitHead: string | null;
  readonly digest: string;
}

export type LaunchState = "intent" | "confirmed" | "ambiguous" | "abandoned";

/**
 * What is known about starting a run. The intent is written before anything is sent, so a crash
 * leaves a record to reconcile instead of a run nobody knows about.
 */
export interface LaunchRecord {
  state: LaunchState;
  /** Handed to the executor so it can recognise a repeat of the same launch. */
  readonly idempotencyKey: string;
  readonly intentAt: string;
  threadId: string | null;
  confirmedAt: string | null;
  note: string | null;
}

export interface RunRecord {
  readonly runId: string;
  readonly provider: ProviderRole;
  /** The verified billing identity when the run was planned. */
  readonly billingSource: BillingSource;
  readonly planId: string;
  readonly startedAt: string;
  settledAt: string | null;
  outcome: RunOutcome | null;
  classification: Classification | null;
  checkpoint: Checkpoint | null;
  launch: LaunchRecord;
  /** Structured provider evidence recorded while the run was active; the only input to quota confirmation. */
  evidence: FailureEvidence | null;
}

export interface TaskState {
  runSeq: number;
  activeRunId: string | null;
  pendingPlanId: string | null;
  runs: Array<RunRecord>;
  /** Consecutive transient failures per provider since the last success or other failure. */
  retryCounts: { subscription: number; api: number };
  fallbackSwitches: number;
  sideEffects: Array<string>;
}

export interface SubscriptionState {
  status: "unknown" | "ok" | "exhausted";
  exhaustedAt: string | null;
  resetsAt: string | null;
  cooldownUntil: string | null;
  exhaustionRunId: string | null;
  recoveredAt: string | null;
}

export interface HandoffPlan {
  readonly handoffId: string;
  readonly fromRunId: string;
  readonly fromProvider: ProviderRole;
  readonly toProvider: ProviderRole;
  readonly continuity: "resume_in_thread" | "new_thread_with_checkpoint";
  readonly checkpointDigest: string;
  readonly doNotReplay: ReadonlyArray<string>;
  readonly replaySideEffects: false;
  /** Bounded, redacted text for the new run to start from. */
  readonly prompt: string;
}

export interface Plan {
  readonly planId: string;
  readonly requestId: string;
  readonly logicalTaskId: string;
  readonly runId: string;
  readonly provider: ProviderRole;
  readonly billingSource: BillingSource;
  readonly reason: string;
  readonly notBefore: string | null;
  readonly eventId: string | null;
  readonly projectId: string;
  readonly threadId: string;
  readonly model: string;
  /** The task's run count when this was planned; a plan is void once another run has started. */
  readonly basedOnRunSeq: number;
  readonly handoff: HandoffPlan | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  status: "authorized" | "dispatched" | "revoked" | "expired";
}

export type NotificationKind =
  | "paid_fallback_started"
  | "paid_run_continuing"
  | "paid_retry"
  | "paid_fallback_blocked"
  | "subscription_recovered";

/** Shape-compatible with the Event Monitor's `Notification`, so its JSONL consumers can read it. */
export interface BillingNotification {
  readonly id: string;
  readonly kind: NotificationKind;
  readonly severity: "info" | "attention" | "alert";
  readonly environmentId: string;
  readonly threadId: string | null;
  readonly projectId: string | null;
  readonly runId: string | null;
  readonly title: null;
  readonly summary: string;
  readonly occurredAt: string;
  readonly source: "router";
  readonly taskSuccessVerified: false;
  readonly detail: Readonly<Record<string, string | number | boolean | null>>;
}

/**
 * What a delivered notification proves. `durable_record`: it is written where a consumer reads it.
 * `human_receipt`: the destination confirmed it reached a person or their device. Paid use needs the second.
 */
export type DeliveryAssurance = "durable_record" | "human_receipt";

/** The owner's standing, scoped, expiring permission for paid fallback. Only a person writes this. */
export interface ConsentGrant {
  readonly grantedBy: string;
  readonly grantedAt: string;
  readonly expiresAt: string;
  readonly projectIds: ReadonlyArray<string>;
}

export interface DeliveryReceipt {
  readonly channel: string;
  readonly receiptId: string;
  readonly deliveredAt: string;
}

export interface NotificationChannel {
  readonly name: string;
  /** Absent means `durable_record`. */
  readonly assurance?: DeliveryAssurance;
  /** Idempotent on `notification.id`. Throws when not accepted. */
  readonly deliver: (notification: BillingNotification) => Promise<DeliveryReceipt>;
  /** Independently confirms the receipt, for example by reading the record back. */
  readonly verify: (
    notification: BillingNotification,
    receipt: DeliveryReceipt,
  ) => Promise<boolean>;
}

export interface OutboxEntry {
  readonly notification: BillingNotification;
  status: "pending" | "delivered" | "failed";
  attempts: number;
  receipt: DeliveryReceipt | null;
  verifiedAt: string | null;
  lastError: string | null;
}

export interface LockRecord {
  readonly owner: string;
  readonly expiresAt: number;
}

export interface State {
  version: 1;
  subscription: SubscriptionState;
  tasks: Record<string, TaskState>;
  locks: Record<string, LockRecord>;
  plans: Record<string, Plan>;
  /** requestId to planId, so a repeated request returns the same plan. */
  requests: Record<string, string>;
  outbox: Record<string, OutboxEntry>;
}

export interface PolicyConfig {
  readonly mode: "disabled" | "shadow" | "active";
  readonly maxTransientRetries: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  readonly cooldownAfterExhaustionMs: number;
  readonly maxFallbackSwitchesPerTask: number;
  /** Always null: ALFA sets no cap and tracks no spend. Provider-side caps still apply. */
  readonly apiMonthlyCapUsd: null;
  readonly allowTrialRunAfterCooldown: boolean;
  readonly recoveryMaxUsedPercent: number;
  readonly maxDeliveryAttempts: number;
  readonly lockTtlMs: number;
  readonly planTtlMs: number;
  /** Paid use needs a channel whose receipt shows a person was reached. */
  readonly requireHumanReceiptForPaid: boolean;
  /** Paid use needs the owner's standing consent. */
  readonly requirePaidConsent: boolean;
}
