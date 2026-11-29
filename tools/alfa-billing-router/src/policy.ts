import { TRANSIENT_KINDS } from "./classify.ts";
import type {
  IdentityResult,
  PolicyConfig,
  ProviderRole,
  RunRecord,
  SubscriptionState,
  TaskState,
} from "./types.ts";

export type BlockReason =
  | "not_activated"
  | "run_active"
  | "subscription_identity_unverified"
  | "api_identity_unverified"
  | "recovery_unverified"
  | "retries_exhausted"
  | "api_cap_exhausted"
  | "fallback_budget_exhausted"
  | "no_checkpoint"
  | "auth_failure"
  | "permission_failure"
  | "validation_failure"
  | "unclassified_failure";

export type RunReason =
  | "default"
  | "recovered"
  | "trial_after_cooldown"
  | "retry_transient"
  | "subscription_quota_exhausted"
  | "api_continuation";

export type ActiveDecision =
  | { readonly action: "block"; readonly reason: BlockReason; readonly detail?: string }
  | {
      readonly action: "run";
      readonly provider: ProviderRole;
      readonly reason: RunReason;
      readonly notBefore: number | null;
      /** True when this run moves work from the subscription to the paid API after a failed run. */
      readonly isSwitch: boolean;
    };

export type Decision =
  | ActiveDecision
  | { readonly action: "shadow"; readonly wouldDo: ActiveDecision };

export interface DecideInput {
  readonly config: PolicyConfig;
  readonly now: number;
  readonly subscription: SubscriptionState;
  readonly task: TaskState;
  readonly identities: { readonly subscription: IdentityResult; readonly api: IdentityResult };
  /** null when there is no recovery probe or it could not tell. */
  readonly recoveryVerified: boolean | null;
}

export const backoffMs = (config: PolicyConfig, retriesSoFar: number): number =>
  Math.min(config.backoffMaxMs, config.backoffBaseMs * 2 ** Math.max(0, retriesSoFar));

function lastSettled(task: TaskState): RunRecord | undefined {
  for (let i = task.runs.length - 1; i >= 0; i--) {
    const run = task.runs[i]!;
    // A launch that never happened is not a run the next decision should lean on.
    if (run.settledAt !== null && run.launch.state !== "abandoned") return run;
  }
  return undefined;
}

function decideActive(i: DecideInput): ActiveDecision {
  const { config, now, task, identities } = i;
  const block = (reason: BlockReason, detail?: string): ActiveDecision => ({
    action: "block",
    reason,
    ...(detail ? { detail } : {}),
  });

  if (task.activeRunId !== null) return block("run_active", task.activeRunId);
  if (!identities.subscription.verified) {
    return block("subscription_identity_unverified", identities.subscription.reasons.join(","));
  }

  const run = (
    provider: ProviderRole,
    reason: RunReason,
    notBefore: number | null = null,
    isSwitch = false,
  ): ActiveDecision => {
    if (provider === "api" && !identities.api.verified) {
      return block("api_identity_unverified", identities.api.reasons.join(","));
    }
    return { action: "run", provider, reason, notBefore, isSwitch };
  };

  const fallback = (last: RunRecord | undefined): ActiveDecision => {
    if (!identities.api.verified)
      return block("api_identity_unverified", identities.api.reasons.join(","));
    if (last?.outcome === "failed") {
      if (task.fallbackSwitches >= config.maxFallbackSwitchesPerTask)
        return block("fallback_budget_exhausted");
      if (!last.checkpoint) return block("no_checkpoint");
      return run("api", "subscription_quota_exhausted", null, true);
    }
    return run("api", "api_continuation");
  };

  const last = lastSettled(task);
  const { subscription } = i;
  const cooldownUntil = Date.parse(subscription.cooldownUntil ?? "");
  const cooling =
    subscription.status === "exhausted" && Number.isFinite(cooldownUntil) && now < cooldownUntil;

  const routeByState = (): ActiveDecision => {
    if (subscription.status !== "exhausted") return run("subscription", "default");
    if (cooling) return fallback(undefined);
    if (i.recoveryVerified === true) return run("subscription", "recovered");
    if (config.allowTrialRunAfterCooldown) return run("subscription", "trial_after_cooldown");
    return block("recovery_unverified");
  };

  if (last?.outcome === "failed") {
    const c = last.classification;
    if (!c) return block("unclassified_failure", "failed run without classification");
    if (c.kind === "subscription_quota_exhausted") {
      if (!c.confirmed || last.provider !== "subscription")
        return block("unclassified_failure", "unconfirmed quota");
      // Once the cooldown has passed the quota has probably reset, so the recovery path decides.
      return cooling ? fallback(last) : routeByState();
    }
    if (TRANSIENT_KINDS.has(c.kind)) {
      const retries = task.retryCounts[last.provider];
      if (retries > config.maxTransientRetries) return block("retries_exhausted", `${c.kind}`);
      const settledAt = Date.parse(last.settledAt ?? "") || now;
      return run(last.provider, "retry_transient", settledAt + backoffMs(config, retries - 1));
    }
    if (c.kind === "api_cap_exhausted") return block("api_cap_exhausted");
    if (c.kind === "auth") return block("auth_failure");
    if (c.kind === "permission") return block("permission_failure");
    if (c.kind === "validation") return block("validation_failure");
    return block("unclassified_failure", c.kind);
  }

  return routeByState();
}

/**
 * Decides which provider the next run of a task should use. Pure: it reads a snapshot and returns
 * what to do. `shadow` mode reports the decision without authorising anything.
 */
export function decide(input: DecideInput): Decision {
  if (input.config.mode === "disabled") return { action: "block", reason: "not_activated" };
  const inner = decideActive(input);
  return input.config.mode === "shadow" ? { action: "shadow", wouldDo: inner } : inner;
}
