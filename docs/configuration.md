# Configuration

Options live in the plugin entry's `options` block in `opencode.json`. Every
key is validated at load time: unknown keys are rejected at every level of the
options object, and any invalid value stops the plugin from starting with all
issues listed at once.

| Option | Required | Default | Description |
| --- | --- | --- | --- |
| `repo` | yes | — | Target repository as `owner/name`. |
| `root` | yes | — | Absolute path of the local clone. A leading `~` is expanded; `..` segments are rejected. |
| `remote` | no | `origin` | Git remote used for pushes. Must not start with `-` or contain whitespace. |
| `ci.required` | no | `[]` | Check names that must report success before a merge is considered. |
| `ci.skippable` | no | `[]` | Check names that may be skipped (with a reason) instead of blocking. A check cannot be in both lists. |
| `board.projectId` | no | `""` | GitHub Projects node ID for planning commands. Empty disables planning. See [Planning board](planning.md). |
| `merge.mode` | no | `manual` | `manual` verifies and merges on grant; `auto` arms GitHub's auto-merge. See [Merging](merging.md). |
| `agent` | no | `build` | Agent the planning features bind to. |
| `model` | no | `""` | `provider/model` binding; empty keeps the session default. |
| `grantTtlMs` | no | `7200000` | Grant lifetime in milliseconds, hard-bounded to 1 minute – 24 hours. |
| `shellGuard` | no | `false` | Opt-in cage over the agent's shell tool: mutating `git`/`gh` commands run directly through bash are refused with a pointer to the grant syntax. Read-only commands are unaffected. See [Shell guard](#shell-guard-shellguard) below. |

`grantTtlMs` sets how long a grant line stays actionable inside this
repository; the bounds themselves are hardcoded, so configuration can shorten
a grant lifetime but never extend it past 24 hours or shorten it below one
minute.

Gate names match **exactly**. When you are not sure about the exact check
names, run `[github doctor]`: it lists the check names the repository
actually produces and flags required gates it has not observed recently
(see [Troubleshooting](troubleshooting.md)).

## Shell guard (`shellGuard`)

When `shellGuard` is `true`, the plugin wraps the agent's bash tool and
refuses commands that mutate git/GitHub state directly (`git push`,
`git commit`, `git merge`, `gh pr merge`, `gh api` write methods, ...),
answering with a pointer to the grant syntax instead of running them.
Read-only commands (`git status`, `git log`, `gh pr view`, `gh run list`,
...) pass through untouched, as do commands that do not invoke git or gh.
The plugin's own operations never route through the guard.

The guard is a deny-list over the command line, so its honest boundary
matters: it stops **accidental** bypass - the model habitually running
git/gh mutations through the shell - not a determined adversary.
Obfuscation (encoded payloads, script files, exotic shell syntax) defeats
all string-matching layers equally. The absolute backstop is GitHub-side:
branch-protection rulesets and token scopes (see
[Safety](safety.md)). If the guard ever refuses a command that is genuinely
read-only, that is a bug in the allow-list worth reporting.

## Reference files

- A fully annotated example: [github-lab.example.json](../github-lab.example.json)
- Machine-readable schema: [config.schema.json](../config.schema.json)