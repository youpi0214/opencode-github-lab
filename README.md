# opencode-github-lab

A guardrailed GitHub workflow plugin for [OpenCode](https://opencode.ai) (V2): the agent can commit, push, open pull requests, merge, and maintain a planning board — but only when you explicitly authorize each operation with a grant line, and always within hardcoded safety rules that configuration cannot relax.

- **Configuration controls scope**: which repository, which local clone, which CI gates, which planning board, agent/model binding, grant lifetime, and merge mode.
- **Safety is hardcoded**: the grant grammar and lifetime, the no-escalation permission ladder, branch naming, commit-title policy, a sensitive-path denylist, CI verification before any merge, and squash-only merges.

## How it works

1. You authorize an operation by writing a **grant line** in your prompt, e.g. `[github feat/my-change merge]` or `[github plan draft board integration]`.
2. The agent calls the plugin's `github_lab` tool, passing the grant line verbatim — plus the structured parameters the operation needs (title, paths, PR number, …).
3. The plugin parses the grant against its grammar, validates it against the policy, acquires fresh evidence where needed, executes, and verifies the outcome. Refused and pending decisions never mutate anything.

Nothing runs without a grant, and no grant escalates: a `commit` grant does not unlock `push`, and `push` does not unlock `merge`.

## Install

You need OpenCode with V2 plugin support, the [GitHub CLI](https://cli.github.com/) (`gh`, authenticated), and `git`.

Add the package to the `plugins` array in your `opencode.json`, with an `options` block:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-github-lab",
      "options": {
        "repo": "octocat/hello-world",
        "root": "~/code/hello-world",
        "ci": { "required": ["test", "lint"] },
        "merge": { "mode": "manual" }
      }
    }
  ]
}
```

Invalid options stop the plugin at load time with every issue listed — a misconfigured plugin never starts in a degraded state.

A fully annotated example lives in [github-lab.example.json](github-lab.example.json); a machine-readable schema in [config.schema.json](config.schema.json).

## Configuration

| Option | Required | Default | Description |
| --- | --- | --- | --- |
| `repo` | yes | — | Target repository as `owner/name`. |
| `root` | yes | — | Absolute path of the local clone. A leading `~` is expanded; `..` segments are rejected. |
| `remote` | no | `origin` | Git remote used for pushes. Must not start with `-` or contain whitespace. |
| `ci.required` | no | `[]` | Check names that must report success before a merge is considered. |
| `ci.skippable` | no | `[]` | Check names that may be skipped (with a reason) instead of blocking. A check cannot be in both lists. |
| `board.projectId` | no | `""` | GitHub Projects (V2) node ID for planning commands. Empty disables planning. |
| `merge.mode` | no | `manual` | `manual` verifies and merges on grant; `auto` arms GitHub's auto-merge. See [Merge modes](#merge-modes). |
| `agent` | no | `build` | Agent the planning features bind to. |
| `model` | no | `""` | `provider/model` binding; empty keeps the session default. |
| `grantTtlMs` | no | `7200000` | Grant lifetime in milliseconds, hard-bounded to 1 minute – 24 hours. |

Unknown keys are rejected at every level of the options object.

## Grant syntax

### Action grants

```
[github <branch> <action>]
```

- `branch` must match `^(feat|fix|docs|test|refactor|ci)/<slug>`, where the slug is 2–61 characters of lowercase alphanumerics and dashes.
- `action` is one of:

| Action | Extra parameters the tool call carries | What happens |
| --- | --- | --- |
| `commit` | `title`, plus `paths` or `stageAll: true` | Commits on the granted branch. Staging is always explicit; silent staging of unknown changes is not offered. |
| `push` | — | Pushes the granted branch to the configured remote. |
| `pr` | `title`, `body` (optionally `base`) | Opens a pull request for the granted branch. |
| `merge` | `pr` number (plus `headSha`/`base` when known) | Merges the pull request — see [Merge modes](#merge-modes). |

### Planning grants

```
[github plan status]                 # board contents + current target
[github plan target <query>]         # set (or report) the session target item
[github plan draft <title>]          # create a draft item
[github plan block <id?> <reason>]   # mark an item blocked, with the reason
[github plan release <version>]      # mark the target released with a version label
```

Planning talks to the configured Projects (V2) board. Without `board.projectId`, every planning command refuses with a clear reason — never a silent no-op.

## Safety model (hardcoded)

These rules cannot be configured away:

- **Explicit grants only.** The plugin never infers authorization; a grant is a line you wrote, parsed against a fixed grammar.
- **No-escalation ladder.** Every action needs its own explicit grant: `commit` ⊄ `push` ⊄ `pr` ⊄ `merge`.
- **Branch naming.** Only the conventional branch pattern above is accepted.
- **Commit titles.** Conventional-commit style: an allowed type, optional lowercase scope, lowercase subject, no trailing period, 72 characters max.
- **Path safety.** Repository-relative paths only; no `..`, no absolute paths, no symlinks out of the root, and a sensitive-path denylist covering `.git`, `.env*`, `.npmrc`, `.netrc`, SSH private keys, `*.pem`/`*.p12`/`*.pfx`/`*.key`, credential/secret files, `.aws`, `.ssh`, and `kubeconfig`.
- **Merge binding.** A merge grant is bound to the repository, PR number, head SHA, base branch, merge mode, a config fingerprint, and an expiry. Any mismatch refuses before anything is mutated.
- **CI gates.** Every check in `ci.required` must report success; the head SHA and base freshness are re-acquired at merge time, never taken from the grant.
- **Squash-only.** The plugin only ever merges with squash. In `auto` mode, arming additionally requires that the repository allows auto-merge and that base-branch protection covers every mandatory gate.
- **Verify after mutate.** Every mutation is re-read to confirm its outcome; an uncertain outcome is reported as indeterminate and never silently retried.

## Merge modes

### `manual` (default)

On a merge grant the plugin acquires fresh evidence (check states, head SHA, base freshness, ancestry), evaluates the pure policy, and only then runs `gh pr merge --squash`; the outcome is verified by re-reading the pull request. If the gates are not green yet, the merge is refused with a pending-gates report — nothing mutates.

### `auto`

The grant arms GitHub's auto-merge (squash-only) instead. Arming is refused unless the repository allows auto-merge **and** base-branch protection enforces every check in `ci.required` — otherwise "auto" would merge instantly with nothing to wait for.

An armed auto-merge **persists until it is merged or disarmed**: the grant TTL does not expire it on GitHub's side. The arm-time output prints the disarming command:

```
gh pr merge --disable-auto <pr>
```

## Planning board

The board is a GitHub Projects (V2) project, referenced by its **node ID** (`board.projectId` — the number in the project URL is not it). Requirements:

- a single-select field named **Status** (matched case-insensitively; the adapter discovers it once and caches it);
- options matching the planning statuses — **Draft**, **Blocked**, **Released** (case-insensitive). The default project template's options (Todo / In progress / Done) will not match: rename them or add the three.

To find a project's node ID:

```bash
# user-owned project
gh api graphql \
  -f query='query($login: String!, $number: Int!) {
    user(login: $login) { projectV2(number: $number) { id } }
  }' \
  -f login=<your-login> -F number=<project-number>

# organization-owned project: use organization(login:) instead of user(login:)
```

Items are addressed by exact item ID or case-insensitive title fragment; the current target is per-session state. Drafts are project-scoped draft issues, so planning never needs a repository issue.

## Rollback and disarming

- **Disarm an armed auto-merge:** `gh pr merge --disable-auto <pr>`.
- **Undo a merge:** the plugin only squash-merges, so GitHub's revert flow (`gh pr revert <pr>`) produces a clean reversal PR.
- **Undo planning changes:** board items are ordinary project items — edit or delete them on the board.

## Troubleshooting

- **Plugin will not load ("cannot start")**: the options were invalid; the error lists every issue (unknown keys, bad patterns, out-of-range TTL).
- **Merge refused as pending**: the gates are not green yet; wait for CI and grant again.
- **Arming refused**: either the repository does not allow auto-merge, or branch protection does not cover every check in `ci.required`.
- **"the planning board is not configured"**: set `board.projectId`.
- **Board errors about Status options**: add or rename options on the board's Status field (see [Planning board](#planning-board)).
- **A grant is refused as "not a github-lab grant line"**: grants must match the grammar exactly — `[github <branch> <action>]` or `[github plan <command> ...]`.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit (strict, noUncheckedIndexedAccess)
npm test            # node --test; fully offline via injectable executors/boards
npm run scrub       # forbidden-pattern check over tracked files
```

Releases are automated with [release-please](https://github.com/googleapis/release-please): merge conventional commits to `main`, and a release PR is prepared for you.

## License

MIT — see [LICENSE](LICENSE).
