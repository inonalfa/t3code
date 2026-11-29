import type { ExecutionAdapter, LaunchIntent, LaunchOutcome, LookupOutcome } from "./execution.ts";

/** T3's own limits for an MCP `clientRequestId` and prompt; checked here so an oversized one fails before any call. */
const MAX_PROMPT_LENGTH = 120_000;
const CLIENT_REQUEST_ID = /^[!-~]{1,256}$/;

/**
 * The port a real client must fill. No implementation exists in this repo, and T3 gives none a
 * safe basis today: MCP idempotency is scoped to the sign-in session (`client:<sessionId>`), so the
 * same `clientRequestId` after a re-sign-in or restart does not dedupe, and there is no MCP call that
 * looks a launch up by `clientRequestId`. Both are hard blockers for live use.
 */
export interface T3ExecutionClient {
  /** Must start the thread on `instanceId` only; the router already chose it. A throw means "outcome unknown". */
  readonly launch: (input: {
    readonly clientRequestId: string;
    readonly projectId: string;
    readonly instanceId: string;
    readonly provider: LaunchIntent["provider"];
    readonly prompt: string;
    readonly model: string;
    readonly runtimeMode: "auto";
  }) => Promise<unknown>;
  /** Leave unset unless a lookup that really sees every launch exists: without it recovery is always "unknown". */
  readonly lookupByClientRequestId?: (clientRequestId: string) => Promise<unknown>;
}

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/** A definite refusal before any call: nothing was started, so this is `rejected`, not an ambiguous throw. */
const intentProblem = (intent: LaunchIntent): string | undefined => {
  if (intent.runtimeMode !== "auto") return "runtime_mode_must_be_auto";
  if (!CLIENT_REQUEST_ID.test(intent.idempotencyKey)) return "invalid_idempotency_key";
  if (intent.provider !== "subscription" && intent.provider !== "api") return "invalid_provider";
  if (!nonEmpty(intent.projectId)) return "missing_project";
  if (!nonEmpty(intent.instanceId)) return "missing_instance";
  if (!nonEmpty(intent.model)) return "missing_model";
  if (!nonEmpty(intent.prompt) || intent.prompt.length > MAX_PROMPT_LENGTH) return "invalid_prompt";
  return undefined;
};

/** A reply that is not exactly one of the two known shapes is an unknown outcome, never a launch. */
const parseLaunchOutcome = (raw: unknown): LaunchOutcome => {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.status === "launched" && nonEmpty(r.threadId)) {
    return { status: "launched", threadId: r.threadId };
  }
  if (r.status === "rejected" && nonEmpty(r.reason)) {
    return { status: "rejected", reason: r.reason };
  }
  throw new Error("malformed_launch_reply");
};

const parseLookupOutcome = (raw: unknown): LookupOutcome => {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.found === true && nonEmpty(r.threadId)) return { found: true, threadId: r.threadId };
  if (r.found === false) return { found: false };
  return { found: "unknown" };
};

export const makeT3ExecutionAdapter = (client: T3ExecutionClient): ExecutionAdapter => ({
  name: "t3-execution",
  kind: "live",
  launch: async (intent: LaunchIntent): Promise<LaunchOutcome> => {
    const problem = intentProblem(intent);
    if (problem !== undefined) return { status: "rejected", reason: problem };
    return parseLaunchOutcome(
      await client.launch({
        clientRequestId: intent.idempotencyKey,
        projectId: intent.projectId,
        instanceId: intent.instanceId,
        provider: intent.provider,
        prompt: intent.prompt,
        model: intent.model,
        runtimeMode: "auto",
      }),
    );
  },
  lookup: async (idempotencyKey: string): Promise<LookupOutcome> => {
    if (client.lookupByClientRequestId === undefined || !CLIENT_REQUEST_ID.test(idempotencyKey)) {
      return { found: "unknown" };
    }
    return parseLookupOutcome(await client.lookupByClientRequestId(idempotencyKey));
  },
});
