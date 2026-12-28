# Merging

The merge mode is configured with `merge.mode` ([Configuration](configuration.md));
the defaults and refusals below are enforced by the [Safety model](safety.md).

## `manual` (default)

On a merge grant the plugin acquires fresh evidence (check states, head SHA,
base freshness, ancestry), evaluates the pure policy, and only then runs
`gh pr merge --squash`; the outcome is verified by re-reading the pull
request. If the gates are not green yet, the merge is refused with a
pending-gates report — nothing mutates.

Passing `dryRun: true` previews an eligible merge: the decision is
reported as what would happen, and no merge command is executed.

## `auto`

The grant arms GitHub's auto-merge (squash-only) instead. Arming is refused
unless the repository allows auto-merge **and** base-branch protection
enforces every check in `ci.required` — otherwise "auto" would merge
instantly with nothing to wait for. `[github doctor]` predicts these
preconditions before a grant depends on them. Passing `dryRun: true`
previews the would-be arming; nothing is armed.

An armed auto-merge **persists until it is merged or disarmed**: the grant
lifetime does not expire it on GitHub's side. The arm-time output prints the
disarming command:

```
gh pr merge --disable-auto <pr>
```

## Rollback

- **Disarm an armed auto-merge:** `gh pr merge --disable-auto <pr>`.
- **Undo a merge:** the plugin only squash-merges, so GitHub's revert flow (`gh pr revert <pr>`) produces a clean reversal PR.
- **Undo planning changes:** board items are ordinary project items — edit or delete them on the board.