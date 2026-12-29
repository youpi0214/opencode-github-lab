/**
 * Policy module for opencode-github-lab.
 *
 * Pure decision logic only: no I/O, no network, no side effects. Evidence
 * acquisition (gh/git calls) and orchestration live in later modules; this
 * module defines what is allowed, why, and in which state a grant may be.
 *
 * Design rules:
 * - Fail closed. Unknown, empty, or stale inputs produce explicit refusal
 *   reasons, never a silent permission.
 * - Hardcoded safety. Grant grammar, the permission ladder, branch naming,
 *   conventional-commit titles, the sensitive-path denylist, and squash-only
 *   merges are policy constants here. Configuration can narrow them but
 *   never widen them.
 * - Grants bind to context. A merge grant is only meaningful together with
 *   the repository, PR, head SHA, base branch, merge mode, config revision,
 *   and expiry it was issued under (see {@link validateBinding}).
 * - Merge-time re-verification. A grant never carries eligibility with it:
 *   {@link evaluateMerge} and {@link evaluateArmGuard} consume freshly
 *   acquired evidence and decide at the moment of the mutation.
 */

import type { LabConfig, MergeMode } from "./config.ts";

/* ------------------------------------------------------------------ */
/* Grant grammar                                                       */
/* ------------------------------------------------------------------ */

/** Actions the plugin may perform on the user's behalf. */
export type LabAction = "commit" | "push" | "pr" | "merge";

/**
 * The permission ladder, in ascending order. Grants are exact-match: a
 * grant for a lower action never implies a higher one (no escalation).
 */
export const ACTION_LADDER: readonly LabAction[] = ["commit", "push", "pr", "merge"];

const ACTIONS: readonly string[] = ACTION_LADDER;

/** Planning sub-commands recognized after `[github plan ...]`. */
export type PlanCommand = "status" | "target" | "draft" | "block" | "release";

const PLAN_COMMANDS: readonly string[] = ["status", "target", "draft", "block", "release"];

/**
 * Hardcoded branch-naming policy: a conventional type prefix and a
 * lowercase slug of 2-61 characters. Not configurable.
 */
export const BRANCH_PATTERN = /^(feat|fix|docs|test|refactor|ci)\/[a-z0-9][a-z0-9-]{1,60}$/;

/** What one prompt line granted, before any context binding. */
export interface GrantIntent {
  readonly kind: "action" | "plan" | "doctor";
  readonly action: LabAction | null;
  readonly branch: string | null;
  readonly planCommand: PlanCommand | null;
  /** Everything after the recognized command words, verbatim. */
  readonly rest: string;
}

function asLabAction(value: string): LabAction | null {
  return ACTIONS.includes(value) ? (value as LabAction) : null;
}

/**
 * Parse a single prompt line against the grant grammar. Grants are only
 * recognized on the first line of a prompt (the caller decides which line
 * that is; this function parses exactly the line it is given).
 *
 * Grammar:
 * - `[github <branch> <action>]` with action in commit|push|pr|merge
 * - `[github plan <command> ...]` with command in status|target|draft|block|release
 * - `[github doctor]` exactly, with no arguments
 *
 * @returns the intent, or `null` when the line is not a grant at all.
 */
export function parseGrantLine(line: string): GrantIntent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[github") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice("[github".length, -1).trim();
  if (inner === "") return null;
  const tokens = inner.split(/\s+/);
  const head = tokens[0];
  if (head === undefined) return null;

  if (head === "plan") {
    const command = tokens[1];
    if (command === undefined || !PLAN_COMMANDS.includes(command)) return null;
    return {
      kind: "plan",
      action: null,
      branch: null,
      planCommand: command as PlanCommand,
      rest: tokens.slice(2).join(" "),
    };
  }

  // Health-check grammar is exactly: [github doctor]
  if (head === "doctor" && tokens.length === 1) {
    return { kind: "doctor", action: null, branch: null, planCommand: null, rest: "" };
  }

  // Action grammar is exactly: [github <branch> <action>]
  if (tokens.length !== 2) return null;
  const branch = tokens[0];
  const action = tokens[1];
  if (branch === undefined || action === undefined) return null;
  const labAction = asLabAction(action);
  if (labAction === null) return null;
  return { kind: "action", action: labAction, branch, planCommand: null, rest: "" };
}

/* ------------------------------------------------------------------ */
/* Intent validation and ladder                                        */
/* ------------------------------------------------------------------ */

/**
 * Validate a parsed intent against the hardcoded naming policy.
 *
 * @returns human-readable reasons; empty when the intent is acceptable.
 */
export function validateIntent(intent: GrantIntent): string[] {
  const reasons: string[] = [];
  if (intent.kind === "action") {
    if (intent.branch === null || !BRANCH_PATTERN.test(intent.branch)) {
      reasons.push(`branch "${intent.branch ?? ""}" does not match the required pattern`);
    }
    if (intent.action === null) {
      reasons.push("action grant is missing an action");
    }
  } else if (intent.kind === "plan" && intent.planCommand === null) {
    reasons.push("plan grant is missing a plan command");
  }
  // A doctor grant carries no context to validate: it is read-only.
  return reasons;
}

/**
 * Permission ladder: a requested action is covered only by an explicit
 * grant for that exact action. Lower grants never escalate.
 */
export function isActionCovered(granted: readonly LabAction[], requested: LabAction): boolean {
  return granted.includes(requested);
}

/* ------------------------------------------------------------------ */
/* Path safety                                                         */
/* ------------------------------------------------------------------ */

/**
 * Hardcoded sensitive-path denylist, matched against the normalized
 * repository-relative path. Not configurable.
 */
const SENSITIVE_PATH_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /(^|\/)\.git(\/|$)/, label: "git internals" },
  { pattern: /(^|\/)\.env(\.[a-z0-9]+)?$/i, label: "environment files" },
  { pattern: /(^|\/)\.npmrc$/i, label: "npm credentials" },
  { pattern: /(^|\/)\.netrc$/i, label: "netrc credentials" },
  { pattern: /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/i, label: "ssh private keys" },
  { pattern: /\.(pem|p12|pfx|key)$/i, label: "private key material" },
  { pattern: /(^|\/)credentials(\.[a-z0-9]+)?$/i, label: "credential files" },
  { pattern: /(^|\/)secrets?(\.[a-z0-9]+)?$/i, label: "secret files" },
  { pattern: /(^|\/)\.aws(\/|$)/, label: "aws config" },
  { pattern: /(^|\/)\.ssh(\/|$)/, label: "ssh directory" },
  { pattern: /(^|\/)kubeconfig$/i, label: "kube config" },
];

export interface PathCheck {
  readonly ok: boolean;
  readonly reasons: string[];
  /** Normalized relative path when ok. */
  readonly normalized: string | null;
}

/**
 * Check a repository-relative path before the plugin reads or writes it.
 * Pure string-level safety: the reader module owns filesystem-level
 * concerns (symlinks, existence).
 *
 * Rules (hardcoded):
 * - the path must be relative to `root` and stay inside it;
 * - no `..` segments, no backslashes, no absolute paths, no `~`;
 * - the normalized path must not match the sensitive-path denylist.
 */
export function safeFile(root: string, relPath: string): PathCheck {
  const reasons: string[] = [];
  if (!root.startsWith("/")) {
    reasons.push(`root "${root}" is not an absolute path`);
  }
  if (typeof relPath !== "string" || relPath.trim() === "") {
    reasons.push("path must be a non-empty string");
    return { ok: false, reasons, normalized: null };
  }
  if (relPath.startsWith("/")) {
    reasons.push(`path "${relPath}" is absolute; expected a repository-relative path`);
  }
  if (relPath.startsWith("~")) {
    reasons.push(`path "${relPath}" must not start with "~"`);
  }
  if (relPath.includes("\\")) {
    reasons.push("path must not contain backslashes");
  }

  const segments = relPath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === ".") {
      reasons.push(`path "${relPath}" contains an empty or "." segment`);
      break;
    }
    if (segment === "..") {
      reasons.push(`path "${relPath}" escapes the repository root (".." segment)`);
      break;
    }
  }
  if (reasons.length > 0) {
    return { ok: false, reasons, normalized: null };
  }

  const normalized = segments.join("/");
  for (const { pattern, label } of SENSITIVE_PATH_PATTERNS) {
    if (pattern.test(normalized)) {
      reasons.push(`path "${normalized}" matches the sensitive-path denylist (${label})`);
    }
  }
  return reasons.length === 0
    ? { ok: true, reasons: [], normalized }
    : { ok: false, reasons, normalized: null };
}

/* ------------------------------------------------------------------ */
/* Commit-title policy                                                 */
/* ------------------------------------------------------------------ */

const TITLE_PATTERN =
  /^(feat|fix|docs|test|refactor|ci|chore|perf|build|style|revert)(\([a-z0-9][a-z0-9._-]*\))?!?: [a-z].*$/;
const TITLE_MAX_LENGTH = 72;

export interface TitleCheck {
  readonly ok: boolean;
  readonly reason: string | null;
}

/**
 * Validate a conventional-commit subject line the plugin would write.
 * Hardcoded: allowed types, optional lowercase scope, optional "!" for
 * breaking changes, a space after the colon, a lowercase first letter of
 * the subject, no trailing period, and a 72-character maximum.
 */
export function titleOK(title: string): TitleCheck {
  if (typeof title !== "string" || title.trim() === "") {
    return { ok: false, reason: "title must be a non-empty string" };
  }
  const trimmed = title.trim();
  if (trimmed.length > TITLE_MAX_LENGTH) {
    return { ok: false, reason: `title exceeds ${TITLE_MAX_LENGTH} characters` };
  }
  if (!TITLE_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reason: "title is not a conventional-commit subject (type(scope)!: lowercase subject)",
    };
  }
  if (trimmed.endsWith(".")) {
    return { ok: false, reason: "title must not end with a period" };
  }
  return { ok: true, reason: null };
}

/* ------------------------------------------------------------------ */
/* Grant binding                                                       */
/* ------------------------------------------------------------------ */

/**
 * The context a grant is bound to. The orchestrator (operations module)
 * fills this in from freshly acquired evidence at issue time; the policy
 * evaluators re-check it at merge time.
 */
export interface GrantBinding {
  /** "owner/name" snapshot of the target repository. */
  readonly repo: string;
  /** Pull-request number for pr/merge actions; null until the PR exists. */
  readonly pr: number | null;
  /** Head commit SHA at binding time; required for merge actions. */
  readonly headSha: string | null;
  /** Base branch the PR would merge into. */
  readonly base: string | null;
  /** Merge-mode snapshot from config at issue time. */
  readonly mode: MergeMode;
  /** Caller-computed fingerprint of the effective configuration. */
  readonly configRevision: string;
  /** Issue time, epoch milliseconds. */
  readonly issuedAt: number;
  /** Expiry, epoch milliseconds; must not exceed issuedAt + grantTtlMs. */
  readonly expiresAt: number;
}

const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

/**
 * Validate a binding for an intent against the config and the clock.
 *
 * @returns human-readable reasons; empty when the binding is acceptable.
 */
export function validateBinding(
  intent: GrantIntent,
  binding: GrantBinding,
  config: LabConfig,
  now: number,
): string[] {
  const reasons: string[] = [];
  if (binding.repo !== config.repo) {
    reasons.push(`grant is bound to "${binding.repo}" but config targets "${config.repo}"`);
  }
  if (binding.mode !== config.merge.mode) {
    reasons.push(
      `grant was issued under merge mode "${binding.mode}" but config now says "${config.merge.mode}"`,
    );
  }
  if (binding.configRevision.trim() === "") {
    reasons.push("binding is missing a config revision");
  }
  if (!Number.isFinite(binding.issuedAt) || !Number.isFinite(binding.expiresAt)) {
    reasons.push("binding timestamps must be finite numbers");
  } else {
    if (binding.expiresAt > binding.issuedAt + config.grantTtlMs) {
      reasons.push("binding expiry exceeds the configured grant TTL");
    }
    if (now >= binding.expiresAt) {
      reasons.push("grant has expired");
    }
    if (now < binding.issuedAt) {
      reasons.push("grant issue time is in the future");
    }
  }

  const action = intent.action;
  if (intent.kind === "action" && (action === "pr" || action === "merge")) {
    if (binding.pr === null || !Number.isInteger(binding.pr) || binding.pr < 1) {
      reasons.push(`a "${action ?? "?"}" grant requires a pull-request number`);
    }
    if (binding.base === null || binding.base.trim() === "") {
      reasons.push(`a "${action ?? "?"}" grant requires a base branch`);
    }
  }
  if (intent.kind === "action" && action === "merge") {
    if (binding.headSha === null || !SHA_PATTERN.test(binding.headSha)) {
      reasons.push("a merge grant requires a head commit SHA");
    }
  }
  return reasons;
}

/* ------------------------------------------------------------------ */
/* Merge gates                                                         */
/* ------------------------------------------------------------------ */

/** Status of one CI check as freshly observed by the operations module. */
export type CheckStatus = "success" | "failure" | "pending" | "missing";

export interface CheckEvidence {
  readonly name: string;
  readonly status: CheckStatus;
}

/**
 * Freshly acquired evidence about a pull request, gathered by the
 * operations module immediately before the mutation. The policy module
 * never fetches anything itself.
 */
export interface MergeEvidence {
  /** Observed status of every relevant CI check. */
  readonly checks: readonly CheckEvidence[];
  /** Current head SHA of the PR branch. */
  readonly headSha: string;
  /** Whether the head branch is up to date with the base branch. */
  readonly baseUpToDate: boolean;
  /** Whether the head is a descendant of the base (no drift since binding). */
  readonly ancestryOk: boolean;
}

export type MergeDecision =
  | { readonly state: "eligible"; readonly notes: string[] }
  | { readonly state: "pending"; readonly reasons: string[] }
  | { readonly state: "refused"; readonly reasons: string[] };

function refused(reasons: string[]): MergeDecision {
  return { state: "refused", reasons };
}

/**
 * The single pure evaluator both merge paths share. The operations
 * module calls it immediately before mutating and verifies the outcome
 * afterwards; a grant never carries eligibility with it.
 *
 * Hardcoded rules (configuration cannot weaken them):
 * - squash is the only merge method;
 * - every configured mandatory gate must report success (a failed gate
 *   refuses; one that has not reported yet stays pending);
 * - an empty mandatory-gate list refuses rather than allowing an
 *   unverified merge;
 * - the head SHA must still match the bound one, the branch must be up
 *   to date with its base, and ancestry must hold;
 * - the grant must be unexpired and bound to the current repo and mode.
 */
export function evaluateMerge(
  config: LabConfig,
  binding: GrantBinding,
  intent: GrantIntent,
  evidence: MergeEvidence,
  now: number,
): MergeDecision {
  const bindingReasons = validateBinding(intent, binding, config, now);
  if (bindingReasons.length > 0) return refused(bindingReasons);

  if (config.ci.required.length === 0) {
    return refused([
      "config defines no mandatory CI gates (ci.required); refusing an unverified merge",
    ]);
  }

  const pending: string[] = [];
  const failures: string[] = [];
  for (const gate of config.ci.required) {
    const check = evidence.checks.find((entry) => entry.name === gate);
    if (check === undefined || check.status === "missing") {
      pending.push(`gate "${gate}" has not reported yet`);
    } else if (check.status === "pending") {
      pending.push(`gate "${gate}" is still running`);
    } else if (check.status === "failure") {
      failures.push(`gate "${gate}" failed`);
    }
  }
  if (failures.length > 0) {
    return refused([...failures, ...pending]);
  }
  if (pending.length > 0) {
    return { state: "pending", reasons: pending };
  }

  if (binding.headSha !== null && evidence.headSha.toLowerCase() !== binding.headSha.toLowerCase()) {
    return refused([
      `head SHA moved since the grant was bound (${binding.headSha} -> ${evidence.headSha}); stale evidence`,
    ]);
  }
  if (!evidence.baseUpToDate) {
    return refused(["branch is not up to date with the base branch"]);
  }
  if (!evidence.ancestryOk) {
    return refused(["head is not a descendant of base; ancestry verification failed"]);
  }

  const notes = ["merge method: squash (hardcoded)"];
  for (const gate of config.ci.skippable) {
    const check = evidence.checks.find((entry) => entry.name === gate);
    if (check !== undefined && check.status === "failure") {
      notes.push(`skippable gate "${gate}" failed; proceeding by configuration`);
    }
  }
  return { state: "eligible", notes };
}

/* ------------------------------------------------------------------ */
/* Auto-merge arming guard                                             */
/* ------------------------------------------------------------------ */

/** Freshly acquired facts about the base branch and repository settings. */
export interface ArmEvidence {
  /** Status-check contexts the base branch actually enforces. */
  readonly protectionRequiredChecks: readonly string[];
  /** Whether the repository setting allow_auto_merge is on. */
  readonly allowAutoMerge: boolean;
}

/**
 * Decide whether a merge grant may be translated into an armed GitHub
 * auto-merge (squash-only). Hardcoded guardrails, per project decision:
 * - the config must select merge mode "auto";
 * - the repository must allow auto-merge;
 * - the base branch's enforced checks must cover EVERY configured
 *   mandatory gate. "Some required checks exist" is not equivalence: an
 *   armed merge must never be able to land with a mandatory gate
 *   unenforced.
 *
 * Persistence note (documented behavior, not enforceable from here):
 * once armed, GitHub completes the merge when checks pass; the grant TTL
 * does not disarm it and the plugin cannot monitor after its session
 * ends. The operations module must therefore print the disarming command
 * at arm time and re-offer disarm on later grants.
 */
export function evaluateArmGuard(
  config: LabConfig,
  binding: GrantBinding,
  intent: GrantIntent,
  evidence: ArmEvidence,
  now: number,
): MergeDecision {
  const bindingReasons = validateBinding(intent, binding, config, now);
  if (bindingReasons.length > 0) return refused(bindingReasons);

  if (config.merge.mode !== "auto") {
    return refused([
      `auto-merge arming was requested but config merge mode is "${config.merge.mode}"`,
    ]);
  }
  if (config.ci.required.length === 0) {
    return refused([
      "config defines no mandatory CI gates (ci.required); refusing to arm an unverified merge",
    ]);
  }
  if (!evidence.allowAutoMerge) {
    return refused([
      "repository does not allow auto-merge (repo setting allow_auto_merge is off)",
    ]);
  }
  const uncovered = config.ci.required.filter(
    (gate) => !evidence.protectionRequiredChecks.includes(gate),
  );
  if (uncovered.length > 0) {
    return refused([`base-branch protection does not cover mandatory gate(s): ${uncovered.join(", ")}`]);
  }
  return {
    state: "eligible",
    notes: [
      "merge method: squash (hardcoded)",
      "armed auto-merge persists until merged or disarmed: gh pr merge --disable-auto",
    ],
  };
}

/* ------------------------------------------------------------------ */
/* Policy state machine                                                */
/* ------------------------------------------------------------------ */

/**
 * Lifecycle of one granted merge, as tracked by the operations module.
 * Terminal states: merged, expired, revoked, refused.
 */
export type PolicyState =
  | "ungranted"
  | "pending"
  | "eligible"
  | "armed"
  | "executing"
  | "merged"
  | "expired"
  | "revoked"
  | "refused"
  | "indeterminate";

const TRANSITIONS: Readonly<Record<PolicyState, readonly PolicyState[]>> = {
  ungranted: ["pending", "refused"],
  // Re-evaluation loops on pending; expiry is reachable from pending.
  pending: ["pending", "eligible", "refused", "expired"],
  eligible: ["executing", "armed", "refused", "expired", "revoked"],
  // Note: deliberately no armed -> expired edge. GitHub auto-merge does
  // not expire with the grant TTL; an armed grant can only be merged,
  // invalidated (refused), disarmed (revoked), or become indeterminate.
  armed: ["merged", "refused", "revoked", "indeterminate"],
  // No self-edge: duplicate execution is impossible by construction.
  executing: ["merged", "refused", "indeterminate"],
  // Reachable when a mutation's outcome is unknown; the orchestrator must
  // reconcile against the remote before leaving this state.
  indeterminate: ["merged", "refused"],
  merged: [],
  expired: [],
  revoked: [],
  refused: [],
};

/** Whether a state transition is legal under the policy. */
export function canTransition(from: PolicyState, to: PolicyState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Whether a state is terminal (no further transitions). */
export function isTerminal(state: PolicyState): boolean {
  return TRANSITIONS[state].length === 0;
}
