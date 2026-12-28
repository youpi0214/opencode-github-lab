<h1 align="center">opencode-github-lab</h1>

<p align="center">
  Guardrailed GitHub automation for OpenCode agents — you write the grant,
  the agent does the Git.
</p>

<p align="center">
  <a href="https://github.com/youpi0214/opencode-github-lab/actions/workflows/ci.yml"><img src="https://github.com/youpi0214/opencode-github-lab/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/opencode-github-lab"><img src="https://img.shields.io/npm/v/opencode-github-lab.svg" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
</p>

- 🎟️ **Grant-first** — no grant line, no operation; `[github feat/my-change pr]` is the whole syntax.
- 🛡️ **Hardcoded safety** — no-escalation ladder, CI-gated squash-only merges, path denylist.
- 📋 **Planning board** — drafts, targets, and releases on a GitHub Projects board.
- 🩺 **Doctor** — `[github doctor]` is a read-only health check of the whole setup.
- 🧪 **Dry-run** — action grants take `dryRun: true` to preview without executing.

## Limitations — read this first

**This plugin guards its own path. It does not cage the agent.**

Every guardrail above — the grant grammar, CI gates, the path denylist,
merge bindings — is enforced on operations that run through the
`github_lab` tool. The agent still has its own shell tool, and the plugin
does not control it: an agent that runs `git push` or `gh pr merge`
directly through the shell bypasses every guardrail described here. The
plugin cannot prevent that, and does not claim to.

Three things actually close that gap — none of them is this plugin:

1. **GitHub-side protection is the real backstop.** Branch protection
   with required checks refuses a merge with red gates no matter what the
   client does. Run the agent against repositories that have it.
2. **OpenCode permission rules.** OpenCode can deny specific shell
   commands; blocking `gh`/`git` write patterns there cages the agent's
   bash tool at the permission layer (see OpenCode's permissions docs).
3. **Token scope.** The agent acts with whatever `gh` auth is available —
   keep it scoped as narrowly as the workflow allows.

A shell guard that cages direct `git`/`gh` usage from inside the plugin
is planned. Until it ships, treat this plugin as the safe sanctioned
path — not as the only path.

## Install

You need OpenCode, the [GitHub CLI](https://cli.github.com/) (`gh`, authenticated), and `git`.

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

Invalid options stop the plugin at load time with every issue listed — see [Configuration](docs/configuration.md).

## How it works

1. You write a **grant line** in the prompt, e.g. `[github feat/my-change pr]`.
2. The agent calls `github_lab` with the grant verbatim plus the operation's parameters.
3. The plugin validates policy, executes, and verifies the outcome — refusals never mutate.

## Documentation

| Document | Contents |
| --- | --- |
| [Configuration](docs/configuration.md) | every option, its default, and the validation rules |
| [Grants](docs/grants.md) | the grant grammar: action grants and planning grants |
| [Safety model](docs/safety.md) | the hardcoded rules that configuration cannot relax |
| [Merging](docs/merging.md) | manual and auto merge, arming, disarming, rollback |
| [Planning board](docs/planning.md) | board setup, node IDs, and the Status field |
| [Troubleshooting](docs/troubleshooting.md) | load failures and common refusals |
| [Development](docs/development.md) | the test loop and the release process |

## License

MIT — see [LICENSE](LICENSE).