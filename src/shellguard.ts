/**
 * Shell guard: the shared deny-list of mutating git/gh commands, the
 * command inspector every enforcement layer consults, and the bash-tool
 * wrapper that applies the guard at execution time.
 *
 * Design rules:
 * - Single source of truth. Every enforcement layer (the bash-tool wrapper
 *   here, and the reinforcement hooks added later) shares this module's
 *   patterns, so the lists can never drift apart between layers.
 * - Fail closed. Known read-only git/gh subcommands are allowed; every
 *   other git/gh subcommand is refused, including ones this module has
 *   never seen. Commands that do not invoke git or gh pass through
 *   untouched - caging the whole shell is not this module's job.
 * - Quote-aware tokenizing. A literal "git push" inside an echo or a
 *   commit message is not a bypass; `bash -c "git push"` is, so quoted
 *   scripts passed to a shell interpreter are inspected recursively.
 *
 * Honest boundary: this is string matching over the command line. It
 * stops ACCIDENTAL bypass - the model habitually running git/gh mutations
 * through the bash tool. A determined adversary can obfuscate (encoded
 * payloads, script files, exotic shell syntax); no client-side
 * string-matching layer can stop that. The absolute backstop is
 * GitHub-side: branch-protection rulesets and token scopes. The plugin's
 * own git/gh calls go through its internal executor, never this wrapper,
 * so the guard cannot block the sanctioned path.
 */

/* ------------------------------------------------------------------ */
/* Public shapes                                                       */
/* ------------------------------------------------------------------ */

/** A refused command: what was run, and why it was refused. */
export interface GuardHit {
  /** The offending invocation as seen on the command line, e.g. `git push`. */
  readonly command: string;
  /** One-line explanation for the educational refusal. */
  readonly detail: string;
}

/** The id of the shell tool this guard wraps. Verified against the runtime in the Gate 0 spike. */
export const BASH_TOOL_ID = "bash";

/** A tool entry as far as the guard cares: it can replace `execute`. */
export interface GuardedTool {
  execute: (input: any, context: any) => Promise<any>;
}

/** The subset of the plugin's ToolEditor the guard needs (kept structural so
 *  this module stays dependency-free and testable with a fake editor). */
export interface ShellGuardEditor {
  get(id: string): GuardedTool | undefined;
  list(): readonly { readonly id: string }[];
  update(id: string, update: (tool: GuardedTool) => void): void;
}

/** Depth limit for nested `shell -c "..."` inspection. */
const MAX_SHELL_DEPTH = 4;

/* ------------------------------------------------------------------ */
/* Deny-list data                                                      */
/* ------------------------------------------------------------------ */

/** git subcommands that are unconditionally read-only. */
const GIT_READ_ONLY = new Set([
  "status",
  "log",
  "diff",
  "show",
  "shortlog",
  "describe",
  "blame",
  "whatchanged",
  "reflog",
  "ls-files",
  "ls-tree",
  "ls-remote",
  "cat-file",
  "rev-parse",
  "rev-list",
  "merge-base",
  "name-rev",
  "for-each-ref",
  "show-ref",
  "version",
  "help",
  "fetch",
  "clone",
]);

const MUTATION_DETAIL =
  "mutates git/GitHub state directly, bypassing the opencode-github-lab grant flow";
const UNKNOWN_DETAIL =
  "is not a known read-only git/gh subcommand (the guard fails closed)";

/** git subcommands whose verdict depends on their arguments. */
type GitArgsHandler = (args: RawToken[]) => boolean; // true = allow

/** First non-flag token of an argument list, if any. */
function firstWord(args: RawToken[]): RawToken | undefined {
  return args.find((t) => t.text !== "" && !t.text.startsWith("-"));
}

const GIT_ARG_AWARE: Record<string, GitArgsHandler> = {
  // `git tag` / `git tag -l` / `git tag --contains X` list; `git tag v1` creates.
  tag: (args) => {
    const hasListFlag = args.some((t) => t.text === "-l" || t.text === "--list" || t.text.startsWith("--contains"));
    const hasWord = args.some((t) => !t.text.startsWith("-") && t.text !== "");
    return !hasWord || hasListFlag;
  },

  // `git branch` / `git branch -a` / `git branch --list X` read; the rest
  // creates, deletes or renames.
  branch: (args) => {
    if (args.some((t) => t.text === "--list")) return true;
    const denyFlags = new Set(["-c", "-C", "-m", "-M", "-d", "-D", "--delete", "--move", "--copy"]);
    if (args.some((t) => denyFlags.has(t.text))) return false;
    return !args.some((t) => !t.text.startsWith("-") && t.text !== "");
  },

  // `git config --get/--list` reads; setting a value writes.
  config: (args) => {
    const readFlags = new Set(["-l", "--list", "--get", "--get-all", "--null"]);
    if (args.some((t) => readFlags.has(t.text))) return true;
    return !args.some((t) => !t.text.startsWith("-") && t.text !== "");
  },

  // `git remote` / `git remote -v` / `git remote show|get-url X` read; the rest writes.
  remote: (args) => {
    const first = firstWord(args);
    if (first === undefined) return true;
    return ["show", "get-url"].includes(first.text);
  },

  // bare `git stash` stashes (mutates); only list/show read.
  stash: (args) => {
    const first = firstWord(args);
    return first !== undefined && ["list", "show"].includes(first.text);
  },

  // bare `git worktree` prints usage; `git worktree list` reads; the rest writes.
  worktree: (args) => {
    const first = firstWord(args);
    return first === undefined || first.text === "list";
  },

  // bare `git submodule` prints usage; `git submodule status` reads; the rest writes.
  submodule: (args) => {
    const first = firstWord(args);
    return first === undefined || first.text === "status";
  },

  // bare `git notes` prints usage; list/show read; the rest writes.
  notes: (args) => {
    const first = firstWord(args);
    return first === undefined || ["list", "show"].includes(first.text);
  },

  // bare `git bisect` prints usage; `git bisect log` reads; the rest drives a bisect.
  bisect: (args) => {
    const first = firstWord(args);
    return first === undefined || first.text === "log";
  },
};

/** git global flags that consume the next token as a value. */
const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--attr"]);

/** Subcommands that are well-known mutations: nicer refusal detail than "unknown". */
const KNOWN_GIT_DENY = new Set([
  "push",
  "commit",
  "merge",
  "rebase",
  "checkout",
  "switch",
  "reset",
  "clean",
  "restore",
  "pull",
  "am",
  "apply",
  "revert",
  "cherry-pick",
  "cherry",
  "gc",
  "prune",
  "repack",
  "update-ref",
  "send-email",
  "request-pull",
  "maintenance",
  "filter-branch",
  "instaweb",
  "daemon",
  "replace",
  "rerere",
  "difftool",
  "mergetool",
]);

/** gh top-level verbs that are unconditionally read-only. */
const GH_TOP_ALLOW = new Set(["version", "help", "status", "browse", "completion", "search"]);

/** gh resource -> allowed actions. Any other action (known or unknown) is refused. */
const GH_RESOURCE_ALLOW: Record<string, ReadonlySet<string>> = {
  pr: new Set(["list", "view", "status", "checks", "diff"]),
  issue: new Set(["list", "view", "status"]),
  release: new Set(["list", "view"]),
  repo: new Set(["view", "list"]),
  run: new Set(["list", "view", "watch"]),
  workflow: new Set(["list", "view"]),
  label: new Set(["list"]),
  gist: new Set(["list", "view"]),
  cache: new Set(["list"]),
  variable: new Set(["list"]),
  secret: new Set(["list"]),
  "ssh-key": new Set(["list"]),
  codespace: new Set(["list", "view"]),
  org: new Set(["list"]),
  team: new Set(["list"]),
  project: new Set(["list", "view", "field-list", "item-list"]),
  auth: new Set(["status"]),
  extension: new Set(["list"]),
  alias: new Set(["list"]),
  ci: new Set(["list", "view"]),
  attestation: new Set(["verify"]),
};

/** gh global flags that consume the next token as a value. */
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);

/** HTTP methods that mutate through `gh api`. */
const GH_API_WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Tokens a git/gh invocation can legitimately follow on the command line:
 * privilege wrappers, environment wrappers, shell keywords and find's -exec.
 * A git/gh token in any other position is a literal argument (as in
 * `echo git push`), not an invocation.
 */
const COMMAND_PREFIXES = new Set([
  "sudo",
  "doas",
  "nohup",
  "env",
  "command",
  "exec",
  "xargs",
  "time",
  "nice",
  "stdbuf",
  "do",
  "then",
  "else",
  "elif",
  "!",
  "{",
  "}",
  "-exec",
  "-execdir",
]);

/** Shell interpreters whose `-c` script gets inspected recursively. */
const SHELL_INTERPRETERS = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "eval",
  "exec",
]);

/* ------------------------------------------------------------------ */
/* Tokenizing                                                          */
/* ------------------------------------------------------------------ */

interface RawToken {
  /** Token content with quote characters and escapes resolved. */
  readonly text: string;
  /** As it appeared on the command line, quotes included. */
  readonly raw: string;
  /** True when any part of the token came from inside quotes. */
  readonly quoted: boolean;
}

/**
 * Split a command line into segments (the parts separated by shell control
 * operators: `&&`, `||`, `;`, `|`, `&`, newlines, `(`, `)`, backticks, `$`,
 * `<`, `>`), each segment a list of quote-aware tokens. Quote-awareness is
 * what keeps `echo "a && git push"` from splitting inside the quotes; the
 * quoted content itself is skipped by the flat scan (a literal string is
 * not an invocation) but is available to the interpreter recursion below.
 */
function parseSegments(command: string): RawToken[][] {
  const segments: RawToken[][] = [];
  let current: RawToken[] = [];
  let text = "";
  let raw = "";
  let quoted = false;
  let inSingle = false;
  let inDouble = false;

  const flushToken = (): void => {
    if (text !== "") current.push({ text, raw, quoted });
    text = "";
    raw = "";
    quoted = false;
  };
  const flushSegment = (): void => {
    flushToken();
    if (current.length > 0) segments.push(current);
    current = [];
  };

  let i = 0;
  while (i < command.length) {
    const ch = command[i] as string;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        text += ch;
        raw += ch;
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < command.length) {
        const next = command[i + 1] as string;
        text += next;
        raw += ch + next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        text += ch;
        raw += ch;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      // An escape outside quotes makes the next character literal (part of
      // the token, never a separator) - faithful to shell word building.
      const next = command[i + 1] as string;
      text += next;
      raw += ch + next;
      i += 2;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushToken();
      i += 1;
      continue;
    }
    if (
      ch === "\n" ||
      ch === "&" ||
      ch === ";" ||
      ch === "|" ||
      ch === "(" ||
      ch === ")" ||
      ch === "`" ||
      ch === "$" ||
      ch === "<" ||
      ch === ">"
    ) {
      flushSegment();
      i += 1;
      continue;
    }
    text += ch;
    raw += ch;
    i += 1;
  }
  flushSegment();
  return segments;
}

const WORD_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;
const ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

function isGitToken(text: string): boolean {
  return text === "git" || (text.includes("/") && text.endsWith("/git"));
}

function isGhToken(text: string): boolean {
  return text === "gh" || (text.includes("/") && text.endsWith("/gh"));
}

/* ------------------------------------------------------------------ */
/* Inspection                                                          */
/* ------------------------------------------------------------------ */

function denyHit(command: string, detail: string): GuardHit {
  return { command, detail };
}

interface Subcommand {
  readonly token: RawToken;
  readonly index: number;
}

/**
 * Find the subcommand word after a tool token, skipping flags and the
 * values of value-taking flags. Quoted tokens count: shell quoting does
 * not change what the program receives (`git "push"` still pushes).
 */
function findSubcommand(
  tokens: RawToken[],
  from: number,
  valueFlags: Set<string>,
): Subcommand | undefined {
  for (let i = from; i < tokens.length; i += 1) {
    const t = tokens[i] as RawToken;
    if (t.text.startsWith("-")) {
      // Value-taking flags consume the next token; a flag with an attached
      // value (`--flag=x`) consumes nothing more.
      if (valueFlags.has(t.text) && i + 1 < tokens.length) {
        return findSubcommand(tokens, i + 2, valueFlags);
      }
      continue;
    }
    if (!WORD_PATTERN.test(t.text)) {
      continue;
    }
    return { token: t, index: i };
  }
  return undefined;
}

/**
 * `gh api` inspection: refuse write methods (-X/--method POST|PUT|PATCH|
 * DELETE, including attached forms) and anything implying a request body
 * (-F/-f/--field/--raw-field/--input). A plain GET (the default) is allowed.
 */
function inspectGhApi(tokens: RawToken[], from: number): GuardHit | null {
  for (let i = from; i < tokens.length; i += 1) {
    const t = tokens[i] as RawToken;
    if (t.text === "") continue;
    if (t.text === "-X" || t.text === "--method") {
      const value = (tokens[i + 1]?.text ?? "").toUpperCase();
      if (GH_API_WRITE_METHODS.has(value)) {
        return denyHit(`gh api ${t.text} ${value}`, "GitHub API write method");
      }
      i += 1; // consume the method value
      continue;
    }
    if (t.text.startsWith("--method=")) {
      const value = t.text.slice("--method=".length).toUpperCase();
      if (GH_API_WRITE_METHODS.has(value)) {
        return denyHit(`gh api ${t.text}`, "GitHub API write method");
      }
      continue;
    }
    if (/^-X.+/.test(t.text)) {
      const value = t.text.slice(2).toUpperCase();
      if (GH_API_WRITE_METHODS.has(value)) {
        return denyHit(`gh api ${t.text}`, "GitHub API write method");
      }
      continue;
    }
    // Field/input flags imply a write request body, whatever the method.
    if (
      t.text === "-F" ||
      t.text === "-f" ||
      t.text === "--field" ||
      t.text === "--raw-field" ||
      t.text === "--input" ||
      /^-[fF].+/.test(t.text) ||
      t.text.startsWith("--field=") ||
      t.text.startsWith("--raw-field=") ||
      t.text.startsWith("--input=")
    ) {
      return denyHit(
        "gh api",
        "implies a write request to the GitHub API (the guard fails closed)",
      );
    }
  }
  return null;
}

/** Inspect one `git` (or `gh`) invocation starting at token index `at`. */
function inspectInvocation(tokens: RawToken[], at: number, isGh: boolean): GuardHit | null {
  const valueFlags = isGh ? GH_VALUE_FLAGS : GIT_VALUE_FLAGS;
  const sub = findSubcommand(tokens, at + 1, valueFlags);
  // Bare `git` / `gh` prints usage: read-only.
  if (sub === undefined) return null;

  if (!isGh) {
    if (GIT_READ_ONLY.has(sub.token.text)) return null;
    const handler = GIT_ARG_AWARE[sub.token.text];
    if (handler !== undefined) {
      const args = tokens.slice(sub.index + 1);
      return handler(args) ? null : denyHit(`git ${sub.token.text}`, MUTATION_DETAIL);
    }
    // Default-deny: push, commit, merge, rebase, checkout, reset, clean,
    // pull, am, revert, cherry-pick, gc, update-ref, ... and anything unseen.
    return denyHit(
      `git ${sub.token.text}`,
      KNOWN_GIT_DENY.has(sub.token.text) ? MUTATION_DETAIL : UNKNOWN_DETAIL,
    );
  }

  // gh: <resource|verb> <action> ...
  const commandBase = `gh ${sub.token.text}`;
  if (GH_TOP_ALLOW.has(sub.token.text)) return null;
  if (sub.token.text === "api") {
    return inspectGhApi(tokens, sub.index + 1);
  }
  const allowed = GH_RESOURCE_ALLOW[sub.token.text];
  if (allowed !== undefined) {
    // A bare resource prints usage: read-only.
    const action = findSubcommand(tokens, sub.index + 1, valueFlags);
    if (action === undefined) return null;
    return allowed.has(action.token.text)
      ? null
      : denyHit(`${commandBase} ${action.token.text}`, MUTATION_DETAIL);
  }
  // Unknown gh resource (including `gh publish`, which creates a repository
  // with no action word): fail closed.
  return denyHit(commandBase, UNKNOWN_DETAIL);
}

/**
 * Whether the token at `i` can actually be an invocation: the first token of
 * a segment (quoting does not hide a command word), or an unquoted git/gh
 * token preceded by a command prefix / environment assignment - directly, or
 * across flags only (`xargs -0 git push`, `sudo -n git push`). Words and
 * values break the chain: `sudo -u root git push` slips through (the flag's
 * value is a word; documenting the limit beats guessing at every wrapper's
 * flag grammar), and literal mentions (`echo git push`) stay allowed.
 */
function followsCommandContext(tokens: RawToken[], i: number): boolean {
  if (i === 0) return true;
  const prev = tokens[i - 1] as RawToken;
  if (
    !prev.quoted &&
    (COMMAND_PREFIXES.has(prev.text) || ASSIGNMENT_PATTERN.test(prev.text))
  ) {
    return true;
  }
  // Walk back from the tool across flags only; any word or value (a flag's
  // argument, e.g. `sudo -u root ...`) breaks the chain.
  for (let j = i - 1; j >= 0; j -= 1) {
    const t = tokens[j] as RawToken;
    if (t.quoted) return false;
    if (COMMAND_PREFIXES.has(t.text)) return true;
    if (!t.text.startsWith("-")) return false;
  }
  return false;
}

/** Indices at which a git/gh token can actually be an invocation. */
function invocationIndices(tokens: RawToken[]): { index: number; isGh: boolean }[] {
  const found: { index: number; isGh: boolean }[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i] as RawToken;
    if (!isGitToken(t.text) && !isGhToken(t.text)) continue;
    if (!followsCommandContext(tokens, i)) continue;
    found.push({ index: i, isGh: isGhToken(t.text) });
  }
  return found;
}

/** Scan one segment: interpreter recursion first, then the flat invocation scan. */
function scanSegment(tokens: RawToken[], depth: number): GuardHit | null {
  const first = tokens.find((t) => !t.quoted);
  if (first !== undefined && SHELL_INTERPRETERS.has(first.text) && depth < MAX_SHELL_DEPTH) {
    if (first.text === "eval") {
      // `eval "git push"`: the script is the first argument, no -c flag.
      const next = tokens[1];
      if (next !== undefined && next.text !== "") {
        const nested = scanCommand(next.text, depth + 1);
        if (nested !== null) return nested;
      }
    } else {
      // Find the first flag bundle containing `c` (-c, -lc, -xc, ...) and
      // recurse into its argument: `bash -c "git push"` is a bypass.
      for (let i = 0; i < tokens.length; i += 1) {
        const t = tokens[i] as RawToken;
        if (t.quoted) continue;
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(t.text)) {
          const next = tokens[i + 1];
          if (next !== undefined && next.text !== "") {
            const nested = scanCommand(next.text, depth + 1);
            if (nested !== null) return nested;
          }
          break;
        }
      }
    }
  }

  if (depth >= MAX_SHELL_DEPTH) {
    // Too deep to inspect faithfully: fail closed on any git/gh word.
    const suspicious = tokens.some((t) => !t.quoted && (isGitToken(t.text) || isGhToken(t.text)));
    if (suspicious) {
      return denyHit(
        "nested shell command",
        "nested shell command is too deep for the guard to inspect (the guard fails closed)",
      );
    }
  }

  for (const { index, isGh } of invocationIndices(tokens)) {
    const hit = inspectInvocation(tokens, index, isGh);
    if (hit !== null) return hit;
  }
  return null;
}

/** Parse and scan a command string at the given nesting depth. */
function scanCommand(command: string, depth: number): GuardHit | null {
  for (const segment of parseSegments(command)) {
    const hit = scanSegment(segment, depth);
    if (hit !== null) return hit;
  }
  return null;
}

/**
 * Inspect a command line (the `command` field of a bash-tool call).
 *
 * @returns the first denied invocation, or `null` when the command may run.
 */
export function inspectCommand(command: string): GuardHit | null {
  return scanCommand(command, 0);
}

/** The educational refusal shown when the guard stops a command. */
export function refusalMessage(hit: GuardHit): string {
  return (
    `[shell-guard] refused: "${hit.command}" ${hit.detail}.\n` +
    "Use a grant line instead - the user authorizes each operation in the prompt first, " +
    'e.g. "[github <branch> push]" for a push. Read-only commands (git status, git log, ' +
    "git diff, gh pr view, gh run list, ...) are unaffected."
  );
}

/* ------------------------------------------------------------------ */
/* Bash-tool wrapper                                                   */
/* ------------------------------------------------------------------ */

/** Pull the command string out of a bash-tool input; null when absent. */
export function extractCommand(input: unknown): string | null {
  if (typeof input !== "object" || input === null) return null;
  const command = (input as Record<string, unknown>).command;
  if (typeof command !== "string" || command.trim() === "") return null;
  return command;
}

/**
 * Wrap the bash tool's execute so guarded commands are refused before they
 * run. Fail closed: when the bash tool is not registered, the guard cannot
 * do its job and setup must fail loudly rather than load a false sense of
 * protection.
 *
 * @param editor - the plugin context's tool editor (structural subset).
 * @throws when no tool with id {@link BASH_TOOL_ID} exists.
 */
export function applyShellGuard(editor: ShellGuardEditor): void {
  if (editor.get(BASH_TOOL_ID) === undefined) {
    const ids = editor.list().map((tool) => tool.id).join(", ") || "(none)";
    throw new Error(
      `opencode-github-lab: shellGuard is enabled but no tool with id "${BASH_TOOL_ID}" is registered ` +
        `(registered ids: ${ids}); the shell guard cannot protect a tool it cannot find.`,
    );
  }
  editor.update(BASH_TOOL_ID, (tool) => {
    const original = tool.execute;
    tool.execute = async (input: unknown, context: unknown) => {
      const command = extractCommand(input);
      if (command !== null) {
        const hit = inspectCommand(command);
        if (hit !== null) {
          return { content: refusalMessage(hit) };
        }
      }
      return original(input, context);
    };
  });
}