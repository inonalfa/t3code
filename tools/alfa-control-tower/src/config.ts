import { LIVE_ACTIVE_ENABLED, type TowerConfig, type TowerMode } from "./tower.ts";

const fail = (message: string): never => {
  throw new Error(`invalid control tower config: ${message}`);
};

const ids = (name: string, value: unknown, required: boolean): Array<string> => {
  if (value === undefined && !required) return [];
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.trim() === "")
  ) {
    return fail(`${name} must be a list of non-empty strings`);
  }
  if (required && value.length === 0)
    return fail(`${name} must name at least one project; there is no default scope`);
  return value.map((item: string) => item.trim());
};

/**
 * Reads the tower's own settings. Nothing here can name a credential, enable a live executor, or
 * choose a runtime mode: those are not settings.
 */
export const parseTowerConfig = (raw: unknown): TowerConfig & { readonly executor: "mock" } => {
  const r = (raw ?? {}) as Record<string, unknown>;
  const mode: TowerMode = r.mode === undefined ? "disabled" : (r.mode as TowerMode);
  if (!["disabled", "shadow", "active"].includes(mode))
    fail("mode must be disabled, shadow or active");
  if (r.executor !== undefined && r.executor !== "mock") {
    fail(
      LIVE_ACTIVE_ENABLED
        ? "executor must be mock"
        : "only the mock executor exists in this build; a live executor is not enabled",
    );
  }
  if (typeof r.environmentId !== "string" || r.environmentId.trim() === "")
    fail("environmentId is required");
  const subscription = (r.instances as { subscription?: unknown } | undefined)?.subscription;
  const api = (r.instances as { api?: unknown } | undefined)?.api;
  if (
    typeof subscription !== "string" ||
    typeof api !== "string" ||
    subscription === "" ||
    api === "" ||
    subscription === api
  ) {
    fail("instances.subscription and instances.api must be two different instance ids");
  }
  const timeout = r.launchTimeoutMs === undefined ? 30_000 : r.launchTimeoutMs;
  if (
    typeof timeout !== "number" ||
    !Number.isInteger(timeout) ||
    timeout < 10 ||
    timeout > 300_000
  ) {
    fail("launchTimeoutMs must be an integer from 10 to 300000");
  }
  if (r.autoFailover !== undefined && typeof r.autoFailover !== "boolean")
    fail("autoFailover must be boolean");
  return {
    mode,
    executor: "mock",
    scope: {
      environmentId: (r.environmentId as string).trim(),
      allowedProjectIds: ids("allowedProjectIds", r.allowedProjectIds, true),
      excludedProjectIds: ids("excludedProjectIds", r.excludedProjectIds, false),
      excludedThreadIds: ids("excludedThreadIds", r.excludedThreadIds, false),
    },
    instances: { subscription: subscription as string, api: api as string },
    launchTimeoutMs: timeout as number,
    autoFailover: r.autoFailover === true,
  };
};
