#!/usr/bin/env bash
# 收集用于发布说明的提交。用法：collect-changes.sh [range]
# 在技能目录下运行；仓库路径来自 SKILL_WORKSPACE。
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
