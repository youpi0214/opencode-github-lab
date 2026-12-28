# Safety model

These rules are hardcoded. Configuration controls scope — which repository,
which gates, which board — but none of the following can be configured away.

- **Explicit grants only.** The plugin never infers authorization; a grant is a line you wrote, parsed against a fixed grammar (see [Grants](grants.md)).
- **No-escalation ladder.** Every action needs its own explicit grant: `commit` ⊄ `push` ⊄ `pr` ⊄ `merge`.
- **Branch naming.** Only the conventional branch pattern is accepted.
- **Commit titles.** Conventional-commit style: an allowed type, optional lowercase scope, lowercase subject, no trailing period, 72 characters max.
- **Path safety.** Repository-relative paths only; no `..`, no absolute paths, no symlinks out of the root, and a sensitive-path denylist covering `.git`, `.env*`, `.npmrc`, `.netrc`, SSH private keys, `*.pem`/`*.p12`/`*.pfx`/`*.key`, credential/secret files, `.aws`, `.ssh`, and `kubeconfig`.
- **Merge binding.** A merge grant is bound to the repository, PR number, head SHA, base branch, merge mode, a config fingerprint, and an expiry. Any mismatch refuses before anything is mutated.
- **CI gates.** Every check in `ci.required` must report success; the head SHA and base freshness are re-acquired at merge time, never taken from the grant.
- **Squash-only.** The plugin only ever merges with squash. In `auto` mode, arming additionally requires that the repository allows auto-merge and that base-branch protection covers every mandatory gate.
- **Verify after mutate.** Every mutation is re-read to confirm its outcome; an uncertain outcome is reported as indeterminate and never silently retried.
- **Dry-run previews only.** `dryRun: true` runs every validation and read, then reports what would happen; no mutating command is ever executed.