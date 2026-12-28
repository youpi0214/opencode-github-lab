/**
 * Doctor module: read-only health checks for the configured setup.
 *
 * A doctor grant (`[github doctor]`) never mutates anything. It runs every
 * registered check sequentially (gh rate limits, stable output order),
 * collects pass/warn/fail verdicts, and renders them as one operation
 * result. A check that throws becomes a fail verdict with the error
 * message - the doctor itself never fails the session.
 *
 * Design rules (same posture as the rest of the plugin):
 * - Read-only. No check may write, mutate, or "self-heal" anything;
 *   fixes are reported as instructions for the user instead.
 * - Fail closed on ambiguity. A remote that cannot be verified against
 *   the configured repo is a warning, never a silent pass.
 * - Checks are registry entries. Later PRs add board, CI-gate and
 *   merge-mode checks without touching this framework.
 */

import type { LabConfig } from "./config.ts";
import {
  completed,
  errorMessage,
  failed,
  type OperationResult,
} from "./operations.ts";
import type { Reader } from "./reader.ts";

/* ------------------------------------------------------------------ */
/* Framework                                                           */
/* ------------------------------------------------------------------ */

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheckResult {
  readonly name: string;
  readonly status: DoctorStatus;
  /** Human-readable detail lines; the first line is the verdict summary. */
  readonly lines: readonly string[];
}

export interface DoctorCheck {
  readonly name: string;
  run(): Promise<DoctorCheckResult>;
}

/**
 * Run every check in order. A throwing check is reported as a fail with
 * its error message; one bad check never aborts the rest.
 */
export async function runDoctor(
  checks: readonly DoctorCheck[],
): Promise<DoctorCheckResult[]> {
  const results: DoctorCheckResult[] = [];
  for (const check of checks) {
    try {
      results.push(await check.run());
    } catch (error) {
      results.push({ name: check.name, status: "fail", lines: [errorMessage(error)] });
    }
  }
  return results;
}

/* ------------------------------------------------------------------ */
/* Repository-basics checks                                            */
/* ------------------------------------------------------------------ */

/** https://github.com/owner/repo(.git)? - with optional trailing slash. */
const GITHUB_HTTPS_URL =
  /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i;
/** git@github.com:owner/repo(.git)? and ssh://git@github.com/owner/repo(.git)? */
const GITHUB_SSH_URL =
  /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i;

/**
 * Extract `owner/repo` from a GitHub remote URL (HTTPS or SSH forms).
 *
 * @returns the canonical `owner/repo`, or `null` when the URL is not a
 *   recognizable github.com repository URL.
 */
export function parseGitHubRepoUrl(url: string): string | null {
  const trimmed = url.trim();
  const match = GITHUB_HTTPS_URL.exec(trimmed) ?? GITHUB_SSH_URL.exec(trimmed);
  return match?.[1] ?? null;
}

/**
 * The repository-basics checks: local root, configured remote, and
 * GitHub-side reachability. These cover the configuration mistakes that
 * otherwise surface mid-operation (stale remotes, wrong roots, missing
 * auth) - see docs/troubleshooting.md.
 */
export function repositoryChecks(config: LabConfig, reader: Reader): DoctorCheck[] {
  return [rootCheck(config, reader), remoteCheck(config, reader), repositoryCheck(config, reader)];
}

function rootCheck(config: LabConfig, reader: Reader): DoctorCheck {
  return {
    name: "root",
    async run() {
      try {
        const result = await reader.run("git", [
          "-C",
          config.root,
          "rev-parse",
          "--is-inside-work-tree",
        ]);
        const output = result.stdout.trim();
        if (output !== "true") {
          return {
            name: "root",
            status: "fail",
            lines: [
              `${config.root} is not a git work tree (rev-parse said: ${output === "" ? "nothing" : output})`,
              "point the 'root' option at a local clone of the repository",
            ],
          };
        }
        return {
          name: "root",
          status: "pass",
          lines: [`${config.root} is a git work tree`],
        };
      } catch (error) {
        return {
          name: "root",
          status: "fail",
          lines: [
            `cannot read ${config.root}: ${errorMessage(error)}`,
            "point the 'root' option at a local clone of the repository",
          ],
        };
      }
    },
  };
}

function remoteCheck(config: LabConfig, reader: Reader): DoctorCheck {
  return {
    name: "remote",
    async run() {
      let url: string;
      try {
        const result = await reader.run("git", [
          "-C",
          config.root,
          "remote",
          "get-url",
          config.remote,
        ]);
        url = result.stdout.trim();
      } catch (error) {
        // Help the user recover: list what remotes DO exist.
        let available = "";
        try {
          const list = await reader.run("git", ["-C", config.root, "remote"]);
          available = list.stdout.trim();
        } catch {
          /* the listing is a convenience; its absence changes nothing */
        }
        return {
          name: "remote",
          status: "fail",
          lines: [
            `remote '${config.remote}' is not configured`,
            available === ""
              ? `run 'git remote -v' in ${config.root} and fix the 'remote' option`
              : `configured remotes: ${available.split("\n").map((r) => r.trim()).filter((r) => r !== "").join(", ")}`,
            `(${errorMessage(error)})`,
          ],
        };
      }
      const parsed = parseGitHubRepoUrl(url);
      if (parsed === null) {
        return {
          name: "remote",
          status: "warn",
          lines: [
            `remote '${config.remote}' -> ${url} is not a recognizable github.com URL`,
            `cannot verify it matches the configured repo '${config.repo}'`,
          ],
        };
      }
      if (parsed.toLowerCase() !== config.repo.toLowerCase()) {
        return {
          name: "remote",
          status: "fail",
          lines: [
            `remote '${config.remote}' points at ${parsed} but the configured repo is '${config.repo}'`,
            "push and the evidence reader trust this remote/repo pair; fix the remote URL or the options",
          ],
        };
      }
      return {
        name: "remote",
        status: "pass",
        lines: [`remote '${config.remote}' -> ${url} (matches ${config.repo})`],
      };
    },
  };
}

function repositoryCheck(config: LabConfig, reader: Reader): DoctorCheck {
  return {
    name: "repository",
    async run() {
      try {
        const raw = await reader.ghJson<{ default_branch?: string }>([
          "api",
          `repos/${config.repo}`,
        ]);
        const lines = [`repository ${config.repo} is reachable`];
        lines.push(
          raw.default_branch === undefined || raw.default_branch === null
            ? "default branch: not reported by the API (empty repository?)"
            : `default branch: ${raw.default_branch}`,
        );
        return { name: "repository", status: "pass", lines };
      } catch (error) {
        return {
          name: "repository",
          status: "fail",
          lines: [
            `cannot reach repository ${config.repo}: ${errorMessage(error)}`,
            "check 'gh auth status' and that the 'repo' option matches the GitHub repository",
          ],
        };
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* Aggregation                                                         */
/* ------------------------------------------------------------------ */

/** Render check results as one operation result: fail wins, warnings note. */
export function doctorReport(results: readonly DoctorCheckResult[]): OperationResult {
  const fails = results.filter((result) => result.status === "fail");
  const warns = results.filter((result) => result.status === "warn");
  const passes = results.filter((result) => result.status === "pass");
  const lines = results.map((result) =>
    `[${result.status}] ${result.name}: ${result.lines.join(" | ")}`,
  );
  if (fails.length > 0) {
    return failed(
      `doctor: ${fails.length} of ${results.length} checks failed` +
        (warns.length > 0 ? `, ${warns.length} warning(s)` : ""),
      lines,
    );
  }
  const summary =
    warns.length > 0
      ? `doctor: all ${results.length} checks passed with ${warns.length} warning(s)`
      : `doctor: all ${results.length} checks passed`;
  return completed(summary, { reasons: lines });
}
