/**
 * Reader module for opencode-github-lab.
 *
 * Evidence acquisition: every external observation the policy layer needs
 * (pull-request state, CI checks, ancestry, branch protection, repository
 * settings) plus every guarded local file access.
 *
 * Design rules:
 * - Read-only. The reader never mutates anything; that is the operations
 *   module's job, always behind a fresh policy decision.
 * - Injectable execution. Every git/gh invocation goes through a
 *   {@link CommandExecutor}: production uses {@link spawnExecutor}, tests
 *   run offline against a fake.
 * - Fail closed. Command failures raise {@link ReaderError}; unknown or
 *   ambiguous evidence is reported as "pending", never optimistically as
 *   "success". Local access is guarded by the policy module's
 *   {@link safeFile} and refuses symlinks (denylist evasion).
 */

import { spawn } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

import type { LabConfig } from "./config.ts";
import { safeFile, type ArmEvidence, type CheckEvidence } from "./policy.ts";

/* ------------------------------------------------------------------ */
/* Command execution                                                   */
/* ------------------------------------------------------------------ */

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

export type CommandExecutor = (
  command: string,
  args: readonly string[],
) => Promise<ExecResult>;

/** Raised when an external command fails or evidence cannot be parsed. */
export class ReaderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReaderError";
  }
}

/** Default executor: spawns git/gh as child processes. */
export function spawnExecutor(): CommandExecutor {
  return (command, args) =>
    new Promise<ExecResult>((resolve, reject) => {
      const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error: Error) => {
        reject(new ReaderError(`failed to spawn ${command}: ${error.message}`));
      });
      child.on("close", (code: number | null) => {
        resolve({ stdout, stderr, code: code ?? -1 });
      });
    });
}

/* ------------------------------------------------------------------ */
/* Evidence shapes                                                     */
/* ------------------------------------------------------------------ */

export interface PullRequestEvidence {
  readonly number: number;
  /** "open", "closed", or "merged" as reported by GitHub. */
  readonly state: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly mergeable: string | null;
  readonly mergeableState: string | null;
}

export interface AncestryEvidence {
  /** The head branch contains every base commit (nothing to pull in). */
  readonly baseUpToDate: boolean;
  /** The head is a descendant of the base (no drift, no divergence). */
  readonly ancestryOk: boolean;
  /** Raw GitHub compare status: ahead | behind | diverged | identical. */
  readonly status: string;
  readonly aheadBy: number;
  readonly behindBy: number;
}

/* ------------------------------------------------------------------ */
/* Raw API shapes (internal)                                           */
/* ------------------------------------------------------------------ */

interface RawPullRequest {
  state?: string;
  head?: { ref?: string; sha?: string };
  base?: { ref?: string };
  mergeable?: string | null;
  mergeable_state?: string | null;
}

interface RawCheckRun {
  name?: string;
  status?: string;
  conclusion?: string | null;
}

interface RawStatusContext {
  context?: string;
  state?: string;
}

interface RawCompare {
  status?: string;
  ahead_by?: number;
  behind_by?: number;
}

interface RawRepo {
  default_branch?: string;
  allow_auto_merge?: boolean;
}

interface RawRuleset {
  target?: string;
  enforcement?: string;
  conditions?: { ref_name?: { include?: string[]; exclude?: string[] } };
  rules?: {
    type?: string;
    parameters?: { required_status_checks?: { context?: string }[] };
  }[];
}

interface RawBranchProtection {
  required_status_checks?: { contexts?: string[] } | null;
}

/* ------------------------------------------------------------------ */
/* Status mapping (hardcoded: only success is success)                 */
/* ------------------------------------------------------------------ */

function checkRunStatus(run: RawCheckRun): CheckEvidence["status"] {
  if (run.status === "completed") {
    return run.conclusion === "success" ? "success" : "failure";
  }
  // queued / in_progress / waiting / unknown all stay pending: an
  // unrecognized state must never be read as permission to merge.
  return "pending";
}

function statusContextState(status: RawStatusContext): CheckEvidence["status"] {
  switch (status.state) {
    case "success":
      return "success";
    case "failure":
    case "error":
      return "failure";
    default:
      return "pending";
  }
}

/**
 * Minimal ruleset ref-pattern support: exact names, "~ALL", and
 * "~DEFAULT". Other GitHub wildcard forms are unsupported and match
 * nothing, which fails closed: uncovered protection makes the auto-merge
 * arm guard refuse.
 */
function rulesetAppliesTo(ruleset: RawRuleset, baseRef: string, defaultBranch: string): boolean {
  const include = ruleset.conditions?.ref_name?.include ?? [];
  const exclude = ruleset.conditions?.ref_name?.exclude ?? [];
  const matches = (pattern: string): boolean => {
    if (pattern === "~ALL") return true;
    if (pattern === "~DEFAULT") return baseRef === defaultBranch;
    if (pattern.startsWith("~")) return false;
    return pattern === baseRef;
  };
  if (!include.some(matches)) return false;
  return !exclude.some(matches);
}

/* ------------------------------------------------------------------ */
/* Reader                                                              */
/* ------------------------------------------------------------------ */

export class Reader {
  readonly #exec: CommandExecutor;
  readonly #root: string;
  readonly #repo: string;

  constructor(exec: CommandExecutor, root: string, repo: string) {
    this.#exec = exec;
    this.#root = root;
    this.#repo = repo;
  }

  get root(): string {
    return this.#root;
  }

  get repo(): string {
    return this.#repo;
  }

  /** Run an external command, failing closed on a non-zero exit. */
  async run(command: string, args: readonly string[]): Promise<ExecResult> {
    const result = await this.#exec(command, args);
    if (result.code !== 0) {
      const detail = (result.stderr.trim() === "" ? result.stdout : result.stderr).trim();
      throw new ReaderError(`\`${command} ${args.join(" ")}\` exited with ${result.code}: ${detail}`);
    }
    return result;
  }

  /** Run `gh` and parse its JSON output. */
  async ghJson<T>(args: readonly string[]): Promise<T> {
    const result = await this.run("gh", args);
    try {
      return JSON.parse(result.stdout) as T;
    } catch {
      throw new ReaderError(`gh ${args.join(" ")} did not return JSON`);
    }
  }

  /* ---------------- GitHub observations ---------------- */

  /** Current state of a pull request, including head SHA and base ref. */
  async readPullRequest(pr: number): Promise<PullRequestEvidence> {
    if (!Number.isInteger(pr) || pr < 1) {
      throw new ReaderError(`invalid pull-request number: ${pr}`);
    }
    const raw = await this.ghJson<RawPullRequest>(["api", `repos/${this.#repo}/pulls/${pr}`]);
    const headSha = raw.head?.sha;
    const headRef = raw.head?.ref;
    const baseRef = raw.base?.ref;
    if (headSha === undefined || headRef === undefined || baseRef === undefined) {
      throw new ReaderError(`pull request #${pr}: response is missing head or base information`);
    }
    return {
      number: pr,
      state: raw.state ?? "unknown",
      headRef,
      headSha,
      baseRef,
      mergeable: raw.mergeable ?? null,
      mergeableState: raw.mergeable_state ?? null,
    };
  }

  /**
   * Observed status of every CI check on a revision, from both the
   * check-runs API and commit statuses. Names are reported verbatim;
   * the policy layer matches them against configured gates.
   */
  async readChecks(ref: string): Promise<CheckEvidence[]> {
    if (ref.trim() === "") {
      throw new ReaderError("cannot read checks for an empty revision");
    }
    const encoded = encodeURIComponent(ref);
    const runs = await this.ghJson<{ check_runs?: RawCheckRun[] }>([
      "api",
      `repos/${this.#repo}/commits/${encoded}/check-runs`,
    ]);
    const statuses = await this.ghJson<{ statuses?: RawStatusContext[] }>([
      "api",
      `repos/${this.#repo}/commits/${encoded}/status`,
    ]);
    const evidence: CheckEvidence[] = [];
    for (const run of runs.check_runs ?? []) {
      const name = run.name;
      if (name === undefined || name.trim() === "") continue;
      evidence.push({ name, status: checkRunStatus(run) });
    }
    for (const status of statuses.statuses ?? []) {
      const name = status.context;
      if (name === undefined || name.trim() === "") continue;
      evidence.push({ name, status: statusContextState(status) });
    }
    return evidence;
  }

  /**
   * Ancestry and freshness of head relative to base. Prefer SHAs over
   * branch names for `baseRef`/`headRef` when the names contain slashes.
   */
  async readCompare(baseRef: string, headRef: string): Promise<AncestryEvidence> {
    if (baseRef.trim() === "" || headRef.trim() === "") {
      throw new ReaderError("compare requires non-empty base and head revisions");
    }
    const raw = await this.ghJson<RawCompare>([
      "api",
      `repos/${this.#repo}/compare/${encodeURIComponent(`${baseRef}...${headRef}`)}`,
    ]);
    const status = raw.status ?? "unknown";
    const aheadBy = typeof raw.ahead_by === "number" ? raw.ahead_by : 0;
    const behindBy = typeof raw.behind_by === "number" ? raw.behind_by : 0;
    return {
      baseUpToDate: behindBy === 0,
      ancestryOk: status !== "diverged",
      status,
      aheadBy,
      behindBy,
    };
  }

  /**
   * Facts the auto-merge arm guard needs: the status-check contexts the
   * base branch actually enforces (rulesets first, classic branch
   * protection as fallback) and the repository's allow_auto_merge
   * setting. Unreadable protection is reported as empty, which makes
   * the arm guard refuse.
   */
  async readArmEvidence(baseRef: string): Promise<ArmEvidence> {
    const repo = await this.ghJson<RawRepo>(["api", `repos/${this.#repo}`]);
    const allowAutoMerge = repo.allow_auto_merge === true;
    const defaultBranch = repo.default_branch ?? "main";

    let protectionRequiredChecks: string[] = [];
    try {
      const rulesets = await this.ghJson<RawRuleset[]>(["api", `repos/${this.#repo}/rulesets`]);
      const contexts = new Set<string>();
      for (const ruleset of rulesets) {
        if (ruleset.target !== "branch") continue;
        if (ruleset.enforcement !== "active") continue;
        if (!rulesetAppliesTo(ruleset, baseRef, defaultBranch)) continue;
        for (const rule of ruleset.rules ?? []) {
          if (rule.type !== "required_status_checks") continue;
          for (const check of rule.parameters?.required_status_checks ?? []) {
            if (typeof check.context === "string" && check.context.trim() !== "") {
              contexts.add(check.context);
            }
          }
        }
      }
      protectionRequiredChecks = [...contexts];
    } catch {
      // Rulesets unavailable or unreadable; fall back to classic protection.
    }

    if (protectionRequiredChecks.length === 0) {
      try {
        const protection = await this.ghJson<RawBranchProtection>([
          "api",
          `repos/${this.#repo}/branches/${encodeURIComponent(baseRef)}/protection`,
        ]);
        protectionRequiredChecks = (protection.required_status_checks?.contexts ?? []).filter(
          (context): context is string => typeof context === "string" && context.trim() !== "",
        );
      } catch {
        protectionRequiredChecks = [];
      }
    }

    return { protectionRequiredChecks, allowAutoMerge };
  }

  /* ---------------- Local clone observations ---------------- */

  /** Guarded local read: policy denylist first, then a symlink refusal. */
  async readFileText(relPath: string): Promise<string> {
    const check = safeFile(this.#root, relPath);
    if (!check.ok || check.normalized === null) {
      throw new ReaderError(`refusing to read "${relPath}": ${check.reasons.join("; ")}`);
    }
    const full = join(this.#root, check.normalized);
    try {
      const stats = await lstat(full);
      if (stats.isSymbolicLink()) {
        throw new ReaderError(`refusing to read "${relPath}": path resolves through a symlink`);
      }
      if (!stats.isFile()) {
        throw new ReaderError(`refusing to read "${relPath}": not a regular file`);
      }
      return await readFile(full, "utf8");
    } catch (error) {
      if (error instanceof ReaderError) throw error;
      throw new ReaderError(`cannot read "${relPath}": ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Guarded existence probe; a denied path simply does not exist. */
  async fileExists(relPath: string): Promise<boolean> {
    const check = safeFile(this.#root, relPath);
    if (!check.ok || check.normalized === null) return false;
    try {
      const stats = await lstat(join(this.#root, check.normalized));
      return stats.isFile();
    } catch {
      return false;
    }
  }

  /** The branch the local clone currently has checked out. */
  async currentBranch(): Promise<string> {
    const result = await this.run("git", ["-C", this.#root, "rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = result.stdout.trim();
    if (branch === "" || branch === "HEAD") {
      throw new ReaderError(`local clone at ${this.#root} is not on a branch (detached HEAD?)`);
    }
    return branch;
  }

  /** Resolve a revision to a full lowercase commit SHA. */
  async revParse(revision: string): Promise<string> {
    if (revision.trim() === "") {
      throw new ReaderError("cannot resolve an empty revision");
    }
    const result = await this.run("git", [
      "-C",
      this.#root,
      "rev-parse",
      "--verify",
      `${revision}^{commit}`,
    ]);
    const sha = result.stdout.trim();
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) {
      throw new ReaderError(`git rev-parse produced an unexpected value for "${revision}"`);
    }
    return sha.toLowerCase();
  }
}

/** Build a reader from validated configuration; exec is injectable for tests. */
export function createReader(config: LabConfig, exec: CommandExecutor = spawnExecutor()): Reader {
  return new Reader(exec, config.root, config.repo);
}
