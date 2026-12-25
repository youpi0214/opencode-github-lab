# Development

```bash
npm install
npm run typecheck   # tsc --noEmit (strict, noUncheckedIndexedAccess)
npm test            # node --test; fully offline via injectable executors/boards
npm run scrub       # forbidden-pattern check over tracked files
```

Tests never touch the network: every external interaction goes through
injectable executors and board adapters.

## Releases

Releases are automated with [release-please](https://github.com/googleapis/release-please):
merge conventional commits to `main`, and a release PR is prepared for you.
Merging the release PR tags the release and publishes the package to npm with
trusted publishing (OIDC) — no long-lived npm token lives in CI.

Two GitHub behaviors worth knowing when maintaining this repository:

- Pull requests opened by `GITHUB_TOKEN` (the release PRs) do not trigger
  workflows; close and reopen the PR to run its checks.
- New personal repositories disallow workflows from creating pull requests
  until "Allow GitHub Actions to create and approve pull requests" is enabled
  in Settings → Actions → General.