#!/usr/bin/env bash
# Collect commits for release notes. Usage: collect-changes.sh [range]
# Runs from the skill directory; the repository is SKILL_WORKSPACE.
set -euo pipefail

root="${SKILL_WORKSPACE:-$(pwd)}"
cd "$root"

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Not a git repository: $root" >&2
  exit 1
fi

range="${1:-}"
if [[ -z "$range" ]]; then
  last_tag="$(git describe --tags --abbrev=0 2>/dev/null || true)"
  if [[ -n "$last_tag" ]]; then
    range="${last_tag}..HEAD"
  else
    echo "(no tags found; showing the last 20 commits)"
    git log --no-merges --pretty=format:'%h %s' -20
    exit 0
  fi
fi

echo "Range: $range"
git log --no-merges --pretty=format:'%h %s' "$range"
echo
