import * as path from "node:path";

import { containsSecret } from "./redact.ts";
import type { ConsentGrant, InstanceConfig, PolicyConfig } from "./types.ts";

export const DEFAULT_POLICY: PolicyConfig = {
  mode: "disabled",
  maxTransientRetries: 3,
  backoffBaseMs: 30_000,
  backoffMaxMs: 15 * 60_000,
  cooldownAfterExhaustionMs: 30 * 60_000,
  maxFallbackSwitchesPerTask: 1,
  apiMonthlyCapUsd: null,
  allowTrialRunAfterCooldown: false,
  recoveryMaxUsedPercent: 90,
  maxDeliveryAttempts: 5,
  lockTtlMs: 2 * 60_000,
  planTtlMs: 10 * 60_000,
  requireHumanReceiptForPaid: true,
  requirePaidConsent: true,
};

const SECRET_ENV_NAMES = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
]);

export interface RouterFileConfig {
  readonly environmentId: string;
  readonly stateDir: string;
  readonly notificationsFile: string;
  readonly claudeCommand: ReadonlyArray<string>;
  readonly subscription: InstanceConfig & { readonly env: Readonly<Record<string, string>> };
  readonly api: InstanceConfig & { readonly env: Readonly<Record<string, string>> };
  readonly policy: PolicyConfig;
}

const fail = (message: string): never => {
  throw new Error(`invalid router config: ${message}`);
};

function integer(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return fail(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

/** These two safeguards can be read but not switched off from a file. */
function requireTrue(name: string, value: unknown): true {
  if (value !== true) return fail(`${name} cannot be turned off`);
  return true;
}

export function parsePolicy(raw: unknown): PolicyConfig {
  const input = (raw ?? {}) as Record<string, unknown>;
  const merged = { ...DEFAULT_POLICY, ...input } as Record<string, unknown>;
  if (!["disabled", "shadow", "active"].includes(merged.mode as string)) {
    fail("policy.mode must be disabled, shadow or active");
  }
  if (merged.apiMonthlyCapUsd !== null) {
    fail(
      "policy.apiMonthlyCapUsd must be null: ALFA sets no cap and does not track spend (provider caps still apply)",
    );
  }
  if (typeof merged.allowTrialRunAfterCooldown !== "boolean") {
    fail("policy.allowTrialRunAfterCooldown must be boolean");
  }
  const percent = merged.recoveryMaxUsedPercent;
  if (typeof percent !== "number" || !(percent > 0 && percent <= 100)) {
    fail("policy.recoveryMaxUsedPercent must be in (0, 100]");
  }
  const backoffBaseMs = integer("policy.backoffBaseMs", merged.backoffBaseMs, 1, 3_600_000);
  const backoffMaxMs = integer(
    "policy.backoffMaxMs",
    merged.backoffMaxMs,
    backoffBaseMs,
    86_400_000,
  );
  return {
    mode: merged.mode as PolicyConfig["mode"],
    maxTransientRetries: integer("policy.maxTransientRetries", merged.maxTransientRetries, 0, 10),
    backoffBaseMs,
    backoffMaxMs,
    cooldownAfterExhaustionMs: integer(
      "policy.cooldownAfterExhaustionMs",
      merged.cooldownAfterExhaustionMs,
      60_000,
      7 * 86_400_000,
    ),
    maxFallbackSwitchesPerTask: integer(
      "policy.maxFallbackSwitchesPerTask",
      merged.maxFallbackSwitchesPerTask,
      0,
      5,
    ),
    apiMonthlyCapUsd: null,
    allowTrialRunAfterCooldown: merged.allowTrialRunAfterCooldown as boolean,
    recoveryMaxUsedPercent: percent as number,
    maxDeliveryAttempts: integer("policy.maxDeliveryAttempts", merged.maxDeliveryAttempts, 1, 20),
    lockTtlMs: integer("policy.lockTtlMs", merged.lockTtlMs, 1_000, 3_600_000),
    planTtlMs: integer("policy.planTtlMs", merged.planTtlMs, 1_000, 86_400_000),
    requireHumanReceiptForPaid: requireTrue(
      "policy.requireHumanReceiptForPaid",
      merged.requireHumanReceiptForPaid,
    ),
    requirePaidConsent: requireTrue("policy.requirePaidConsent", merged.requirePaidConsent),
  };
}

function parseInstance(name: string, raw: unknown, role: InstanceConfig["role"]) {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (typeof r.instanceId !== "string" || r.instanceId.trim() === "")
    fail(`${name}.instanceId is required`);
  if (typeof r.configDir !== "string" || !path.isAbsolute(r.configDir)) {
    fail(`${name}.configDir must be an absolute path`);
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries((r.env ?? {}) as Record<string, unknown>)) {
    if (typeof value !== "string") fail(`${name}.env.${key} must be a string`);
    // Only an explicit empty value is allowed for credential variables: the config never carries one.
    if (SECRET_ENV_NAMES.has(key.toUpperCase()) && value !== "") {
      fail(`${name}.env.${key} must be empty; credentials never belong in this file`);
    }
    env[key] = value as string;
  }
  return {
    instanceId: (r.instanceId as string).trim(),
    role,
    configDir: path.resolve(r.configDir as string),
    env,
  };
}

export function parseRouterConfig(raw: unknown): RouterFileConfig {
  if (containsSecret(JSON.stringify(raw ?? null)))
    fail("the file contains something shaped like a credential");
  const r = (raw ?? {}) as Record<string, unknown>;
  if (typeof r.environmentId !== "string" || r.environmentId === "")
    fail("environmentId is required");
  if (typeof r.stateDir !== "string" || !path.isAbsolute(r.stateDir))
    fail("stateDir must be absolute");
  if (typeof r.notificationsFile !== "string" || !path.isAbsolute(r.notificationsFile)) {
    fail("notificationsFile must be absolute");
  }
  const command = r.claudeCommand ?? ["claude"];
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.some((c) => typeof c !== "string")
  ) {
    fail("claudeCommand must be a non-empty array of strings");
  }
  const subscription = parseInstance("subscription", r.subscription, "subscription");
  const api = parseInstance("api", r.api, "api");
  if (subscription.instanceId === api.instanceId)
    fail("subscription and api must be different instances");
  if (subscription.env.ANTHROPIC_API_KEY !== "") {
    fail(
      "subscription.env.ANTHROPIC_API_KEY must be set to an empty string so an inherited key cannot bill the subscription instance",
    );
  }
  return {
    environmentId: r.environmentId as string,
    stateDir: path.resolve(r.stateDir as string),
    notificationsFile: path.resolve(r.notificationsFile as string),
    claudeCommand: command as ReadonlyArray<string>,
    subscription,
    api,
    policy: parsePolicy(r.policy),
  };
}

/** Reads the owner's consent file. It never creates one; absence means no consent. */
export function parseConsentGrant(raw: unknown): ConsentGrant {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (typeof r.grantedBy !== "string" || r.grantedBy.trim() === "")
    fail("consent.grantedBy is required");
  for (const key of ["grantedAt", "expiresAt"] as const) {
    if (typeof r[key] !== "string" || !Number.isFinite(Date.parse(r[key])))
      fail(`consent.${key} must be an ISO date`);
  }
  const expires = Date.parse(r.expiresAt as string);
  const granted = Date.parse(r.grantedAt as string);
  if (expires <= granted || expires - granted > 90 * 86_400_000) {
    fail("consent must expire within 90 days of being granted");
  }
  const projects = r.projectIds;
  if (
    !Array.isArray(projects) ||
    projects.length === 0 ||
    projects.some((p) => typeof p !== "string" || p === "")
  ) {
    fail("consent.projectIds must list the projects it covers");
  }
  return {
    grantedBy: (r.grantedBy as string).trim(),
    grantedAt: r.grantedAt as string,
    expiresAt: r.expiresAt as string,
    projectIds: projects as Array<string>,
  };
}
