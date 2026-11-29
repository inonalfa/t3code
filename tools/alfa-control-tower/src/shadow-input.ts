import { isRecord, isText, type BoardItem, type BoardMapping, type Parsed } from "./board.ts";

export type RunState = "pending" | "blocked" | "completed" | "failed";

/** Plain facts about a run. Free text never enters: no title, summary or detail field exists. */
export interface RunEvent {
  readonly id: string;
  readonly threadId: string;
  readonly runState: RunState;
  readonly occurredAt: string;
  readonly headSha?: string;
}

export interface ThreadOwner {
  readonly contentNodeId: string;
  readonly source: "board_session_link" | "local_ownership_file";
}

export interface Finding {
  readonly code: string;
  readonly subject?: string;
}

const THREAD_ID = /^[A-Za-z0-9:_.-]{1,200}$/;
const NODE_ID = /^(?:I|PR)_[A-Za-z0-9_-]{8,}$/;
const EVENT_ID = /^[A-Za-z0-9:_.-]{1,128}$/;
const SESSION_LINK = /t3-thread:\/\/v2\/([0-9a-f-]{36})\/([A-Za-z0-9:_.-]{1,200})/gu;
export const ENVIRONMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const RUN_STATES: ReadonlyArray<string> = ["pending", "blocked", "completed", "failed"];

const onlyKeys = (value: Readonly<Record<string, unknown>>, allowed: ReadonlyArray<string>) =>
  Object.keys(value).every((key) => allowed.includes(key));

export const parseRunEvents = (
  raw: unknown,
): Parsed<{ readonly synthetic: boolean; readonly events: ReadonlyArray<RunEvent> }> => {
  const errors: Array<string> = [];
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.events)) {
    return { ok: false, errors: ["events:not_a_version_1_event_file"] };
  }
  if (!onlyKeys(raw, ["version", "synthetic", "events"])) errors.push("events:unknown_keys");
  const events: Array<RunEvent> = [];
  const ids = new Set<string>();
  for (const [index, event] of raw.events.entries()) {
    if (
      !isRecord(event) ||
      !onlyKeys(event, ["id", "threadId", "runState", "occurredAt", "headSha"])
    ) {
      errors.push("event:malformed_or_unknown_keys");
      continue;
    }
    const { id, threadId, runState, occurredAt, headSha } = event;
    if (
      typeof id !== "string" ||
      !EVENT_ID.test(id) ||
      typeof threadId !== "string" ||
      !THREAD_ID.test(threadId) ||
      typeof runState !== "string" ||
      !RUN_STATES.includes(runState) ||
      typeof occurredAt !== "string" ||
      !/^\d{4}-\d\d-\d\dT/u.test(occurredAt) ||
      Number.isNaN(Date.parse(occurredAt)) ||
      (headSha !== undefined && typeof headSha !== "string")
    ) {
      errors.push(`event:invalid:#${index}`);
      continue;
    }
    if (ids.has(id)) {
      errors.push(`event:duplicate_id:#${index}`);
      continue;
    }
    ids.add(id);
    events.push({
      id,
      threadId,
      runState: runState as RunState,
      occurredAt,
      ...(typeof headSha === "string" ? { headSha } : {}),
    });
  }
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: { synthetic: raw.synthetic === true, events } };
};

/**
 * Explicit thread -> task ownership kept in a local file: the mapping contract has none, and an
 * owner who wants a thread to count must write it. Each task must be an item the contract maps.
 */
export const parseOwnershipFile = (
  raw: unknown,
  mapping: BoardMapping,
): Parsed<{ readonly synthetic: boolean; readonly owners: ReadonlyMap<string, ThreadOwner> }> => {
  const errors: Array<string> = [];
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.tasks)) {
    return { ok: false, errors: ["ownership:not_a_version_1_file"] };
  }
  if (!onlyKeys(raw, ["version", "synthetic", "tasks"])) errors.push("ownership:unknown_keys");
  const mapped = new Set(mapping.items.map((item) => item.contentNodeId));
  const owners = new Map<string, ThreadOwner>();
  for (const task of raw.tasks) {
    if (!isRecord(task) || !onlyKeys(task, ["threadId", "contentNodeId"])) {
      errors.push("ownership:task_malformed_or_unknown_keys");
      continue;
    }
    const { threadId, contentNodeId } = task;
    if (
      typeof threadId !== "string" ||
      !THREAD_ID.test(threadId) ||
      typeof contentNodeId !== "string" ||
      !NODE_ID.test(contentNodeId)
    ) {
      errors.push("ownership:task_invalid");
    } else if (!mapped.has(contentNodeId)) {
      errors.push("ownership:task_not_in_mapping");
    } else if (owners.has(threadId)) {
      errors.push("ownership:thread_listed_twice");
    } else {
      owners.set(threadId, { contentNodeId, source: "local_ownership_file" });
    }
  }
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: { synthetic: raw.synthetic === true, owners } };
};

/**
 * The board's own "Session link" text names the thread that owns a task. A link that is not in the
 * exact `t3-thread://v2/<environment>/<thread>` form is not read, never guessed at. Only links for
 * the expected environment count: with none given, or for another environment, a link is ignored.
 */
export const ownersFromSessionLinks = (
  items: ReadonlyArray<BoardItem>,
  environmentId: string | undefined,
) => {
  const owners = new Map<string, ThreadOwner>();
  const blockers: Array<Finding> = [];
  const notes = new Set<string>();
  for (const item of items) {
    const link = item.values["Session link"];
    if (!isText(link)) continue;
    for (const match of link.matchAll(SESSION_LINK)) {
      const [, environment, threadId] = match;
      if (threadId === undefined) continue;
      if (environmentId === undefined) {
        notes.add("session_links_ignored_no_environment_given");
        continue;
      }
      if (environment !== environmentId) {
        notes.add("session_link_ignored_other_environment");
        continue;
      }
      const existing = owners.get(threadId);
      if (existing !== undefined && existing.contentNodeId !== item.contentNodeId) {
        blockers.push({ code: "thread_owned_by_two_items", subject: threadId });
      } else {
        owners.set(threadId, { contentNodeId: item.contentNodeId, source: "board_session_link" });
      }
    }
  }
  return { owners, blockers, notes: [...notes] };
};

/** Both sources must agree; a thread two sources assign to different tasks is a blocker, not a pick. */
export const mergeOwners = (
  first: ReadonlyMap<string, ThreadOwner>,
  second: ReadonlyMap<string, ThreadOwner>,
) => {
  const owners = new Map(first);
  const blockers: Array<Finding> = [];
  for (const [threadId, owner] of second) {
    const existing = owners.get(threadId);
    if (existing !== undefined && existing.contentNodeId !== owner.contentNodeId) {
      blockers.push({ code: "thread_owner_sources_disagree", subject: threadId });
    } else if (existing === undefined) {
      owners.set(threadId, owner);
    }
  }
  return { owners, blockers };
};
