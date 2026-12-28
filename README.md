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