import * as crypto from "node:crypto";
import * as path from "node:path";

import { classifyFailure, TRANSIENT_KINDS } from "./classify.ts";
import { verifyIdentity } from "./identity.ts";
import { notificationId } from "./notify.ts";
import { decide, type BlockReason, type Decision } from "./policy.ts";
import { redactDeep, redactText } from "./redact.ts";
import type { Clock, FileStore } from "./store.ts";
import type {
  AuthFacts,
  BillingNotification,
  BillingSource,
  Checkpoint,
  CheckpointInput,
  ConsentGrant,
  FailureEvidence,
  HandoffPlan,
  IdentityResult,
  InstanceConfig,
  NotificationChannel,
  NotificationKind,
  Plan,
  PolicyConfig,
  ProviderRole,
  RunOutcome,
  RunRecord,
  State,
  TaskState,
} from "./types.ts";

export interface RecoveryResult {
  readonly verified: boolean;
  readonly reason: string;
}

export interface RouterDeps {
  readonly store: FileStore;
  readonly channel: NotificationChannel;
  readonly policy: PolicyConfig;
  readonly environmentId: string;
  readonly instances: { readonly subscription: InstanceConfig; readonly api: InstanceConfig };
  readonly probeAuth: (instance: InstanceConfig) => Promise<AuthFacts | undefined>;
  /** Checks, without a paid call, that the subscription accepts work again. */
  readonly probeRecovery?: () => Promise<RecoveryResult>;
  /** The owner's standing consent for paid fallback, read fresh each time. Absent: none given. */
  readonly consent?: () => ConsentGrant | undefined;
  readonly clock: Clock;
  readonly newId?: () => string;
}

export interface PlanRequest {
  /** Idempotency key: the same value always yields the same plan. */
  readonly requestId: string;
  readonly logicalTaskId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly model: string;
  readonly estimatedCostUsd?: number | null;
}

export type PlanResult =
  | {
      readonly status: "authorized";
      readonly plan: Plan;
      readonly duplicate: boolean;
      readonly notificationVerified: boolean | null;
    }
  | { readonly status: "duplicate_dispatched"; readonly plan: Plan }
  | { readonly status: "shadow"; readonly wouldDo: Decision }
  | {
      readonly status: "blocked";
      readonly reason: BlockReason | RouterBlock;
      readonly detail?: string;
    };

export type RouterBlock =
  | "task_locked"
  | "plan_pending"
  | "plan_not_usable"
  | "notification_failed"
  | "notification_unverifiable"
  | "consent_missing"
  | "lock_lost"
  | "invalid_request";

export type DispatchResult =
  | { readonly ok: true; readonly plan: Plan }
  | {
      readonly ok: false;
      readonly reason:
        | "unknown_plan"
        | "already_dispatched"
        | "plan_not_authorized"
        | "too_early"
        | "run_active"
        | "identity_unverified"
        | "notification_not_delivered"
        | "plan_stale"
        | "consent_revoked";
    };

export interface UnresolvedLaunch {
  readonly logicalTaskId: string;
  readonly runId: string;
  readonly provider: ProviderRole;
  readonly state: string;
  readonly idempotencyKey: string;
  readonly intentAt: string;
}

export type LaunchResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | "unknown_run"
        | "already_confirmed"
        | "not_unresolved"
        | "operator_decision_required"
        | "abandoned";
    };

const sha = (parts: ReadonlyArray<string>) =>
  crypto.createHash("sha256").update(parts.join("|")).digest("hex");

const MAX_SUMMARY = 8_000;
const MAX_LIST = 200;

const sameDir = (a: string, b: string) =>
  process.platform === "win32"
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);

function buildCheckpoint(input: CheckpointInput): Checkpoint {
  const summary = redactText(input.summary).slice(0, MAX_SUMMARY);
  const completedSideEffects = input.completedSideEffects.slice(0, MAX_LIST).map(redactText);
  const pendingSteps = input.pendingSteps.slice(0, MAX_LIST).map(redactText);
  const gitHead = input.gitHead ? redactText(input.gitHead).slice(0, 64) : null;
  return {
    summary,
    completedSideEffects,
    pendingSteps,
    gitHead,
    digest: sha([summary, completedSideEffects.join(","), pendingSteps.join(","), gitHead ?? ""]),
  };
}

function buildHandoff(input: {
  readonly from: ProviderRole;
  readonly to: ProviderRole;
  readonly fromRunId: string;
  readonly checkpoint: Checkpoint;
  readonly continuity: HandoffPlan["continuity"];
}): HandoffPlan {
  const { checkpoint: c } = input;
  const prompt = [
    "You are continuing work another run already started. Do not repeat anything listed as done.",
    `Summary so far: ${c.summary}`,
    `Already done (do NOT repeat): ${c.completedSideEffects.join("; ") || "none recorded"}`,
    `Still to do: ${c.pendingSteps.join("; ") || "none recorded"}`,
    c.gitHead ? `Repository was at commit ${c.gitHead}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return {
    handoffId: `ho_${sha([input.fromRunId, input.from, input.to]).slice(0, 24)}`,
    fromRunId: input.fromRunId,
    fromProvider: input.from,
    toProvider: input.to,
    continuity: input.continuity,
    checkpointDigest: c.digest,
    doNotReplay: c.completedSideEffects,
    replaySideEffects: false,
    prompt,
  };
}

const ensureTask = (state: State, id: string): TaskState =>
  (state.tasks[id] ??= {
    runSeq: 0,
    activeRunId: null,
    pendingPlanId: null,
    runs: [],
    retryCounts: { subscription: 0, api: 0 },
    fallbackSwitches: 0,
    sideEffects: [],
  });

export class BillingRouter {
  private readonly d: RouterDeps;

  constructor(deps: RouterDeps) {
    this.d = deps;
  }

  private now(): number {
    return this.d.clock.now();
  }

  private iso(ms = this.now()): string {
    return new Date(ms).toISOString();
  }

  /** Verifies both instances. Anything the probe cannot show is unverified. */
  async checkIdentities(): Promise<{ subscription: IdentityResult; api: IdentityResult }> {
    const probe = async (instance: InstanceConfig) => {
      try {
        return await this.d.probeAuth(instance);
      } catch {
        return undefined;
      }
    };
    const [sub, api] = await Promise.all([
      probe(this.d.instances.subscription),
      probe(this.d.instances.api),
    ]);
    return { subscription: verifyIdentity("subscription", sub), api: verifyIdentity("api", api) };
  }

  /** The dispatch config-dir relationship: only a shared directory allows resuming in the same thread. */
  private continuity(): HandoffPlan["continuity"] {
    return sameDir(this.d.instances.subscription.configDir, this.d.instances.api.configDir)
      ? "resume_in_thread"
      : "new_thread_with_checkpoint";
  }

  private async releaseLock(taskId: string, owner: string): Promise<void> {
    await this.d.store.transact((s) => {
      if (s.locks[taskId]?.owner === owner) delete s.locks[taskId];
    });
  }

  private buildNotification(input: {
    readonly kind: NotificationKind;
    readonly severity: BillingNotification["severity"];
    readonly req: PlanRequest;
    readonly runId: string | null;
    readonly summary: string;
    readonly detail: Record<string, string | number | boolean | null>;
  }): BillingNotification {
    const { req } = input;
    return {
      id: notificationId([
        input.kind,
        req.logicalTaskId,
        req.requestId,
        String(input.detail.toProvider ?? ""),
        String(input.detail.reason ?? ""),
      ]),
      kind: input.kind,
      severity: input.severity,
      environmentId: this.d.environmentId,
      threadId: req.threadId,
      projectId: req.projectId,
      runId: input.runId,
      title: null,
      summary: redactText(input.summary),
      occurredAt: this.iso(),
      source: "router",
      taskSuccessVerified: false,
      detail: {
        model: req.model,
        logicalTaskId: req.logicalTaskId,
        requestId: req.requestId,
        alfaMonthlyCapUsd: this.d.policy.apiMonthlyCapUsd,
        providerCapsApply: true,
        ...input.detail,
      },
    };
  }

  /**
   * Writes the notification to the outbox first, then delivers and independently verifies it.
   * Returns whether it is delivered and verified. Redelivery of a delivered id sends nothing.
   */
  private async deliver(notification: BillingNotification): Promise<boolean> {
    const { store, channel, policy } = this.d;
    const claim = await store.transact((s, audit) => {
      const existing = (s.outbox[notification.id] ??= {
        notification,
        status: "pending",
        attempts: 0,
        receipt: null,
        verifiedAt: null,
        lastError: null,
      });
      if (existing.status === "delivered") return "done" as const;
      if (existing.attempts >= policy.maxDeliveryAttempts) return "exhausted" as const;
      existing.attempts++;
      audit("outbox_attempt", { id: notification.id, attempt: existing.attempts });
      return "send" as const;
    });
    if (claim === "done") return true;
    if (claim === "exhausted") return false;

    let receipt: Awaited<ReturnType<NotificationChannel["deliver"]>> | null = null;
    let verified = false;
    let error: string | null = null;
    try {
      receipt = await channel.deliver(notification);
      verified = await channel.verify(notification, receipt);
      if (!verified) error = "delivery could not be verified";
    } catch (cause) {
      error = redactText(cause instanceof Error ? cause.message : "delivery failed");
    }
    await store.transact((s, audit) => {
      const entry = s.outbox[notification.id]!;
      if (verified && receipt) {
        entry.status = "delivered";
        entry.receipt = receipt;
        entry.verifiedAt = this.iso();
        entry.lastError = null;
      } else {
        entry.status = entry.attempts >= policy.maxDeliveryAttempts ? "failed" : "pending";
        entry.lastError = error;
      }
      audit(verified ? "outbox_delivered" : "outbox_failed", { id: notification.id, error });
    });
    return verified;
  }

  /** Delivery for notices that do not gate spending. A failure is recorded, never thrown. */
  private async tell(notification: BillingNotification): Promise<void> {
    await this.deliver(notification).catch(() => false);
  }

  async planRun(req: PlanRequest): Promise<PlanResult> {
    const { store, policy } = this.d;
    if (
      ![req.requestId, req.logicalTaskId, req.projectId, req.threadId, req.model].every(
        (v) => typeof v === "string" && v.trim() !== "",
      )
    ) {
      return { status: "blocked", reason: "invalid_request" };
    }
    const owner = this.d.newId?.() ?? crypto.randomUUID();

    const entry = await store.transact((s, audit) => {
      const known = s.requests[req.requestId];
      if (known) {
        const plan = s.plans[known]!;
        if (plan.status === "dispatched") return { kind: "dispatched" as const, plan };
        if (plan.status === "authorized") return { kind: "existing" as const, plan };
        return { kind: "unusable" as const };
      }
      const now = this.now();
      const lock = s.locks[req.logicalTaskId];
      if (lock && lock.expiresAt > now) return { kind: "locked" as const };
      const task = ensureTask(s, req.logicalTaskId);
      const pending = task.pendingPlanId ? s.plans[task.pendingPlanId] : undefined;
      if (pending && pending.status === "authorized") {
        if (Date.parse(pending.expiresAt) > now) return { kind: "pending" as const };
        pending.status = "expired";
        task.pendingPlanId = null;
        audit("plan_expired", { planId: pending.planId, logicalTaskId: req.logicalTaskId });
      }
      s.locks[req.logicalTaskId] = { owner, expiresAt: now + policy.lockTtlMs };
      return { kind: "acquired" as const };
    });

    if (entry.kind === "dispatched") return { status: "duplicate_dispatched", plan: entry.plan };
    if (entry.kind === "existing") {
      const id = entry.plan.eventId;
      return {
        status: "authorized",
        plan: entry.plan,
        duplicate: true,
        notificationVerified: id ? store.read().outbox[id]?.status === "delivered" : null,
      };
    }
    if (entry.kind === "unusable") return { status: "blocked", reason: "plan_not_usable" };
    if (entry.kind === "locked") return { status: "blocked", reason: "task_locked" };
    if (entry.kind === "pending") return { status: "blocked", reason: "plan_pending" };

    try {
      return await this.planLocked(req, owner);
    } finally {
      await this.releaseLock(req.logicalTaskId, owner);
    }
  }

  /** Whether the owner's standing consent covers paid use for this project right now. */
  private consentCovers(projectId: string): boolean {
    if (!this.d.policy.requirePaidConsent) return true;
    const grant = this.d.consent?.();
    return (
      grant !== undefined &&
      typeof grant.grantedBy === "string" &&
      grant.grantedBy.trim() !== "" &&
      Date.parse(grant.expiresAt) > this.now() &&
      grant.projectIds.includes(projectId)
    );
  }

  private async planLocked(req: PlanRequest, owner: string): Promise<PlanResult> {
    const { store, policy } = this.d;
    const identities = await this.checkIdentities();
    let state = store.read();
    const sub = state.subscription;
    const cooldownElapsed =
      sub.status === "exhausted" && !(this.now() < Date.parse(sub.cooldownUntil ?? ""));
    let recoveryVerified: boolean | null = null;
    if (cooldownElapsed && this.d.probeRecovery && identities.subscription.verified) {
      recoveryVerified = await this.d.probeRecovery().then(
        (r) => r.verified,
        () => null,
      );
    }
    state = store.read();
    const task = ensureTask(structuredClone(state), req.logicalTaskId);
    const decision = decide({
      config: policy,
      now: this.now(),
      subscription: state.subscription,
      task,
      identities,
      recoveryVerified,
    });

    if (decision.action === "shadow") {
      await store.transact((_s, audit) =>
        audit("shadow_decision", {
          logicalTaskId: req.logicalTaskId,
          requestId: req.requestId,
          wouldDo: decision.wouldDo,
        }),
      );
      return { status: "shadow", wouldDo: decision.wouldDo };
    }

    if (decision.action === "block") {
      await store.transact((_s, audit) =>
        audit("plan_blocked", {
          logicalTaskId: req.logicalTaskId,
          requestId: req.requestId,
          reason: decision.reason,
        }),
      );
      if (decision.reason !== "not_activated" && decision.reason !== "run_active") {
        await this.tell(
          this.buildNotification({
            kind: "paid_fallback_blocked",
            severity: "attention",
            req,
            runId: null,
            summary: `Run for task ${req.logicalTaskId} was held, nothing was spent: ${decision.reason}.`,
            detail: {
              reason: decision.reason,
              toProvider: "none",
              costBasis: "none",
              estimatedCostUsd: 0,
            },
          }),
        );
      }
      return {
        status: "blocked",
        reason: decision.reason,
        ...(decision.detail ? { detail: decision.detail } : {}),
      };
    }

    const provider = decision.provider;
    const runId = `${req.logicalTaskId}#r${task.runSeq + 1}`;
    const last = task.runs.findLast((r) => r.settledAt !== null && r.launch.state !== "abandoned");
    const billingSource: BillingSource = identities[provider].source;

    let handoff: HandoffPlan | null = null;
    if (last && last.provider !== provider && last.checkpoint) {
      handoff = buildHandoff({
        from: last.provider,
        to: provider,
        fromRunId: last.runId,
        checkpoint: last.checkpoint,
        continuity: this.continuity(),
      });
    }

    let notification: BillingNotification | null = null;
    if (provider === "api") {
      const hold = async (reason: "consent_missing" | "notification_unverifiable") => {
        await store.transact((_s, audit) =>
          audit("plan_blocked", {
            logicalTaskId: req.logicalTaskId,
            requestId: req.requestId,
            reason,
          }),
        );
        await this.tell(
          this.buildNotification({
            kind: "paid_fallback_blocked",
            severity: "attention",
            req,
            runId: null,
            summary: `Run for task ${req.logicalTaskId} was held, nothing was spent: ${reason}.`,
            detail: { reason, toProvider: "none", costBasis: "none", estimatedCostUsd: 0 },
          }),
        );
        return { status: "blocked", reason } as const;
      };
      if (!this.consentCovers(req.projectId)) return hold("consent_missing");
      if (
        policy.requireHumanReceiptForPaid &&
        (this.d.channel.assurance ?? "durable_record") !== "human_receipt"
      ) {
        return hold("notification_unverifiable");
      }
      const kind: NotificationKind = decision.isSwitch
        ? "paid_fallback_started"
        : decision.reason === "retry_transient"
          ? "paid_retry"
          : "paid_run_continuing";
      const resets = state.subscription.resetsAt;
      notification = this.buildNotification({
        kind,
        severity: "alert",
        req,
        runId,
        summary:
          `Paid API use authorised for task ${req.logicalTaskId}: ${decision.reason}. ` +
          `Cost source: Anthropic API key (existing instance). ` +
          `Estimated cost: ${req.estimatedCostUsd ?? "unknown"}. ` +
          `Subscription ${state.subscription.status}${resets ? `, resets ${resets}` : ""}.`,
        detail: {
          reason: decision.reason,
          fromProvider: last?.provider ?? "subscription",
          toProvider: "api",
          billingSource,
          costBasis: "api_billed",
          estimatedCostUsd: req.estimatedCostUsd ?? null,
          handoffId: handoff?.handoffId ?? null,
          continuity: handoff?.continuity ?? this.continuity(),
        },
      });
      // Durable record first, then delivery. A notice that is not delivered and verified stops the spend.
      const delivered = await this.deliver(notification);
      if (!delivered) {
        await store.transact((_s, audit) =>
          audit("paid_run_blocked_notification", {
            logicalTaskId: req.logicalTaskId,
            requestId: req.requestId,
            eventId: notification!.id,
          }),
        );
        return { status: "blocked", reason: "notification_failed", detail: notification.id };
      }
    }

    const createdAt = this.iso();
    const plan: Plan = {
      planId: `pl_${sha([req.requestId]).slice(0, 24)}`,
      requestId: req.requestId,
      logicalTaskId: req.logicalTaskId,
      runId,
      provider,
      billingSource,
      reason: decision.reason,
      notBefore: decision.notBefore === null ? null : this.iso(decision.notBefore),
      eventId: notification?.id ?? null,
      projectId: req.projectId,
      threadId: req.threadId,
      model: req.model,
      basedOnRunSeq: task.runSeq,
      handoff,
      createdAt,
      expiresAt: this.iso(this.now() + policy.planTtlMs),
      status: "authorized",
    };
    // The decision rests on a read taken before slow steps (probes, delivery). Write it only if this
    // caller still holds the task lock and the task has not moved on, so a stale plan never exists.
    const written = await store.transact((s, audit) => {
      const t = ensureTask(s, req.logicalTaskId);
      if (
        s.locks[req.logicalTaskId]?.owner !== owner ||
        t.runSeq !== task.runSeq ||
        t.activeRunId !== null
      ) {
        audit("plan_discarded_stale", {
          logicalTaskId: req.logicalTaskId,
          requestId: req.requestId,
        });
        return false;
      }
      s.plans[plan.planId] = plan;
      s.requests[req.requestId] = plan.planId;
      t.pendingPlanId = plan.planId;
      audit("plan_authorized", {
        planId: plan.planId,
        logicalTaskId: req.logicalTaskId,
        provider,
        reason: decision.reason,
        eventId: plan.eventId,
        handoffId: handoff?.handoffId ?? null,
        checkpointDigest: handoff?.checkpointDigest ?? null,
      });
      return true;
    });
    if (!written) return { status: "blocked", reason: "lock_lost" };
    return {
      status: "authorized",
      plan,
      duplicate: false,
      notificationVerified: notification ? true : null,
    };
  }

  /** Marks the plan as started. Exactly one caller gets `ok: true` for a plan. */
  async commitDispatch(planId: string): Promise<DispatchResult> {
    const { store } = this.d;
    const before = store.read().plans[planId];
    if (!before) return { ok: false, reason: "unknown_plan" };
    if (before.status === "dispatched") return { ok: false, reason: "already_dispatched" };
    if (before.status !== "authorized") return { ok: false, reason: "plan_not_authorized" };

    // Re-check right before spending: the auth state can change between plan and dispatch.
    const identities = await this.checkIdentities();
    const target = identities[before.provider];
    if (!target.verified || target.source !== before.billingSource) {
      await store.transact((s, audit) => {
        const p = s.plans[planId]!;
        if (p.status === "authorized") {
          p.status = "revoked";
          const t = s.tasks[p.logicalTaskId];
          if (t?.pendingPlanId === planId) t.pendingPlanId = null;
          audit("plan_revoked_identity_changed", { planId, reasons: target.reasons });
        }
      });
      return { ok: false, reason: "identity_unverified" };
    }

    return store.transact((s, audit) => {
      const plan = s.plans[planId]!;
      if (plan.status === "dispatched") return { ok: false, reason: "already_dispatched" } as const;
      if (plan.status !== "authorized")
        return { ok: false, reason: "plan_not_authorized" } as const;
      const now = this.now();
      if (Date.parse(plan.expiresAt) <= now) {
        plan.status = "expired";
        return { ok: false, reason: "plan_not_authorized" } as const;
      }
      if (plan.notBefore !== null && Date.parse(plan.notBefore) > now)
        return { ok: false, reason: "too_early" } as const;
      const task = ensureTask(s, plan.logicalTaskId);
      if (task.activeRunId !== null) return { ok: false, reason: "run_active" } as const;
      if (task.runSeq !== plan.basedOnRunSeq) {
        plan.status = "revoked";
        if (task.pendingPlanId === planId) task.pendingPlanId = null;
        audit("plan_revoked_stale", { planId, basedOn: plan.basedOnRunSeq, now: task.runSeq });
        return { ok: false, reason: "plan_stale" } as const;
      }
      if (plan.provider === "api") {
        if (s.outbox[plan.eventId ?? ""]?.status !== "delivered") {
          return { ok: false, reason: "notification_not_delivered" } as const;
        }
        if (!this.consentCovers(plan.projectId)) {
          plan.status = "revoked";
          if (task.pendingPlanId === planId) task.pendingPlanId = null;
          audit("plan_revoked_consent", { planId });
          return { ok: false, reason: "consent_revoked" } as const;
        }
        // Paid use exists only because the subscription is exhausted (or an API run is retrying).
        if (plan.reason !== "retry_transient" && s.subscription.status !== "exhausted") {
          plan.status = "revoked";
          if (task.pendingPlanId === planId) task.pendingPlanId = null;
          audit("plan_revoked_not_needed", { planId });
          return { ok: false, reason: "plan_stale" } as const;
        }
      }
      plan.status = "dispatched";
      task.pendingPlanId = null;
      task.runSeq++;
      task.activeRunId = plan.runId;
      if (plan.reason === "subscription_quota_exhausted") task.fallbackSwitches++;
      task.runs.push({
        runId: plan.runId,
        provider: plan.provider,
        billingSource: plan.billingSource,
        planId: plan.planId,
        startedAt: this.iso(now),
        settledAt: null,
        outcome: null,
        classification: null,
        checkpoint: null,
        evidence: null,
        launch: {
          state: "intent",
          idempotencyKey: plan.planId,
          intentAt: this.iso(now),
          threadId: null,
          confirmedAt: null,
          note: null,
        },
      });
      audit("run_dispatched", { planId, runId: plan.runId, provider: plan.provider });
      return { ok: true, plan } as const;
    });
  }

  /** Records how a run ended. Never starts anything. */
  async settleRun(input: {
    readonly logicalTaskId: string;
    readonly runId: string;
    readonly outcome: RunOutcome;
    readonly failure?: FailureEvidence;
    readonly checkpoint?: CheckpointInput;
  }): Promise<{ readonly recorded: boolean; readonly kind: string | null }> {
    const { policy } = this.d;
    const recovered: { plan: Plan | null } = { plan: null };
    const result = await this.d.store.transact((s, audit) => {
      const task = s.tasks[input.logicalTaskId];
      const run = task?.runs.find((r) => r.runId === input.runId);
      if (!task || !run || run.settledAt !== null)
        return { recorded: false, kind: run?.classification?.kind ?? null };
      const now = this.now();
      run.settledAt = this.iso(now);
      run.outcome = input.outcome;
      if (input.checkpoint) run.checkpoint = buildCheckpoint(input.checkpoint);
      task.activeRunId = null;

      if (input.outcome === "completed") {
        task.retryCounts[run.provider] = 0;
        if (run.provider === "subscription" && s.subscription.status !== "ok") {
          s.subscription = { ...s.subscription, status: "ok", recoveredAt: this.iso(now) };
          recovered.plan = s.plans[run.planId] ?? null;
          audit("subscription_recovered", { runId: run.runId });
        }
        audit("run_settled", { runId: run.runId, outcome: "completed" });
        return { recorded: true, kind: null };
      }
      if (input.outcome !== "failed") {
        audit("run_settled", { runId: run.runId, outcome: input.outcome });
        return { recorded: true, kind: null };
      }

      const evidence = input.failure ?? run.evidence ?? {};
      const classification = classifyFailure({
        evidence: {
          ...evidence,
          ...(evidence.message ? { message: redactText(evidence.message) } : {}),
        },
        billingSource: run.billingSource,
      });
      run.classification = classification;
      task.retryCounts[run.provider] = TRANSIENT_KINDS.has(classification.kind)
        ? task.retryCounts[run.provider] + 1
        : 0;
      if (
        classification.kind === "subscription_quota_exhausted" &&
        classification.confirmed &&
        run.provider === "subscription"
      ) {
        const resets = Date.parse(classification.resetsAt ?? "");
        const until =
          Number.isFinite(resets) && resets > now
            ? Math.min(resets, now + 8 * 86_400_000)
            : now + policy.cooldownAfterExhaustionMs;
        s.subscription = {
          status: "exhausted",
          exhaustedAt: this.iso(now),
          resetsAt: classification.resetsAt,
          cooldownUntil: this.iso(until),
          exhaustionRunId: run.runId,
          recoveredAt: null,
        };
      }
      audit("run_settled", {
        runId: run.runId,
        outcome: "failed",
        kind: classification.kind,
        confirmed: classification.confirmed,
      });
      return { recorded: true, kind: classification.kind };
    });
    // Told after the fact and never gating: the return to the subscription is good news, not a spend.
    const { plan } = recovered;
    if (plan !== null) {
      await this.tell(
        this.buildNotification({
          kind: "subscription_recovered",
          severity: "info",
          req: {
            requestId: `recovered:${input.runId}`,
            logicalTaskId: plan.logicalTaskId,
            projectId: plan.projectId,
            threadId: plan.threadId,
            model: plan.model,
          },
          runId: input.runId,
          summary: "The subscription accepted a run again; later runs use it, not the API key.",
          detail: {
            reason: "verified_recovery",
            toProvider: "subscription",
            costBasis: "subscription",
          },
        }),
      );
    }
    return result;
  }

  private runIn(
    s: State,
    runId: string,
  ): { taskId: string; task: TaskState; run: RunRecord } | undefined {
    for (const [taskId, task] of Object.entries(s.tasks)) {
      const run = task.runs.find((r) => r.runId === runId);
      if (run) return { taskId, task, run };
    }
    return undefined;
  }

  /** Records that the executor started the run, and which thread it is. Once only. */
  async confirmLaunch(runId: string, input: { readonly threadId: string }): Promise<LaunchResult> {
    if (
      typeof input.threadId !== "string" ||
      input.threadId.trim() === "" ||
      input.threadId.length > 200
    ) {
      return { ok: false, reason: "not_unresolved" };
    }
    return this.d.store.transact((s, audit) => {
      const found = this.runIn(s, runId);
      if (!found) return { ok: false, reason: "unknown_run" } as const;
      const { launch } = found.run;
      if (launch.state === "confirmed") return { ok: false, reason: "already_confirmed" } as const;
      if (launch.state === "abandoned") return { ok: false, reason: "abandoned" } as const;
      launch.state = "confirmed";
      launch.threadId = input.threadId;
      launch.confirmedAt = this.iso();
      audit("launch_confirmed", { runId, threadId: input.threadId });
      return { ok: true } as const;
    });
  }

  /** The outcome of starting the run is not known. The task stays blocked; nothing is sent again. */
  async markLaunchAmbiguous(runId: string, reason: string): Promise<LaunchResult> {
    return this.d.store.transact((s, audit) => {
      const found = this.runIn(s, runId);
      if (!found) return { ok: false, reason: "unknown_run" } as const;
      const { launch } = found.run;
      if (launch.state === "ambiguous") return { ok: true } as const;
      if (launch.state !== "intent") return { ok: false, reason: "not_unresolved" } as const;
      launch.state = "ambiguous";
      launch.note = redactText(reason).slice(0, 300);
      audit("launch_ambiguous", { runId, reason: launch.note });
      return { ok: true } as const;
    });
  }

  /**
   * Gives up a launch that is known not to have happened. An executor that refused before sending
   * may say so itself (`definitive`); an unknown outcome is released only by a named person.
   * The run ends as cancelled, counts as neither a failure nor a switch, and is not retried here.
   */
  async abandonLaunch(
    runId: string,
    input: { readonly reason: string; readonly definitive?: boolean; readonly operator?: string },
  ): Promise<LaunchResult> {
    return this.d.store.transact((s, audit) => {
      const found = this.runIn(s, runId);
      if (!found) return { ok: false, reason: "unknown_run" } as const;
      const { task, run } = found;
      const { launch } = run;
      if (launch.state !== "intent" && launch.state !== "ambiguous") {
        return { ok: false, reason: "not_unresolved" } as const;
      }
      const operator = input.operator?.trim() ?? "";
      const allowed = operator !== "" || (launch.state === "intent" && input.definitive === true);
      if (!allowed) return { ok: false, reason: "operator_decision_required" } as const;
      launch.state = "abandoned";
      launch.note = redactText(input.reason).slice(0, 300);
      run.settledAt = this.iso();
      run.outcome = "cancelled";
      if (task.activeRunId === runId) task.activeRunId = null;
      if (
        s.plans[run.planId]?.reason === "subscription_quota_exhausted" &&
        task.fallbackSwitches > 0
      ) {
        task.fallbackSwitches--;
      }
      audit("launch_abandoned", {
        runId,
        operator: operator === "" ? null : operator,
        reason: launch.note,
      });
      return { ok: true } as const;
    });
  }

  /** Runs whose launch has no confirmed outcome: what a restart must reconcile, never replay. */
  async unresolvedLaunches(): Promise<ReadonlyArray<UnresolvedLaunch>> {
    const out: Array<UnresolvedLaunch> = [];
    for (const [logicalTaskId, task] of Object.entries(this.d.store.read().tasks)) {
      for (const run of task.runs) {
        if (run.launch.state === "intent" || run.launch.state === "ambiguous") {
          out.push({
            logicalTaskId,
            runId: run.runId,
            provider: run.provider,
            state: run.launch.state,
            idempotencyKey: run.launch.idempotencyKey,
            intentAt: run.launch.intentAt,
          });
        }
      }
    }
    return out;
  }

  /** The router's record of one run, for callers that must check it before acting on a claim about it. */
  async findRun(runId: string): Promise<
    | {
        readonly logicalTaskId: string;
        readonly provider: ProviderRole;
        readonly billingSource: BillingSource;
        readonly settled: boolean;
        readonly launchState: string;
        readonly intentAt: string;
        readonly threadId: string | null;
        readonly hasEvidence: boolean;
        /** What the plan that started this run was asked for. */
        readonly projectId: string;
        readonly model: string;
        readonly sourceThreadId: string;
      }
    | undefined
  > {
    const found = this.runIn(this.d.store.read(), runId);
    if (!found) return undefined;
    const { run } = found;
    const plan = this.d.store.read().plans[run.planId];
    return {
      projectId: plan?.projectId ?? "",
      model: plan?.model ?? "",
      sourceThreadId: plan?.threadId ?? "",
      logicalTaskId: found.taskId,
      provider: run.provider,
      billingSource: run.billingSource,
      settled: run.settledAt !== null,
      launchState: run.launch.state,
      intentAt: run.launch.intentAt,
      threadId: run.launch.threadId,
      hasEvidence: run.evidence !== null,
    };
  }

  /**
   * Keeps structured provider evidence for a run that is still active. Only a subscription run can
   * carry quota evidence, the first record wins, and nothing recorded later can change a settled run.
   */
  async recordRunEvidence(
    runId: string,
    evidence: FailureEvidence,
  ): Promise<
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly reason:
          | "unknown_run"
          | "run_settled"
          | "not_subscription_run"
          | "already_recorded";
      }
  > {
    return this.d.store.transact((s, audit) => {
      const found = this.runIn(s, runId);
      if (!found) return { ok: false, reason: "unknown_run" } as const;
      const { run } = found;
      if (run.settledAt !== null) return { ok: false, reason: "run_settled" } as const;
      if (run.provider !== "subscription")
        return { ok: false, reason: "not_subscription_run" } as const;
      if (run.evidence !== null) return { ok: false, reason: "already_recorded" } as const;
      run.evidence = redactDeep(evidence);
      audit("run_evidence_recorded", { runId, rateLimit: run.evidence.rateLimit ?? null });
      return { ok: true } as const;
    });
  }

  get mode(): PolicyConfig["mode"] {
    return this.d.policy.mode;
  }

  /** What a delivered paid notice proves, so a caller can say whether paid use is even possible. */
  get channelAssurance(): NonNullable<NotificationChannel["assurance"]> {
    return this.d.channel.assurance ?? "durable_record";
  }

  /** Whether the owner's standing consent covers paid use for a project right now. */
  hasPaidConsent(projectId: string): boolean {
    return this.consentCovers(projectId);
  }

  /** The run a confirmed thread belongs to, if any. */
  async findRunByThread(
    threadId: string,
  ): Promise<
    { logicalTaskId: string; runId: string; provider: ProviderRole; settled: boolean } | undefined
  > {
    for (const [logicalTaskId, task] of Object.entries(this.d.store.read().tasks)) {
      const run = task.runs.find((r) => r.launch.threadId === threadId);
      if (run)
        return {
          logicalTaskId,
          runId: run.runId,
          provider: run.provider,
          settled: run.settledAt !== null,
        };
    }
    return undefined;
  }

  /** Returns true once per key, so a side effect guarded by it cannot run twice. */
  async claimSideEffect(logicalTaskId: string, key: string): Promise<boolean> {
    return this.d.store.transact((s, audit) => {
      const task = ensureTask(s, logicalTaskId);
      if (task.sideEffects.includes(key)) return false;
      task.sideEffects.push(key);
      audit("side_effect_claimed", { logicalTaskId, key });
      return true;
    });
  }
}
