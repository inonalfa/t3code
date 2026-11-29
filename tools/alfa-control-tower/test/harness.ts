import {
  CHECKPOINT,
  CONSENT,
  INSTANCES,
  allFilesText,
  makeHarness as makeRouterHarness,
  type Harness as RouterHarness,
} from "../../alfa-billing-router/test/harness.ts";
import type { BillingRouter } from "../../alfa-billing-router/src/router.ts";
import type {
  CheckpointInput,
  ConsentGrant,
  NotificationChannel,
  PolicyConfig,
} from "../../alfa-billing-router/src/types.ts";
import { makeSimulatedReceiptChannel } from "../src/delivery.ts";
import { makeMockExecutionAdapter } from "../src/execution.ts";
import { ControlTower, type RequestResult, type TowerConfig } from "../src/tower.ts";

export { CHECKPOINT, INSTANCES, allFilesText };

export const PROJECT = "project-1";
export const OTHER_PROJECT = "project-personal";
export const ENV_ID = "env-test";

export const iso = (ms: number) => new Date(ms).toISOString();

export interface TowerHarness {
  readonly base: RouterHarness;
  readonly router: BillingRouter;
  readonly channel: ReturnType<typeof makeSimulatedReceiptChannel>;
  readonly adapter: ReturnType<typeof makeMockExecutionAdapter>;
  readonly tower: ControlTower;
  readonly checkpoints: { current: CheckpointInput | undefined };
  readonly config: TowerConfig;
  /** A fresh tower and router over the same state directory, as after a restart. */
  readonly restart: (overrides?: { channel?: NotificationChannel }) => ControlTower;
  readonly report: (
    kind: string,
    threadId: string,
    over?: Record<string, unknown>,
  ) => Record<string, unknown>;
  readonly evidence: (runId: string, over?: Record<string, unknown>) => Record<string, unknown>;
  /** Requests a run for the default task; the same key repeats the same logical dispatch. */
  readonly request: (
    over?: Partial<{
      requestId: string;
      projectId: string;
      threadId: string;
      logicalTaskId: string;
    }>,
  ) => Promise<RequestResult>;
  /** Starts the task on the subscription and returns its run and thread. */
  readonly startOnSubscription: () => Promise<{ runId: string; threadId: string }>;
  /** Runs the task into a confirmed subscription exhaustion. */
  readonly exhaust: () => Promise<{ runId: string; threadId: string }>;
  readonly cleanup: () => void;
}

let counter = 0;

export function makeTowerHarness(
  options: {
    mode?: TowerConfig["mode"];
    policy?: Partial<PolicyConfig>;
    consent?: ConsentGrant | null;
    autoFailover?: boolean;
    launchTimeoutMs?: number;
    scope?: Partial<TowerConfig["scope"]>;
    channel?: NotificationChannel;
  } = {},
): TowerHarness {
  const mode = options.mode ?? "active";
  const base = makeRouterHarness({
    policy: { mode, ...options.policy },
    consent:
      options.consent === undefined ? { ...CONSENT, projectIds: [PROJECT] } : options.consent,
  });
  const channel = makeSimulatedReceiptChannel({ secret: "rehearsal-only" });
  const router = base.newRouter({ channel: options.channel ?? channel });
  const adapter = makeMockExecutionAdapter();
  const checkpoints: { current: CheckpointInput | undefined } = { current: CHECKPOINT };
  const config: TowerConfig = {
    mode,
    scope: {
      environmentId: ENV_ID,
      allowedProjectIds: [PROJECT],
      excludedProjectIds: [],
      excludedThreadIds: [],
      ...options.scope,
    },
    instances: { subscription: INSTANCES.subscription.instanceId, api: INSTANCES.api.instanceId },
    launchTimeoutMs: options.launchTimeoutMs ?? 2_000,
    autoFailover: options.autoFailover ?? false,
  };
  const build = (r: BillingRouter) =>
    new ControlTower({
      router: r,
      adapter,
      config,
      now: () => base.clock.t,
      checkpoints: async () => checkpoints.current,
    });
  const tower = build(router);

  const request: TowerHarness["request"] = (over = {}) =>
    tower.requestRun({
      requestId: over.requestId ?? `req-${++counter}`,
      logicalTaskId: over.logicalTaskId ?? "task-1",
      projectId: over.projectId ?? PROJECT,
      threadId: over.threadId ?? "source-thread",
      model: "claude-sonnet-5-5",
      prompt: "Do the task.",
    });

  const report: TowerHarness["report"] = (kind, threadId, over = {}) => ({
    id: `n-${++counter}`,
    kind,
    severity: "alert",
    environmentId: ENV_ID,
    threadId,
    projectId: PROJECT,
    runId: "t3-run",
    title: null,
    summary: "a summary",
    occurredAt: iso(base.clock.t),
    source: "event",
    verified: true,
    taskSuccessVerified: false,
    ...over,
  });

  const evidence: TowerHarness["evidence"] = (runId, over = {}) => ({
    schema: "alfa.quota-evidence.v1",
    source: "provider_stream",
    logicalTaskId: "task-1",
    runId,
    instanceId: INSTANCES.subscription.instanceId,
    observedAt: iso(base.clock.t),
    rateLimit: {
      status: "rejected",
      type: "five_hour",
      overageAllowed: false,
      resetsAt: Math.floor((base.clock.t + 3_600_000) / 1000),
    },
    ...over,
  });

  const startOnSubscription: TowerHarness["startOnSubscription"] = async () => {
    const result = await request();
    if (result.status !== "dispatched")
      throw new Error(`expected a dispatch, got ${JSON.stringify(result)}`);
    return { runId: result.runId, threadId: result.threadId };
  };

  const exhaust: TowerHarness["exhaust"] = async () => {
    const started = await startOnSubscription();
    const recorded = await tower.recordQuotaEvidence(evidence(started.runId));
    if (recorded.status !== "recorded")
      throw new Error(`evidence refused: ${JSON.stringify(recorded)}`);
    const settled = await tower.ingestMonitorNotification(report("turn_failed", started.threadId));
    if (settled.status !== "settled" || settled.kind !== "subscription_quota_exhausted") {
      throw new Error(`expected exhaustion, got ${JSON.stringify(settled)}`);
    }
    return started;
  };

  return {
    base,
    router,
    channel,
    adapter,
    tower,
    checkpoints,
    config,
    restart: (overrides = {}) =>
      build(base.newRouter({ channel: overrides.channel ?? options.channel ?? channel })),
    report,
    evidence,
    request,
    startOnSubscription,
    exhaust,
    cleanup: base.cleanup,
  };
}
