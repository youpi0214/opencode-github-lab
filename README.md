# opencode-github-lab

Guardrailed GitHub automation for [OpenCode](https://opencode.ai) agents: the
agent can commit, push, open pull requests, merge, and keep a planning board —
but only through grant lines you write yourself, inside safety rules that no
configuration can relax.

[![CI](https://github.com/youpi0214/opencode-github-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/youpi0214/opencode-github-lab/actions/workflows/ci.yml)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)

- **Configuration controls scope** — which repository and local clone, which CI gates, which planning board, agent and model binding, grant lifetime, merge mode.
- **Safety is hardcoded** — the grant grammar and its lifetime, a no-escalation permission ladder, branch and commit-title policy, a sensitive-path denylist, CI verification before every merge, squash-only merges.

## How it works

1. You authorize an operation with a **grant line** in your prompt, e.g. `[github feat/my-change pr]` or `[github plan draft board integration]`.
2. The agent calls the `github_lab` tool with the grant line verbatim, plus the structured parameters the operation needs.
3. The plugin parses the grant against its grammar, validates it against the policy, executes, and re-reads the outcome to verify it. Refused and pending decisions never mutate anything.

Nothing runs without a grant, and no grant escalates: a `commit` grant does not unlock `push`, and `push` does not unlock `merge`.

## Install

You need OpenCode, the [GitHub CLI](https://cli.github.com/) (`gh`, authenticated), and `git`.

Add the package to the `plugins` array in your `opencode.json`:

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

Invalid options stop the plugin at load time with every issue listed — a misconfigured plugin never starts in a degraded state. See [Configuration](docs/configuration.md) for every option; a fully annotated example lives in [github-lab.example.json](github-lab.example.json).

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