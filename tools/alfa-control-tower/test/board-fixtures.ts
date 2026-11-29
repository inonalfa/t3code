/**
 * Synthetic board data for tests. Every id is obviously fake and shaped like the real thing, so the
 * validators are exercised without a single private value in the repository.
 */
export const REPO = "example-org/example-repo";
export const SHA = "a".repeat(40);
export const OTHER_SHA = "b".repeat(40);

export const PROJECT_ID = "PVT_syntheticProject0001";
export const STATUS_FIELD = "PVTSSF_syntheticStatus0001";
const PRIORITY_FIELD = "PVTSSF_syntheticPriority001";
const SESSION_FIELD = "PVTF_syntheticSessionLink01";
const STATUS_OPTIONS = [
  { id: "optTodo1", name: "Todo" },
  { id: "optProg1", name: "In Progress" },
  { id: "optDone1", name: "Done" },
];
const PRIORITY_OPTIONS = [
  { id: "optP0aaa", name: "P0" },
  { id: "optP1aaa", name: "P1" },
];

export interface ItemDef {
  readonly number: number;
  readonly type: "Issue" | "PullRequest";
  readonly status: string | undefined;
  readonly priority?: string | undefined;
  readonly state?: "OPEN" | "CLOSED" | "MERGED";
  readonly stateReason?: string;
  readonly headSha?: string;
  readonly sessionLink?: string;
  readonly repository?: string;
}

export const THREAD_A = "thread-synthetic-a";
export const THREAD_B = "thread-synthetic-b";
export const ENVIRONMENT = "00000000-0000-4000-8000-000000000000";

export const DEFAULT_ITEMS: ReadonlyArray<ItemDef> = [
  {
    number: 1,
    type: "Issue",
    status: "Todo",
    priority: "P1",
    sessionLink: `[owner thread](t3-thread://v2/${ENVIRONMENT}/${THREAD_A})`,
  },
  { number: 2, type: "Issue", status: "In Progress", priority: "P0" },
  {
    number: 3,
    type: "Issue",
    status: "In Progress",
    priority: "P1",
    state: "CLOSED",
    stateReason: "COMPLETED",
  },
  { number: 4, type: "PullRequest", status: "Todo", priority: "P1", headSha: SHA },
  {
    number: 5,
    type: "Issue",
    status: "Done",
    priority: "P1",
    state: "CLOSED",
    stateReason: "COMPLETED",
  },
];

export const contentNode = (def: ItemDef) =>
  `${def.type === "Issue" ? "I" : "PR"}_synthetic${String(def.number).padStart(8, "0")}`;
export const itemNode = (def: ItemDef) => `PVTI_synthetic${String(def.number).padStart(8, "0")}`;
const repoOf = (def: ItemDef) => def.repository ?? REPO;

const fieldValues = (def: ItemDef) => ({
  ...(def.status === undefined
    ? {}
    : {
        Status: {
          type: "single_select",
          value: def.status,
          optionId: STATUS_OPTIONS.find((o) => o.name === def.status)?.id,
        },
      }),
  ...(def.priority === undefined
    ? {}
    : {
        Priority: {
          type: "single_select",
          value: def.priority,
          optionId: PRIORITY_OPTIONS.find((o) => o.name === def.priority)?.id,
        },
      }),
  ...(def.sessionLink === undefined
    ? {}
    : { "Session link": { type: "text", value: def.sessionLink } }),
});

export const makeMappingRaw = (items: ReadonlyArray<ItemDef> = DEFAULT_ITEMS) => ({
  synthetic: true,
  contractVersion: "1.0.0",
  project: { owner: "example-org", number: 1, projectId: PROJECT_ID, public: false },
  fields: {
    Status: {
      id: STATUS_FIELD,
      name: "Status",
      type: "ProjectV2SingleSelectField",
      options: structuredClone(STATUS_OPTIONS),
    },
    Priority: {
      id: PRIORITY_FIELD,
      name: "Priority",
      type: "ProjectV2SingleSelectField",
      options: structuredClone(PRIORITY_OPTIONS),
    },
    "Session link": { id: SESSION_FIELD, name: "Session link", type: "ProjectV2Field" },
  },
  items: items.map((def) => ({
    projectItemId: itemNode(def),
    contentType: def.type,
    nodeId: contentNode(def),
    repository: repoOf(def),
    number: def.number,
    url: `https://github.com/${repoOf(def)}/${def.type === "Issue" ? "issues" : "pull"}/${def.number}`,
    state: "OPEN",
    isDraft: null,
    fieldValues: fieldValues(def),
  })),
});

const snapshotValues = (def: ItemDef) => [
  ...(def.status === undefined
    ? []
    : [
        {
          __typename: "ProjectV2ItemFieldSingleSelectValue",
          name: def.status,
          optionId: STATUS_OPTIONS.find((o) => o.name === def.status)?.id,
          field: { id: STATUS_FIELD, name: "Status" },
        },
      ]),
  ...(def.priority === undefined
    ? []
    : [
        {
          __typename: "ProjectV2ItemFieldSingleSelectValue",
          name: def.priority,
          optionId: PRIORITY_OPTIONS.find((o) => o.name === def.priority)?.id,
          field: { id: PRIORITY_FIELD, name: "Priority" },
        },
      ]),
  ...(def.sessionLink === undefined
    ? []
    : [
        {
          __typename: "ProjectV2ItemFieldTextValue",
          text: def.sessionLink,
          field: { id: SESSION_FIELD, name: "Session link" },
        },
      ]),
];

/** The shape of a raw read-only `gh api graphql` project query response. */
export const makeSnapshotRaw = (items: ReadonlyArray<ItemDef> = DEFAULT_ITEMS) => ({
  synthetic: true,
  data: {
    user: {
      projectV2: {
        id: PROJECT_ID,
        title: "Synthetic board",
        public: false,
        closed: false,
        fields: {
          totalCount: 3,
          nodes: [
            {
              __typename: "ProjectV2SingleSelectField",
              id: STATUS_FIELD,
              name: "Status",
              options: structuredClone(STATUS_OPTIONS),
            },
            {
              __typename: "ProjectV2SingleSelectField",
              id: PRIORITY_FIELD,
              name: "Priority",
              options: structuredClone(PRIORITY_OPTIONS),
            },
            { __typename: "ProjectV2Field", id: SESSION_FIELD, name: "Session link" },
          ],
        },
        items: {
          totalCount: items.length,
          pageInfo: { hasNextPage: false },
          nodes: items.map((def) => ({
            id: itemNode(def),
            type: def.type === "Issue" ? "ISSUE" : "PULL_REQUEST",
            isArchived: false,
            content: {
              __typename: def.type,
              id: contentNode(def),
              number: def.number,
              url: `https://github.com/${repoOf(def)}/x/${def.number}`,
              state: def.state ?? "OPEN",
              ...(def.stateReason === undefined ? {} : { stateReason: def.stateReason }),
              ...(def.headSha === undefined ? {} : { headRefOid: def.headSha }),
              repository: { nameWithOwner: repoOf(def) },
            },
            fieldValues: { nodes: snapshotValues(def) },
          })),
        },
      },
    },
  },
});
