import {
  isValidHeadSha,
  itemRef,
  type BoardItem,
  type BoardMapping,
  type BoardSnapshot,
} from "./board.ts";
import type { Finding, RunEvent, ThreadOwner } from "./shadow-input.ts";

export interface ShadowSyncInput {
  readonly mapping: BoardMapping;
  readonly snapshot: BoardSnapshot;
  /** There is no default scope: an empty set proposes nothing. */
  readonly allowedRepositories: ReadonlySet<string>;
  readonly excludedRepositories: ReadonlySet<string>;
  readonly owners: ReadonlyMap<string, ThreadOwner>;
  readonly events: ReadonlyArray<RunEvent>;
}

/** Everything a later, separately authorised writer needs to build one field update, and nothing it must look up by name. */
export interface ProposedChange {
  readonly projectId: string;
  readonly itemNodeId: string;
  readonly contentNodeId: string;
  readonly subject: string;
  readonly statusFieldId: string;
  readonly currentOptionId: string;
  readonly currentStatus: string;
  readonly proposedOptionId: string;
  readonly proposedStatus: string;
  readonly reason: "source_completed" | "run_pending";
}

interface SyncCommon {
  readonly notes: ReadonlyArray<Finding>;
  readonly inScopeItems: number;
  readonly outOfScopeItems: number;
}

/** A blocked plan carries no changes at all: a partial plan from untrusted input is worse than none. */
export type ShadowSyncResult =
  | (SyncCommon & {
      readonly blocked: false;
      readonly blockers: readonly [];
      readonly changes: ReadonlyArray<ProposedChange>;
    })
  | (SyncCommon & {
      readonly blocked: true;
      readonly blockers: ReadonlyArray<Finding>;
      readonly changes: readonly [];
      readonly withheldChanges: number;
    });

const sourceCompleted = (item: BoardItem) =>
  (item.contentType === "Issue" && item.state === "CLOSED" && item.stateReason === "COMPLETED") ||
  (item.contentType === "PullRequest" && item.state === "MERGED");

const sourceClosedUnfinished = (item: BoardItem) =>
  item.state === "CLOSED" || (item.state === "MERGED" && !sourceCompleted(item));

/**
 * Proposals only; nothing is written. Rules that hold for every input:
 * - Done comes only from the source issue/PR state (closed as completed, or merged). A run that
 *   finished, failed or was blocked never moves a task, because a session ending says nothing
 *   about the work.
 * - A pending run may move a Todo task to In Progress. It never moves a task off Done.
 * - Identity is the board item and field/option ids from the mapping, checked against the live
 *   snapshot; display names are only ever read from that same snapshot.
 * - Any blocker withholds every change.
 */
export const computeShadowProjectSync = (input: ShadowSyncInput): ShadowSyncResult => {
  const { mapping, snapshot } = input;
  const blockers: Array<Finding> = [];
  const notes: Array<Finding> = [];
  const statusField = mapping.fields.get("Status");
  const optionIdByName = new Map(statusField?.options.map((option) => [option.name, option.id]));
  if (statusField === undefined) blockers.push({ code: "status_field_missing" });

  const mapped = new Set(mapping.items.map((item) => item.contentNodeId));
  const onBoard = new Map<string, BoardItem>();
  const scoped = new Map<string, BoardItem>();
  const duplicated = new Set<string>();
  let outOfScopeItems = 0;
  for (const item of snapshot.items) {
    if (!onBoard.has(item.contentNodeId)) onBoard.set(item.contentNodeId, item);
    if (
      !input.allowedRepositories.has(item.repository) ||
      input.excludedRepositories.has(item.repository)
    ) {
      outOfScopeItems += 1;
      continue;
    }
    if (!mapped.has(item.contentNodeId)) {
      notes.push({ code: "in_scope_item_not_in_mapping", subject: itemRef(item) });
      continue;
    }
    if (scoped.has(item.contentNodeId)) {
      duplicated.add(item.contentNodeId);
      blockers.push({ code: "duplicate_board_item", subject: itemRef(item) });
    }
    scoped.set(item.contentNodeId, item);
  }
  for (const node of duplicated) scoped.delete(node);

  // The latest event per thread is the thread's state; two at the same instant that disagree cannot be ordered.
  const latest = new Map<string, RunEvent>();
  for (const event of input.events) {
    const previous = latest.get(event.threadId);
    if (previous === undefined || Date.parse(event.occurredAt) > Date.parse(previous.occurredAt)) {
      latest.set(event.threadId, event);
    } else if (
      Date.parse(event.occurredAt) === Date.parse(previous.occurredAt) &&
      event.runState !== previous.runState
    ) {
      blockers.push({ code: "ambiguous_event_order", subject: event.threadId });
    }
  }

  const runsByItem = new Map<string, Array<RunEvent>>();
  for (const event of latest.values()) {
    const owner = input.owners.get(event.threadId);
    if (owner === undefined) {
      blockers.push({ code: "unowned_thread", subject: event.threadId });
      continue;
    }
    const item = scoped.get(owner.contentNodeId);
    if (item === undefined) {
      const elsewhere = onBoard.get(owner.contentNodeId);
      if (elsewhere !== undefined && !duplicated.has(owner.contentNodeId)) {
        notes.push({ code: "run_ignored_out_of_scope", subject: itemRef(elsewhere) });
      } else if (elsewhere === undefined) {
        blockers.push({ code: "owned_item_not_on_board", subject: event.threadId });
      }
      continue;
    }
    if (event.headSha !== undefined && !isValidHeadSha(event.headSha)) {
      blockers.push({ code: "bad_head_sha", subject: event.id });
      continue;
    }
    if (item.contentType === "PullRequest") {
      if (event.headSha === undefined) {
        blockers.push({ code: "missing_head_sha", subject: itemRef(item) });
        continue;
      }
      if (event.headSha !== item.headSha) {
        blockers.push({ code: "stale_head_sha", subject: itemRef(item) });
        continue;
      }
    } else if (event.headSha !== undefined) {
      blockers.push({ code: "head_sha_on_issue", subject: itemRef(item) });
      continue;
    }
    runsByItem.set(item.contentNodeId, [...(runsByItem.get(item.contentNodeId) ?? []), event]);
  }

  const proposals: Array<ProposedChange> = [];
  for (const item of scoped.values()) {
    const subject = itemRef(item);
    for (const field of mapping.fields.values()) {
      if (field.singleSelect && field.name !== "Status" && item.values[field.name] === undefined) {
        notes.push({ code: `missing_value:${field.name}`, subject });
      }
    }
    const current = item.values["Status"];
    const currentOptionId = current === undefined ? undefined : optionIdByName.get(current);
    if (current === undefined) {
      blockers.push({ code: "missing_status", subject });
      continue;
    }
    if (currentOptionId === undefined) {
      blockers.push({ code: "unknown_board_status", subject });
      continue;
    }
    const runs = runsByItem.get(item.contentNodeId) ?? [];
    for (const run of runs) {
      if (run.runState === "completed")
        notes.push({ code: "run_completed_task_not_done", subject });
      if (run.runState === "failed") notes.push({ code: "run_failed_needs_person", subject });
      if (run.runState === "blocked") notes.push({ code: "run_blocked_needs_person", subject });
    }
    const pending = runs.some((run) => run.runState === "pending");

    let desired: "Done" | "In Progress" | undefined;
    let reason: ProposedChange["reason"] = "source_completed";
    if (sourceCompleted(item)) {
      desired = "Done";
    } else if (sourceClosedUnfinished(item)) {
      if (current !== "Done") notes.push({ code: "source_closed_not_completed", subject });
    } else if (current === "Done") {
      if (pending) blockers.push({ code: "state_conflict_done_but_source_open", subject });
      else notes.push({ code: "done_but_source_open", subject });
    } else if (pending && current === "Todo") {
      desired = "In Progress";
      reason = "run_pending";
    }
    if (desired === undefined || desired === current) continue;
    const proposedOptionId = optionIdByName.get(desired);
    if (proposedOptionId === undefined || statusField === undefined) {
      blockers.push({ code: `status_option_missing:${desired}`, subject });
      continue;
    }
    proposals.push({
      projectId: mapping.projectId,
      itemNodeId: item.itemNodeId,
      contentNodeId: item.contentNodeId,
      subject,
      statusFieldId: statusField.id,
      currentOptionId,
      currentStatus: current,
      proposedOptionId,
      proposedStatus: desired,
      reason,
    });
  }

  const common = { notes, inScopeItems: scoped.size, outOfScopeItems };
  return blockers.length > 0
    ? { ...common, blocked: true, blockers, changes: [], withheldChanges: proposals.length }
    : { ...common, blocked: false, blockers: [], changes: proposals };
};
