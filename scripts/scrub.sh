#!/usr/bin/env bash
# Standing personal-information scrub check for this public repository.
#
# Fails if any tracked file contains patterns that must never enter the
# repository: home-directory paths, GitHub project node-ID prefixes, private
# SSH host aliases, or the maintainer's real email address. The pattern list
# lives below; this script is excluded from its own scan because it
# necessarily contains the patterns.
#
# Run locally via `npm run scrub`; CI runs it on every push and pull request.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

status=0
matches=$(git grep -IinE \
  -e '/home/' \
  -e '/Users/' \
  -e 'PVT_' \
  -e 'tower' \
  -e 'ulaval' \
  -e 'yannick-andre[.]ouamba' \
  -- ':!scripts/scrub.sh' 2>/dev/null) || status=$?

if [ "$status" -gt 1 ]; then
  echo "scrub: git grep failed (exit $status)" >&2
  exit "$status"
fi

if [ -n "$matches" ]; then
  printf '%s\n' "$matches" >&2
  printf '%s\n' \
    'scrub: forbidden personal-information pattern(s) found (listed above).' \
    'scrub: remove them before merging; see scripts/scrub.sh for the pattern list.' >&2
  exit 1
fi

printf '%s\n' 'scrub: clean - no forbidden patterns in tracked files.'
