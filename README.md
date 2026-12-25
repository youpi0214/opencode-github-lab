# opencode-github-lab

Guardrailed GitHub workflow plugin for [OpenCode](https://opencode.ai): explicit per-message grants, conventional branch names, CI-gated merges, and an optional private planning board.

> 🚧 Under active development — full documentation (install, configuration reference, grant syntax, protection guide) lands with the first release.

## Scope vs. safety

Configuration controls **scope**: which repository, which local clone, which CI gates, which planning board, agent/model binding, grant lifetime, and merge mode (`manual` or `auto`).

The safety rules are **hardcoded** and cannot be configured away: grant syntax and lifetime, the permission ladder, secret scanning, sensitive-path denylists, conventional-commit branch enforcement, and CI verification before any merge.

## License

MIT — see [LICENSE](LICENSE).
