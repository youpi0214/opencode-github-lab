import { test } from "node:test";
import assert from "node:assert/strict";

import { parseConfig } from "../src/config.ts";
import {
  BoardError,
  ProjectBoard,
  createBoard,
  readBoardDiagnostics,
} from "../src/board.ts";
import type { CommandExecutor } from "../src/reader.ts";

const PROJECT = "PROJ_NODE";

interface RouteResult {
  stdout?: string;
  stderr?: string;
  code?: number;
  json?: unknown;
}

interface Scripted {
  exec: CommandExecutor;
  calls: string[][];
}

/** An executor that answers every gh call from a test-supplied script. */
function scriptedGh(handler: (query: string, args: string[]) => RouteResult): Scripted {
  const calls: string[][] = [];
  const exec: CommandExecutor = async (command, args) => {
    assert.equal(command, "gh");
    const snapshot = [...args];
    calls.push(snapshot);
    const result = handler(queryOf(snapshot), snapshot);
    const hasJson = "json" in result && result.json !== undefined;
    return {
      stdout: hasJson ? JSON.stringify(result.json) : (result.stdout ?? ""),
      stderr: result.stderr ?? "",
      code: result.code ?? 0,
    };
  };
  return { exec, calls };
}

function queryOf(args: readonly string[]): string {
  const entry = args.find((arg) => arg.startsWith("query="));
  return entry === undefined ? "" : entry.slice("query=".length);
}

function varOf(args: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 2; i < args.length; i += 1) {
    const value = args[i + 1];
    if (args[i] === "-f" && value !== undefined && value.startsWith(prefix)) {
      return value.slice(prefix.length);
    }
  }
  return undefined;
}

function boardWith(scripted: Scripted): ProjectBoard {
  return new ProjectBoard(PROJECT, scripted.exec);
}

/* ---------------- fixtures ---------------- */

const STATUS_FIELD = {
  id: "FIELD_STATUS",
  name: "Status",
  options: [
    { id: "OPT_DRAFT", name: "Draft" },
    { id: "OPT_BLOCKED", name: "Blocked" },
    { id: "OPT_RELEASED", name: "Released" },
  ],
};

function fieldsResponse(nodes: unknown[] = [
  { id: "FIELD_PRIORITY", name: "Priority", options: [{ id: "OPT_P1", name: "P1" }] },
  STATUS_FIELD,
]): RouteResult {
  return { json: { node: { fields: { nodes } } } };
}

function issueContent(title: string, body: string | null = null): Record<string, unknown> {
  return { id: "ISSUE_NODE_9", number: 9, title, body };
}

function prContent(title: string): Record<string, unknown> {
  return { id: "PR_NODE_11", number: 11, title };
}

function draftContent(title: string, body: string | null = null): Record<string, unknown> {
  return { id: "DRAFT_NODE_5", title, body };
}

function itemNode(
  id: string,
  content: Record<string, unknown>,
  status?: string,
  archived = false,
): Record<string, unknown> {
  return {
    id,
    isArchived: archived,
    content,
    fieldValueByName: status === undefined ? null : { name: status },
  };
}

function itemsResponse(nodes: unknown[], hasNextPage = false, endCursor: string | null = null): RouteResult {
  return { json: { node: { items: { pageInfo: { hasNextPage, endCursor }, nodes } } } };
}

const FIELD_VALUE_OK: RouteResult = {
  json: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "ITEM_A" } } },
};

/* ---------------- listItems ---------------- */

test("listItems: maps items, skips archived, and follows pagination", async () => {
  const scripted = scriptedGh((query, args) => {
    if (query.includes("fields(first")) return fieldsResponse();
    if (query.includes("items(first")) {
      if (varOf(args, "after") === undefined) {
        return itemsResponse(
          [
            itemNode("ITEM_A", issueContent("first", "body-a"), "Draft"),
            itemNode("ITEM_B", issueContent("archived one"), undefined, true),
          ],
          true,
          "CURSOR_2",
        );
      }
      return itemsResponse([itemNode("ITEM_C", prContent("a pull request"))]);
    }
    return { stderr: `unexpected query: ${query}`, code: 1 };
  });
  const items = await boardWith(scripted).listItems();
  assert.deepEqual(items, [
    { id: "ITEM_A", title: "first", status: "Draft", body: "body-a" },
    { id: "ITEM_C", title: "a pull request", status: "(unset)", body: undefined },
  ]);
  const itemCalls = scripted.calls.filter((call) => queryOf(call).includes("items(first"));
  assert.equal(itemCalls.length, 2);
  const secondPage = itemCalls[1];
  assert.ok(secondPage !== undefined);
  assert.equal(varOf(secondPage, "after"), "CURSOR_2");
  // The status field is discovered once and cached.
  const fieldCalls = scripted.calls.filter((call) => queryOf(call).includes("fields(first"));
  assert.equal(fieldCalls.length, 1);
});

test("listItems: refuses when the board has no single-select Status field", async () => {
  const scripted = scriptedGh(() =>
    fieldsResponse([{ id: "FIELD_PRIORITY", name: "Priority", options: [] }]),
  );
  await assert.rejects(() => boardWith(scripted).listItems(), (error: unknown) => {
    return error instanceof BoardError && /no single-select field named "Status"/.test(error.message);
  });
});

test("listItems: refuses when the project id does not resolve", async () => {
  const scripted = scriptedGh((query) => {
    if (query.includes("fields(first")) return { json: { node: null } };
    return { stderr: "unexpected", code: 1 };
  });
  await assert.rejects(() => boardWith(scripted).listItems(), /does not resolve/);
});

/* ---------------- createItem ---------------- */

test("createItem: creates a draft issue and sets the requested status", async () => {
  const scripted = scriptedGh((query) => {
    if (query.includes("fields(first")) return fieldsResponse();
    if (query.includes("addProjectV2DraftIssue")) {
      return { json: { addProjectV2DraftIssue: { projectItem: { id: "ITEM_NEW" } } } };
    }
    if (query.includes("updateProjectV2ItemFieldValue")) return FIELD_VALUE_OK;
    return { stderr: `unexpected query: ${query}`, code: 1 };
  });
  const item = await boardWith(scripted).createItem({
    title: "next up",
    body: "some notes",
    status: "Draft",
  });
  assert.deepEqual(item, { id: "ITEM_NEW", title: "next up", status: "Draft", body: "some notes" });

  const createCall = scripted.calls.find((call) => queryOf(call).includes("addProjectV2DraftIssue"));
  assert.ok(createCall !== undefined);
  assert.equal(varOf(createCall, "projectId"), PROJECT);
  assert.equal(varOf(createCall, "title"), "next up");
  assert.equal(varOf(createCall, "body"), "some notes");

  const fieldCall = scripted.calls.find((call) =>
    queryOf(call).includes("updateProjectV2ItemFieldValue"),
  );
  assert.ok(fieldCall !== undefined);
  assert.equal(varOf(fieldCall, "itemId"), "ITEM_NEW");
  assert.equal(varOf(fieldCall, "fieldId"), "FIELD_STATUS");
  assert.equal(varOf(fieldCall, "optionId"), "OPT_DRAFT");
});

test("createItem: refuses an unknown status before creating anything", async () => {
  const scripted = scriptedGh((query) => {
    if (query.includes("fields(first")) return fieldsResponse();
    return { stderr: `unexpected query: ${query}`, code: 1 };
  });
  await assert.rejects(
    () => boardWith(scripted).createItem({ title: "x", status: "In flight" }),
    /no option matching "In flight".*Draft, Blocked, Released/s,
  );
  const mutated = scripted.calls.some((call) => queryOf(call).includes("addProjectV2DraftIssue"));
  assert.equal(mutated, false);
});

test("createItem: without a status only creates the draft", async () => {
  const scripted = scriptedGh((query) => {
    if (query.includes("fields(first")) return fieldsResponse();
    if (query.includes("addProjectV2DraftIssue")) {
      return { json: { addProjectV2DraftIssue: { projectItem: { id: "ITEM_NEW" } } } };
    }
    return { stderr: `unexpected query: ${query}`, code: 1 };
  });
  const item = await boardWith(scripted).createItem({ title: "quiet draft" });
  assert.deepEqual(item, { id: "ITEM_NEW", title: "quiet draft", status: "(unset)", body: undefined });
  const fieldCalls = scripted.calls.filter((call) =>
    queryOf(call).includes("updateProjectV2ItemFieldValue"),
  );
  assert.equal(fieldCalls.length, 0);
});

/* ---------------- updateItem ---------------- */

test("updateItem: sets the status and updates an issue body", async () => {
  const scripted = scriptedGh((query) => {
    if (query.includes("fields(first")) return fieldsResponse();
    if (query.includes("node(id: $itemId")) {
      return {
        json: {
          node: itemNode("ITEM_A", issueContent("first", "body-a"), "Draft"),
        },
      };
    }
    if (query.includes("updateProjectV2ItemFieldValue")) return FIELD_VALUE_OK;
    if (query.includes("updateIssue")) {
      return { json: { updateIssue: { issue: { id: "ISSUE_NODE_9" } } } };
    }
    return { stderr: `unexpected query: ${query}`, code: 1 };
  });
  const item = await boardWith(scripted).updateItem("ITEM_A", {
    status: "Blocked",
    body: "body-a\n\nwaiting on review",
  });
  assert.deepEqual(item, {
    id: "ITEM_A",
    title: "first",
    status: "Blocked",
    body: "body-a\n\nwaiting on review",
  });
  const issueCall = scripted.calls.find((call) => queryOf(call).includes("updateIssue"));
  assert.ok(issueCall !== undefined);
  assert.equal(varOf(issueCall, "issueId"), "ISSUE_NODE_9");
  assert.equal(varOf(issueCall, "body"), "body-a\n\nwaiting on review");
});

test("updateItem: updates a draft issue body through the draft mutation", async () => {
  const scripted = scriptedGh((query) => {
    if (query.includes("fields(first")) return fieldsResponse();
    if (query.includes("node(id: $itemId")) {
      return { json: { node: itemNode("ITEM_D", draftContent("draft item")) } };
    }
    if (query.includes("updateProjectV2DraftIssue")) {
      return { json: { updateProjectV2DraftIssue: { draftIssue: { id: "DRAFT_NODE_5" } } } };
    }
    return { stderr: `unexpected query: ${query}`, code: 1 };
  });
  const item = await boardWith(scripted).updateItem("ITEM_D", { body: "a note" });
  assert.deepEqual(item, { id: "ITEM_D", title: "draft item", status: "(unset)", body: "a note" });
  const draftCall = scripted.calls.find((call) =>
    queryOf(call).includes("updateProjectV2DraftIssue"),
  );
  assert.ok(draftCall !== undefined);
  assert.equal(varOf(draftCall, "draftId"), "DRAFT_NODE_5");
  assert.equal(varOf(draftCall, "title"), "draft item");
  assert.equal(varOf(draftCall, "body"), "a note");
});

test("updateItem: refuses a body note on a pull request item without mutating", async () => {
  const scripted = scriptedGh((query) => {
    if (query.includes("fields(first")) return fieldsResponse();
    if (query.includes("node(id: $itemId")) {
      return { json: { node: itemNode("ITEM_P", prContent("a pull request"), "Draft") } };
    }
    return { stderr: `unexpected query: ${query}`, code: 1 };
  });
  await assert.rejects(
    () => boardWith(scripted).updateItem("ITEM_P", { status: "Blocked", body: "why" }),
    /pull request items cannot carry body notes/,
  );
  const mutated = scripted.calls.some(
    (call) =>
      queryOf(call).includes("updateProjectV2ItemFieldValue") ||
      queryOf(call).includes("updateIssue"),
  );
  assert.equal(mutated, false);
});

test("updateItem: allows a status-only change on a pull request item", async () => {
  const scripted = scriptedGh((query) => {
    if (query.includes("fields(first")) return fieldsResponse();
    if (query.includes("node(id: $itemId")) {
      return { json: { node: itemNode("ITEM_P", prContent("a pull request"), "Draft") } };
    }
    if (query.includes("updateProjectV2ItemFieldValue")) return FIELD_VALUE_OK;
    return { stderr: `unexpected query: ${query}`, code: 1 };
  });
  const item = await boardWith(scripted).updateItem("ITEM_P", { status: "Released" });
  assert.equal(item.status, "Released");
  const fieldCall = scripted.calls.find((call) =>
    queryOf(call).includes("updateProjectV2ItemFieldValue"),
  );
  assert.ok(fieldCall !== undefined);
  assert.equal(varOf(fieldCall, "optionId"), "OPT_RELEASED");
});

/* ---------------- failure handling ---------------- */

test("a failing gh call surfaces its stderr", async () => {
  const scripted = scriptedGh(() => ({ stderr: "GraphQL: Could not resolve to a Node", code: 1 }));
  await assert.rejects(() => boardWith(scripted).listItems(), /Could not resolve to a Node/);
});

test("a response carrying errors is refused", async () => {
  const scripted = scriptedGh((query) => {
    if (query.includes("fields(first")) {
      return { json: { errors: [{ message: "Field 'nope' not found" }] } };
    }
    return { stderr: "unexpected", code: 1 };
  });
  await assert.rejects(() => boardWith(scripted).listItems(), /Field 'nope' not found/);
});

test("unparsable gh output is refused", async () => {
  const scripted = scriptedGh(() => ({ stdout: "not json" }));
  await assert.rejects(() => boardWith(scripted).listItems(), /not valid JSON/);
});

/* ---------------- readBoardDiagnostics (doctor) ---------------- */

test("readBoardDiagnostics: a healthy board reports the Status field and options", async () => {
  const scripted = scriptedGh(() => fieldsResponse());
  const diagnostics = await readBoardDiagnostics(PROJECT, scripted.exec);
  assert.equal(diagnostics.projectId, PROJECT);
  assert.equal(diagnostics.reachable, true);
  assert.equal(diagnostics.error, null);
  assert.deepEqual(diagnostics.statusField, {
    name: "Status",
    options: ["Draft", "Blocked", "Released"],
  });
});

test("readBoardDiagnostics: a gh failure is reported, never thrown", async () => {
  const scripted = scriptedGh(() => ({ code: 1, stderr: "auth required" }));
  const diagnostics = await readBoardDiagnostics(PROJECT, scripted.exec);
  assert.equal(diagnostics.reachable, false);
  assert.equal(diagnostics.statusField, null);
  assert.match(diagnostics.error ?? "", /auth required/);
});

test("readBoardDiagnostics: an unresolvable project id is unreachable", async () => {
  const scripted = scriptedGh(() => ({ json: { node: null } }));
  const diagnostics = await readBoardDiagnostics(PROJECT, scripted.exec);
  assert.equal(diagnostics.reachable, false);
  assert.match(diagnostics.error ?? "", /does not resolve/);
});

test("readBoardDiagnostics: a board without a Status field reports null", async () => {
  const scripted = scriptedGh(() =>
    fieldsResponse([{ id: "FIELD_PRIORITY", name: "Priority", options: [] }]),
  );
  const diagnostics = await readBoardDiagnostics(PROJECT, scripted.exec);
  assert.equal(diagnostics.reachable, true);
  assert.equal(diagnostics.statusField, null);
  assert.equal(diagnostics.error, null);
});

/* ---------------- wiring ---------------- */

test("createBoard: null without a project id, adapter with one", () => {
  const base = { repo: "octocat/hello-world", root: "/srv/project" };
  const noBoard = createBoard(parseConfig(base), scriptedGh(() => ({})).exec);
  assert.equal(noBoard, null);
  const withBoard = createBoard(
    parseConfig({ ...base, board: { projectId: PROJECT } }),
    scriptedGh(() => ({})).exec,
  );
  assert.ok(withBoard instanceof ProjectBoard);
});

test("the adapter refuses an empty project id at construction", () => {
  assert.throws(() => new ProjectBoard("   ", scriptedGh(() => ({})).exec), BoardError);
});
