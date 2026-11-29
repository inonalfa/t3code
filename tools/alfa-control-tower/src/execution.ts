/**
 * The write-capable side. It is a separate interface from everything that reads (the monitor), and
 * the only implementations in this build are a mock and a refusing stub. A live adapter would need
 * a credential that can start threads, which the read-only monitor credential must never be.
 */
export type RuntimeMode = "auto";

export interface LaunchIntent {
  /** Stable for one logical dispatch. An executor that can dedupe should; the caller never relies on it. */
  readonly idempotencyKey: string;
  readonly runId: string;
  readonly logicalTaskId: string;
  readonly projectId: string;
  readonly instanceId: string;
  readonly provider: "subscription" | "api";
  readonly model: string;
  /** New development agents are started in `auto`, never in a broader mode. */
  readonly runtimeMode: RuntimeMode;
  readonly prompt: string;
}

export type LaunchOutcome =
  | { readonly status: "launched"; readonly threadId: string }
  /** The executor definitely did not start anything. */
  | { readonly status: "rejected"; readonly reason: string };

export type LookupOutcome =
  | { readonly found: true; readonly threadId: string }
  | { readonly found: false }
  | { readonly found: "unknown" };

export interface ExecutionAdapter {
  readonly name: string;
  readonly kind: "mock" | "live";
  /** A throw or a timeout means the outcome is unknown, not that nothing happened. */
  readonly launch: (intent: LaunchIntent) => Promise<LaunchOutcome>;
  /** Read-only: asks whether a launch with this key exists. */
  readonly lookup: (idempotencyKey: string) => Promise<LookupOutcome>;
}

/** Refuses everything. The default wherever no executor has been chosen. */
export const makeDisabledExecutionAdapter = (): ExecutionAdapter => ({
  name: "disabled",
  kind: "mock",
  launch: async () => ({ status: "rejected", reason: "execution_disabled" }),
  lookup: async () => ({ found: "unknown" }),
});

export interface MockExecutionAdapter extends Omit<ExecutionAdapter, "launch"> {
  /** Mutable so a test can wrap it to observe the ledger at the moment of the call. */
  launch: ExecutionAdapter["launch"];
  /** Every launch the tower asked for, in order. */
  readonly launches: Array<LaunchIntent>;
  /** First thread started for each key, which is what `lookup` can see. */
  readonly started: Map<string, string>;
  /** Every thread the pretend executor really started: more than one per key means a duplicate. */
  readonly threads: Array<string>;
  /** Fault injection. */
  behavior: {
    /** `reject`: definite no. `throw_before`: fails before starting. `throw_after`: starts, then the reply is lost. */
    onLaunch: "start" | "reject" | "throw_before" | "throw_after" | "hang";
    /** Whether `lookup` can see what was started. */
    lookup: "truthful" | "unknown";
    /** Whether a repeated key is recognised. A careless executor starts twice; the tower must not depend on it. */
    dedupesKeys: boolean;
  };
}

export const makeMockExecutionAdapter = (): MockExecutionAdapter => {
  let counter = 0;
  const adapter: MockExecutionAdapter = {
    name: "mock",
    kind: "mock",
    launches: [],
    started: new Map(),
    threads: [],
    behavior: { onLaunch: "start", lookup: "truthful", dedupesKeys: true },
    launch: async (intent) => {
      adapter.launches.push(intent);
      const { onLaunch } = adapter.behavior;
      if (onLaunch === "reject") return { status: "rejected", reason: "mock_rejected" };
      if (onLaunch === "throw_before") throw new Error("mock executor unavailable");
      if (onLaunch === "hang") return new Promise<never>(() => {});
      const existing = adapter.started.get(intent.idempotencyKey);
      if (existing !== undefined && adapter.behavior.dedupesKeys) {
        return { status: "launched", threadId: existing };
      }
      counter += 1;
      const threadId = `mock-thread-${counter}`;
      adapter.threads.push(threadId);
      if (!adapter.started.has(intent.idempotencyKey))
        adapter.started.set(intent.idempotencyKey, threadId);
      if (onLaunch === "throw_after") throw new Error("mock executor reply lost");
      return { status: "launched", threadId };
    },
    lookup: async (key) => {
      if (adapter.behavior.lookup === "unknown") return { found: "unknown" };
      const threadId = adapter.started.get(key);
      return threadId === undefined ? { found: false } : { found: true, threadId };
    },
  };
  return adapter;
};
