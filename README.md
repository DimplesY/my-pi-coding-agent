# skill-agent

A small, dependency-light coding agent built directly on
[`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai) and
[`@earendil-works/pi-agent-core`](https://www.npmjs.com/package/@earendil-works/pi-agent-core).
It implements the [Agent Skills](https://agentskills.io/specification) pattern from scratch:

1. Discover skill directories and read only `name` + `description` into the system prompt.
2. Let the model call `load_skill` when a task matches a description.
3. Follow the loaded instructions, read bundled references, and execute bundled scripts.

No `@earendil-works/pi-coding-agent` dependency: the discovery, prompt, tools, and agent
loop are wired together with the low-level packages.

```
                       ┌──────────────────────────────┐
  SKILL.md files ─────▶│ SkillRegistry                │
  (frontmatter only)   │ name · description · path    │──▶ system prompt catalog
                       │ lazy body cache              │
                       └──────────────┬───────────────┘
                                      │ load_skill / read_skill_file / run_skill_script
                                      ▼
  user ──▶ Agent (pi-agent-core) ──▶ provider stream (pi-ai Models.streamSimple)
                    │
                    ├─ tool calls ──▶ workspace tools (read/write/edit/list/command)
                    └─ events ─────▶ CLI renderer
```

## Quick start

```bash
pnpm install
pnpm dev --list-skills                 # discover ./skills + ~/.agents/skills + ...

# One-shot
pnpm dev "Use the repo-tour skill to tour this repository."

# Interactive
pnpm dev

# Pipe a prompt
echo "Write release notes since HEAD~5 using the changelog skill" | pnpm dev
```

Build and run the compiled CLI:

```bash
pnpm build
node dist/cli.js --list-skills
```

## Model setup

Built-in pi-ai providers read credentials from the environment. Any provider works:

```bash
export ANTHROPIC_API_KEY=...
pnpm dev --model anthropic/claude-sonnet-4-5 "..."
```

Without `--model`, the first model with configured credentials is used. Credentials come from
environment variables; the stored logins used by the `pi` CLI are not imported.

An OpenAI-compatible endpoint (Ollama, vLLM, LM Studio, a gateway, …) can be registered
on the fly. This is also how the project is tested against a local proxy:

```bash
pnpm dev \
  --base-url http://127.0.0.1:3425/v1 \
  --api-key magpie \
  --model auto/deepseek-v4.1-flash \
  "Use the changelog skill to summarize the last three commits."
```

Relevant environment variables:

| Variable | Purpose |
| --- | --- |
| `SKILL_AGENT_MODEL` | Default model (`provider/model-id`, or the id for `--base-url`) |
| `SKILL_AGENT_BASE_URL` | Default OpenAI-compatible endpoint |
| `SKILL_AGENT_API_KEY` | API key for that endpoint |
| `SKILL_AGENT_DIRS` | Extra skill roots, `:`-separated |
| `SKILL_AGENT_THINKING` | Default thinking level |
| `SKILL_AGENT_DEBUG_PROMPT=1` | Print the generated system prompt at startup |

## Skills

A skill is a directory with a `SKILL.md`:

```text
skills/repo-tour/
├── SKILL.md
└── scripts/
    └── tour.sh
```

```markdown
---
name: repo-tour
description: Give a guided tour of a repository. Use when starting in an unfamiliar codebase.
allowed-tools: read_file, run_skill_script
metadata:
  version: "1.0"
---

# Repo tour

Run `run_skill_script(skill="repo-tour", script="scripts/tour.sh")`, then ...
```

Supported frontmatter:

- `name` (required) — lowercase letters, digits, single hyphens; ≤ 64 chars.
- `description` (required) — routing text shown to the model; ≤ 1024 chars.
- `license`, `compatibility`, `metadata` — optional metadata.
- `allowed-tools` — optional list/string, passed through in the loaded instructions.
- `disable-model-invocation` — hide the skill from the catalog and from `load_skill`;
  it remains available through `/skill:<name>`.

Discovery is recursive and stops at a directory containing `SKILL.md`. Duplicate names keep
the first discovered skill. Malformed skills are skipped with a warning.

Default roots (project first):

```text
./skills
./.agents/skills
./.pi/skills
~/.agents/skills
~/.pi/agent/skills
```

Pass `--skills <dir>` (repeatable) to replace them.

### Progressive disclosure

The system prompt contains only a compact catalog:

```xml
<available_skills>
  <skill name="repo-tour" location="/abs/path/skills/repo-tour/SKILL.md">
    Give a guided tour of a repository. Use when starting in an unfamiliar codebase.
  </skill>
</available_skills>
```

The body is read from disk only when the model calls `load_skill`, and re-read on every call
so edits during a session are picked up. `read_skill_file` and `run_skill_script` resolve paths
against the skill directory and refuse to escape it.

### Chat commands

| Command | Behavior |
| --- | --- |
| `/skills` | List discovered skills, paths, and diagnostics |
| `/skill:<name> [args]` | Force-load a skill body (even a hidden one) and send it |
| `/new` | Reset the conversation |
| `/help` | Show the command list |
| `/exit` | Quit |

## Tools

| Tool | Purpose |
| --- | --- |
| `load_skill` | Lazy-load full `SKILL.md` instructions + bundled file list |
| `read_skill_file` | Read a reference/template/script inside a skill |
| `run_skill_script` | Run a bundled script with the skill dir as cwd (`bash`, `node`, `python3`, …) |
| `read_file` / `list_dir` | Inspect the workspace |
| `write_file` / `edit_file` | Create, overwrite, or exact-edit workspace files |
| `run_command` | Run a shell command in the workspace |

`--read-only` removes the mutating tools and refuses script execution.

## Using it as a library

```ts
import { createSkillAgent } from "./src/index.js";
import { createDefaultModels, resolveModel } from "./src/index.js";
import { SkillRegistry } from "./src/index.js";

const skills = await SkillRegistry.discover({ cwd: process.cwd() });
const models = createDefaultModels();
const model = await resolveModel(models, "anthropic/claude-sonnet-4-5");

const { agent, systemPrompt, tools } = createSkillAgent({
  workspace: process.cwd(),
  skills,
  models,
  model,
  thinkingLevel: "medium",
  onEvent: (event) => console.log(event.type),
});

await agent.prompt("Use the repo-tour skill.");
```

`createSkillAgent` returns a plain `pi-agent-core` `Agent`; use
`agent.prompt()`, `agent.steer()`, `agent.followUp()`, `agent.abort()`, `agent.reset()`,
and `agent.subscribe()` as usual.

### Where the pi packages are used

- **pi-ai** — `builtinModels()` / `createProvider()` for the provider collection,
  `Models.streamSimple` as the agent's `StreamFn`, and pi-ai message/model types.
- **pi-agent-core** — `Agent` owns the transcript, tool execution, queues, retries, and event
  stream (`message_update`, `tool_execution_*`, `agent_end`, …).
- **pi-schema** — typed JSON-Schema builders for each tool's `parameters`.

## Tests

```bash
pnpm test
```

The end-to-end test uses pi-ai's built-in **faux provider**, so no API key is needed. It scripts a
model that calls `load_skill`, reads a bundled reference, and runs a bundled shell script, then
asserts the tool order, outputs, and that the instruction body never appeared in the system prompt.
A second test verifies skill path traversal is rejected.

## Security notes

- Tools run with the permissions of the agent process. `run_command` is a real shell.
- The path guards prevent `../` escapes but are **not** a sandbox: symlinks and arbitrary commands
  are out of scope. Run untrusted skills in a container or VM, and review `scripts/` before use.
- There is no interactive approval UI. Add one with `beforeToolCall` on the `Agent` if you need
  human confirmation for mutating tools.
- `disable-model-invocation` is a routing hint, not an access-control boundary.

## Project layout

```text
src/
  skills.ts     frontmatter parsing, discovery, SkillRegistry (lazy loading)
  tools.ts      pi-agent-core tools for skills + workspace
  agent.ts      system-prompt builder and Agent wiring
  providers.ts  built-in pi-ai providers + custom OpenAI-compatible endpoint
  cli.ts        arg parsing, REPL, streaming renderer
  index.ts      library exports
skills/
  repo-tour/    example skill with a shell script
  changelog/    example skill with a reference + script
test/
  skills.test.ts
  agent.test.ts
```
# pi-skill-agent
