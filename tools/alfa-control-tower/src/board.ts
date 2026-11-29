/**
 * The private board, as data. `parseBoardMapping` reads the mapping contract (identity: which node
 * ids, field ids and option ids to use); `parseBoardSnapshot` reads a raw read-only GitHub GraphQL
 * response (current truth); `compareMappingToSnapshot` reports where they disagree. Nothing here
 * touches the network or a file, and no real id is hard-coded: ids come in at runtime.
 */
export interface FieldOption {
  readonly id: string;
  readonly name: string;
}

export interface BoardField {
  readonly id: string;
  readonly name: string;
  readonly singleSelect: boolean;
  readonly options: ReadonlyArray<FieldOption>;
}

export interface BoardItem {
  readonly itemNodeId: string;
  readonly contentNodeId: string;
  readonly contentType: "Issue" | "PullRequest";
  readonly repository: string;
  readonly number: number;
  /** Mapping items carry no source state; a snapshot always does. */
  readonly state?: "OPEN" | "CLOSED" | "MERGED";
  readonly stateReason?: string;
  readonly headSha?: string;
  /** Field name -> selected option name, or text. */
  readonly values: Readonly<Record<string, string>>;
}

export interface BoardMapping {
  readonly synthetic: boolean;
  readonly contractVersion: string;
  readonly projectId: string;
  readonly fields: ReadonlyMap<string, BoardField>;
  readonly items: ReadonlyArray<BoardItem>;
}

export interface BoardSnapshot {
  readonly synthetic: boolean;
  readonly projectId: string;
  readonly isPublic: boolean;
  readonly closed: boolean;
  readonly fields: ReadonlyMap<string, BoardField>;
  readonly items: ReadonlyArray<BoardItem>;
  /** Board entries this tool does not model (draft issues, archived items): counted, never touched. */
  readonly skippedItems: number;
}

export type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: ReadonlyArray<string> };

type Json = Readonly<Record<string, unknown>>;

const PROJECT_ID = /^PVT_[A-Za-z0-9_-]{8,}$/;
const FIELD_ID = /^PVT(?:SSF|F|IF)_[A-Za-z0-9_-]{8,}$/;
const ITEM_ID = /^PVTI_[A-Za-z0-9_-]{8,}$/;
const NODE_ID = { Issue: /^I_[A-Za-z0-9_-]{8,}$/, PullRequest: /^PR_[A-Za-z0-9_-]{8,}$/ };
const OPTION_ID = /^[A-Za-z0-9_-]{4,}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HEAD_SHA = /^[0-9a-f]{40}$/;

export const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

export const itemRef = (item: Pick<BoardItem, "repository" | "number">) =>
  `${item.repository}#${item.number}`;

const parseContentType = (value: unknown): BoardItem["contentType"] | undefined =>
  value === "Issue" || value === "PullRequest" ? value : undefined;

const parseOptions = (raw: unknown, where: string, errors: Array<string>) => {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push(`${where}:options_missing`);
    return [];
  }
  const options: Array<FieldOption> = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const option of raw) {
    if (!isRecord(option) || !isText(option.id) || !isText(option.name)) {
      errors.push(`${where}:option_malformed`);
    } else if (!OPTION_ID.test(option.id)) {
      errors.push(`${where}:option_id_format`);
    } else if (ids.has(option.id) || names.has(option.name)) {
      errors.push(`${where}:option_duplicate`);
    } else {
      ids.add(option.id);
      names.add(option.name);
      options.push({ id: option.id, name: option.name });
    }
  }
  return options;
};

const checkLocation = (
  item: { repository: string; number: number; url?: unknown },
  contentType: BoardItem["contentType"],
  where: string,
  errors: Array<string>,
) => {
  if (item.url === undefined) return;
  const kind = contentType === "Issue" ? "issues" : "pull";
  if (item.url !== `https://github.com/${item.repository}/${kind}/${item.number}`) {
    errors.push(`${where}:url_does_not_match_item`);
  }
};

/** A field the contract names but whose shape or id is wrong makes the whole contract unusable. */
export const parseBoardMapping = (raw: unknown): Parsed<BoardMapping> => {
  const errors: Array<string> = [];
  if (!isRecord(raw)) return { ok: false, errors: ["mapping:not_an_object"] };
  if (typeof raw.contractVersion !== "string" || !/^1\.\d+\.\d+$/.test(raw.contractVersion)) {
    errors.push("mapping:unsupported_contract_version");
  }
  const project = isRecord(raw.project) ? raw.project : undefined;
  if (project === undefined || typeof project.projectId !== "string") {
    errors.push("mapping:project_missing");
  } else {
    if (!PROJECT_ID.test(project.projectId)) errors.push("mapping:project_id_format");
    if (project.public !== false) errors.push("mapping:project_must_be_private");
  }

  const fields = new Map<string, BoardField>();
  const fieldIds = new Set<string>();
  if (!isRecord(raw.fields)) {
    errors.push("mapping:fields_missing");
  } else {
    for (const [key, field] of Object.entries(raw.fields)) {
      const where = `field:${key}`;
      if (!isRecord(field) || field.name !== key || typeof field.id !== "string") {
        errors.push(`${where}:malformed`);
        continue;
      }
      if (!FIELD_ID.test(field.id)) errors.push(`${where}:id_format`);
      if (fieldIds.has(field.id)) errors.push(`${where}:duplicate_id`);
      fieldIds.add(field.id);
      const singleSelect = field.type === "ProjectV2SingleSelectField";
      const options = singleSelect ? parseOptions(field.options, where, errors) : [];
      fields.set(key, { id: field.id, name: key, singleSelect, options });
    }
  }
  if (fields.get("Status")?.singleSelect !== true)
    errors.push("field:Status:missing_or_not_select");

  const items: Array<BoardItem> = [];
  const seen = { item: new Set<string>(), node: new Set<string>(), ref: new Set<string>() };
  if (!Array.isArray(raw.items)) {
    errors.push("mapping:items_missing");
  } else {
    for (const [index, item] of raw.items.entries()) {
      if (!isRecord(item)) {
        errors.push("item:malformed");
        continue;
      }
      const contentType = parseContentType(item.contentType);
      const number = item.number;
      // Only a well-formed ref is named; anything else is reported by position so no raw value is echoed.
      const where =
        REPOSITORY.test(String(item.repository)) && Number.isInteger(number)
          ? `item:${String(item.repository)}#${String(number)}`
          : `item:#${index}`;
      if (
        contentType === undefined ||
        !isText(item.projectItemId) ||
        !isText(item.nodeId) ||
        !isText(item.repository) ||
        typeof number !== "number" ||
        !Number.isInteger(number) ||
        number <= 0
      ) {
        errors.push(`${where}:malformed`);
        continue;
      }
      if (!ITEM_ID.test(item.projectItemId)) errors.push(`${where}:item_id_format`);
      if (!NODE_ID[contentType].test(item.nodeId))
        errors.push(`${where}:node_id_not_${contentType}`);
      if (!REPOSITORY.test(item.repository)) errors.push(`${where}:repository_format`);
      checkLocation(
        { repository: item.repository, number, url: item.url },
        contentType,
        where,
        errors,
      );
      const ref = `${item.repository}#${number}`;
      if (seen.item.has(item.projectItemId) || seen.node.has(item.nodeId) || seen.ref.has(ref)) {
        errors.push(`${where}:duplicate`);
        continue;
      }
      seen.item.add(item.projectItemId);
      seen.node.add(item.nodeId);
      seen.ref.add(ref);
      const values: Record<string, string> = {};
      const fieldValues = isRecord(item.fieldValues) ? item.fieldValues : {};
      for (const [fieldName, value] of Object.entries(fieldValues)) {
        const field = fields.get(fieldName);
        if (field === undefined || !isRecord(value) || !isText(value.value)) {
          errors.push(`${where}:value_for_unmapped_field:${fieldName}`);
          continue;
        }
        if (field.singleSelect) {
          const option = field.options.find((candidate) => candidate.id === value.optionId);
          if (option === undefined || option.name !== value.value) {
            errors.push(`${where}:option_not_in_field:${fieldName}`);
            continue;
          }
        }
        values[fieldName] = value.value;
      }
      items.push({
        itemNodeId: item.projectItemId,
        contentNodeId: item.nodeId,
        contentType,
        repository: item.repository,
        number,
        values,
      });
    }
  }
  if (errors.length > 0 || project === undefined) return { ok: false, errors };
  return {
    ok: true,
    value: {
      synthetic: raw.synthetic === true,
      contractVersion: raw.contractVersion as string,
      projectId: project.projectId as string,
      fields,
      items,
    },
  };
};

/**
 * Reads the raw body of a read-only `gh api graphql` project query. Anything that would make the
 * snapshot incomplete (an `errors` array, a second page, a count that does not add up) is an error:
 * proposals computed from a partial board would be wrong.
 */
export const parseBoardSnapshot = (raw: unknown): Parsed<BoardSnapshot> => {
  const errors: Array<string> = [];
  if (!isRecord(raw)) return { ok: false, errors: ["snapshot:not_an_object"] };
  if (raw.errors !== undefined) errors.push("snapshot:graphql_errors_present");
  const data = isRecord(raw.data) ? raw.data : undefined;
  const owner = data !== undefined && isRecord(data.user) ? data.user : undefined;
  const project = owner !== undefined && isRecord(owner.projectV2) ? owner.projectV2 : undefined;
  if (project === undefined || !isText(project.id)) {
    return { ok: false, errors: [...errors, "snapshot:project_missing"] };
  }
  const fields = new Map<string, BoardField>();
  const fieldNodes =
    isRecord(project.fields) && Array.isArray(project.fields.nodes) ? project.fields.nodes : [];
  for (const node of fieldNodes) {
    if (!isRecord(node) || !isText(node.id) || !isText(node.name)) continue;
    const singleSelect = node.__typename === "ProjectV2SingleSelectField";
    const options =
      singleSelect && Array.isArray(node.options)
        ? node.options.flatMap((option: unknown) =>
            isRecord(option) && isText(option.id) && isText(option.name)
              ? [{ id: option.id, name: option.name }]
              : [],
          )
        : [];
    fields.set(node.name, { id: node.id, name: node.name, singleSelect, options });
  }
  if (isRecord(project.fields) && project.fields.totalCount !== fieldNodes.length) {
    errors.push("snapshot:fields_incomplete");
  }

  const itemsConnection = isRecord(project.items) ? project.items : undefined;
  const nodes =
    itemsConnection !== undefined && Array.isArray(itemsConnection.nodes)
      ? itemsConnection.nodes
      : [];
  const pageInfo =
    itemsConnection !== undefined && isRecord(itemsConnection.pageInfo)
      ? itemsConnection.pageInfo
      : undefined;
  if (itemsConnection === undefined || pageInfo?.hasNextPage !== false) {
    errors.push("snapshot:items_incomplete_or_unpaged");
  }
  const items: Array<BoardItem> = [];
  let skippedItems = 0;
  for (const node of nodes) {
    const content = isRecord(node) && isRecord(node.content) ? node.content : undefined;
    const contentType = content === undefined ? undefined : parseContentType(content.__typename);
    if (
      !isRecord(node) ||
      node.isArchived === true ||
      content === undefined ||
      contentType === undefined
    ) {
      skippedItems += 1;
      continue;
    }
    const repository = isRecord(content.repository) ? content.repository.nameWithOwner : undefined;
    const state =
      content.state === "OPEN" || content.state === "CLOSED" || content.state === "MERGED"
        ? content.state
        : undefined;
    if (
      !isText(node.id) ||
      !isText(content.id) ||
      !isText(repository) ||
      typeof content.number !== "number" ||
      state === undefined
    ) {
      errors.push("snapshot:item_malformed");
      continue;
    }
    const values: Record<string, string> = {};
    const valueNodes =
      isRecord(node.fieldValues) && Array.isArray(node.fieldValues.nodes)
        ? node.fieldValues.nodes
        : [];
    for (const value of valueNodes) {
      if (!isRecord(value) || !isRecord(value.field) || !isText(value.field.name)) continue;
      const text = value.__typename === "ProjectV2ItemFieldTextValue" ? value.text : value.name;
      if (isText(text)) values[value.field.name] = text;
    }
    items.push({
      itemNodeId: node.id,
      contentNodeId: content.id,
      contentType,
      repository,
      number: content.number,
      state,
      ...(typeof content.stateReason === "string" ? { stateReason: content.stateReason } : {}),
      ...(typeof content.headRefOid === "string" ? { headSha: content.headRefOid } : {}),
      values,
    });
  }
  if (itemsConnection !== undefined && itemsConnection.totalCount !== nodes.length) {
    errors.push("snapshot:item_count_mismatch");
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      synthetic: raw.synthetic === true,
      projectId: project.id,
      isPublic: project.public === true,
      closed: project.closed === true,
      fields,
      items,
      skippedItems,
    },
  };
};

export interface DriftReport {
  /** Differences that make any proposal untrustworthy. */
  readonly blockers: ReadonlyArray<string>;
  /** Differences worth a person's attention that do not stop a proposal. */
  readonly drift: ReadonlyArray<string>;
}

export const compareMappingToSnapshot = (
  mapping: BoardMapping,
  snapshot: BoardSnapshot,
): DriftReport => {
  const blockers: Array<string> = [];
  const drift: Array<string> = [];
  if (mapping.projectId !== snapshot.projectId) blockers.push("project_id_mismatch");
  if (snapshot.isPublic) blockers.push("board_is_public");
  if (snapshot.closed) blockers.push("board_is_closed");

  for (const field of mapping.fields.values()) {
    const live = snapshot.fields.get(field.name);
    if (live === undefined) {
      blockers.push(`field_missing_on_board:${field.name}`);
    } else if (live.id !== field.id) {
      blockers.push(`field_id_drift:${field.name}`);
    } else if (field.singleSelect) {
      const liveById = new Map(live.options.map((option) => [option.id, option.name]));
      const same =
        field.options.length === live.options.length &&
        field.options.every((option) => liveById.get(option.id) === option.name);
      if (!same) (field.name === "Status" ? blockers : drift).push(`option_drift:${field.name}`);
    }
  }
  for (const name of snapshot.fields.keys()) {
    if (!mapping.fields.has(name)) drift.push(`unmapped_field:${name}`);
  }

  const liveByItem = new Map(snapshot.items.map((item) => [item.itemNodeId, item]));
  const mappedItems = new Set<string>();
  for (const item of mapping.items) {
    mappedItems.add(item.itemNodeId);
    const live = liveByItem.get(item.itemNodeId);
    if (live === undefined) {
      drift.push(`mapped_item_not_on_board:${itemRef(item)}`);
    } else if (live.contentNodeId !== item.contentNodeId) {
      blockers.push(`identity_drift:${itemRef(item)}`);
    } else {
      for (const [name, value] of Object.entries(item.values)) {
        if (live.values[name] !== value) drift.push(`value_drift:${itemRef(item)}:${name}`);
      }
      for (const name of Object.keys(live.values)) {
        if (item.values[name] === undefined && mapping.fields.has(name)) {
          drift.push(`value_added:${itemRef(item)}:${name}`);
        }
      }
    }
  }
  for (const item of snapshot.items) {
    if (!mappedItems.has(item.itemNodeId)) drift.push(`unmapped_board_item:${itemRef(item)}`);
  }
  return { blockers, drift };
};

export const isValidHeadSha = (value: string) => HEAD_SHA.test(value);
