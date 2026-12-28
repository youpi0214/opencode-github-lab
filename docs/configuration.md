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

`grantTtlMs` sets how long a grant line stays actionable inside this
repository; the bounds themselves are hardcoded, so configuration can shorten
a grant lifetime but never extend it past 24 hours or shorten it below one
minute.

Gate names match **exactly**. When you are not sure about the exact check
names, run `[github doctor]`: it lists the check names the repository
actually produces and flags required gates it has not observed recently
(see [Troubleshooting](troubleshooting.md)).

## Reference files

- A fully annotated example: [github-lab.example.json](../github-lab.example.json)
- Machine-readable schema: [config.schema.json](../config.schema.json)