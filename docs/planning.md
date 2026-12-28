# Planning board

Planning commands (grammar in [Grants](grants.md)) talk to a GitHub Projects
board named by `board.projectId`. Without it, every planning command refuses
with a clear reason.

## Board requirements

The board is a GitHub Projects project, referenced by its **node ID** — the
number in the project URL is not it. Requirements:

- a single-select field named **Status** (matched case-insensitively; the adapter discovers it once and caches it);
- options matching the planning statuses — **Draft**, **Blocked**, **Released** (case-insensitive). The default project template's options (Todo / In progress / Done) will not match: rename them or add the three.

`[github doctor]` verifies all of this read-only: it reports whether the board resolves, whether the Status field exists, and whether the three planning options are present. It never fixes the board through the API — see [Troubleshooting](troubleshooting.md) for why, and what to do instead.

## Finding the node ID

```bash
# user-owned project
gh api graphql \
  -f query='query($login: String!, $number: Int!) {
    user(login: $login) { projectV2(number: $number) { id } }
  }' \
  -f login=<your-login> -F number=<project-number>

# organization-owned project: use organization(login:) instead of user(login:)
```

## Items and targets

Items are addressed by exact item ID or case-insensitive title fragment; the
current target is per-session state. Drafts are project-scoped draft issues,
so planning never needs a repository issue.