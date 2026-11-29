import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { DEFAULT_POLICY } from "../src/config.ts";
import { makeMemoryChannel } from "../src/notify.ts";
import { BillingRouter } from "../src/router.ts";
import { FileStore } from "../src/store.ts";
import type {
  AuthFacts,
  ConsentGrant,
  FailureEvidence,
  InstanceConfig,
  NotificationChannel,
  PolicyConfig,
} from "../src/types.ts";

/** Obviously fake. Matches the credential patterns so leak checks can look for it. */
export const SENTINEL = ["sk", "ant", "TESTSENTINEL0000000000"].join("-");

export const ENV_SUB = {
  anthropicApiKey: "empty",
  anthropicAuthToken: "absent",
  oauthTokenEnv: "absent",
  baseUrlOverride: false,
  cloudProvider: false,
} as const;
export const ENV_API = { ...ENV_SUB, anthropicApiKey: "set" } as const;

// The subscription shape is assumed, not captured: the owner has not completed native login yet.
export const SUB_OK: AuthFacts = {
  origin: "claude-cli",
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  subscriptionType: "max",
  env: ENV_SUB,
};
// Matches output captured from Claude Code 2.1.332 with an API key in the environment.
export const API_OK: AuthFacts = {
  origin: "claude-cli",
  loggedIn: true,
  authMethod: "api_key",
  apiProvider: "firstParty",
  apiKeySource: "ANTHROPIC_API_KEY",
  env: ENV_API,
};

export const INSTANCES = {
  subscription: {
    instanceId: "claude-subscription",
    role: "subscription",
    configDir: path.resolve(os.tmpdir(), "t3-test-sub"),
  },
  api: {
    instanceId: "claudeAgent",
    role: "api",
    configDir: path.resolve(os.tmpdir(), "t3-test-api"),
  },
} as const satisfies Record<string, InstanceConfig>;

export interface Harness {
  readonly dir: string;
  readonly store: FileStore;
  readonly channel: ReturnType<typeof makeMemoryChannel>;
  readonly router: BillingRouter;
  readonly facts: Map<string, AuthFacts | undefined>;
  readonly clock: { t: number; now: () => number; sleep: (ms: number) => Promise<void> };
  readonly recovery: { result: { verified: boolean; reason: string } | "throw" };
  readonly probeCalls: { auth: number; recovery: number };
  readonly consent: { current: ConsentGrant | undefined };
  newRouter: (overrides?: {
    channel?: NotificationChannel;
    policy?: Partial<PolicyConfig>;
    probeAuth?: (instance: InstanceConfig) => Promise<AuthFacts | undefined>;
  }) => BillingRouter;
  cleanup: () => void;
}

export const CONSENT: ConsentGrant = {
  grantedBy: "owner",
  grantedAt: "2026-11-01T00:00:00.000Z",
  expiresAt: "2027-12-31T00:00:00.000Z",
  projectIds: ["project-1"],
};

export function makeHarness(
  options: {
    policy?: Partial<PolicyConfig>;
    dir?: string;
    instances?: { subscription: InstanceConfig; api: InstanceConfig };
    /** null: no standing consent. */
    consent?: ConsentGrant | null;
  } = {},
): Harness {
  const consent: { current: ConsentGrant | undefined } = {
    current: options.consent === null ? undefined : (options.consent ?? CONSENT),
  };
  const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "alfa-router-test-"));
  const clock = {
    t: Date.parse("2026-12-01T10:00:00.000Z"),
    now: () => clock.t,
    sleep: async (ms: number) => {
      await new Promise((resolve) => setTimeout(resolve, Math.min(ms, 2)));
    },
  };
  const store = new FileStore(dir, clock);
  const channel = makeMemoryChannel();
  const facts = new Map<string, AuthFacts | undefined>([
    [INSTANCES.subscription.instanceId, SUB_OK],
    [INSTANCES.api.instanceId, API_OK],
  ]);
  const recovery: Harness["recovery"] = { result: { verified: false, reason: "test" } };
  const probeCalls = { auth: 0, recovery: 0 };
  const policy: PolicyConfig = { ...DEFAULT_POLICY, mode: "active", ...options.policy };
  const newRouter: Harness["newRouter"] = (overrides = {}) =>
    new BillingRouter({
      store,
      channel: overrides.channel ?? channel,
      policy: { ...policy, ...overrides.policy },
      environmentId: "env-test",
      instances: options.instances ?? INSTANCES,
      consent: () => consent.current,
      probeAuth:
        overrides.probeAuth ??
        (async (instance) => {
          probeCalls.auth++;
          return facts.get(instance.instanceId);
        }),
      probeRecovery: async () => {
        probeCalls.recovery++;
        if (recovery.result === "throw") throw new Error("usage endpoint down");
        return recovery.result;
      },
      clock,
    });
  return {
    dir,
    store,
    channel,
    router: newRouter(),
    facts,
    clock,
    recovery,
    probeCalls,
    newRouter,
    consent,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

let counter = 0;
export const req = (
  overrides: Partial<{
    requestId: string;
    logicalTaskId: string;
    estimatedCostUsd: number | null;
  }> = {},
) => ({
  requestId: `req-${++counter}`,
  logicalTaskId: "task-1",
  projectId: "project-1",
  threadId: "thread-1",
  model: "claude-sonnet-5-5",
  ...overrides,
});

export const QUOTA_FAILURE = {
  providerClass: "usage_limit" as const,
  message: "limit reached",
  rateLimit: {
    status: "rejected" as const,
    type: "five_hour",
    resetsAt: "2026-12-01T15:00:00.000Z",
  },
};

export const CHECKPOINT = {
  summary: "Edited three files and opened the branch.",
  completedSideEffects: ["git:push:branch-x", "pr:create:42"],
  pendingSteps: ["run the test suite", "write the report"],
  gitHead: "abc1234",
};

/** Plans, dispatches and settles one run on whichever provider the router picks. */
export async function runOnce(
  h: Harness,
  settle: {
    outcome: "completed" | "failed";
    failure?: FailureEvidence;
    checkpoint?: typeof CHECKPOINT;
  },
  task = "task-1",
) {
  const planned = await h.router.planRun(req({ logicalTaskId: task }));
  if (planned.status !== "authorized") return { planned } as const;
  const dispatched = await h.router.commitDispatch(planned.plan.planId);
  if (!dispatched.ok) return { planned, dispatched } as const;
  const settled = await h.router.settleRun({
    logicalTaskId: task,
    runId: planned.plan.runId,
    outcome: settle.outcome,
    ...(settle.failure ? { failure: settle.failure } : {}),
    ...(settle.checkpoint ? { checkpoint: settle.checkpoint } : {}),
  });
  return { planned, dispatched, settled } as const;
}

export function allFilesText(dir: string): string {
  const out: Array<string> = [];
  const walk = (d: string) => {
    for (const name of fs.readdirSync(d)) {
      const full = path.join(d, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else out.push(fs.readFileSync(full, "utf8"));
    }
  };
  walk(dir);
  return out.join("\n");
}
