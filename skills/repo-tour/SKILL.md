---
name: repo-tour
description: Give a guided tour of a repository before making changes. Use when starting work in an unfamiliar codebase, when asked what a project does or how it is organized, or when you need to find the entry points, scripts, and recent changes.
license: MIT
metadata:
  author: my-pi-coding-agent
  version: "1.0"
---

# Repo tour

Orient yourself before editing anything. Run the bundled script first:

```
run_skill_script(skill="repo-tour", script="scripts/tour.sh")
```

It prints the top-level layout, package scripts, and the last few commits.

Then, based on the output:

1. Read the manifest (`package.json`, `pyproject.toml`, `Cargo.toml`, ...) to learn the scripts and entry points.
2. Find the main entry file and read it with `read_file`.
3. Read the README (or docs index) for the intended workflow.
4. List the test directory and note how tests are run.

Finish with a short report:

- What the project does (one or two sentences).
- The key directories and their responsibilities.
- How to run, test, and lint it.
- The three most important files to read next.

Do not modify files during a tour unless the user asks. Prefer `list_dir` over dumping whole directories; read files in ranges when they are long.
