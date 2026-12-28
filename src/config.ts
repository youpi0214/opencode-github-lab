/**
 * Configuration module for opencode-github-lab.
 *
 * Hand-rolled, dependency-free validation of the plugin's `options` block.
 *
 * Design rules:
 * - Fail closed. Missing or invalid values raise a `ConfigError` listing
 *   every issue, so the entry point can fall back to read-only mode with a
 *   clear message instead of guessing or half-applying configuration.
 * - Configuration controls scope, never strength. Grant syntax, the
 *   permission ladder, secret scanning, sensitive-path denylists, and
 *   conventional-commit enforcement are hardcoded elsewhere and cannot be
 *   configured away.
 * - Unknown keys are rejected: a typo must fail loudly, not silently
 *   disable a feature.
 */

import { homedir } from "node:os";

/** How a granted merge is carried out. See {@link MergeConfig.mode}. */
export type MergeMode = "manual" | "auto";

export interface MergeConfig {
  /**
   * - `"manual"` (default): a merge grant is verified (CI gates, head SHA,
   *   ancestry) and executed immediately; if the gates are not green yet,
   *   the merge is refused with a pending-gates report.
   * - `"auto"`: a merge grant arms GitHub's auto-merge (squash-only)
   *   instead; GitHub completes the merge once the repository's required
   *   checks pass and the branch is up to date. Arming is refused unless
   *   the base branch enforces required status checks - otherwise "auto"
   *   would merge instantly with nothing to wait for - and unless the
   *   repository allows auto-merge.
   */
  mode: MergeMode;
}

export interface CiConfig {
  /** Check names that must report success before a merge is considered. */
  required: string[];
  /** Check names that may be skipped (with a reason) instead of blocking. */
  skippable: string[];
}

export interface BoardConfig {
  /** GitHub Projects node ID for the planning board; empty disables it. */
  projectId: string;
}

export interface LabConfig {
  /** Target repository as `owner/name`. */
  repo: string;
  /** Absolute path of the local clone; a leading `~` is expanded. */
  root: string;
  /** Git remote (name or URL) used for pushes. */
  remote: string;
  ci: CiConfig;
  board: BoardConfig;
  merge: MergeConfig;
  /** Agent the plugin's planning features bind to. */
  agent: string;
  /** Model binding as `provider/model`; empty keeps the session default. */
  model: string;
  /** Lifetime of a single prompt grant, in milliseconds. */
  grantTtlMs: number;
  /**
   * Opt-in cage over the agent's shell tool: mutating git/gh commands run
   * directly through bash are refused with a pointer to the grant syntax
   * (see the shell-guard module). Read-only commands are unaffected. The
   * plugin's own operations never route through this guard.
   */
  shellGuard: boolean;
}

/** Default grant lifetime: two hours. */
export const DEFAULT_GRANT_TTL_MS = 7_200_000;
/** Hard lower bound for a grant lifetime: one minute. */
export const MIN_GRANT_TTL_MS = 60_000;
/** Hard upper bound for a grant lifetime: twenty-four hours. */
export const MAX_GRANT_TTL_MS = 86_400_000;

const DEFAULT_REMOTE = "origin";
const DEFAULT_AGENT = "build";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const TOP_LEVEL_KEYS: readonly string[] = [
  "repo",
  "root",
  "remote",
  "ci",
  "board",
  "merge",
  "agent",
  "model",
  "grantTtlMs",
  "shellGuard",
];

const CI_KEYS: readonly string[] = ["required", "skippable"];
const BOARD_KEYS: readonly string[] = ["projectId"];
const MERGE_KEYS: readonly string[] = ["mode"];

/** Raised when the configuration is missing or invalid. Fail closed. */
export class ConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`invalid github-lab configuration:\n- ${issues.join("\n- ")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

function json(value: unknown): string {
  if (value === undefined) return "undefined";
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}

function checkKnownKeys(
  issues: string[],
  raw: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      issues.push(`${path}: unknown key "${key}" (allowed: ${allowed.join(", ")})`);
    }
  }
}

function parseGateList(issues: string[], value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.push(`${path}: expected an array of check names, got ${describe(value)}`);
    return [];
  }
  const gates: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const gate = value[index];
    if (typeof gate !== "string" || gate.trim() === "") {
      issues.push(`${path}[${index}]: expected a non-empty string, got ${describe(gate)}`);
    } else if (gates.includes(gate)) {
      issues.push(`${path}: duplicate check "${gate}"`);
    } else {
      gates.push(gate);
    }
  }
  return gates;
}

/**
 * Validate and normalize the plugin's options block.
 *
 * @param raw - The `options` value from opencode.json; unknown by design.
 * @returns The normalized configuration.
 * @throws {ConfigError} Listing every issue found, not just the first.
 */
export function parseConfig(raw: unknown): LabConfig {
  const issues: string[] = [];

  if (!isPlainObject(raw)) {
    throw new ConfigError([`expected an options object, got ${describe(raw)}`]);
  }

  checkKnownKeys(issues, raw, TOP_LEVEL_KEYS, "config");

  // repo - required, "owner/name".
  let repo = "";
  if (raw.repo === undefined) {
    issues.push('repo is required (expected "owner/name", e.g. "octocat/hello-world")');
  } else if (typeof raw.repo !== "string") {
    issues.push(`repo: expected a string "owner/name", got ${describe(raw.repo)}`);
  } else if (!REPO_PATTERN.test(raw.repo)) {
    issues.push(`repo: ${json(raw.repo)} is not a valid "owner/name" repository`);
  } else {
    repo = raw.repo;
  }

  // root - required, absolute, "~" expanded, no ".." segments.
  let root = "";
  if (raw.root === undefined) {
    issues.push('root is required (absolute path of the local clone; a leading "~" is allowed)');
  } else if (typeof raw.root !== "string" || raw.root.trim() === "") {
    issues.push(`root: expected a non-empty path string, got ${describe(raw.root)}`);
  } else {
    let expanded = raw.root;
    if (expanded === "~") {
      expanded = homedir();
    } else if (expanded.startsWith("~/")) {
      expanded = homedir() + expanded.slice(1);
    }
    if (!expanded.startsWith("/")) {
      issues.push(`root: ${json(raw.root)} is not an absolute path`);
    } else if (expanded === "/") {
      issues.push('root: must not be the filesystem root "/"');
    } else if (expanded.split("/").includes("..")) {
      issues.push('root: must not contain ".." segments');
    } else {
      root = expanded;
    }
  }

  // remote - optional, defaults to "origin".
  let remote = DEFAULT_REMOTE;
  if (raw.remote !== undefined) {
    if (typeof raw.remote !== "string" || raw.remote.trim() === "") {
      issues.push(`remote: expected a non-empty string, got ${describe(raw.remote)}`);
    } else if (raw.remote.startsWith("-")) {
      issues.push('remote: must not start with "-" (argument-injection guard)');
    } else if (/\s/.test(raw.remote)) {
      issues.push("remote: must not contain whitespace");
    } else {
      remote = raw.remote;
    }
  }

  // ci - optional gate lists; a check cannot be both required and skippable.
  const ci: CiConfig = { required: [], skippable: [] };
  if (raw.ci !== undefined) {
    if (!isPlainObject(raw.ci)) {
      issues.push(`ci: expected an object, got ${describe(raw.ci)}`);
    } else {
      checkKnownKeys(issues, raw.ci, CI_KEYS, "ci");
      ci.required = parseGateList(issues, raw.ci.required, "ci.required");
      ci.skippable = parseGateList(issues, raw.ci.skippable, "ci.skippable");
      for (const gate of ci.required) {
        if (ci.skippable.includes(gate)) {
          issues.push(`ci: check "${gate}" cannot be both required and skippable`);
        }
      }
    }
  }

  // board - optional; an absent projectId disables board features.
  const board: BoardConfig = { projectId: "" };
  if (raw.board !== undefined) {
    if (!isPlainObject(raw.board)) {
      issues.push(`board: expected an object, got ${describe(raw.board)}`);
    } else {
      checkKnownKeys(issues, raw.board, BOARD_KEYS, "board");
      if (raw.board.projectId !== undefined) {
        if (typeof raw.board.projectId !== "string" || raw.board.projectId.trim() === "") {
          issues.push(
            `board.projectId: expected a non-empty string node ID, got ${describe(raw.board.projectId)}`,
          );
        } else {
          board.projectId = raw.board.projectId;
        }
      }
    }
  }

  // merge - optional, defaults to "manual".
  const merge: MergeConfig = { mode: "manual" };
  if (raw.merge !== undefined) {
    if (!isPlainObject(raw.merge)) {
      issues.push(`merge: expected an object, got ${describe(raw.merge)}`);
    } else {
      checkKnownKeys(issues, raw.merge, MERGE_KEYS, "merge");
      if (raw.merge.mode !== undefined) {
        const mode = raw.merge.mode;
        if (typeof mode === "string" && (mode === "manual" || mode === "auto")) {
          merge.mode = mode;
        } else {
          issues.push(`merge.mode: expected "manual" or "auto", got ${json(mode)}`);
        }
      }
    }
  }

  // agent - optional, defaults to "build".
  let agent = DEFAULT_AGENT;
  if (raw.agent !== undefined) {
    if (typeof raw.agent !== "string" || raw.agent.trim() === "") {
      issues.push(`agent: expected a non-empty string, got ${describe(raw.agent)}`);
    } else {
      agent = raw.agent;
    }
  }

  // model - optional; empty string keeps the session default.
  let model = "";
  if (raw.model !== undefined) {
    if (typeof raw.model !== "string") {
      issues.push(`model: expected a string, got ${describe(raw.model)}`);
    } else if (raw.model !== "" && /\s/.test(raw.model)) {
      issues.push("model: must not contain whitespace");
    } else {
      model = raw.model;
    }
  }

  // grantTtlMs - optional, hard-bounded (1 minute to 24 hours).
  let grantTtlMs = DEFAULT_GRANT_TTL_MS;
  if (raw.grantTtlMs !== undefined) {
    if (
      typeof raw.grantTtlMs !== "number" ||
      !Number.isInteger(raw.grantTtlMs) ||
      raw.grantTtlMs < MIN_GRANT_TTL_MS ||
      raw.grantTtlMs > MAX_GRANT_TTL_MS
    ) {
      issues.push(
        `grantTtlMs: expected an integer between ${MIN_GRANT_TTL_MS} and ${MAX_GRANT_TTL_MS} (milliseconds), got ${json(raw.grantTtlMs)}`,
      );
    } else {
      grantTtlMs = raw.grantTtlMs;
    }
  }

  // shellGuard - optional opt-in; the guard itself is hardcoded, the option
  // only decides whether the bash tool gets wrapped at all.
  let shellGuard = false;
  if (raw.shellGuard !== undefined) {
    if (typeof raw.shellGuard !== "boolean") {
      issues.push(`shellGuard: expected a boolean, got ${describe(raw.shellGuard)}`);
    } else {
      shellGuard = raw.shellGuard;
    }
  }

  if (issues.length > 0) {
    throw new ConfigError(issues);
  }

  return { repo, root, remote, ci, board, merge, agent, model, grantTtlMs, shellGuard };
}
