import {
  compareMappingToSnapshot,
  type BoardMapping,
  type BoardSnapshot,
  type Parsed,
} from "./board.ts";
import { computeShadowProjectSync } from "./github-project-sync.ts";
import {
  mergeOwners,
  ownersFromSessionLinks,
  type Finding,
  type RunEvent,
  type ThreadOwner,
} from "./shadow-input.ts";
import { LIVE_ACTIVE_ENABLED } from "./tower.ts";

/** One input after the loader has tried to read it. `absent` is not an error; an unreadable or invalid file is. */
export type LoadedInput<T> =
  | { readonly status: "absent" }
  | { readonly status: "invalid"; readonly errors: ReadonlyArray<string> }
  | { readonly status: "loaded"; readonly synthetic: boolean; readonly value: T };

export const toLoaded = <T extends { readonly synthetic: boolean }>(
  parsed: Parsed<T>,
): LoadedInput<T> =>
  parsed.ok
    ? { status: "loaded", synthetic: parsed.value.synthetic, value: parsed.value }
    : { status: "invalid", errors: parsed.errors };

export interface PreflightInput {
  readonly mapping: LoadedInput<BoardMapping>;
  readonly snapshot: LoadedInput<BoardSnapshot>;
  readonly ownership: LoadedInput<{ readonly owners: ReadonlyMap<string, ThreadOwner> }>;
  readonly events: LoadedInput<{ readonly events: ReadonlyArray<RunEvent> }>;
  readonly allowedRepositories: ReadonlyArray<string>;
  readonly excludedRepositories: ReadonlyArray<string>;
  /** Print real refs and ids. Off by default, so output can be shared. */
  readonly reveal: boolean;
  /** The T3 environment whose session links may name a task's owner. Without it none is read. */
  readonly environmentId?: string | undefined;
}

/**
 * Standing reasons live use is not possible, whatever the data says. They are facts about this
 * build and about T3, listed so a clean preflight is never read as readiness for more than Shadow.
 */
const ACTIVE_MODE_BLOCKERS = [
  "live_active_mode_hard_disabled",
  "no_live_executor_implemented",
  "mcp_idempotency_is_scoped_to_the_sign_in_session",
  "no_lookup_by_client_request_id_in_t3_mcp",
  "no_real_human_receipt_notification_channel",
  "run_event_feed_not_verified_against_a_live_server",
] as const;

const REF = /[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+/gu;
const RAW_NODE_ID = /\b(?:PVT[A-Z]*|I|PR)_[A-Za-z0-9_-]{8,}\b/gu;
const IS_REF = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/u;

/** Stable, order-based stand-ins (item-1, ref-2) so shared output names nothing private. */
const makeAliases = (reveal: boolean) => {
  const seen = new Map<string, string>();
  const counts = new Map<string, number>();
  const alias = (kind: string, value: string) => {
    if (reveal) return value;
    const known = seen.get(`${kind}|${value}`);
    if (known !== undefined) return known;
    const count = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, count);
    const next = `${kind}-${count}`;
    seen.set(`${kind}|${value}`, next);
    return next;
  };
  return {
    alias,
    text: (value: string) =>
      reveal
        ? value
        : value.replaceAll(REF, (ref) => alias("item", ref)).replaceAll(RAW_NODE_ID, "id-redacted"),
    finding: (finding: Finding) =>
      finding.subject === undefined
        ? finding.code
        : `${finding.code}:${alias(IS_REF.test(finding.subject) ? "item" : "ref", finding.subject)}`,
  };
};

const provenance = (loaded: LoadedInput<unknown>) =>
  loaded.status === "absent"
    ? "absent"
    : loaded.status === "invalid"
      ? "invalid"
      : loaded.synthetic
        ? "synthetic_fixture"
        : "operator_supplied_origin_not_authenticated";

export const buildShadowPreflight = (input: PreflightInput) => {
  const aliases = makeAliases(input.reveal);
  const blockers: Array<string> = [];
  const notes: Array<string> = [];
  const drift: Array<string> = [];
  const proposals: Array<Record<string, unknown>> = [];
  let sync: ReturnType<typeof computeShadowProjectSync> | undefined;
  let ownerSources = { boardSessionLinks: 0, localFile: 0 };

  for (const [name, loaded] of [
    ["mapping", input.mapping],
    ["snapshot", input.snapshot],
    ["ownership", input.ownership],
    ["events", input.events],
  ] as const) {
    if (loaded.status === "invalid") {
      for (const error of loaded.errors) blockers.push(aliases.text(`${name}_invalid:${error}`));
    }
  }
  if (input.mapping.status === "absent") blockers.push("mapping_not_supplied");
  if (input.snapshot.status === "absent") blockers.push("board_snapshot_not_supplied");
  if (input.allowedRepositories.length === 0) blockers.push("scope_not_supplied_no_default_scope");

  if (input.mapping.status === "loaded" && input.snapshot.status === "loaded") {
    const mapping = input.mapping.value;
    const snapshot = input.snapshot.value;
    const comparison = compareMappingToSnapshot(mapping, snapshot);
    for (const text of comparison.blockers) blockers.push(aliases.text(text));
    for (const text of comparison.drift) drift.push(aliases.text(text));

    const fromBoard = ownersFromSessionLinks(snapshot.items, input.environmentId);
    const fromFile = input.ownership.status === "loaded" ? input.ownership.value.owners : new Map();
    const merged = mergeOwners(fromBoard.owners, fromFile);
    ownerSources = { boardSessionLinks: fromBoard.owners.size, localFile: fromFile.size };
    for (const note of fromBoard.notes) notes.push(note);
    for (const finding of [...fromBoard.blockers, ...merged.blockers]) {
      blockers.push(aliases.finding(finding));
    }
    if (input.events.status === "absent") notes.push("no_run_events_supplied");
    sync = computeShadowProjectSync({
      mapping,
      snapshot,
      allowedRepositories: new Set(input.allowedRepositories),
      excludedRepositories: new Set(input.excludedRepositories),
      owners: merged.owners,
      events: input.events.status === "loaded" ? input.events.value.events : [],
    });
    for (const finding of sync.blockers) blockers.push(aliases.finding(finding));
    for (const finding of sync.notes) notes.push(aliases.finding(finding));
    for (const change of sync.changes) {
      proposals.push({
        item: aliases.alias("item", change.subject),
        from: change.currentStatus,
        to: change.proposedStatus,
        reason: change.reason,
        ...(input.reveal
          ? {
              projectId: change.projectId,
              itemNodeId: change.itemNodeId,
              statusFieldId: change.statusFieldId,
              fromOptionId: change.currentOptionId,
              toOptionId: change.proposedOptionId,
            }
          : { ids: "withheld; rerun with --reveal locally to see them" }),
      });
    }
    if (sync.inScopeItems === 0 && input.allowedRepositories.length > 0) {
      blockers.push("no_in_scope_items");
    }
  }

  const shadowReady = blockers.length === 0;
  return {
    report: "alfa-control-tower-shadow-preflight",
    version: 1,
    mode: "shadow",
    activeMode: LIVE_ACTIVE_ENABLED ? "ENABLED_UNEXPECTED" : "hard_disabled",
    sideEffects: {
      network: false,
      boardWrites: 0,
      agentLaunches: 0,
      noticesSent: 0,
      apiCalls: 0,
      filesWritten: 0,
      note: "Reads local files and prints this report. Proposals are not applied by anything here.",
    },
    inputs: {
      mapping: provenance(input.mapping),
      boardSnapshot: provenance(input.snapshot),
      ownership: {
        provenance: provenance(input.ownership),
        entriesFromBoardSessionLinks: ownerSources.boardSessionLinks,
        entriesFromLocalFile: ownerSources.localFile,
      },
      runEvents: provenance(input.events),
    },
    scope: {
      allowedRepositories: input.allowedRepositories.map((repo) => aliases.alias("repo", repo)),
      excludedRepositories: input.excludedRepositories.map((repo) => aliases.alias("repo", repo)),
      inScopeItems: sync?.inScopeItems ?? 0,
      outOfScopeItems: sync?.outOfScopeItems ?? 0,
      skippedBoardEntries:
        input.snapshot.status === "loaded" ? input.snapshot.value.skippedItems : 0,
    },
    drift,
    proposals,
    proposalsWithheldByBlockers: sync !== undefined && sync.blocked ? sync.withheldChanges : 0,
    notes,
    blockers,
    shadowRunReady: shadowReady,
    activeModeBlockers: ACTIVE_MODE_BLOCKERS,
    reading:
      "operator_supplied_origin_not_authenticated means the file is not marked synthetic; this tool cannot prove where it came from. A run completing never marks a task done, and an HTTP 200 never proves a person was reached.",
  };
};
