import { test } from "node:test";
import assert from "node:assert/strict";

import type { LabConfig } from "../src/config.ts";
import { Planning, type PlanBoardPort, type PlanItem } from "../src/planning.ts";

interface BoardItem {
  id: string;
  title: string;
  status: string;
  body: string;
}

class FakeBoard implements PlanBoardPort {
  readonly items: BoardItem[] = [];
  #next = 1;
  failList = false;

  listItems(): Promise<PlanItem[]> {
    if (this.failList) {
      this.failList = false;
      return Promise.reject(new Error("board unavailable"));
    }
    return Promise.resolve(this.items.map((item) => ({ ...item })));
  }

  createItem(input: { title: string; body?: string; status?: string }): Promise<PlanItem> {
    const item: BoardItem = {
      id: `IT-${this.#next++}`,
      title: input.title,
      status: input.status ?? "Todo",
      body: input.body ?? "",
    };
    this.items.push(item);
    return Promise.resolve({ ...item });
  }

  updateItem(id: string, changes: { status?: string; body?: string }): Promise<PlanItem> {
    const item = this.items.find((candidate) => candidate.id === id);
    if (item === undefined) return Promise.reject(new Error(`no item ${id}`));
    if (changes.status !== undefined) item.status = changes.status;
    if (changes.body !== undefined) item.body = changes.body;
    return Promise.resolve({ ...item });
  }
}

function makeConfig(partial: Partial<LabConfig> = {}): LabConfig {
  return {
    repo: "octocat/hello-world",
    root: "/srv/project",
    remote: "origin",
    ci: { required: ["check"], skippable: [] },
    board: { projectId: "project-42" },
    merge: { mode: "manual" },
    agent: "build",
    model: "",
    grantTtlMs: 7_200_000,
    shellGuard: false,
    ...partial,
  };
}

function seededBoard(): FakeBoard {
  const board = new FakeBoard();
  board.items.push(
    { id: "IT-1", title: "Ship the reader module", status: "Todo", body: "" },
    { id: "IT-2", title: "Write docs", status: "Todo", body: "" },
    { id: "IT-3", title: "Cut a release", status: "Done", body: "" },
  );
  return board;
}

test("status: summarizes items and target", async () => {
  const planning = new Planning(seededBoard(), makeConfig());
  const result = await planning.dispatch("status", "");
  assert.equal(result.state, "completed");
  assert.match(result.message, /3 item\(s\) \(Todo: 2, Done: 1\)/);
  assert.match(result.message, /no target set/);
});

test("status: without a board port refuses", async () => {
  const planning = new Planning(null, makeConfig());
  const result = await planning.dispatch("status", "");
  assert.equal(result.state, "refused");
  assert.match(result.message, /not configured/);
});

test("status: without board.projectId refuses", async () => {
  const planning = new Planning(seededBoard(), makeConfig({ board: { projectId: "" } }));
  const result = await planning.dispatch("draft", "thing");
  assert.equal(result.state, "refused");
  assert.match(result.message, /not configured/);
});

test("target: sets by title fragment and reports through status", async () => {
  const planning = new Planning(seededBoard(), makeConfig());
  const set = await planning.dispatch("target", "reader");
  assert.equal(set.state, "completed");
  assert.equal(planning.targetId, "IT-1");
  const status = await planning.dispatch("status", "");
  assert.match(status.message, /target: Ship the reader module \[Todo\]/);
});

test("target: sets by exact id", async () => {
  const planning = new Planning(seededBoard(), makeConfig());
  const result = await planning.dispatch("target", "IT-2");
  assert.equal(result.state, "completed");
  assert.equal(planning.targetId, "IT-2");
});

test("target: no match refuses; empty query reports", async () => {
  const planning = new Planning(seededBoard(), makeConfig());
  const none = await planning.dispatch("target", "nonexistent");
  assert.equal(none.state, "refused");
  const empty = await planning.dispatch("target", "");
  assert.equal(empty.state, "completed");
  assert.match(empty.message, /no target set/);
});

test("draft: creates a Draft item; empty title refuses", async () => {
  const board = seededBoard();
  const planning = new Planning(board, makeConfig());
  const created = await planning.dispatch("draft", "Plan the next milestone");
  assert.equal(created.state, "completed");
  assert.match(created.message, /drafted "Plan the next milestone"/);
  assert.equal(board.items.at(-1)?.status, "Draft");
  const empty = await planning.dispatch("draft", "   ");
  assert.equal(empty.state, "refused");
});

test("block: by exact id with a reason", async () => {
  const board = seededBoard();
  const planning = new Planning(board, makeConfig());
  const result = await planning.dispatch("block", "IT-1 waiting on review");
  assert.equal(result.state, "completed");
  const item = board.items.find((candidate) => candidate.id === "IT-1");
  assert.equal(item?.status, "Blocked");
  assert.equal(item?.body, "waiting on review");
});

test("block: via the current target, whole rest is the reason", async () => {
  const board = seededBoard();
  const planning = new Planning(board, makeConfig());
  await planning.dispatch("target", "IT-2");
  const result = await planning.dispatch("block", "blocked by dependency X");
  assert.equal(result.state, "completed");
  const item = board.items.find((candidate) => candidate.id === "IT-2");
  assert.equal(item?.status, "Blocked");
  assert.equal(item?.body, "blocked by dependency X");
});

test("block: without id or target refuses with a hint", async () => {
  const planning = new Planning(seededBoard(), makeConfig());
  const noTarget = await planning.dispatch("block", "waiting on something");
  assert.equal(noTarget.state, "refused");
  assert.match(noTarget.message, /plan target/);
  const badId = await planning.dispatch("block", "IT-99 reason");
  assert.equal(badId.state, "refused");
});

test("release: marks the target released with a version", async () => {
  const board = seededBoard();
  const planning = new Planning(board, makeConfig());
  const noTarget = await planning.dispatch("release", "v0.3.0");
  assert.equal(noTarget.state, "refused");
  await planning.dispatch("target", "IT-3");
  const released = await planning.dispatch("release", "v0.3.0");
  assert.equal(released.state, "completed");
  const item = board.items.find((candidate) => candidate.id === "IT-3");
  assert.equal(item?.status, "Released");
  assert.equal(item?.body, "Released: v0.3.0");
});

test("release: a vanished target is cleared and refused", async () => {
  const board = seededBoard();
  const planning = new Planning(board, makeConfig());
  await planning.dispatch("target", "IT-1");
  const idx = board.items.findIndex((item) => item.id === "IT-1");
  if (idx >= 0) board.items.splice(idx, 1);
  const result = await planning.dispatch("release", "v1.0.0");
  assert.equal(result.state, "refused");
  assert.equal(planning.targetId, null);
});

test("board failures surface as failed results", async () => {
  const board = seededBoard();
  board.failList = true;
  const planning = new Planning(board, makeConfig());
  const result = await planning.dispatch("status", "");
  assert.equal(result.state, "failed");
  assert.match(result.message, /board unavailable/);
});
