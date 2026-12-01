---
name: changelog
description: Turn git history into user-facing release notes or a changelog entry. Use when asked to write release notes, summarize changes since a tag or date, or prepare a changelog section for a release.
license: MIT
metadata:
  author: my-pi-coding-agent
  version: "1.0"
---

# Changelog

Write release notes for humans, not a raw commit dump.

1. Collect the changes. If the user gave a range, pass it as the first argument:
   `run_skill_script(skill="changelog", script="scripts/collect-changes.sh", args=["v1.2.0..HEAD"])`.
   Otherwise the script uses the latest tag (or the last 20 commits when no tag exists).
2. Read `references/format.md` with `read_skill_file` and follow that format exactly.
3. Group commits by impact: breaking changes, features, fixes, documentation, internal.
4. Rewrite each entry from the user's point of view. Drop noise such as formatting-only commits,
   version bumps, and merge commits. Never invent a change that is not in the history.
5. Mention the contributor only when the commit already contains attribution.

Deliver the notes in a fenced Markdown block. If the range is unclear or the repo has no
commits, say so instead of guessing.
