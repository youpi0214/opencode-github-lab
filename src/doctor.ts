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
 * - Checks are registry entries (see {@link doctorChecks}); each area
 *   of the setup contributes its own check group.
 */

import type { LabConfig } from "./config.ts";
import { PLANNING_STATUSES } from "./planning.ts";
import { readBoardDiagnostics } from "./board.ts";
import type { ArmEvidence } from "./policy.ts";
import {
  completed,
  errorMessage,
  failed,
  type OperationResult,
} from "./operations.ts";
import type { CommandExecutor, Reader } from "./reader.ts";

/* ------------------------------------------------------------------ */
/* Framework                                                           */
/* ------------------------------------------------------------------ */

export type DoctorStatus = "pass" | "warn" | "fail" | "skip";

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

/**
 * Best-effort listing of the repository's remotes, shown to help the user
 * recover from a missing-remote error. Returns "" when the listing itself
 * fails; its absence changes nothing.
 */
async function readRemoteListing(
  config: LabConfig,
  reader: Reader,
): Promise<string> {
  try {
    const list = await reader.run("git", ["-C", config.root, "remote"]);
    return list.stdout.trim();
  } catch {
    return "";
  }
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
        const available = await readRemoteListing(config, reader);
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
/* Board diagnostics checks                                            */
/* ------------------------------------------------------------------ */

/**
 * Board checks: skipped with a note when no board is configured (not a
 * failure - planning itself refuses without one), otherwise a read-only
 * probe of reachability, the Status field, and the planning statuses.
 */
export function boardChecks(config: LabConfig, exec: CommandExecutor): DoctorCheck[] {
  const projectId = config.board.projectId.trim();
  if (projectId === "") {
    return [
      {
        name: "board",
        async run() {
          return {
            name: "board",
            status: "skip",
            lines: [
              "no board.projectId configured; planning commands would refuse; board checks skipped",
            ],
          };
        },
      },
    ];
  }
  return [
    {
      name: "board",
      async run() {
        const diagnostics = await readBoardDiagnostics(projectId, exec);
        if (!diagnostics.reachable) {
          return {
            name: "board",
            status: "fail",
            lines: [
              `board ${projectId} is not reachable: ${diagnostics.error ?? "unknown error"}`,
              "check the board.projectId option and that gh is authenticated",
            ],
          };
        }

        const field = diagnostics.statusField;
        if (field === null) {
          return {
            name: "board",
            status: "fail",
            lines: [
              'the board has no single-select field named "Status"; planning needs one',
              "add one on github.com: open the project, then add a single-select field named Status",
            ],
          };
        }

        const missing = PLANNING_STATUSES.filter(
          (wanted) =>
            !field.options.some(
              (name) => name.trim().toLowerCase() === wanted.toLowerCase(),
            ),
        );
        if (missing.length > 0) {
          return {
            name: "board",
            status: "fail",
            lines: [
              `board Status field "${field.name}" is missing option(s): ${missing.join(", ")}`,
              `available options: ${field.options.join(", ") === "" ? "(none)" : field.options.join(", ")}`,
              "add the missing options on github.com (project board -> Status field -> options)",
              "the plugin deliberately does not apply this via API: updating single-select options regenerates option ids and clears every item's stored status value",
            ],
          };
        }
        return {
          name: "board",
          status: "pass",
          lines: [
            `board reachable; Status field "${field.name}" carries ${PLANNING_STATUSES.join(", ")} (${field.options.length} option(s) total)`,
          ],
        };
      },
    },
  ];
}

/* ------------------------------------------------------------------ */
/* CI gate discovery + typo guard                                      */
/* ------------------------------------------------------------------ */

const RECENT_PR_LIMIT = 5;

interface RawPrListEntry {
  number?: number;
  head?: { sha?: string };
}

type DefaultBranchResolution =
  | { readonly ok: true; readonly branch: string }
  | { readonly ok: false; readonly lines: readonly string[] };

/**
 * The repository's default branch, or the fail lines explaining why it
 * could not be read. The CI and merge-mode checks both start here.
 */
async function resolveDefaultBranch(
  reader: Reader,
  repo: string,
): Promise<DefaultBranchResolution> {
  let raw: { default_branch?: string };
  try {
    raw = await reader.ghJson<{ default_branch?: string }>([
      "api",
      `repos/${repo}`,
    ]);
  } catch (error) {
    return {
      ok: false,
      lines: [
        `cannot read repository settings: ${errorMessage(error)}`,
        "check 'gh auth status' and the 'repo' option",
      ],
    };
  }

  const branch = raw.default_branch ?? "";
  if (branch === "") {
    return {
      ok: false,
      lines: ["the repository response did not report a default branch"],
    };
  }
  return { ok: true, branch };
}

interface CheckDiscovery {
  readonly observed: Set<string>;
  readonly sampled: number;
  readonly listingUnreadable: boolean;
}

/**
 * Check names observed on the default branch plus recent PR heads.
 * Reading the default branch's checks is required - its failure
 * propagates; the recent-PR sampling is best effort.
 */
async function discoverCheckNames(
  reader: Reader,
  repo: string,
  defaultBranch: string,
): Promise<CheckDiscovery> {
  const observed = new Set<string>();
  for (const check of await reader.readChecks(defaultBranch)) {
    observed.add(check.name);
  }

  let sampled = 0;
  let listingUnreadable = false;
  try {
    const pulls = await reader.ghJson<RawPrListEntry[]>([
      "api",
      `repos/${repo}/pulls?state=all&per_page=${RECENT_PR_LIMIT}&sort=updated&direction=desc`,
    ]);
    for (const pull of pulls) {
      const sha = pull.head?.sha;
      if (sha === undefined || sha === "") continue;
      try {
        for (const check of await reader.readChecks(sha)) observed.add(check.name);
        sampled += 1;
      } catch {
        // A PR whose checks are unreadable is skipped, not fatal.
      }
    }
  } catch {
    listingUnreadable = true;
  }
  return { observed, sampled, listingUnreadable };
}

/** Warnings about the configured mandatory gates vs. observed check names. */
function ciGateWarnings(config: LabConfig, observed: ReadonlySet<string>): string[] {
  if (config.ci.required.length === 0) {
    return [
      "ci.required is empty; merges are refused without mandatory gates (hardcoded policy)",
    ];
  }

  const unobserved = config.ci.required.filter((gate) => !observed.has(gate));
  if (unobserved.length > 0) {
    return [
      `ci.required gate(s) not observed recently: ${unobserved.join(", ")} - gates match by exact name; a typo'd gate never reports and merges would wait on it forever`,
    ];
  }
  return [];
}

/**
 * The CI-gates check: discovers the check names the repository actually
 * produces (default branch plus recent PR heads) and guards the
 * configured gate lists against them. Gates match by exact name, so a
 * typo'd required gate never reports and merges would wait on it
 * forever - the warning surfaces that before the first merge does.
 */
export function ciChecks(config: LabConfig, reader: Reader): DoctorCheck[] {
  return [
    {
      name: "ci",
      async run() {
        const resolution = await resolveDefaultBranch(reader, config.repo);
        if (!resolution.ok) {
          return { name: "ci", status: "fail", lines: [...resolution.lines] };
        }
        const defaultBranch = resolution.branch;

        let discovery: CheckDiscovery;
        try {
          discovery = await discoverCheckNames(reader, config.repo, defaultBranch);
        } catch (error) {
          return {
            name: "ci",
            status: "fail",
            lines: [`cannot read checks on ${defaultBranch}: ${errorMessage(error)}`],
          };
        }

        const lines: string[] = [`default branch: ${defaultBranch}`];
        if (discovery.listingUnreadable) {
          lines.push("recent-PR listing unreadable; discovery used the default branch only");
        }
        if (discovery.sampled > 0) {
          lines.push(`recent PR heads sampled: ${discovery.sampled}`);
        }

        const names = [...discovery.observed].sort();
        lines.push(
          names.length === 0
            ? "no checks observed recently"
            : `observed check names: ${names.join(", ")}`,
        );

        const warns = ciGateWarnings(config, discovery.observed);
        if (warns.length > 0) {
          return { name: "ci", status: "warn", lines: [...lines, ...warns] };
        }
        return { name: "ci", status: "pass", lines };
      },
    },
  ];
}

/* ------------------------------------------------------------------ */
/* Merge-mode reality check                                            */
/* ------------------------------------------------------------------ */

/** Reasons the repository would refuse arming, given its protection evidence. */
function armingProblems(
  evidence: ArmEvidence,
  requiredGates: readonly string[],
): string[] {
  const problems: string[] = [];
  if (!evidence.allowAutoMerge) {
    problems.push(
      "the repository does not allow auto-merge (repo setting allow_auto_merge is off)",
    );
  }

  const uncovered = requiredGates.filter(
    (gate) => !evidence.protectionRequiredChecks.includes(gate),
  );
  if (uncovered.length > 0) {
    problems.push(
      `base-branch protection does not cover mandatory gate(s): ${uncovered.join(", ")}`,
    );
  }
  return problems;
}

/**
 * Merge-mode check: predicts the arm guard's verdicts before a grant
 * depends on them. Manual mode always works (merges execute on the
 * explicit grant); auto mode mirrors evaluateArmGuard's preconditions -
 * mandatory gates configured, the repository allowing auto-merge, and
 * base-branch protection covering every mandatory gate.
 */
export function mergeChecks(config: LabConfig, reader: Reader): DoctorCheck[] {
  return [
    {
      name: "merge-mode",
      async run() {
        if (config.merge.mode !== "auto") {
          return {
            name: "merge-mode",
            status: "pass",
            lines: [
              `merge.mode is "${config.merge.mode}": merges execute on an explicit grant only; nothing is armed`,
            ],
          };
        }

        const resolution = await resolveDefaultBranch(reader, config.repo);
        if (!resolution.ok) {
          return { name: "merge-mode", status: "fail", lines: [...resolution.lines] };
        }
        const defaultBranch = resolution.branch;

        const lines = [`merge.mode is "auto"; base branch: ${defaultBranch}`];
        if (config.ci.required.length === 0) {
          return {
            name: "merge-mode",
            status: "fail",
            lines: [
              ...lines,
              'merge.mode is "auto" but ci.required is empty; arming is refused without mandatory gates (hardcoded policy)',
            ],
          };
        }

        let evidence: ArmEvidence;
        try {
          evidence = await reader.readArmEvidence(defaultBranch);
        } catch (error) {
          return {
            name: "merge-mode",
            status: "fail",
            lines: [
              ...lines,
              `cannot read branch-protection evidence: ${errorMessage(error)}`,
              "check 'gh auth status' and ruleset/protection access",
            ],
          };
        }

        const problems = armingProblems(evidence, config.ci.required);
        if (problems.length > 0) {
          const failLines = [
            ...lines,
            ...problems,
            "arming would be refused; fix the repository settings or protection, or switch merge.mode to manual",
          ];
          if (evidence.protectionRequiredChecks.length === 0) {
            failLines.push(
              "no protection contexts were readable; if protection exists, check 'gh auth status' and ruleset access",
            );
          }
          return { name: "merge-mode", status: "fail", lines: failLines };
        }

        lines.push(
          `protection covers all ${config.ci.required.length} mandatory gate(s); the repository allows auto-merge`,
        );
        lines.push("armed auto-merge persists until merged or disarmed: gh pr merge --disable-auto <pr>");
        return { name: "merge-mode", status: "pass", lines };
      },
    },
  ];
}

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

/** Every check the doctor runs, in reporting order. */
export function doctorChecks(
  config: LabConfig,
  reader: Reader,
  exec: CommandExecutor,
): DoctorCheck[] {
  return [
    ...repositoryChecks(config, reader),
    ...boardChecks(config, exec),
    ...ciChecks(config, reader),
    ...mergeChecks(config, reader),
  ];
}

/* ------------------------------------------------------------------ */
/* Aggregation                                                         */
/* ------------------------------------------------------------------ */

/** Render check results as one operation result: any failure fails the report. */
export function doctorReport(results: readonly DoctorCheckResult[]): OperationResult {
  const fails = results.filter((result) => result.status === "fail");
  const warns = results.filter((result) => result.status === "warn");
  const skips = results.filter((result) => result.status === "skip");
  const passes = results.filter((result) => result.status === "pass");
  const lines = results.map((result) =>
    `[${result.status}] ${result.name}: ${result.lines.join(" | ")}`,
  );
  const parts: string[] = [];
  if (passes.length > 0) parts.push(`${passes.length} passed`);
  if (warns.length > 0) parts.push(`${warns.length} warning(s)`);
  if (skips.length > 0) parts.push(`${skips.length} skipped`);
  if (fails.length > 0) parts.push(`${fails.length} failed`);
  const message = `doctor: ${parts.join(", ")}`;
  return fails.length > 0 ? failed(message, lines) : completed(message, { reasons: lines });
}
