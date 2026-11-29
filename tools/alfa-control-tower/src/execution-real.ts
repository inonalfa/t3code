import type {
  ExecutionAdapter,
  LaunchIntent,
  LaunchOutcome,
  LookupOutcome,
} from "./execution.ts";

export interface T3ExecutionClient {
  readonly launch: (input: {
    readonly clientRequestId: string;
    readonly projectId: string;
    readonly prompt: string;
    readonly model: string;
    readonly runtimeMode: "auto";
  }) => Promise<{ readonly status: "launched"; readonly threadId: string } | { readonly status: "rejected"; readonly reason: string }>;
  readonly lookupByClientRequestId: (clientRequestId: string) => Promise<
    | { readonly found: true; readonly threadId: string }
    | { readonly found: false }
    | { readonly found: "unknown" }
  >;
}

const assertIntent = (intent: LaunchIntent) => {
  if (intent.runtimeMode !== "auto") throw new Error("runtime_mode_must_be_auto");
  if (intent.idempotencyKey.trim() === "") throw new Error("missing_idempotency_key");
  if (intent.projectId.trim() === "") throw new Error("missing_project");
};

export const makeT3ExecutionAdapter = (client: T3ExecutionClient): ExecutionAdapter => ({
  name: "t3-execution",
  kind: "live",
  launch: async (intent: LaunchIntent): Promise<LaunchOutcome> => {
    assertIntent(intent);
    return client.launch({
      clientRequestId: intent.idempotencyKey,
      projectId: intent.projectId,
      prompt: intent.prompt,
      model: intent.model,
      runtimeMode: "auto",
    });
  },
  lookup: async (idempotencyKey: string): Promise<LookupOutcome> =>
    client.lookupByClientRequestId(idempotencyKey),
});
