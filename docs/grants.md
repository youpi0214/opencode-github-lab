# Grants

A grant is a line you write in the prompt. The agent passes it to the
`github_lab` tool verbatim; the plugin parses it against a fixed grammar and
refuses anything that does not match exactly. Nothing the plugin does is
authorized by anything else.

## Action grants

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
| `merge` | `pr` number (plus `headSha`/`base` when known) | Merges the pull request — see [Merging](merging.md). |

Every action grant accepts `dryRun: true`: the plugin still runs every
validation and still reads everything the operation would read, then
reports what WOULD happen — no mutating command is executed. Doctor and
planning grants refuse `dryRun`.

## Planning grants

```
[github plan status]                 # board contents + current target
[github plan target <query>]         # set (or report) the session target item
[github plan draft <title>]          # create a draft item
[github plan block <id?> <reason>]   # mark an item blocked, with the reason
[github plan release <version>]      # mark the target released with a version label
```

Planning talks to the configured Projects board. Without `board.projectId`,
every planning command refuses with a clear reason — never a silent no-op.
Board setup lives in [Planning board](planning.md).

## Health-check grants

```
[github doctor]                      # read-only health check of the setup
```

`[github doctor]` takes no arguments and mutates nothing. It verifies the
repository basics — the local root is a git work tree, the configured
remote exists and resolves to the configured repo, and the repository is
reachable through `gh` (reporting the default branch) — and, when a board
is configured, that the board resolves and its Status field carries the
Draft/Blocked/Released options planning needs. No board configured: the
board check is skipped, not failed. It also discovers the CI check names
the repository actually produces (default branch plus recent PR heads) and
warns when a `ci.required` gate has not been observed — exact-name matching
means a typo'd gate would keep merges waiting forever. When `merge.mode`
is `auto`, it predicts the arming preconditions — the repository's
auto-merge setting and protection covering every mandatory gate — so a
refusal never comes as a surprise. Run it after
changing the configuration, or whenever an operation fails in a way that
smells like setup. See [Troubleshooting](troubleshooting.md).

## Rules that apply to every grant

- **Exact grammar.** A line must match `[github <branch> <action>]`, `[github plan <command> ...]`, or `[github doctor]` exactly; anything else is refused as "not a github-lab grant line".
- **No escalation.** Each action needs its own grant: `commit` ⊄ `push` ⊄ `pr` ⊄ `merge`. See [Safety model](safety.md).
- **Bounded lifetime.** A grant stops being actionable after `grantTtlMs` ([Configuration](configuration.md)); the lifetime bounds themselves are hardcoded.