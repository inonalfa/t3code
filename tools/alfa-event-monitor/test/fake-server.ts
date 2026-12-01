import * as crypto from "node:crypto";

import { READ_ONLY_TOOLS } from "../src/client.ts";

export const TOKEN = "synthetic-test-token-0123456789";
export const URL_ = "https://t3.example.invalid/mcp";

type Json = Record<string, unknown>;

export interface FakeThread {
  threadId: string;
  projectId: string;
  title: string;
  status: string;
  latestRunId: string | null;
  pendingBackgroundTasks: Array<{ kind: string; childThreadId?: string }>;
  snoozed: boolean;
  archived: boolean;
  relationshipToParent: "subagent" | "fork" | null;
  /** Open approvals or questions. Only a thread read reports it, as on the real server. */
  pendingRequests: number;
  blockedOnThreadWait: boolean;
  pullRequests: Array<{ watching: boolean }>;
  /** The thread's link as the server states it; omitted from rows when unset. */
  link?: string;
}

interface Kept {
  readonly seq: number;
  readonly event: Json & { id: string; type: string; projectId: string; isSubagentChild: boolean };
}

/**
 * A synthetic T3 server. Event semantics follow apps/server/src/milestones/MilestoneHub.ts: a
 * memory-only buffer, opaque `epoch.seq` cursors, `truncated` when the cursor is unknown or
 * older than what is kept, and `hasMore` when a page is cut short. It is told what to do; it
 * never looks at real data.
 */
export class FakeT3 {
  readonly calls: Array<{
    method: string;
    name: string;
    authorization: string | null;
    headers: Record<string, string>;
    params: Json;
  }> = [];
  readonly threads = new Map<string, FakeThread>();
  keptLimit = 1_000;
  offline = false;
  rejectCredential = false;
  /** Answers every request with this status instead, as a server without the extension does. */
  forceStatus: number | null = null;
  /** Hands out events from projects the poll did not ask for. */
  ignoreProjectFilter = false;
  /** Repeats each event within a page, as an at-least-once feeder may. */
  duplicateEvents = false;
  nextPollMs: number | undefined = undefined;
  /** Caps a page below what the poll asked for, so `hasMore` shows. */
  pageLimit: number | null = null;
  /** Caps a thread-list page below what the tool asked for. */
  listLimit: number | null = null;
  redirectModes: Array<string | undefined> = [];
  /** The bearer token this server accepts; a test that signs in through FakeOAuth sets the issued one. */
  credential = TOKEN;

  #epoch = "e1";
  #seq = 0;
  #kept: Array<Kept> = [];
  #seen = new Set<string>();
  #epochCount = 1;

  addThread(thread: Partial<FakeThread> & Pick<FakeThread, "threadId" | "projectId">): FakeThread {
    const full: FakeThread = {
      title: `synthetic ${thread.threadId}`,
      status: "idle",
      latestRunId: null,
      pendingBackgroundTasks: [],
      snoozed: false,
      archived: false,
      relationshipToParent: null,
      pendingRequests: 0,
      blockedOnThreadWait: false,
      pullRequests: [],
      ...thread,
    };
    this.threads.set(full.threadId, full);
    return full;
  }

  thread(id: string): FakeThread {
    return this.threads.get(id)!;
  }

  publish(event: Json & { id: string; type: string; projectId: string }) {
    if (this.#seen.has(event.id)) return;
    this.#seen.add(event.id);
    this.#kept.push({
      seq: ++this.#seq,
      event: { isSubagentChild: false, ...event } as Kept["event"],
    });
    if (this.#kept.length > this.keptLimit) this.#kept.shift();
  }

  settled(
    threadId: string,
    runId: string,
    outcome: "completed" | "failed" | "interrupted" | "cancelled",
    occurredAt: string,
    options: { publish?: boolean; mutate?: boolean } = {},
  ) {
    const thread = this.thread(threadId);
    if (options.mutate !== false) {
      thread.status = outcome;
      thread.latestRunId = runId;
    }
    if (options.publish === false) return;
    this.publish({
      id: `thread.run_settled:${runId}`,
      type: "thread.run_settled",
      occurredAt,
      projectId: thread.projectId,
      threadId,
      parentThreadId: null,
      actor: { type: "agent" },
      runId,
      outcome,
    });
  }

  needsInput(
    threadId: string,
    requestId: string,
    occurredAt: string,
    options: { publish?: boolean; mutate?: boolean; kind?: "user_input" | "approval" } = {},
  ) {
    const thread = this.thread(threadId);
    if (options.mutate !== false) {
      thread.status = "waiting";
      thread.pendingRequests += 1;
    }
    if (options.publish === false) return;
    this.publish({
      id: `thread.needs_input:${requestId}`,
      type: "thread.needs_input",
      occurredAt,
      projectId: thread.projectId,
      threadId,
      parentThreadId: null,
      actor: { type: "agent" },
      requestId,
      kind: options.kind ?? "approval",
    });
  }

  inputResolved(threadId: string, requestId: string, occurredAt: string) {
    const thread = this.thread(threadId);
    thread.status = "running";
    thread.pendingRequests = 0;
    this.publish({
      id: `thread.input_resolved:${requestId}`,
      type: "thread.input_resolved",
      occurredAt,
      projectId: thread.projectId,
      threadId,
      parentThreadId: null,
      actor: { type: "user" },
      requestId,
      kind: "approval",
      resolution: "resolved",
    });
  }

  /** The server process restarted: milestones were memory only, and cursors name a new epoch. */
  restart() {
    this.#epochCount += 1;
    this.#epoch = `e${this.#epochCount}`;
    this.#kept = [];
    this.#seen = new Set();
  }

  assertReadOnly() {
    for (const call of this.calls) {
      const allowed =
        call.method === "events/poll" ||
        (call.method === "tools/call" && READ_ONLY_TOOLS.has(call.name));
      if (!allowed) throw new Error(`mutating or unknown call: ${call.method} ${call.name}`);
    }
  }

  #cursorAt = (at: number) => `${this.#epoch}.${at}`;
  #seqOf = (cursor: string) => {
    const [epoch, at] = cursor.split(".");
    const value = Number(at);
    return epoch === this.#epoch && Number.isSafeInteger(value) && value >= 0 && value <= this.#seq
      ? value
      : undefined;
  };

  #poll(params: Json) {
    const name = params.name as string;
    const cursor = (params.cursor ?? null) as string | null;
    const args = (params.arguments ?? {}) as { projectIds?: Array<string> };
    const limit = Math.min(Number(params.maxEvents ?? 100), 1_000, this.pageLimit ?? 1_000);
    let entries: Array<Kept> = [];
    let truncated = false;
    if (cursor !== null) {
      const from = this.#seqOf(cursor);
      const oldest = this.#kept[0]?.seq ?? this.#seq + 1;
      entries = from === undefined ? this.#kept : this.#kept.filter((entry) => entry.seq > from);
      truncated = from === undefined || from < oldest - 1;
    }
    const matching = entries.filter(
      ({ event }) =>
        event.type === name &&
        !event.isSubagentChild &&
        (this.ignoreProjectFilter ||
          args.projectIds === undefined ||
          args.projectIds.includes(event.projectId)),
    );
    const page = matching.slice(0, Math.max(1, limit));
    const hasMore = page.length < matching.length;
    const occurrences = page.flatMap(({ event }) => {
      const hash = crypto.createHash("sha256").update(event.id).digest("base64url").slice(0, 22);
      const one = { eventId: `evt_${hash}`, name, timestamp: event.occurredAt, data: event };
      return this.duplicateEvents ? [one, one] : [one];
    });
    return {
      events: occurrences,
      cursor: hasMore ? this.#cursorAt(page.at(-1)!.seq) : this.#cursorAt(this.#seq),
      truncated,
      hasMore,
      nextPollMs: this.nextPollMs ?? 30_000,
    };
  }

  #snapshot(thread: FakeThread, detail: boolean) {
    return {
      threadId: thread.threadId,
      projectId: thread.projectId,
      title: thread.title,
      status: thread.status,
      latestRunId: thread.latestRunId,
      pendingBackgroundTasks: thread.pendingBackgroundTasks,
      snoozed: thread.snoozed,
      archived: thread.archived,
      relationshipToParent: thread.relationshipToParent,
      blockedOnThreadWait: thread.blockedOnThreadWait,
      pullRequests: thread.pullRequests,
      ...(thread.link === undefined ? {} : { link: thread.link }),
      // As on the real server: a list row has no count, a thread read does.
      ...(detail ? { pendingRequestCount: thread.pendingRequests } : {}),
    };
  }

  #tool(name: string, args: Json) {
    if (!READ_ONLY_TOOLS.has(name)) {
      return { isError: true, structuredContent: { code: "capability_denied" } };
    }
    if (name === "t3_thread_list") {
      const all = [...this.threads.values()].filter(
        (thread) =>
          thread.projectId === args.projectId &&
          !(args.snoozed === false && thread.snoozed) &&
          !(args.includeSubagents !== true && thread.relationshipToParent === "subagent"),
      );
      const start = Number(args.cursor ?? 0);
      const limit = this.listLimit ?? Number(args.limit ?? 100);
      const slice = all.slice(start, start + limit);
      return {
        isError: false,
        structuredContent: {
          projectId: args.projectId,
          threads: slice.map((thread) => this.#snapshot(thread, false)),
          nextCursor: start + limit < all.length ? start + limit : null,
          total: all.length,
        },
      };
    }
    const thread = this.threads.get(args.threadId as string);
    if (thread === undefined) {
      return { isError: true, structuredContent: { code: "thread_not_found" } };
    }
    return {
      isError: false,
      structuredContent: { thread: this.#snapshot(thread, true), recentRuns: [], items: [] },
    };
  }

  fetch: typeof fetch = async (input, init) => {
    if (this.offline) throw new TypeError("fetch failed");
    const headers = init?.headers as Record<string, string>;
    const body = JSON.parse(init?.body as string) as { id: number; params: Json };
    this.calls.push({
      method: headers["mcp-method"]!,
      name: headers["mcp-name"]!,
      authorization: headers.authorization ?? null,
      headers,
      params: body.params,
    });
    this.redirectModes.push(init?.redirect);
    if (String(input) !== URL_) return new Response("wrong origin", { status: 404 });
    if (this.forceStatus !== null) return new Response("", { status: this.forceStatus });
    if (this.rejectCredential || headers.authorization !== `Bearer ${this.credential}`) {
      return new Response('{"error":"invalid_mcp_credential"}', { status: 401 });
    }
    const result =
      headers["mcp-method"] === "events/poll"
        ? this.#poll(body.params)
        : this.#tool(headers["mcp-name"]!, (body.params.arguments ?? {}) as Json);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}
