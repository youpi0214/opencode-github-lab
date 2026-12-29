/**
 * Planning module for opencode-github-lab.
 *
 * Orchestrates `[github plan ...]` commands against an injectable board
 * port. The GitHub Projects adapter (board.ts) implements it; until
 * a board exists (no port wired, or `board.projectId` empty) every
 * planning command refuses with a clear reason - never a silent no-op.
 *
 * Planning never touches git or the GitHub mutation paths owned by
 * operations. It only reads and updates board items, and keeps one piece
 * of session state: the current target item.
 *
 * Status conventions are deliberately generic ("Draft", "Blocked",
 * "Released"); the board adapter maps them onto a project's actual
 * Status-field options at runtime.
 */

import type { LabConfig } from "./config.ts";
import type { PlanCommand } from "./policy.ts";
import {
  completed,
  errorMessage,
  failed,
  refused,
  type OperationResult,
} from "./operations.ts";

export interface PlanItem {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly body?: string;
}

/** The minimal board surface planning needs; adapters implement it. */
export interface PlanBoardPort {
  listItems(): Promise<PlanItem[]>;
  createItem(input: { title: string; body?: string; status?: string }): Promise<PlanItem>;
  updateItem(id: string, changes: { status?: string; body?: string }): Promise<PlanItem>;
}

export const DRAFT_STATUS = "Draft";
export const BLOCKED_STATUS = "Blocked";
export const RELEASED_STATUS = "Released";

/**
 * The status names planning writes to the board, matched against the
 * board's Status options case-insensitively. The doctor's board
 * diagnostics check that all three exist.
 */
export const PLANNING_STATUSES: readonly string[] = [
  DRAFT_STATUS,
  BLOCKED_STATUS,
  RELEASED_STATUS,
];

/**
 * Append a note to an item body: an empty note keeps the body, an empty
 * body becomes the note, otherwise the two are joined by a blank line.
 */
function appendNote(body: string | undefined, note: string): string | undefined {
  if (note === "") return body;
  if (body === undefined || body === "") return note;
  return `${body}\n\n${note}`;
}

export class Planning {
  readonly #board: PlanBoardPort | null;
  readonly #config: LabConfig;
  #targetId: string | null = null;

  constructor(board: PlanBoardPort | null, config: LabConfig) {
    this.#board = board;
    this.#config = config;
  }

  /** The current target item id, if one is set in this session. */
  get targetId(): string | null {
    return this.#targetId;
  }

  /** Route a parsed plan grant to its command handler. */
  async dispatch(command: PlanCommand, rest: string): Promise<OperationResult> {
    if (this.#board === null || this.#config.board.projectId.trim() === "") {
      return refused([BOARD_MISSING]);
    }

    switch (command) {
      case "status":
        return this.status();
      case "target":
        return this.target(rest);
      case "draft":
        return this.draft(rest);
      case "block":
        return this.block(rest);
      case "release":
        return this.release(rest);
    }
  }

  /** Report board contents and the current target. */
  async status(): Promise<OperationResult> {
    const board = this.#board;
    if (board === null) return refused([BOARD_MISSING]);
    try {
      const items = await board.listItems();
      const counts = new Map<string, number>();
      for (const item of items) {
        counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
      }

      const summary =
        [...counts.entries()].map(([status, count]) => `${status}: ${count}`).join(", ") ||
        "no items";
      const target = items.find((item) => item.id === this.#targetId);

      const lines = [
        `board ${this.#config.board.projectId}: ${items.length} item(s) (${summary})`,
        target === undefined
          ? "no target set"
          : `target: ${target.title} [${target.status}]`,
      ];
      return completed(lines.join("\n"));
    } catch (error) {
      return failed(`board status failed: ${errorMessage(error)}`);
    }
  }

  /**
   * With a query: find an item by exact id or case-insensitive title
   * fragment and make it the session target. Without: report the
   * current target.
   */
  async target(query: string): Promise<OperationResult> {
    const board = this.#board;
    if (board === null) return refused([BOARD_MISSING]);
    const trimmed = query.trim();
    let items: PlanItem[];
    try {
      items = await board.listItems();
    } catch (error) {
      return failed(`board lookup failed: ${errorMessage(error)}`);
    }

    if (trimmed === "") {
      const current = items.find((item) => item.id === this.#targetId);
      return completed(
        current === undefined
          ? "no target set"
          : `target: ${current.title} [${current.status}] (${current.id})`,
      );
    }

    const lower = trimmed.toLowerCase();
    const found =
      items.find((item) => item.id === trimmed) ??
      items.find((item) => item.title.toLowerCase().includes(lower));
    if (found === undefined) {
      return refused([`no board item matches "${trimmed}"`]);
    }
    this.#targetId = found.id;
    return completed(`target set to ${found.title} [${found.status}] (${found.id})`);
  }

  /** Create a draft item from the rest of the grant line. */
  async draft(rest: string): Promise<OperationResult> {
    const board = this.#board;
    if (board === null) return refused([BOARD_MISSING]);
    const title = rest.trim();
    if (title === "") {
      return refused(["a draft needs a title: [github plan draft <title>]"]);
    }
    try {
      const item = await board.createItem({ title, status: DRAFT_STATUS });
      return completed(`drafted "${item.title}" (${item.id})`);
    } catch (error) {
      return failed(`draft creation failed: ${errorMessage(error)}`);
    }
  }

  /**
   * Block an item. The first token is an exact board item id; otherwise
   * the current target is used and the whole rest is the reason.
   */
  async block(rest: string): Promise<OperationResult> {
    const board = this.#board;
    if (board === null) return refused([BOARD_MISSING]);
    const tokens = rest.trim().split(/\s+/).filter((token) => token !== "");
    let items: PlanItem[];
    try {
      items = await board.listItems();
    } catch (error) {
      return failed(`board lookup failed: ${errorMessage(error)}`);
    }

    let item: PlanItem | undefined;
    let reasonTokens = tokens;
    const first = tokens[0];
    if (first !== undefined) {
      const byId = items.find((candidate) => candidate.id === first);
      if (byId !== undefined) {
        item = byId;
        reasonTokens = tokens.slice(1);
      }
    }

    if (item === undefined && this.#targetId !== null) {
      item = items.find((candidate) => candidate.id === this.#targetId);
      reasonTokens = tokens;
    }
    if (item === undefined) {
      return refused([
        first === undefined
          ? "blocking needs an exact item id or a current target (set one with: [github plan target <query>])"
          : `no board item with id "${first}"; set a target first with [github plan target <query>] or pass an exact item id`,
      ]);
    }

    const reason = reasonTokens.join(" ").trim();
    const body = appendNote(item.body, reason);

    try {
      await board.updateItem(item.id, { status: BLOCKED_STATUS, body });
      return completed(`blocked "${item.title}"${reason === "" ? "" : `: ${reason}`}`);
    } catch (error) {
      return failed(`blocking failed: ${errorMessage(error)}`);
    }
  }

  /** Mark the current target as released with a version label. */
  async release(rest: string): Promise<OperationResult> {
    const board = this.#board;
    if (board === null) return refused([BOARD_MISSING]);
    const version = rest.trim();
    if (version === "") {
      return refused(["a release needs a version label: [github plan release <version>]"]);
    }

    const targetId = this.#targetId;
    if (targetId === null) {
      return refused([
        "releasing marks the current target; set one first with [github plan target <query>]",
      ]);
    }

    let items: PlanItem[];
    try {
      items = await board.listItems();
    } catch (error) {
      return failed(`board lookup failed: ${errorMessage(error)}`);
    }

    const item = items.find((candidate) => candidate.id === targetId);
    if (item === undefined) {
      this.#targetId = null;
      return refused([`the current target (${targetId}) is no longer on the board; target cleared`]);
    }

    const note = `Released: ${version}`;
    const body = appendNote(item.body, note);
    try {
      await board.updateItem(item.id, { status: RELEASED_STATUS, body });
      return completed(`marked "${item.title}" as ${version} released`);
    } catch (error) {
      return failed(`release marking failed: ${errorMessage(error)}`);
    }
  }
}

const BOARD_MISSING =
  "the planning board is not configured; set board.projectId in the plugin options";
