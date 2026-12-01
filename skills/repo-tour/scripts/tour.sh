#!/usr/bin/env bash
# 快速了解仓库结构。在技能目录下运行；工作区路径来自
# SKILL_WORKSPACE（由 run_skill_script 工具设置）。
set -euo pipefail

root="${SKILL_WORKSPACE:-$(pwd)}"
cd "$root"

echo "== Workspace =="
pwd
echo

echo "== Top-level entries =="
ls -1A | grep -v '^node_modules$' | head -40
echo

if [[ -f package.json ]]; then
  echo "== package.json scripts =="
  node -e 'const p=require("./package.json"); console.log(p.name ?? "(unnamed)", p.version ?? ""); for (const [k,v] of Object.entries(p.scripts ?? {})) console.log(`  ${k}: ${v}`)' 2>/dev/null || sed -n '1,60p' package.json
  echo
fi

if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "== Recent commits =="
  git log --oneline -8
  echo
  echo "== Working tree =="
  git status --short | head -20
else
  echo "(not a git repository)"
fi
