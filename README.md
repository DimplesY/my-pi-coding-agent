# my-pi-coding-agent

一个小巧、依赖极少的编码 agent，直接构建在
[`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai) 和
[`@earendil-works/pi-agent-core`](https://www.npmjs.com/package/@earendil-works/pi-agent-core)
之上。这是一个学习项目：不依赖 `@earendil-works/pi-coding-agent`，
而是自己动手把它的核心能力（技能发现、系统提示词、工具、agent 主循环）重新实现一遍。
目前已从零实现了 [Agent Skills](https://agentskills.io/specification) 模式：

1. 发现技能目录，只把 `name` + `description` 读进系统提示词。
2. 当任务与某个描述匹配时，让模型调用 `load_skill`。
3. 按加载到的指令执行，读取随附的参考文件，运行随附的脚本。

它不依赖 `@earendil-works/pi-coding-agent`：发现、提示词、工具和 agent 主循环
都由底层包直接拼装而成。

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

## 快速开始

```bash
pnpm install
pnpm dev --list-skills                 # 发现 ./skills + ~/.agents/skills + ...

# 单次执行
pnpm dev "Use the repo-tour skill to tour this repository."

# 交互模式
pnpm dev

# 通过管道传入提示词
echo "Write release notes since HEAD~5 using the changelog skill" | pnpm dev
```

构建并运行编译后的 CLI：

```bash
pnpm build
node dist/cli.js --list-skills
```

## 模型配置

pi-ai 内置的 provider 从环境变量读取凭据。任何 provider 都可以用：

```bash
export ANTHROPIC_API_KEY=...
pnpm dev --model anthropic/claude-sonnet-4-5 "..."
```

不传 `--model` 时，会使用第一个已配置凭据的模型。凭据只来自环境变量；
`pi` CLI 里保存的登录信息不会被导入。

也可以临时注册一个 OpenAI 兼容端点（Ollama、vLLM、LM Studio、网关……），
本项目对本地代理的测试就是这么做的：

```bash
pnpm dev \
  --base-url http://127.0.0.1:3425/v1 \
  --api-key magpie \
  --model auto/deepseek-v4.1-flash \
  "Use the changelog skill to summarize the last three commits."
```

相关环境变量：

| 变量 | 用途 |
| --- | --- |
| `MY_PI_AGENT_MODEL` | 默认模型（`provider/model-id`，或 `--base-url` 下的模型 id） |
| `MY_PI_AGENT_BASE_URL` | 默认的 OpenAI 兼容端点 |
| `MY_PI_AGENT_API_KEY` | 该端点的 API key |
| `MY_PI_AGENT_DIRS` | 额外的技能根目录，用 `:` 分隔 |
| `MY_PI_AGENT_THINKING` | 默认思考等级 |
| `MY_PI_AGENT_DEBUG_PROMPT=1` | 启动时打印生成的系统提示词 |

## 技能

一个技能就是一个包含 `SKILL.md` 的目录：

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

支持的 frontmatter：

- `name`（必填）——小写字母、数字和单个连字符；不超过 64 个字符。
- `description`（必填）——展示给模型、用于路由的文本；不超过 1024 个字符。
- `license`、`compatibility`、`metadata`——可选的元数据。
- `allowed-tools`——可选的列表或字符串，会原样带进加载后的指令中。
- `disable-model-invocation`——把该技能从目录和 `load_skill` 中隐藏；
  仍可通过 `/skill:<name>` 使用。

发现过程是递归的，遇到包含 `SKILL.md` 的目录就停止。重名时保留先发现的技能。
格式有问题的技能会被跳过并给出警告。

默认根目录（项目内优先）：

```text
./skills
./.agents/skills
./.pi/skills
~/.agents/skills
~/.pi/agent/skills
```

传 `--skills <dir>`（可重复）可替换这些根目录。

### 渐进式披露

系统提示词里只有一份紧凑的目录：

```xml
<available_skills>
  <skill name="repo-tour" location="/abs/path/skills/repo-tour/SKILL.md">
    Give a guided tour of a repository. Use when starting in an unfamiliar codebase.
  </skill>
</available_skills>
```

只有模型调用 `load_skill` 时才会从磁盘读取正文，而且每次调用都会重新读取，
因此会话中的改动也会生效。`read_skill_file` 和 `run_skill_script` 会按技能目录
解析路径，并拒绝逃逸到目录之外。

### 聊天命令

| 命令 | 行为 |
| --- | --- |
| `/skills` | 列出已发现的技能、路径和诊断信息 |
| `/skill:<name> [args]` | 强制加载技能正文（即使是隐藏技能）并发送 |
| `/new` | 重置会话 |
| `/help` | 显示命令列表 |
| `/exit` | 退出 |

## 工具

| 工具 | 用途 |
| --- | --- |
| `load_skill` | 懒加载完整的 `SKILL.md` 指令 + 随附文件列表 |
| `read_skill_file` | 读取技能内的参考文件/模板/脚本 |
| `run_skill_script` | 以技能目录为 cwd 运行随附脚本（`bash`、`node`、`python3`……） |
| `read_file` / `list_dir` | 查看工作区 |
| `write_file` / `edit_file` | 创建、覆盖或精确编辑工作区文件 |
| `run_command` | 在工作区运行 shell 命令 |

`--read-only` 会移除所有写操作工具，并拒绝执行脚本。

## 作为库使用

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

`createSkillAgent` 返回的是一个普通的 `pi-agent-core` `Agent`；照常使用
`agent.prompt()`、`agent.steer()`、`agent.followUp()`、`agent.abort()`、`agent.reset()`
和 `agent.subscribe()` 即可。

### pi 各包用在哪里

- **pi-ai** —— 用 `builtinModels()` / `createProvider()` 构建 provider 集合，
  用 `Models.streamSimple` 作为 agent 的 `StreamFn`，以及 pi-ai 的消息/模型类型。
- **pi-agent-core** —— `Agent` 负责会话记录、工具执行、队列、重试和事件流
  （`message_update`、`tool_execution_*`、`agent_end`……）。
- **pi-schema** —— 为每个工具的 `parameters` 提供带类型的 JSON Schema 构建器。

## 测试

```bash
pnpm test
```

端到端测试使用 pi-ai 内置的 **faux provider**，因此不需要 API key。它会编排一个模型：
先调用 `load_skill`，再读随附的参考文件，然后运行随附的 shell 脚本，最后断言工具调用
顺序、输出，以及指令正文从未出现在系统提示词里。第二个测试验证技能路径穿越会被拒绝。

## 安全说明

- 工具以 agent 进程的权限运行。`run_command` 是真正的 shell。
- 路径守卫能阻止 `../` 逃逸，但**不是**沙箱：符号链接和任意命令不在防护范围内。
  不可信的技能请放在容器或虚拟机里运行，并在使用前审查 `scripts/`。
- 没有交互式审批界面。如果需要人工确认写操作，可在 `Agent` 上用 `beforeToolCall` 添加。
- `disable-model-invocation` 只是路由提示，不是访问控制边界。

## 项目结构

```text
src/
  skills.ts     frontmatter 解析、发现、SkillRegistry（懒加载）
  tools.ts      面向 skills + 工作区的 pi-agent-core 工具
  agent.ts      系统提示词构建与 Agent 装配
  providers.ts  内置 pi-ai provider + 自定义 OpenAI 兼容端点
  cli.ts        参数解析、REPL、流式渲染
  index.ts      库导出
skills/
  repo-tour/    带 shell 脚本的示例技能
  changelog/    带参考文件和脚本的示例技能
test/
  skills.test.ts
  agent.test.ts
```
