# Troubleshooting

- **Plugin will not load ("cannot start")**: the options were invalid; the error lists every issue (unknown keys, bad patterns, out-of-range TTL). See [Configuration](configuration.md).
- **Merge refused as pending**: the gates are not green yet; wait for CI and grant again. See [Merging](merging.md).
- **Arming refused**: either the repository does not allow auto-merge, or branch protection does not cover every check in `ci.required`.
- **"the planning board is not configured"**: set `board.projectId` (see [Planning board](planning.md)).
- **Board errors about Status options**: add or rename options on the board's Status field (see [Planning board](planning.md)).
- **A grant is refused as "not a github-lab grant line"**: grants must match the grammar exactly — `[github <branch> <action>]` or `[github plan <command> ...]`. See [Grants](grants.md).