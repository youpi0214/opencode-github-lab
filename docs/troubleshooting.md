# Troubleshooting

- **Plugin will not load ("cannot start")**: the options were invalid; the error lists every issue (unknown keys, bad patterns, out-of-range TTL). See [Configuration](configuration.md).
- **Merge refused as pending**: the gates are not green yet; wait for CI and grant again. See [Merging](merging.md).
- **Arming refused**: either the repository does not allow auto-merge, or branch protection does not cover every check in `ci.required`.
- **"the planning board is not configured"**: set `board.projectId` (see [Planning board](planning.md)).
- **Board errors about Status options**: add or rename options on the board's Status field (see [Planning board](planning.md)). `[github doctor]` diagnoses this read-only — missing field or options are reported with the exact fix. The plugin deliberately never applies board-option changes through the API: updating single-select options regenerates every option's id, which clears the stored status value of all board items.
- **A grant is refused as "not a github-lab grant line"**: grants must match the grammar exactly — `[github <branch> <action>]`, `[github plan <command> ...]`, or `[github doctor]`. See [Grants](grants.md).
- **A merge waits forever on a gate that never reports**: the name in `ci.required` probably does not match any real check — gates match by exact name. Run `[github doctor]`: it lists the check names observed on the default branch and recent PRs, and flags required gates it has not seen.
- **Not sure the setup is right?** Run `[github doctor]`: it checks the local root, the configured remote (it must resolve to the configured repo — pushes go there), GitHub-side reachability, the planning board, and the CI gate names, all read-only. Fix what it reports before granting operations.
- **Doctor warns "not a recognizable github.com URL"**: the remote may be a mirror or a local path; doctor cannot verify it matches `repo`. If pushes should go to GitHub, point the remote at the repository URL.