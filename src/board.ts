/**
 * Board adapter for opencode-github-lab.
 *
 * Implements the planning board port over GitHub Projects through
 * `gh api graphql`, reusing the reader module's injectable command
 * executor so tests run fully offline.
 *
 * Board conventions (mapped onto whatever a project actually defines):
 *
 * - the board must have a single-select field named "Status"
 *   (matched case-insensitively);
 * - planning statuses ("Draft", "Blocked", "Released") are matched
 *   against that field's option names case-insensitively;
 * - archived items are ignored.
 *
 * Drafts are project-scoped draft issues (addProjectV2DraftIssue), so
 * planning never needs a repository issue. Body notes are writable on
 * issues (updateIssue) and draft issues (updateProjectV2DraftIssue);
 * pull-request items can carry a status but not a body note.
 *
 * Every mutation validates first (the status option exists, the body is
 * writable for the item's content type) before anything changes, so a
 * refused operation never half-applies.
 */

import type { LabConfig } from "./config.ts";
import type { PlanBoardPort, PlanItem } from "./planning.ts";
import { spawnExecutor, type CommandExecutor } from "./reader.ts";

/** Raised when a board request fails or its response cannot be used. */
export class BoardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoardError";
  }
}

const STATUS_FIELD_NAME = "status";
const NO_STATUS = "(unset)";
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/* ------------------------------------------------------------------ */
/* GraphQL documents                                                    */
/* ------------------------------------------------------------------ */

const FIELDS_QUERY = `query ($projectId: ID!) {
  node(id: $projectId) {
    ... on ProjectV2 {
      fields(first: 50) {
        nodes {
          ... on ProjectV2SingleSelectField {
            id
            name
            options { id name }
          }
        }
      }
    }
  }
}`;

const ITEMS_QUERY = `query ($projectId: ID!, $statusField: String!, $after: String) {
  node(id: $projectId) {
    ... on ProjectV2 {
      items(first: ${PAGE_SIZE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isArchived
          content {
            ... on Issue { id number title body }
            ... on PullRequest { id number title }
            ... on DraftIssue { id title body }
          }
          fieldValueByName(name: $statusField) {
            ... on ProjectV2ItemFieldSingleSelectValue { name }
          }
        }
      }
    }
  }
}`;

const ITEM_QUERY = `query ($itemId: ID!, $statusField: String!) {
  node(id: $itemId) {
    ... on ProjectV2Item {
      id
      content {
        ... on Issue { id number title body }
        ... on PullRequest { id number title }
        ... on DraftIssue { id title body }
      }
      fieldValueByName(name: $statusField) {
        ... on ProjectV2ItemFieldSingleSelectValue { name }
      }
    }
  }
}`;

const CREATE_DRAFT_MUTATION = `mutation ($projectId: ID!, $title: String!, $body: String) {
  addProjectV2DraftIssue(input: { projectId: $projectId, title: $title, body: $body }) {
    projectItem { id }
  }
}`;

const SET_FIELD_VALUE_MUTATION = `mutation ($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
  updateProjectV2ItemFieldValue(input: {
    projectId: $projectId
    itemId: $itemId
    fieldId: $fieldId
    value: { singleSelectOptionId: $optionId }
  }) {
    projectV2Item { id }
  }
}`;

const UPDATE_ISSUE_MUTATION = `mutation ($issueId: ID!, $body: String!) {
  updateIssue(input: { id: $issueId, body: $body }) {
    issue { id }
  }
}`;

const UPDATE_DRAFT_MUTATION = `mutation ($draftId: ID!, $title: String!, $body: String!) {
  updateProjectV2DraftIssue(input: { draftIssueId: $draftId, title: $title, body: $body }) {
    draftIssue { id }
  }
}`;

/* ------------------------------------------------------------------ */
/* Response narrowing helpers                                           */
/* ------------------------------------------------------------------ */

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function asArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function pickPath(value: unknown, ...keys: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    const obj = asObject(current);
    if (obj === null) return null;
    current = obj[key];
  }
  return current;
}

interface ItemContent {
  readonly kind: "issue" | "pullRequest" | "draftIssue";
  /** Node id of the underlying issue or draft issue, for body writes. */
  readonly nodeId: string | null;
  readonly title: string;
  readonly body: string | null;
}

/**
 * The three content inline fragments merge into one object; they are
 * told apart by which selected keys are present (issues carry number +
 * body, draft issues body only, pull requests number only).
 */
function extractContent(value: unknown): ItemContent | null {
  const obj = asObject(value);
  if (obj === null) return null;
  const title = asString(obj.title) ?? "";
  const hasBody = "body" in obj;
  const hasNumber = "number" in obj;
  if (hasBody && hasNumber) {
    const id = asString(obj.id);
    if (id === null) return null;
    return { kind: "issue", nodeId: id, title, body: asString(obj.body) };
  }
  if (hasBody) {
    const id = asString(obj.id);
    if (id === null) return null;
    return { kind: "draftIssue", nodeId: id, title, body: asString(obj.body) };
  }
  if (hasNumber) {
    return { kind: "pullRequest", nodeId: null, title, body: null };
  }
  return null;
}

function extractStatus(value: unknown): string | null {
  const obj = asObject(value);
  return obj === null ? null : asString(obj.name);
}

/* ------------------------------------------------------------------ */
/* Adapter                                                              */
/* ------------------------------------------------------------------ */

/** Map one raw board node to a PlanItem; null when the item is skipped. */
function toPlanItem(node: unknown): PlanItem | null {
  const obj = asObject(node);
  if (obj === null) return null;
  if (obj.isArchived === true) return null;

  const id = asString(obj.id);
  if (id === null) return null;

  const content = extractContent(pickPath(obj, "content"));
  return {
    id,
    title: content === null ? "(untitled)" : content.title,
    status: extractStatus(pickPath(obj, "fieldValueByName")) ?? NO_STATUS,
    body: content === null ? undefined : content.body ?? undefined,
  };
}

/** The Status field's matched name and raw node, when the board defines one. */
function findStatusField(
  nodes: readonly unknown[],
): { name: string; node: Json } | null {
  for (const node of nodes) {
    const obj = asObject(node);
    if (obj === null) continue;

    const name = asString(obj.name);
    if (name !== null && name.trim().toLowerCase() === STATUS_FIELD_NAME) {
      return { name, node: obj };
    }
  }
  return null;
}

interface StatusField {
  readonly id: string;
  readonly name: string;
  readonly options: readonly { readonly name: string; readonly id: string }[];
}

/* ------------------------------------------------------------------ */
/* GraphQL runner                                                      */
/* ------------------------------------------------------------------ */

/** Run one GraphQL document through `gh api graphql`, failing closed. */
async function runGhGraphql(
  exec: CommandExecutor,
  document: string,
  variables: Record<string, string>,
): Promise<Json> {
  const args: string[] = ["api", "graphql", "-f", `query=${document}`];
  for (const [key, value] of Object.entries(variables)) {
    args.push("-f", `${key}=${value}`);
  }

  const result = await exec("gh", args);
  if (result.code !== 0) {
    const detail = result.stderr.trim();
    throw new BoardError(
      detail === ""
        ? `gh api graphql exited with code ${result.code}`
        : `gh api graphql failed: ${detail}`,
    );
  }

  return parseGraphqlResponse(result.stdout);
}

/** Parse `gh api graphql` stdout into the response object, failing closed. */
function parseGraphqlResponse(stdout: string): Json {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new BoardError("gh api graphql returned output that is not valid JSON");
  }

  const obj = asObject(parsed);
  if (obj === null) {
    throw new BoardError("gh api graphql returned an unexpected response shape");
  }

  const errors = asArray(obj.errors);
  if (errors !== null && errors.length > 0) {
    const first = asObject(errors[0]);
    const message = first === null ? null : asString(first.message);
    throw new BoardError(
      `github graphql error: ${message ?? "the response carried an unreported error"}`,
    );
  }
  return obj;
}

/* ------------------------------------------------------------------ */
/* Read-only diagnostics (doctor)                                      */
/* ------------------------------------------------------------------ */

export interface BoardDiagnostics {
  readonly projectId: string;
  /** True when the project node resolved and answered the fields query. */
  readonly reachable: boolean;
  /** The single-select Status field, when the board defines one. */
  readonly statusField: {
    readonly name: string;
    readonly options: readonly string[];
  } | null;
  /** Failure detail when the board could not be read; null otherwise. */
  readonly error: string | null;
}

/**
 * Read-only board probe for the doctor check: does the project resolve,
 * does it carry a single-select Status field, and which options does
 * that field hold? Never mutates anything, and deliberately does not
 * "fix" missing fields or options: API-side option updates regenerate
 * option ids and clear every item's stored value.
 */
export async function readBoardDiagnostics(
  projectId: string,
  exec: CommandExecutor,
): Promise<BoardDiagnostics> {
  let data: Json;
  try {
    data = await runGhGraphql(exec, FIELDS_QUERY, { projectId });
  } catch (error) {
    return {
      projectId,
      reachable: false,
      statusField: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const project = asObject(pickPath(data, "node"));
  if (project === null) {
    return {
      projectId,
      reachable: false,
      statusField: null,
      error: "the project id does not resolve to a GitHub Projects project",
    };
  }

  const nodes = asArray(pickPath(project, "fields", "nodes")) ?? [];
  const status = findStatusField(nodes);
  if (status === null) {
    return { projectId, reachable: true, statusField: null, error: null };
  }

  const options: string[] = [];
  for (const option of asArray(status.node.options) ?? []) {
    const optionObj = asObject(option);
    const optionName = optionObj === null ? null : asString(optionObj.name);
    if (optionName !== null) options.push(optionName);
  }

  return { projectId, reachable: true, statusField: { name: status.name, options }, error: null };
}

export class ProjectBoard implements PlanBoardPort {
  readonly #exec: CommandExecutor;
  readonly #projectId: string;
  #statusField: StatusField | null = null;

  constructor(projectId: string, exec: CommandExecutor) {
    const trimmed = projectId.trim();
    if (trimmed === "") {
      throw new BoardError("board.projectId must be a non-empty GitHub Projects node ID");
    }
    this.#projectId = trimmed;
    this.#exec = exec;
  }

  async listItems(): Promise<PlanItem[]> {
    const field = await this.#ensureStatusField();
    const items: PlanItem[] = [];
    let after: string | null = null;
    for (let page = 0; ; page += 1) {
      if (page >= MAX_PAGES) {
        throw new BoardError(
          `the board holds more than ${MAX_PAGES * PAGE_SIZE} items; refusing to page further`,
        );
      }

      const variables: Record<string, string> = {
        projectId: this.#projectId,
        statusField: field.name,
      };
      if (after !== null) variables.after = after;
      const data = await this.#run(ITEMS_QUERY, variables);
      const project = this.#requireProject(data);
      const connection = asObject(pickPath(project, "items"));
      if (connection === null) {
        throw new BoardError("the board response did not include an items connection");
      }

      const nodes = asArray(pickPath(connection, "nodes")) ?? [];
      for (const node of nodes) {
        const item = toPlanItem(node);
        if (item !== null) items.push(item);
      }

      const pageInfo = asObject(pickPath(connection, "pageInfo"));
      const hasNext = pageInfo !== null && pageInfo.hasNextPage === true;
      if (!hasNext) return items;
      const endCursor = pageInfo === null ? null : asString(pageInfo.endCursor);
      if (endCursor === null) {
        throw new BoardError("the board reported another page but no end cursor");
      }
      after = endCursor;
    }
  }

  async createItem(input: {
    title: string;
    body?: string;
    status?: string;
  }): Promise<PlanItem> {
    const field = await this.#ensureStatusField();
    // Resolve the status option BEFORE creating anything: a refused
    // operation must not leave a half-planned item behind.
    const optionId =
      input.status === undefined ? null : this.#optionIdFor(input.status, field);

    const data = await this.#run(CREATE_DRAFT_MUTATION, {
      projectId: this.#projectId,
      title: input.title,
      body: input.body ?? "",
    });
    const itemId = asString(pickPath(data, "addProjectV2DraftIssue", "projectItem", "id"));
    if (itemId === null) {
      throw new BoardError("the draft creation response did not include an item id");
    }

    if (optionId !== null) {
      await this.#setFieldValue(itemId, optionId, field);
    }
    return {
      id: itemId,
      title: input.title,
      status: input.status ?? NO_STATUS,
      body: input.body,
    };
  }

  async updateItem(
    id: string,
    changes: { status?: string; body?: string },
  ): Promise<PlanItem> {
    const field = await this.#ensureStatusField();
    const optionId =
      changes.status === undefined ? null : this.#optionIdFor(changes.status, field);

    const data = await this.#run(ITEM_QUERY, { itemId: id, statusField: field.name });
    const item = asObject(pickPath(data, "node"));
    if (item === null) {
      throw new BoardError(`board item "${id}" was not found`);
    }
    const content = extractContent(pickPath(item, "content"));
    if (content === null) {
      throw new BoardError(
        `board item "${id}" has no readable content (expected an issue, pull request or draft issue)`,
      );
    }
    const currentStatus = extractStatus(pickPath(item, "fieldValueByName")) ?? NO_STATUS;

    if (changes.body !== undefined && content.kind === "pullRequest") {
      throw new BoardError(
        "pull request items cannot carry body notes; set a status-only change, or keep the note in an issue-backed item",
      );
    }

    if (optionId !== null) {
      await this.#setFieldValue(id, optionId, field);
    }
    if (changes.body !== undefined && content.nodeId !== null) {
      if (content.kind === "issue") {
        await this.#run(UPDATE_ISSUE_MUTATION, { issueId: content.nodeId, body: changes.body });
      } else {
        await this.#run(UPDATE_DRAFT_MUTATION, {
          draftId: content.nodeId,
          title: content.title,
          body: changes.body,
        });
      }
    }

    return {
      id,
      title: content.title,
      status: changes.status ?? currentStatus,
      body: changes.body ?? content.body ?? undefined,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                         */
  /* ---------------------------------------------------------------- */

  async #run(document: string, variables: Record<string, string>): Promise<Json> {
    return runGhGraphql(this.#exec, document, variables);
  }

  #requireProject(data: Json): Json {
    const project = asObject(pickPath(data, "node"));
    if (project === null) {
      throw new BoardError(
        `board.projectId "${this.#projectId}" does not resolve to a GitHub Projects project`,
      );
    }
    return project;
  }

  async #ensureStatusField(): Promise<StatusField> {
    const cached = this.#statusField;
    if (cached !== null) return cached;
    const data = await this.#run(FIELDS_QUERY, { projectId: this.#projectId });
    const project = this.#requireProject(data);

    const nodes = asArray(pickPath(project, "fields", "nodes")) ?? [];
    const status = findStatusField(nodes);
    if (status === null) {
      throw new BoardError(
        `board "${this.#projectId}" has no single-select field named "Status"; planning needs one (field and option names are matched case-insensitively)`,
      );
    }

    const id = asString(status.node.id);
    if (id === null) {
      throw new BoardError("the board Status field carries no id");
    }

    const options: { name: string; id: string }[] = [];
    for (const option of asArray(status.node.options) ?? []) {
      const optionObj = asObject(option);
      if (optionObj === null) continue;
      const optionName = asString(optionObj.name);
      const optionId = asString(optionObj.id);
      if (optionName === null || optionId === null) continue;
      options.push({ name: optionName, id: optionId });
    }

    const field: StatusField = { id, name: status.name, options };
    this.#statusField = field;
    return field;
  }

  #optionIdFor(status: string, field: StatusField): string {
    const wanted = status.trim().toLowerCase();
    for (const option of field.options) {
      if (option.name.trim().toLowerCase() === wanted) return option.id;
    }

    const available = field.options.map((option) => option.name).join(", ");
    throw new BoardError(
      `the board Status field has no option matching "${status}"; available options: ${available}`,
    );
  }

  async #setFieldValue(
    itemId: string,
    optionId: string,
    field: StatusField,
  ): Promise<void> {
    await this.#run(SET_FIELD_VALUE_MUTATION, {
      projectId: this.#projectId,
      itemId,
      fieldId: field.id,
      optionId,
    });
  }
}

/**
 * Wire the board adapter from config. Returns null when no board is
 * configured, so planning refuses with a clear reason instead of
 * silently doing nothing.
 */
export function createBoard(
  config: LabConfig,
  exec: CommandExecutor = spawnExecutor(),
): ProjectBoard | null {
  if (config.board.projectId.trim() === "") return null;
  return new ProjectBoard(config.board.projectId, exec);
}
