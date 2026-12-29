/**
 * Plugin entry point for opencode-github-lab.
 *
 * Wires the modules together behind the OpenCode plugin API:
 *
 * - `ctx.options` is parsed through the fail-closed config validator;
 *   invalid options stop the plugin from loading, loudly.
 * - a single `github_lab` tool is registered through `ctx.tool.transform`.
 *   The user authorizes every operation with a grant line in the prompt
 *   (see the policy module's grammar); the agent passes the line verbatim
 *   to the tool, which parses, validates and dispatches it to the
 *   operations or planning layer. Nothing executes without a grant.
 * - merge bindings are built at call time from the trusted config and
 *   clock, never from caller-supplied values.
 * - when the opt-in `shellGuard` option is on, the bash tool is wrapped so
 *   mutating git/gh commands run directly through the shell are refused
 *   with a pointer to the grant syntax (src/shellguard.ts).
 *
 * The tool's input is validated by hand (the same fail-closed posture as
 * the config module) before any grant is parsed.
 */

import { createHash } from "node:crypto";

import { Plugin } from "@opencode/plugin";

import { createBoard } from "./board.ts";
import { ConfigError, parseConfig, type LabConfig } from "./config.ts";
import { doctorChecks, doctorReport, runDoctor } from "./doctor.ts";
import { parseGrantLine, validateIntent, type GrantBinding } from "./policy.ts";
import {
  Operations,
  refused,
  type OperationResult,
} from "./operations.ts";
import { Planning } from "./planning.ts";
import { createReader, spawnExecutor, type CommandExecutor } from "./reader.ts";
import { applyShellGuard } from "./shellguard.ts";

/* ------------------------------------------------------------------ */
/* Tool input                                                           */
/* ------------------------------------------------------------------ */

export interface LabToolInput {
  /** The user's grant line, verbatim (e.g. `[github feat/my-change merge]`). */
  readonly grant: string;
  /** Pull-request number for pr/merge grants. */
  readonly pr?: number;
  /** Head commit SHA at grant time (merge grants). */
  readonly headSha?: string;
  /** Base branch (pull-request and merge grants). */
  readonly base?: string;
  /** Commit or pull-request title. */
  readonly title?: string;
  /** Commit or pull-request body. */
  readonly body?: string;
  /** Repository-relative paths to stage for a commit. */
  readonly paths?: readonly string[];
  /** Opt-in: stage all changes for a commit. */
  readonly stageAll?: boolean;
  /** Opt-in: evaluate and report what would happen, executing no mutation. */
  readonly dryRun?: boolean;
}

const INPUT_FIELDS = new Set([
  "grant",
  "pr",
  "headSha",
  "base",
  "title",
  "body",
  "paths",
  "stageAll",
  "dryRun",
]);

/**
 * Hand-rolled validation of the tool input (fail-closed, like the config
 * module). @returns the parsed input, or the reasons it was rejected.
 */
export function validateToolInput(value: unknown): {
  input: LabToolInput;
} | { issues: string[] } {
  const issues: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { issues: ["tool input must be an object"] };
  }

  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!INPUT_FIELDS.has(key)) issues.push(`unexpected field "${key}"`);
  }

  if (typeof raw.grant !== "string" || raw.grant.trim() === "") {
    issues.push("grant: expected a non-empty string (the user's grant line, verbatim)");
  }

  if (
    raw.pr !== undefined &&
    (typeof raw.pr !== "number" || !Number.isInteger(raw.pr) || raw.pr < 1)
  ) {
    issues.push("pr: expected a positive integer");
  }

  for (const field of ["headSha", "base", "title", "body"] as const) {
    if (raw[field] !== undefined && typeof raw[field] !== "string") {
      issues.push(`${field}: expected a string`);
    }
  }

  if (raw.stageAll !== undefined && typeof raw.stageAll !== "boolean") {
    issues.push("stageAll: expected a boolean");
  }

  if (raw.dryRun !== undefined && typeof raw.dryRun !== "boolean") {
    issues.push("dryRun: expected a boolean");
  }

  if (raw.paths !== undefined) {
    if (!Array.isArray(raw.paths) || raw.paths.some((path) => typeof path !== "string")) {
      issues.push("paths: expected an array of strings");
    }
  }

  if (issues.length > 0) return { issues };
  return {
    input: {
      grant: raw.grant as string,
      pr: raw.pr as number | undefined,
      headSha: raw.headSha as string | undefined,
      base: raw.base as string | undefined,
      title: raw.title as string | undefined,
      body: raw.body as string | undefined,
      paths: raw.paths as readonly string[] | undefined,
      stageAll: raw.stageAll as boolean | undefined,
      dryRun: raw.dryRun as boolean | undefined,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Result formatting                                                    */
/* ------------------------------------------------------------------ */

/** Render an operation result as tool output lines. */
export function formatResult(result: OperationResult): string[] {
  const lines = [`[${result.state}] ${result.message}`];
  if (result.state !== "refused") {
    for (const reason of result.reasons) lines.push(`- ${reason}`);
  }
  if (result.sha !== undefined) lines.push(`commit: ${result.sha}`);
  if (result.pr !== undefined) lines.push(`pull request: ${result.pr.url}`);
  return lines;
}

/* ------------------------------------------------------------------ */
/* Lab (grant dispatcher)                                               */
/* ------------------------------------------------------------------ */

export interface Lab {
  readonly config: LabConfig;
  runGrant(input: LabToolInput): Promise<OperationResult>;
}

/** Stable fingerprint of the effective configuration, for grant bindings. */
function revisionOf(config: LabConfig): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 16);
}

export function createLab(
  config: LabConfig,
  exec: CommandExecutor = spawnExecutor(),
  now: () => number = () => Date.now(),
): Lab {
  const reader = createReader(config, exec);
  const operations = new Operations({ config, reader, exec, now });
  const planning = new Planning(createBoard(config, exec), config);
  const configRevision = revisionOf(config);

  async function runGrant(input: LabToolInput): Promise<OperationResult> {
    const intent = parseGrantLine(input.grant);
    if (intent === null) {
      return refused([
        `"${input.grant.trim()}" is not a github-lab grant line; expected ` +
          '"[github <branch> <action>]", "[github plan <command> ...]" or "[github doctor]"',
      ]);
    }

    const intentIssues = validateIntent(intent);
    if (intentIssues.length > 0) return refused(intentIssues);

    if (input.dryRun === true && intent.kind !== "action") {
      return refused([
        "dryRun is supported for action grants (commit, push, pr, merge) only",
      ]);
    }

    if (intent.kind === "doctor") {
      return doctorReport(await runDoctor(doctorChecks(config, reader, exec)));
    }

    if (intent.kind === "plan") {
      if (intent.planCommand === null) {
        return refused(["plan grant is missing a plan command"]);
      }
      return planning.dispatch(intent.planCommand, intent.rest);
    }

    if (intent.action === null || intent.branch === null) {
      return refused(["action grant is missing an action or a branch"]);
    }

    switch (intent.action) {
      case "commit": {
        if (input.title === undefined || input.title.trim() === "") {
          return refused([
            "a commit grant needs a title: pass title plus explicit paths or stageAll: true",
          ]);
        }
        return operations.commit({
          branch: intent.branch,
          title: input.title,
          body: input.body,
          paths: input.paths,
          stageAll: input.stageAll,
          dryRun: input.dryRun,
        });
      }
      case "push":
        return operations.push({ branch: intent.branch, dryRun: input.dryRun });
      case "pr": {
        if (input.title === undefined || input.body === undefined) {
          return refused(["a pull-request grant needs a title and a body: pass title and body"]);
        }
        return operations.createPullRequest({
          branch: intent.branch,
          title: input.title,
          body: input.body,
          base: input.base,
          dryRun: input.dryRun,
        });
      }
      case "merge": {
        const issuedAt = now();
        // The binding is built here, from trusted values only; the caller
        // may supply the PR number and evidence it observed, but repo,
        // mode, revision and timestamps always come from the plugin.
        const binding: GrantBinding = {
          repo: config.repo,
          pr: input.pr ?? null,
          headSha: input.headSha ?? null,
          base: input.base ?? null,
          mode: config.merge.mode,
          configRevision,
          issuedAt,
          expiresAt: issuedAt + config.grantTtlMs,
        };
        return operations.merge({ intent, binding, dryRun: input.dryRun });
      }
    }
  }

  return { config, runGrant };
}

/* ------------------------------------------------------------------ */
/* Plugin                                                               */
/* ------------------------------------------------------------------ */

const TOOL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    grant: {
      type: "string",
      description:
        'The user\'s grant line, verbatim, e.g. "[github feat/my-change merge]" or "[github plan draft my idea]".',
    },
    pr: { type: "number", description: "Pull-request number for pr/merge grants." },
    headSha: {
      type: "string",
      description: "Head commit SHA observed at grant time (merge grants).",
    },
    base: { type: "string", description: "Base branch (pull-request and merge grants)." },
    title: {
      type: "string",
      description: "Commit or pull-request title (conventional-commit style).",
    },
    body: { type: "string", description: "Commit or pull-request body." },
    paths: {
      type: "array",
      items: { type: "string" },
      description: "Repository-relative paths to stage for a commit.",
    },
    stageAll: {
      type: "boolean",
      description: "Opt-in: stage all changes for a commit.",
    },
    dryRun: {
      type: "boolean",
      description:
        "Opt-in: evaluate everything and report what would happen without executing any mutation (merge grants).",
    },
  },
  required: ["grant"],
  additionalProperties: false,
};

export default Plugin.define({
  id: "opencode-github-lab",
  async setup(ctx) {
    let config: LabConfig;
    try {
      config = parseConfig(ctx.options);
    } catch (error) {
      if (error instanceof ConfigError) {
        throw new Error(
          `opencode-github-lab cannot start: ${error.issues.join("; ")}`,
        );
      }
      throw error;
    }

    const lab = createLab(config);

    const registration = await ctx.tool.transform((editor) => {
      editor.add({
        name: "github_lab",
        description:
          "Execute an opencode-github-lab operation in the configured repository. " +
          "The user authorizes each operation with a grant line in the prompt; pass it " +
          "verbatim as `grant` and never run an operation the user did not grant. " +
          "Commit grants also need `title` plus `paths` or `stageAll`; pull-request " +
          "grants need `title` and `body`; merge grants need `pr` (plus `headSha` and " +
          "`base` when known). Action grants accept `dryRun: true` to preview the " +
          "operation without executing it. Planning grants take the form " +
          '"[github plan <status|target|draft|block|release> ...]". ' +
          'A read-only health check takes the form "[github doctor]". ' +
          "Full documentation lives at https://github.com/youpi0214/opencode-github-lab; " +
          "consult it when the user asks how the plugin works or when you need exact " +
          "grant syntax, safety rules, or troubleshooting.",
        input: TOOL_INPUT_SCHEMA,
        execute: async (input) => {
          const parsed = validateToolInput(input);
          if ("issues" in parsed) {
            return { content: `[refused] ${parsed.issues.join("; ")}` };
          }
          const result = await lab.runGrant(parsed.input);
          return { content: formatResult(result).join("\n") };
        },
      });
    });

    // The shell guard is a separate transform so its failure mode (the bash
    // tool missing) is loud and isolated from the github_lab registration.
    // The plugin's own git/gh calls run through its internal executor, never
    // through the bash tool, so the guard cannot block the sanctioned path.
    let guardRegistration: { dispose: () => Promise<void> } | undefined;
    if (config.shellGuard === true) {
      guardRegistration = await ctx.tool.transform((editor) => {
        applyShellGuard(editor);
      });
    }

    return async () => {
      await registration.dispose();
      if (guardRegistration !== undefined) await guardRegistration.dispose();
    };
  },
});
