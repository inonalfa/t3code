export interface BoardItem {
  readonly itemNodeId: string;
  readonly issueNodeId: string;
  readonly issueNumber: number;
  readonly paused?: boolean;
  readonly personal?: boolean;
  readonly status: string;
}

export interface RunEvidence {
  readonly issueNodeId: string;
  readonly expectedHeadSha: string;
  readonly runState: "pending" | "blocked" | "completed" | "failed";
  readonly proposalStatus?: string;
}

export interface ShadowSyncInput {
  readonly allowedIssueNodeIds: ReadonlySet<string>;
  readonly boardItems: ReadonlyArray<BoardItem>;
  readonly runs: ReadonlyArray<RunEvidence>;
  readonly knownStatuses: ReadonlySet<string>;
}

export interface ProposedChange {
  readonly itemNodeId: string;
  readonly issueNodeId: string;
  readonly currentStatus: string;
  readonly proposedStatus: string;
  readonly reason: string;
}

export const computeShadowProjectSync = (input: ShadowSyncInput) => {
  const errors: Array<string> = [];
  const changes: Array<ProposedChange> = [];
  const byIssue = new Map<string, BoardItem>();
  for (const item of input.boardItems) {
    if (item.paused || item.personal) continue;
    if (!input.allowedIssueNodeIds.has(item.issueNodeId)) continue;
    if (!input.knownStatuses.has(item.status)) {
      errors.push(`unknown_board_status:${item.issueNodeId}:${item.status}`);
      continue;
    }
    if (byIssue.has(item.issueNodeId)) {
      errors.push(`duplicate_board_item:${item.issueNodeId}`);
      continue;
    }
    byIssue.set(item.issueNodeId, item);
  }
  for (const run of input.runs) {
    if (!input.allowedIssueNodeIds.has(run.issueNodeId)) continue;
    const item = byIssue.get(run.issueNodeId);
    if (!item) {
      errors.push(`missing_board_item:${run.issueNodeId}`);
      continue;
    }
    if (run.expectedHeadSha.length !== 40) {
      errors.push(`bad_sha:${run.issueNodeId}`);
      continue;
    }
    if (run.proposalStatus === undefined) continue;
    if (!input.knownStatuses.has(run.proposalStatus)) {
      errors.push(`unknown_mapping:${run.issueNodeId}:${run.proposalStatus}`);
      continue;
    }
    if (run.proposalStatus === item.status) continue;
    changes.push({
      itemNodeId: item.itemNodeId,
      issueNodeId: item.issueNodeId,
      currentStatus: item.status,
      proposedStatus: run.proposalStatus,
      reason: `run:${run.runState}`,
    });
  }
  return { blocked: errors.length > 0, errors, changes };
};
