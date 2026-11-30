import type { BackgroundTask, PollResult, PolledType, ThreadSnapshot } from "./types.ts";

const PROTOCOL_VERSION = "2026-07-28";
const EVENTS_EXTENSION = "io.modelcontextprotocol/events";

// The monitor's whole write surface is nothing. Both tools are declared `reads` on the server,
// which also refuses a read-only grant anything else; this list refuses it here first.
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(["t3_thread_list", "t3_thread_read"]);

const AUTH_CODES = new Set([-32024]);
const FATAL_CODES = new Set([-32023, -32026, -32602, -32601]);

export type FailureKind = "auth" | "protocol" | "transient";

export class McpFailure extends Error {
  readonly kind: FailureKind;
  readonly code: string;
  constructor(kind: FailureKind, code: string, message: string) {
    super(message);
    this.name = "McpFailure";
    this.kind = kind;
    this.code = code;
  }
}

export interface McpClient {
  /** Only the read-only tools; anything else is refused before a request is made. */
  readonly callTool: (
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  readonly pollEvents: (input: {
    readonly name: PolledType;
    readonly cursor: string | null;
    readonly projectIds: ReadonlyArray<string>;
    readonly maxEvents?: number;
  }) => Promise<PollResult>;
  readonly listThreads: (input: {
    readonly projectId: string;
    readonly cursor?: number;
  }) => Promise<{
    readonly threads: ReadonlyArray<ThreadSnapshot>;
    readonly nextCursor: number | null;
  }>;
  readonly readThread: (threadId: string) => Promise<ThreadSnapshot>;
}

export interface McpClientOptions {
  readonly url: string;
  readonly getToken: () => string;
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
  readonly userAgent?: string;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const MAX_BODY_BYTES = 5 * 1024 * 1024;

/** Reads a body up to a bound, so a hostile or broken server cannot make the monitor buffer it all. */
export const readCapped = async (response: Response): Promise<string> => {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES)
    throw new McpFailure("transient", "too_large", "response too large");
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new McpFailure("transient", "too_large", "response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
};

/** One line of inert text: control characters and line breaks become spaces. */
export const inertText = (value: string, max: number): string =>
  value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, max);

const parseBody = (contentType: string, text: string): unknown => {
  if (contentType.includes("text/event-stream")) {
    const line = text.split("\n").find((candidate) => candidate.startsWith("data: "));
    return line === undefined ? undefined : JSON.parse(line.slice("data: ".length));
  }
  return JSON.parse(text);
};

export const makeMcpClient = (options: McpClientOptions): McpClient => {
  let requestId = 0;

  const rpc = async (method: string, name: string, params: Json): Promise<Json> => {
    // A credential that is missing, expired or unsafe will not fix itself: halt, do not retry.
    let token: string;
    try {
      token = options.getToken();
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      throw new McpFailure(
        "auth",
        /^credential_[a-z_]{1,60}$/u.test(code) ? code : "credential_unavailable",
        "credential unavailable",
      );
    }
    let response: Response;
    try {
      response = await options.fetch(options.url, {
        method: "POST",
        // A redirect would carry the credential to another origin.
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "mcp-method": method,
          "mcp-name": name,
          "mcp-protocol-version": PROTOCOL_VERSION,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++requestId,
          method,
          params: {
            name,
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
              "io.modelcontextprotocol/clientCapabilities": {
                extensions: { [EVENTS_EXTENSION]: {} },
              },
              "io.modelcontextprotocol/clientInfo": {
                name: options.userAgent ?? "alfa-event-monitor",
                version: "0.0.0",
              },
            },
          },
        }),
      });
    } catch (error) {
      throw new McpFailure(
        "transient",
        "network",
        error instanceof Error ? error.name : "network error",
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new McpFailure("auth", `http_${response.status}`, "credential rejected");
    }
    if (response.status === 404 || response.status === 400 || response.status === 406) {
      throw new McpFailure("protocol", `http_${response.status}`, "request not accepted");
    }
    if (!response.ok) {
      throw new McpFailure("transient", `http_${response.status}`, "server error");
    }
    let body: unknown;
    try {
      body = parseBody(response.headers.get("content-type") ?? "", await readCapped(response));
    } catch (error) {
      if (error instanceof McpFailure) throw error;
      throw new McpFailure("transient", "bad_body", "unreadable response");
    }
    if (!isObject(body)) throw new McpFailure("protocol", "bad_shape", "not a JSON-RPC response");
    if (isObject(body.error)) {
      const code = typeof body.error.code === "number" ? body.error.code : 0;
      if (AUTH_CODES.has(code)) throw new McpFailure("auth", `rpc_${code}`, "forbidden");
      if (FATAL_CODES.has(code)) throw new McpFailure("protocol", `rpc_${code}`, "rejected");
      throw new McpFailure("transient", `rpc_${code}`, "rpc error");
    }
    if (!isObject(body.result)) throw new McpFailure("protocol", "no_result", "empty result");
    return body.result;
  };

  const callTool = async (tool: string, args: Json): Promise<Json> => {
    if (!READ_ONLY_TOOLS.has(tool)) {
      throw new McpFailure("protocol", "tool_not_allowed", `${tool} is not a read-only tool`);
    }
    const result = await rpc("tools/call", tool, { arguments: args });
    const content = result.structuredContent;
    if (result.isError === true) {
      const code = isObject(content) ? str(content.code, "tool_error") : "tool_error";
      // A thread that is gone, or a grant that lacks the tool, will not change on a retry.
      const kind = code === "capability_denied" ? "auth" : "transient";
      throw new McpFailure(kind, code, "tool failed");
    }
    if (!isObject(content)) throw new McpFailure("protocol", "bad_shape", "no structured result");
    return content;
  };

  const tasksOf = (value: unknown): ReadonlyArray<BackgroundTask> =>
    Array.isArray(value)
      ? value.filter(isObject).map((task) => ({
          kind: str(task.kind, "unknown"),
          ...(typeof task.childThreadId === "string" ? { childThreadId: task.childThreadId } : {}),
        }))
      : [];

  const snapshot = (value: unknown): ThreadSnapshot => {
    if (!isObject(value) || typeof value.threadId !== "string") {
      throw new McpFailure("protocol", "bad_shape", "thread without an id");
    }
    return {
      threadId: value.threadId,
      projectId: str(value.projectId),
      title: inertText(str(value.title), 120),
      status: str(value.status, "unknown"),
      latestRunId: typeof value.latestRunId === "string" ? value.latestRunId : null,
      pendingBackgroundTasks: tasksOf(value.pendingBackgroundTasks),
      link: typeof value.link === "string" && value.link.length <= 600 ? value.link : null,
      // A count is a non-negative integer; anything else is "unknown", never a request.
      pendingRequestCount:
        typeof value.pendingRequestCount === "number" &&
        Number.isSafeInteger(value.pendingRequestCount) &&
        value.pendingRequestCount >= 0
          ? value.pendingRequestCount
          : null,
      blockedOnThreadWait: value.blockedOnThreadWait === true,
      watchedPullRequests: Array.isArray(value.pullRequests)
        ? value.pullRequests.filter((link) => isObject(link) && link.watching === true).length
        : null,
      snoozed: value.snoozed === true,
      archived: value.archived === true,
      isSubagentChild: value.relationshipToParent === "subagent",
    };
  };

  return {
    callTool,
    pollEvents: async ({ name, cursor, projectIds, maxEvents }) => {
      const result = await rpc("events/poll", name, {
        cursor,
        arguments: { projectIds },
        ...(maxEvents === undefined ? {} : { maxEvents }),
      });
      if (typeof result.cursor !== "string" || !Array.isArray(result.events)) {
        throw new McpFailure("protocol", "bad_shape", "poll without cursor or events");
      }
      return {
        events: result.events.filter(isObject).map((event) => ({
          eventId: str(event.eventId),
          timestamp: str(event.timestamp),
          data: event.data,
        })),
        cursor: result.cursor,
        truncated: result.truncated === true,
        hasMore: result.hasMore === true,
        nextPollMs: typeof result.nextPollMs === "number" ? result.nextPollMs : 30_000,
      };
    },
    listThreads: async ({ projectId, cursor }) => {
      const result = await callTool("t3_thread_list", {
        projectId,
        snoozed: false,
        includeSubagents: false,
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (!Array.isArray(result.threads)) {
        throw new McpFailure("protocol", "bad_shape", "list without threads");
      }
      return {
        threads: result.threads.map(snapshot),
        nextCursor: typeof result.nextCursor === "number" ? result.nextCursor : null,
      };
    },
    readThread: async (threadId) => {
      // One item of at most one character: the monitor needs the thread's state, not its text.
      const result = await callTool("t3_thread_read", {
        threadId,
        limit: 1,
        runLimit: 1,
        maxCharsPerItem: 1,
      });
      return snapshot(result.thread);
    },
  };
};
