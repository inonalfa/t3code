import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  compareMappingToSnapshot,
  parseBoardMapping,
  parseBoardSnapshot,
  type BoardMapping,
  type BoardSnapshot,
} from "../src/board.ts";
import { computeShadowProjectSync } from "../src/github-project-sync.ts";
import { runShadowCli } from "../src/shadow-cli.ts";
import {
  mergeOwners,
  ownersFromSessionLinks,
  parseOwnershipFile,
  parseRunEvents,
  type RunEvent,
  type ThreadOwner,
} from "../src/shadow-input.ts";
import {
  DEFAULT_ITEMS,
  ENVIRONMENT,
  OTHER_SHA,
  REPO,
  SHA,
  STATUS_FIELD,
  THREAD_A,
  THREAD_B,
  contentNode,
  itemNode,
  makeMappingRaw,
  makeSnapshotRaw,
  type ItemDef,
} from "./board-fixtures.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

const mappingOf = (items?: ReadonlyArray<ItemDef>): BoardMapping => {
  const parsed = parseBoardMapping(makeMappingRaw(items));
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  return (parsed as { value: BoardMapping }).value;
};
const snapshotOf = (items?: ReadonlyArray<ItemDef>): BoardSnapshot => {
  const parsed = parseBoardSnapshot(makeSnapshotRaw(items));
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  return (parsed as { value: BoardSnapshot }).value;
};
const item = (number: number) => {
  const found = DEFAULT_ITEMS.find((candidate) => candidate.number === number);
  assert.ok(found);
  return found;
};

const owner = (number: number): ThreadOwner => ({
  contentNodeId: contentNode(item(number)),
  source: "local_ownership_file",
});
const event = (
  id: string,
  threadId: string,
  runState: RunEvent["runState"],
  at: string,
  headSha?: string,
): RunEvent => ({
  id,
  threadId,
  runState,
  occurredAt: at,
  ...(headSha === undefined ? {} : { headSha }),
});

const sync = (
  overrides: {
    items?: ReadonlyArray<ItemDef>;
    events?: ReadonlyArray<RunEvent>;
    owners?: ReadonlyArray<readonly [string, ThreadOwner]>;
    allowed?: ReadonlyArray<string>;
    excluded?: ReadonlyArray<string>;
  } = {},
) =>
  computeShadowProjectSync({
    mapping: mappingOf(DEFAULT_ITEMS),
    snapshot: snapshotOf(overrides.items ?? DEFAULT_ITEMS),
    allowedRepositories: new Set(overrides.allowed ?? [REPO]),
    excludedRepositories: new Set(overrides.excluded ?? []),
    owners: new Map(overrides.owners ?? [[THREAD_A, owner(1)]]),
    events: overrides.events ?? [],
  });
const codes = (findings: ReadonlyArray<{ code: string }>) => findings.map((f) => f.code);

describe("mapping contract", () => {
  it("accepts a well-formed contract and exposes ids, not names, for the Status field", () => {
    const mapping = mappingOf();
    assert.equal(mapping.fields.get("Status")?.id, STATUS_FIELD);
    assert.equal(mapping.items.length, DEFAULT_ITEMS.length);
  });

  it("refuses each kind of schema, id, scope and duplicate problem", () => {
    const bad = (mutate: (raw: ReturnType<typeof makeMappingRaw>) => void) => {
      const raw = makeMappingRaw();
      mutate(raw);
      const parsed = parseBoardMapping(raw);
      assert.equal(parsed.ok, false);
      return (parsed as { errors: ReadonlyArray<string> }).errors.join(" ");
    };
    assert.match(
      bad((r) => {
        r.project.public = true as unknown as false;
      }),
      /must_be_private/,
    );
    assert.match(
      bad((r) => {
        r.project.projectId = "nope";
      }),
      /project_id_format/,
    );
    assert.match(
      bad((r) => {
        r.contractVersion = "2.0.0";
      }),
      /unsupported_contract_version/,
    );
    assert.match(
      bad((r) => {
        r.fields.Status.id = "bad";
      }),
      /Status:id_format/,
    );
    assert.match(
      bad((r) => {
        r.fields.Status.options = [];
      }),
      /options_missing/,
    );
    assert.match(
      bad((r) => {
        r.fields.Status.options[1]!.name = "Todo";
      }),
      /option_duplicate/,
    );
    assert.match(
      bad((r) => {
        r.fields.Priority.id = r.fields.Status.id;
      }),
      /duplicate_id/,
    );
    assert.match(
      bad((r) => {
        delete (r.fields as Record<string, unknown>).Status;
      }),
      /Status:missing_or_not_select/,
    );
    assert.match(
      bad((r) => {
        r.items[0]!.nodeId = "PR_syntheticWrongKind1";
      }),
      /node_id_not_Issue/,
    );
    assert.match(
      bad((r) => {
        r.items[0]!.projectItemId = "I_notanitem0001";
      }),
      /item_id_format/,
    );
    assert.match(
      bad((r) => {
        r.items[1]!.projectItemId = r.items[0]!.projectItemId;
      }),
      /duplicate/,
    );
    assert.match(
      bad((r) => {
        r.items[1]!.nodeId = r.items[0]!.nodeId;
      }),
      /duplicate/,
    );
    assert.match(
      bad((r) => {
        r.items[0]!.url = "https://github.com/other/place/issues/1";
      }),
      /url_does_not_match/,
    );
    assert.match(
      bad((r) => {
        r.items[0]!.repository = "not a repo";
      }),
      /repository_format/,
    );
    assert.match(
      bad((r) => {
        (r.items[0]!.fieldValues.Status as { optionId: string }).optionId = "optDone1";
      }),
      /option_not_in_field:Status/,
    );
    assert.match(
      bad((r) => {
        (r.items[0]!.fieldValues as Record<string, unknown>).Nope = { type: "text", value: "x" };
      }),
      /value_for_unmapped_field/,
    );
  });

  it("refuses non-objects", () => {
    for (const raw of [null, [], "x", 3]) assert.equal(parseBoardMapping(raw).ok, false);
  });
});

describe("board snapshot", () => {
  it("normalises a raw read-only response", () => {
    const snapshot = snapshotOf();
    assert.equal(snapshot.items.length, DEFAULT_ITEMS.length);
    assert.equal(snapshot.items.find((i) => i.number === 4)?.headSha, SHA);
    assert.equal(snapshot.items.find((i) => i.number === 3)?.stateReason, "COMPLETED");
  });

  it("refuses an incomplete snapshot instead of planning from part of a board", () => {
    const withMutation = (mutate: (raw: ReturnType<typeof makeSnapshotRaw>) => void) => {
      const raw = makeSnapshotRaw();
      mutate(raw);
      return parseBoardSnapshot(raw);
    };
    assert.equal(
      withMutation((r) => {
        r.data.user.projectV2.items.pageInfo.hasNextPage = true;
      }).ok,
      false,
    );
    assert.equal(
      withMutation((r) => {
        r.data.user.projectV2.items.totalCount = 99;
      }).ok,
      false,
    );
    assert.equal(
      withMutation((r) => {
        r.data.user.projectV2.fields.totalCount = 99;
      }).ok,
      false,
    );
    assert.equal(
      withMutation((r) => {
        (r as Record<string, unknown>).errors = [{}];
      }).ok,
      false,
    );
    assert.equal(parseBoardSnapshot({ data: { user: null } }).ok, false);
  });
});

describe("drift between contract and live board", () => {
  const compare = (mutate: (raw: ReturnType<typeof makeSnapshotRaw>) => void) => {
    const raw = makeSnapshotRaw();
    mutate(raw);
    const parsed = parseBoardSnapshot(raw);
    assert.equal(parsed.ok, true);
    return compareMappingToSnapshot(mappingOf(), (parsed as { value: BoardSnapshot }).value);
  };

  it("is clean when they agree", () => {
    const report = compareMappingToSnapshot(mappingOf(), snapshotOf());
    assert.deepEqual(report, { blockers: [], drift: [] });
  });

  it("blocks on identity, project, Status option and public-board drift", () => {
    assert.ok(
      compare((r) => {
        r.data.user.projectV2.id = "PVT_otherProject00001";
      }).blockers.includes("project_id_mismatch"),
    );
    assert.ok(
      compare((r) => {
        r.data.user.projectV2.public = true;
      }).blockers.includes("board_is_public"),
    );
    assert.ok(
      compare((r) => {
        r.data.user.projectV2.fields.nodes[0]!.id = "PVTSSF_renamedField0001";
      }).blockers.includes("field_id_drift:Status"),
    );
    assert.ok(
      compare((r) => {
        (
          r.data.user.projectV2.fields.nodes[0] as { options: Array<{ name: string }> }
        ).options[1]!.name = "Doing";
      }).blockers.includes("option_drift:Status"),
    );
    assert.ok(
      compare((r) => {
        r.data.user.projectV2.items.nodes[0]!.content.id = "I_syntheticSwapped001";
      }).blockers.some((b) => b.startsWith("identity_drift:")),
    );
  });

  it("reports value changes, new and missing items as drift without blocking", () => {
    const report = compare((r) => {
      const nodes = r.data.user.projectV2.items.nodes;
      (nodes[0]!.fieldValues.nodes[0] as { name: string }).name = "In Progress";
      nodes.pop();
      r.data.user.projectV2.items.totalCount = nodes.length;
    });
    assert.deepEqual(report.blockers, []);
    assert.ok(report.drift.some((d) => d.startsWith("value_drift:")));
    assert.ok(report.drift.some((d) => d.startsWith("mapped_item_not_on_board:")));
  });
});

describe("planner: what can and cannot become a proposal", () => {
  it("proposes In Progress, with ids, for a pending run on a Todo task", () => {
    const result = sync({ events: [event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z")] });
    assert.equal(result.blocked, false);
    const runChanges = result.changes.filter((c) => c.reason === "run_pending");
    assert.equal(runChanges.length, 1);
    const change = runChanges[0]!;
    assert.equal(change.statusFieldId, STATUS_FIELD);
    assert.equal(change.itemNodeId, itemNode(item(1)));
    assert.equal(change.proposedOptionId, "optProg1");
    assert.equal(change.currentOptionId, "optTodo1");
    assert.equal(change.reason, "run_pending");
  });

  it("never proposes Done from a run, however it ended or what it claims", () => {
    for (const state of ["completed", "failed", "blocked"] as const) {
      const result = sync({ events: [event("e1", THREAD_A, state, "2026-01-01T00:00:00Z")] });
      assert.equal(result.blocked, false);
      assert.deepEqual(
        result.changes.filter((c) => c.subject === `${REPO}#1`),
        [],
      );
    }
    const completed = sync({
      events: [event("e1", THREAD_A, "completed", "2026-01-01T00:00:00Z")],
    });
    assert.ok(codes(completed.notes).includes("run_completed_task_not_done"));
  });

  it("proposes Done only from source state: closed as completed, or merged", () => {
    const result = sync();
    assert.deepEqual(
      result.changes.map((c) => [c.subject, c.proposedStatus, c.reason]),
      [[`${REPO}#3`, "Done", "source_completed"]],
    );
    const unfinished = sync({
      items: [
        { ...item(1), state: "CLOSED", stateReason: "NOT_PLANNED", status: "In Progress" },
        item(2),
        { ...item(3), status: "Done" },
        item(4),
        item(5),
      ],
    });
    assert.deepEqual(unfinished.changes, []);
    assert.ok(codes(unfinished.notes).includes("source_closed_not_completed"));
    const merged = sync({
      items: [
        item(1),
        item(2),
        item(3),
        { ...item(4), state: "MERGED", status: "In Progress" },
        item(5),
      ],
    });
    assert.ok(merged.changes.some((c) => c.subject === `${REPO}#4` && c.proposedStatus === "Done"));
  });

  it("never moves a Done task back because a run is pending; it blocks and withholds everything", () => {
    const items = [
      { ...item(1), status: "Done" },
      item(2),
      { ...item(3), status: "Done" },
      item(4),
      item(5),
    ];
    const result = sync({
      items,
      events: [event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z")],
    });
    assert.equal(result.blocked, true);
    assert.deepEqual(result.changes, []);
    assert.ok(codes(result.blockers).includes("state_conflict_done_but_source_open"));
  });

  it("keeps a Done task with an open source as a note when no run is involved", () => {
    const result = sync({
      items: [
        { ...item(1), status: "Done" },
        item(2),
        { ...item(3), status: "Done" },
        item(4),
        item(5),
      ],
    });
    assert.equal(result.blocked, false);
    assert.ok(codes(result.notes).includes("done_but_source_open"));
  });

  it("returns no changes at all when blocked, and says how many it withheld", () => {
    const duplicate = [...DEFAULT_ITEMS, { ...item(1) }];
    const result = sync({
      items: duplicate,
      events: [event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z")],
    });
    assert.equal(result.blocked, true);
    assert.deepEqual(result.changes, []);
    assert.ok(codes(result.blockers).includes("duplicate_board_item"));
    assert.equal(result.blocked && result.withheldChanges >= 1, true);
  });

  it("uses a thread's latest event, and refuses ties it cannot order", () => {
    const later = sync({
      events: [
        event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z"),
        event("e2", THREAD_A, "completed", "2026-01-01T00:05:00Z"),
      ],
    });
    assert.deepEqual(
      later.changes.filter((c) => c.reason === "run_pending"),
      [],
    );
    const reordered = sync({
      events: [
        event("e2", THREAD_A, "completed", "2026-01-01T00:05:00Z"),
        event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z"),
      ],
    });
    assert.deepEqual(
      reordered.changes.filter((c) => c.reason === "run_pending"),
      [],
    );
    const tie = sync({
      events: [
        event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z"),
        event("e2", THREAD_A, "failed", "2026-01-01T00:00:00Z"),
      ],
    });
    assert.ok(codes(tie.blockers).includes("ambiguous_event_order"));
  });

  it("does not let two threads for one task produce two conflicting proposals", () => {
    const result = sync({
      owners: [
        [THREAD_A, owner(1)],
        [THREAD_B, owner(1)],
      ],
      events: [
        event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z"),
        event("e2", THREAD_B, "failed", "2026-01-01T00:01:00Z"),
      ],
    });
    assert.equal(result.blocked, false);
    assert.equal(result.changes.filter((c) => c.subject === `${REPO}#1`).length, 1);
  });

  it("requires exact, current head-SHA evidence for pull requests", () => {
    const owners: ReadonlyArray<readonly [string, ThreadOwner]> = [[THREAD_A, owner(4)]];
    const run = (headSha?: string) =>
      sync({ owners, events: [event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z", headSha)] });
    assert.equal(run(SHA).blocked, false);
    assert.equal(run(SHA).changes.find((c) => c.reason === "run_pending")?.subject, `${REPO}#4`);
    assert.ok(codes(run(OTHER_SHA).blockers).includes("stale_head_sha"));
    assert.ok(codes(run("z".repeat(40)).blockers).includes("bad_head_sha"));
    assert.ok(codes(run("a".repeat(39)).blockers).includes("bad_head_sha"));
    assert.ok(codes(run().blockers).includes("missing_head_sha"));
    const onIssue = sync({
      events: [event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z", SHA)],
    });
    assert.ok(codes(onIssue.blockers).includes("head_sha_on_issue"));
  });

  it("blocks on a thread nobody owns, and on an owner that is not on the board", () => {
    const unowned = sync({
      events: [event("e1", "thread-nobody", "pending", "2026-01-01T00:00:00Z")],
    });
    assert.ok(codes(unowned.blockers).includes("unowned_thread"));
    const missing = sync({
      owners: [
        [THREAD_A, { contentNodeId: "I_syntheticNotOnBoard1", source: "local_ownership_file" }],
      ],
      events: [event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z")],
    });
    assert.ok(codes(missing.blockers).includes("owned_item_not_on_board"));
  });

  it("proposes nothing outside the allowed scope, and an exclusion wins", () => {
    const events = [event("e1", THREAD_A, "pending", "2026-01-01T00:00:00Z")];
    const none = sync({ allowed: [], events });
    assert.deepEqual(none.changes, []);
    assert.equal(none.inScopeItems, 0);
    const elsewhere = sync({ allowed: ["example-org/other-repo"], events });
    assert.deepEqual(elsewhere.changes, []);
    const excluded = sync({ excluded: [REPO], events });
    assert.deepEqual(excluded.changes, []);
    assert.equal(excluded.inScopeItems, 0);
  });

  it("blocks on a missing or unknown Status, and reports other missing values as notes", () => {
    const missingStatus = sync({
      items: [{ ...item(1), status: undefined }, item(2), item(3), item(4), item(5)],
    });
    assert.ok(codes(missingStatus.blockers).includes("missing_status"));
    const noPriority = sync({
      items: [{ ...item(1), priority: undefined }, item(2), item(3), item(4), item(5)],
    });
    assert.ok(codes(noPriority.notes).includes("missing_value:Priority"));
    assert.equal(noPriority.blocked, false);
  });
});

describe("thread -> task ownership", () => {
  it("reads only the exact session-link form from the board", () => {
    const { owners, blockers } = ownersFromSessionLinks(snapshotOf().items, ENVIRONMENT);
    assert.deepEqual(blockers, []);
    assert.equal(owners.get(THREAD_A)?.contentNodeId, contentNode(item(1)));
    assert.equal(owners.get(THREAD_A)?.source, "board_session_link");
    const loose = ownersFromSessionLinks(
      [{ ...snapshotOf().items[0]!, values: { "Session link": "see thread-synthetic-a" } }],
      ENVIRONMENT,
    );
    assert.equal(loose.owners.size, 0);
  });

  it("reads no session link unless it names the expected environment", () => {
    const items = snapshotOf().items;
    const none = ownersFromSessionLinks(items, undefined);
    assert.equal(none.owners.size, 0);
    assert.deepEqual(none.notes, ["session_links_ignored_no_environment_given"]);
    const foreign = ownersFromSessionLinks(items, "11111111-1111-4111-8111-111111111111");
    assert.equal(foreign.owners.size, 0);
    assert.deepEqual(foreign.notes, ["session_link_ignored_other_environment"]);
  });

  it("blocks when one thread is claimed by two tasks, or two sources disagree", () => {
    const link = `t3-thread://v2/${ENVIRONMENT}/${THREAD_A}`;
    const base = snapshotOf().items[0]!;
    const twice = ownersFromSessionLinks(
      [
        { ...base, values: { "Session link": link } },
        { ...base, contentNodeId: "I_syntheticOther0001", values: { "Session link": link } },
      ],
      ENVIRONMENT,
    );
    assert.deepEqual(codes(twice.blockers), ["thread_owned_by_two_items"]);
    const merged = mergeOwners(new Map([[THREAD_A, owner(1)]]), new Map([[THREAD_A, owner(2)]]));
    assert.deepEqual(codes(merged.blockers), ["thread_owner_sources_disagree"]);
  });

  it("validates the local ownership file against the mapping", () => {
    const mapping = mappingOf();
    const ok = parseOwnershipFile(
      {
        version: 1,
        synthetic: true,
        tasks: [{ threadId: THREAD_B, contentNodeId: contentNode(item(2)) }],
      },
      mapping,
    );
    assert.equal(ok.ok, true);
    for (const tasks of [
      [{ threadId: THREAD_B, contentNodeId: "I_syntheticNotMapped01" }],
      [
        { threadId: THREAD_B, contentNodeId: contentNode(item(2)) },
        { threadId: THREAD_B, contentNodeId: contentNode(item(1)) },
      ],
      [{ threadId: "bad id", contentNodeId: contentNode(item(2)) }],
      [{ threadId: THREAD_B, contentNodeId: contentNode(item(2)), note: "extra" }],
    ]) {
      assert.equal(parseOwnershipFile({ version: 1, tasks }, mapping).ok, false);
    }
  });

  it("accepts only plain run facts: unknown keys such as free text are refused", () => {
    const good = {
      id: "e1",
      threadId: THREAD_A,
      runState: "pending",
      occurredAt: "2026-01-01T00:00:00Z",
    };
    assert.equal(parseRunEvents({ version: 1, events: [good] }).ok, true);
    for (const bad of [
      { ...good, summary: "text" },
      { ...good, runState: "done" },
      { ...good, occurredAt: "yesterday" },
      { ...good, threadId: "a b" },
    ]) {
      assert.equal(parseRunEvents({ version: 1, events: [bad] }).ok, false);
    }
    assert.equal(parseRunEvents({ version: 1, events: [good, good] }).ok, false);
  });
});

const EMPTY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-shadow-home-"));
after(() => fs.rmSync(EMPTY_HOME, { recursive: true, force: true }));

describe("shadow CLI", () => {
  const withDir = <T>(run: (dir: string) => T): T => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-shadow-"));
    try {
      return run(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const write = (dir: string, name: string, value: unknown, bom = false) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `${bom ? "﻿" : ""}${JSON.stringify(value)}`, { mode: 0o600 });
    return file;
  };
  const run = (argv: ReadonlyArray<string>, env: Record<string, string | undefined> = {}) => {
    let out = "";
    let err = "";
    // Never the real home: a default path would read whatever a person's own files hold.
    const code = runShadowCli(
      argv,
      { ALFA_CONTROL_TOWER_HOME: EMPTY_HOME, ...env },
      { out: (t) => (out += t), err: (t) => (err += t) },
    );
    return {
      code,
      out,
      err,
      report: JSON.parse(out.startsWith("{") ? out : "{}") as Record<string, unknown>,
    };
  };
  const baseArgs = (dir: string, extra: ReadonlyArray<string> = []) => [
    "--mapping",
    write(dir, "mapping.json", makeMappingRaw(), true),
    "--snapshot",
    write(dir, "snapshot.json", makeSnapshotRaw(), true),
    "--allow-repo",
    REPO,
    "--environment",
    ENVIRONMENT,
    ...extra,
  ];

  it("reads a BOM-prefixed contract and reports a clean, sanitized, side-effect-free preflight", () =>
    withDir((dir) => {
      const result = run(baseArgs(dir));
      assert.equal(result.code, 0, result.out);
      const report = result.report;
      assert.equal(report.shadowRunReady, true);
      assert.equal(report.activeMode, "hard_disabled");
      assert.deepEqual(report.sideEffects, {
        network: false,
        boardWrites: 0,
        agentLaunches: 0,
        noticesSent: 0,
        apiCalls: 0,
        filesWritten: 0,
        note: (report.sideEffects as { note: string }).note,
      });
      assert.deepEqual(report.inputs, {
        mapping: "synthetic_fixture",
        boardSnapshot: "synthetic_fixture",
        ownership: {
          provenance: "absent",
          entriesFromBoardSessionLinks: 1,
          entriesFromLocalFile: 0,
        },
        runEvents: "absent",
      });
      assert.ok(
        (report.activeModeBlockers as Array<string>).includes("live_active_mode_hard_disabled"),
      );
      for (const leaked of [REPO, "PVT_", "PVTI_", "I_synthetic", "PVTSSF_", THREAD_A]) {
        assert.equal(result.out.includes(leaked), false, `leaked ${leaked}`);
      }
      assert.equal((report.proposals as Array<unknown>).length, 1);
    }));

  it("reads no session link without --environment, and rejects a malformed one", () =>
    withDir((dir) => {
      const args = baseArgs(dir).slice(0, -2);
      const result = run(args);
      assert.equal(result.code, 0, result.out);
      assert.deepEqual((result.report.inputs as { ownership: unknown }).ownership, {
        provenance: "absent",
        entriesFromBoardSessionLinks: 0,
        entriesFromLocalFile: 0,
      });
      assert.ok(
        (result.report.notes as Array<string>).includes(
          "session_links_ignored_no_environment_given",
        ),
      );
      assert.equal(run([...args, "--environment", "not-a-uuid"]).code, 1);
    }));

  it("never echoes a raw node id from a malformed input in sanitized output", () =>
    withDir((dir) => {
      const snapshot = makeSnapshotRaw();
      const nodes = snapshot.data.user.projectV2.items.nodes;
      delete (nodes[0]!.content as { number?: number }).number;
      const mapping = makeMappingRaw();
      mapping.items[1]!.repository = "not a repo";
      const result = run([
        "--mapping",
        write(dir, "m.json", mapping),
        "--snapshot",
        write(dir, "s.json", snapshot),
        "--allow-repo",
        REPO,
      ]);
      assert.equal(result.code, 2);
      for (const leaked of ["PVTI_", "I_synthetic", "not a repo", "PVT_synthetic"]) {
        assert.equal(result.out.includes(leaked), false, `leaked ${leaked}`);
      }
    }));

  it("shows real refs and ids only on request", () =>
    withDir((dir) => {
      const result = run(baseArgs(dir, ["--reveal"]));
      assert.ok(result.out.includes(`${REPO}#3`));
      assert.ok(result.out.includes(STATUS_FIELD));
    }));

  it("exits 2 with no proposals when blocked, and 1 on bad usage", () =>
    withDir((dir) => {
      const events = write(dir, "events.json", {
        version: 1,
        synthetic: true,
        events: [
          {
            id: "e1",
            threadId: "thread-nobody",
            runState: "pending",
            occurredAt: "2026-01-01T00:00:00Z",
          },
        ],
      });
      const blocked = run(baseArgs(dir, ["--events", events]));
      assert.equal(blocked.code, 2);
      assert.deepEqual(blocked.report.proposals, []);
      assert.ok(
        (blocked.report.blockers as Array<string>).some((b) => b.startsWith("unowned_thread")),
      );
      assert.equal(run(["--nope"]).code, 1);
      const noScope = run([
        "--mapping",
        path.join(dir, "mapping.json"),
        "--snapshot",
        path.join(dir, "snapshot.json"),
      ]);
      assert.equal(noScope.code, 2);
      assert.ok(
        (noScope.report.blockers as Array<string>).includes("scope_not_supplied_no_default_scope"),
      );
    }));

  it("reports missing inputs as blockers, naming nothing it was not given", () =>
    withDir((dir) => {
      const result = run(["--allow-repo", REPO], { ALFA_CONTROL_TOWER_HOME: dir });
      assert.equal(result.code, 2);
      const blockers = result.report.blockers as Array<string>;
      assert.ok(blockers.includes("mapping_not_supplied"));
      assert.ok(blockers.includes("board_snapshot_not_supplied"));
      const wrong = run(["--mapping", path.join(dir, "missing.json"), "--allow-repo", REPO]);
      assert.ok((wrong.report.blockers as Array<string>).some((b) => b.includes("file_not_found")));
    }));

  it("resolves default inputs from the user-only home directory", () =>
    withDir((dir) => {
      write(dir, "mapping.json", makeMappingRaw());
      write(dir, "snapshot.json", makeSnapshotRaw());
      assert.equal(run(["--allow-repo", REPO], { ALFA_CONTROL_TOWER_HOME: dir }).code, 0);
    }));

  it("refuses private (non-synthetic) input that sits inside a git worktree", () => {
    const dir = fs.mkdtempSync(path.join(here, "tmp-private-"));
    try {
      const mapping = write(dir, "mapping.json", { ...makeMappingRaw(), synthetic: undefined });
      const snapshot = write(dir, "snapshot.json", makeSnapshotRaw());
      const result = run(["--mapping", mapping, "--snapshot", snapshot, "--allow-repo", REPO]);
      assert.equal(result.code, 2);
      assert.ok(
        (result.report.blockers as Array<string>).some((b) =>
          b.includes("private_input_inside_git_worktree"),
        ),
      );
      assert.equal((result.report.inputs as { mapping: string }).mapping, "invalid");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    "refuses private input that group or others can read (POSIX only)",
    { skip: process.platform === "win32" },
    () =>
      withDir((dir) => {
        const mapping = write(dir, "m.json", { ...makeMappingRaw(), synthetic: undefined });
        const snapshot = write(dir, "s.json", { ...makeSnapshotRaw(), synthetic: undefined });
        fs.chmodSync(mapping, 0o644);
        const result = run(["--mapping", mapping, "--snapshot", snapshot, "--allow-repo", REPO]);
        assert.equal(result.code, 2);
        assert.ok(
          (result.report.blockers as Array<string>).some((b) =>
            b.includes("private_input_readable_by_group_or_others"),
          ),
        );
        fs.chmodSync(mapping, 0o600);
        assert.equal(
          run(["--mapping", mapping, "--snapshot", snapshot, "--allow-repo", REPO]).code,
          0,
        );
      }),
  );

  it("marks an unmarked file as origin-unauthenticated, never as proven real", () =>
    withDir((dir) => {
      const result = run([
        "--mapping",
        write(dir, "m.json", { ...makeMappingRaw(), synthetic: undefined }),
        "--snapshot",
        write(dir, "s.json", { ...makeSnapshotRaw(), synthetic: undefined }),
        "--allow-repo",
        REPO,
      ]);
      const inputs = result.report.inputs as { mapping: string; boardSnapshot: string };
      assert.equal(inputs.mapping, "operator_supplied_origin_not_authenticated");
      assert.equal(inputs.boardSnapshot, "operator_supplied_origin_not_authenticated");
    }));
});

describe("no side-effect surface", () => {
  it("imports nothing that can open a socket, start a process, or write a file", () => {
    const src = path.join(here, "..", "src");
    const forbidden =
      /from "node:(?:http|https|http2|net|tls|dgram|dns|child_process|worker_threads|cluster)"|\bfetch\(|\bnew WebSocket\b|\.listen\(|writeFileSync|appendFileSync|createWriteStream/u;
    for (const file of fs.readdirSync(src).filter((name) => name.endsWith(".ts"))) {
      const text = fs.readFileSync(path.join(src, file), "utf8");
      const code = text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
      assert.equal(forbidden.test(code), false, `${file} has a network, process or write surface`);
    }
  });
});
