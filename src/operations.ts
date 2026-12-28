/**
 * Operations module for opencode-github-lab.
 *
 * The mutation layer: everything that changes state (git commits, pushes,
 * pull-request creation, merges) goes through here, always behind a fresh
 * policy decision. The reader module stays read-only; the policy module
 * stays pure. This module owns the order:
 * acquire fresh evidence -> evaluate -> mutate -> verify outcome.
 *
 * Design rules:
 * - Never mutate without a fresh evaluation. A grant carries intent, not
 *   eligibility (see policy.ts).
 * - Verify outcomes. After a merge mutation the PR state is re-read; an
 *   uncertain outcome is reported as "indeterminate" and never silently
 *   retried.
 * - Fail closed. Non-zero external commands become "failed" results;
 *   refusals carry the policy reasons verbatim.
 */

import type { LabConfig } from "./config.ts";
import {
  BRANCH_PATTERN,
  evaluateArmGuard,
  evaluateMerge,
  safeFile,
  titleOK,
  validateBinding,
  type ArmEvidence,
  type CheckEvidence,
  type GrantBinding,
  type GrantIntent,
  type MergeDecision,
} from "./policy.ts";
import {
  type AncestryEvidence,
  type CommandExecutor,
  type ExecResult,
  type PullRequestEvidence,
  type Reader,
} from "./reader.ts";

/* ------------------------------------------------------------------ */
/* Results                                                             */
/* ------------------------------------------------------------------ */

export type OperationState =
  | "completed"
  | "refused"
  | "pending"
  | "indeterminate"
  | "failed";

export interface OperationResult {
  readonly state: OperationState;
  readonly message: string;
  readonly reasons: string[];
  /** Commit operations: the new commit SHA, when resolvable. */
  readonly sha?: string;
  /** Pull-request creation: number and URL. */
  readonly pr?: { readonly number: number; readonly url: string };
  /** Merge operations: the fresh-evidence decision, for the caller's report. */
  readonly decision?: MergeDecision;
}

export function completed(message: string, extra: Partial<OperationResult> = {}): OperationResult {
  return { state: "completed", message, reasons: [], ...extra };
}

export function refused(reasons: string[], message?: string): OperationResult {
  return { state: "refused", message: message ?? reasons.join("; "), reasons };
}

export function pending(reasons: string[]): OperationResult {
  return { state: "pending", message: `waiting: ${reasons.join("; ")}`, reasons };
}

export function failed(message: string, reasons: string[] = []): OperationResult {
  return { state: "failed", message, reasons };
}

export function indeterminate(message: string, reasons: string[] = []): OperationResult {
  return { state: "indeterminate", message, reasons };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function commandFailure(result: ExecResult, command: string): OperationResult {
  const detail = (result.stderr.trim() === "" ? result.stdout : result.stderr).trim();
  return failed(`\`${command}\` exited with ${result.code}`, [detail]);
}

/* ------------------------------------------------------------------ */
/* Operations                                                          */
/* ------------------------------------------------------------------ */

const PR_URL_PATTERN = /https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/;

export interface OperationsDeps {
  readonly config: LabConfig;
  readonly reader: Reader;
  readonly exec: CommandExecutor;
  /** Injectable clock (epoch ms); defaults to Date.now. */
  readonly now?: () => number;
}

export class Operations {
  readonly #config: LabConfig;
  readonly #reader: Reader;
  readonly #exec: CommandExecutor;
  readonly #now: () => number;

  constructor(deps: OperationsDeps) {
    this.#config = deps.config;
    this.#reader = deps.reader;
    this.#exec = deps.exec;
    this.#now = deps.now ?? (() => Date.now());
  }

  /* ---------------- commit ---------------- */

  /**
   * Commit on a granted branch. Staging is always explicit: either a list
   * of repository-relative paths (each guarded by the policy denylist) or
   * an opt-in `stageAll`. Silent staging of unknown changes is not
   * offered. The clone must actually be on the granted branch. With
   * `dryRun: true`, every validation runs but nothing is staged or
   * committed; the result previews the commit that would have happened.
   */
  async commit(input: {
    branch: string;
    title: string;
    body?: string;
    paths?: readonly string[];
    stageAll?: boolean;
    dryRun?: boolean;
  }): Promise<OperationResult> {
    if (!BRANCH_PATTERN.test(input.branch)) {
      return refused([`branch "${input.branch}" does not match the required pattern`]);
    }
    const title = titleOK(input.title);
    if (!title.ok) {
      return refused([title.reason ?? "invalid commit title"]);
    }
    if (input.paths !== undefined && input.stageAll === true) {
      return refused(["commit accepts either explicit paths or stageAll, not both"]);
    }
    if (input.paths === undefined && input.stageAll !== true) {
      return refused([
        "commit needs explicit paths or stageAll: true; silent staging of unknown changes is not offered",
      ]);
    }
    const paths = input.paths ?? [];
    for (const path of paths) {
      const check = safeFile(this.#config.root, path);
      if (!check.ok) {
        return refused([`path "${path}": ${check.reasons.join("; ")}`]);
      }
    }
    let current: string;
    try {
      current = await this.#reader.currentBranch();
    } catch (error) {
      return failed(`cannot determine the current branch: ${errorMessage(error)}`);
    }
    if (current !== input.branch) {
      return refused([`local clone is on "${current}", not the granted branch "${input.branch}"`]);
    }
    if (input.dryRun === true) {
      return completed(
        `dry run: would commit on ${input.branch} with title "${input.title}"; nothing was executed`,
      );
    }
    const addArgs =
      input.stageAll === true ? ["add", "-A"] : ["add", "--", ...paths];
    const add = await this.#exec("git", ["-C", this.#config.root, ...addArgs]);
    if (add.code !== 0) return commandFailure(add, "git add");
    const commitArgs = ["-C", this.#config.root, "commit", "-m", input.title];
    if (input.body !== undefined && input.body.trim() !== "") {
      commitArgs.push("-m", input.body);
    }
    const commit = await this.#exec("git", commitArgs);
    if (commit.code !== 0) return commandFailure(commit, "git commit");
    let sha: string | undefined;
    try {
      sha = await this.#reader.revParse("HEAD");
    } catch {
      // The commit succeeded; an unavailable SHA is reported, not fatal.
    }
    return completed(`committed on ${input.branch}${sha === undefined ? "" : ` as ${sha}`}`, { sha });
  }

  /* ---------------- push ---------------- */

  async push(input: { branch: string; dryRun?: boolean }): Promise<OperationResult> {
    if (!BRANCH_PATTERN.test(input.branch)) {
      return refused([`branch "${input.branch}" does not match the required pattern`]);
    }
    if (input.dryRun === true) {
      return completed(
        `dry run: would push ${input.branch} to ${this.#config.remote}; nothing was executed`,
      );
    }
    const result = await this.#exec("git", [
      "-C",
      this.#config.root,
      "push",
      "-u",
      this.#config.remote,
      input.branch,
    ]);
    if (result.code !== 0) return commandFailure(result, "git push");
    return completed(`pushed ${input.branch} to ${this.#config.remote}`);
  }

  /* ---------------- pull request ---------------- */

  async createPullRequest(input: {
    branch: string;
    title: string;
    body: string;
    base?: string;
    dryRun?: boolean;
  }): Promise<OperationResult> {
    if (!BRANCH_PATTERN.test(input.branch)) {
      return refused([`branch "${input.branch}" does not match the required pattern`]);
    }
    const title = titleOK(input.title);
    if (!title.ok) {
      return refused([title.reason ?? "invalid pull-request title"]);
    }
    let base = input.base;
    if (base === undefined || base.trim() === "") {
      try {
        const repo = await this.#reader.ghJson<{ default_branch?: string }>([
          "api",
          `repos/${this.#config.repo}`,
        ]);
        base = repo.default_branch ?? "main";
      } catch (error) {
        return failed(`cannot resolve the default branch: ${errorMessage(error)}`);
      }
    }
    if (input.dryRun === true) {
      return completed(
        `dry run: would create a pull request from ${input.branch} into ${base}; nothing was executed`,
      );
    }
    const result = await this.#exec("gh", [
      "pr",
      "create",
      "--head",
      input.branch,
      "--base",
      base,
      "--title",
      input.title,
      "--body",
      input.body,
    ]);
    if (result.code !== 0) return commandFailure(result, "gh pr create");
    const match = PR_URL_PATTERN.exec(result.stdout);
    if (match === null || match[1] === undefined) {
      return failed("gh pr create succeeded but no PR URL was found in its output", [
        result.stdout.trim(),
      ]);
    }
    const number = Number.parseInt(match[1], 10);
    return completed(`created pull request #${number}`, {
      pr: { number, url: match[0] },
    });
  }

  /* ---------------- merge ---------------- */

  /**
   * Execute a granted merge. The configured mode decides how:
   *
   * - `"manual"`: acquire fresh evidence now, evaluate it with the pure
   *   policy evaluator, and only then mutate with `gh pr merge --squash`;
   *   the outcome is verified by re-reading the pull request.
   * - `"auto"`: require the arm guard (repository allows auto-merge and
   *   base-branch protection covers every configured mandatory gate)
   *   before arming with `gh pr merge --auto --squash`, then verify the
   *   arming. An armed auto-merge persists until merged or disarmed; the
   *   grant TTL does not expire it on GitHub's side.
   *
   * A refused or pending decision never mutates anything. With
   * `dryRun: true`, an eligible decision is reported as what WOULD
   * happen; no mutating command is executed.
   */
  async merge(input: {
    intent: GrantIntent;
    binding: GrantBinding;
    dryRun?: boolean;
  }): Promise<OperationResult> {
    if (input.intent.kind !== "action" || input.intent.action !== "merge") {
      return refused(["the merge operation requires a merge grant"]);
    }
    const now = this.#now();
    const bindingReasons = validateBinding(input.intent, input.binding, this.#config, now);
    if (bindingReasons.length > 0) return refused(bindingReasons);

    const prNumber = input.binding.pr;
    if (prNumber === null) {
      return refused(["a merge grant requires a pull-request number"]);
    }

    let pr: PullRequestEvidence;
    try {
      pr = await this.#reader.readPullRequest(prNumber);
    } catch (error) {
      return failed(`cannot read pull request #${prNumber}: ${errorMessage(error)}`);
    }
    if (pr.state !== "open") {
      return refused([`pull request #${prNumber} is "${pr.state}", not open`]);
    }

    if (this.#config.merge.mode === "auto") {
      return this.#armAutoMerge(input.intent, input.binding, prNumber, pr, input.dryRun);
    }
    return this.#executeManualMerge(input.intent, input.binding, prNumber, pr, input.dryRun);
  }

  async #executeManualMerge(
    intent: GrantIntent,
    binding: GrantBinding,
    prNumber: number,
    pr: PullRequestEvidence,
    dryRun?: boolean,
  ): Promise<OperationResult> {
    let checks: CheckEvidence[];
    let compare: AncestryEvidence;
    try {
      checks = await this.#reader.readChecks(pr.headSha);
      compare = await this.#reader.readCompare(pr.baseRef, pr.headSha);
    } catch (error) {
      return failed(`cannot acquire merge evidence: ${errorMessage(error)}`);
    }

    const decision = evaluateMerge(
      this.#config,
      binding,
      intent,
      {
        checks,
        headSha: pr.headSha,
        baseUpToDate: compare.baseUpToDate,
        ancestryOk: compare.ancestryOk,
      },
      this.#now(),
    );
    if (decision.state === "refused") {
      return refused(decision.reasons, "merge refused; nothing was mutated");
    }
    if (decision.state === "pending") {
      return pending(decision.reasons);
    }
    if (dryRun === true) {
      return completed(
        `dry run: pull request #${prNumber} would be merged (squash); nothing was executed`,
        { decision },
      );
    }

    const result = await this.#exec("gh", ["pr", "merge", String(prNumber), "--squash"]);
    if (result.code !== 0) return commandFailure(result, "gh pr merge");
    return this.#verifyMergeOutcome(prNumber);
  }

  async #armAutoMerge(
    intent: GrantIntent,
    binding: GrantBinding,
    prNumber: number,
    pr: PullRequestEvidence,
    dryRun?: boolean,
  ): Promise<OperationResult> {
    let armEvidence: ArmEvidence;
    try {
      armEvidence = await this.#reader.readArmEvidence(pr.baseRef);
    } catch (error) {
      return failed(`cannot read branch-protection evidence: ${errorMessage(error)}`);
    }

    const decision = evaluateArmGuard(this.#config, binding, intent, armEvidence, this.#now());
    if (decision.state === "refused") {
      return refused(decision.reasons, "auto-merge arming refused; nothing was armed");
    }
    if (decision.state === "pending") {
      return pending(decision.reasons);
    }
    if (dryRun === true) {
      return completed(
        `dry run: pull request #${prNumber} would be armed for auto-merge (squash); nothing was executed`,
        { decision },
      );
    }

    const result = await this.#exec("gh", ["pr", "merge", String(prNumber), "--auto", "--squash"]);
    if (result.code !== 0) return commandFailure(result, "gh pr merge --auto");
    return this.#verifyArmOutcome(prNumber, decision);
  }

  async #verifyMergeOutcome(prNumber: number): Promise<OperationResult> {
    try {
      const fresh = await this.#reader.readPullRequest(prNumber);
      if (fresh.state === "merged") {
        return completed(`merged pull request #${prNumber} (squash)`);
      }
      return indeterminate(
        `the merge command succeeded but pull request #${prNumber} reports "${fresh.state}"; reconcile against the remote before retrying`,
        [`observed state: ${fresh.state}`],
      );
    } catch (error) {
      return indeterminate(
        `the merge command succeeded but the outcome could not be verified: ${errorMessage(error)}`,
      );
    }
  }

  async #verifyArmOutcome(prNumber: number, decision: MergeDecision): Promise<OperationResult> {
    const disarm = `gh pr merge --disable-auto ${prNumber}`;
    try {
      const view = await this.#exec("gh", [
        "pr",
        "view",
        String(prNumber),
        "--json",
        "state,autoMergeRequest",
      ]);
      if (view.code !== 0) return commandFailure(view, "gh pr view");
      const parsed = JSON.parse(view.stdout) as {
        state?: string;
        autoMergeRequest?: unknown;
      };
      if (parsed.state === "open" && parsed.autoMergeRequest != null) {
        return completed(
          `armed auto-merge (squash) for pull request #${prNumber}; it persists until merged or disarmed (${disarm})`,
          { decision },
        );
      }
      return indeterminate(
        `the auto-merge command succeeded but arming could not be confirmed for pull request #${prNumber}`,
        [`observed: ${view.stdout.trim()}`],
      );
    } catch (error) {
      return indeterminate(
        `the auto-merge command succeeded but arming could not be verified: ${errorMessage(error)}`,
      );
    }
  }
}
