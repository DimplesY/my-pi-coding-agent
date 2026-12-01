import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { Agent, type AgentEvent, type AgentTool, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import type { SkillRegistry } from "./skills.js";
import { createSkillTools } from "./tools.js";

export interface CreateSkillAgentOptions {
	/** 文件与命令工具使用的工作区。 */
	workspace: string;
	skills: SkillRegistry;
	/** 来自 pi-ai 的 `Models` 集合；这里只用到 `streamSimple`。 */
	models: Pick<Models, "streamSimple">;
	model: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	readOnly?: boolean;
	/** 追加到生成系统提示词末尾的额外指令。 */
	extraInstructions?: string;
	sessionId?: string;
	onEvent?: (event: AgentEvent) => void;
}

export interface SkillAgent {
	agent: Agent;
	/** 生成的系统提示词（便于调试 / 记录日志）。 */
	systemPrompt: string;
	tools: AgentTool<any>[];
}

/**
 * 构建一个 pi-agent-core Agent，接上 pi-ai 的 `Models.streamSimple`，
 * 并在系统提示词里放入技能目录，同时配上用于懒加载的技能工具。
 */
export function createSkillAgent(options: CreateSkillAgentOptions): SkillAgent {
	const workspace = path.resolve(options.workspace);
	const tools = createSkillTools({
		workspace,
		skills: options.skills,
		readOnly: options.readOnly,
	});
	const systemPrompt = buildSystemPrompt({
		workspace,
		skills: options.skills,
		readOnly: options.readOnly,
		extraInstructions: options.extraInstructions,
	});

	const agent = new Agent({
		initialState: {
			systemPrompt,
			model: options.model,
			thinkingLevel: options.thinkingLevel ?? "off",
			tools,
		},
		// StreamFn 约定：agent 传入的是已归一化的会话记录。
		streamFn: (model, context, streamOptions) => options.models.streamSimple(model, context, streamOptions),
		sessionId: options.sessionId ?? randomUUID(),
		toolExecution: "sequential",
	});

	if (options.onEvent) {
		agent.subscribe((event) => options.onEvent?.(event));
	}

	return { agent, systemPrompt, tools };
}

export function buildSystemPrompt(options: {
	workspace: string;
	skills: SkillRegistry;
	readOnly?: boolean;
	extraInstructions?: string;
}): string {
	const readOnly = options.readOnly === true;
	const visibleCount = options.skills.modelVisibleSkills.length;
	const hiddenCount = options.skills.skills.length - visibleCount;

	const lines = [
		"You are a coding agent with Agent Skills. Skills are directories containing a SKILL.md with instructions,",
		"references, and scripts. Only skill names and descriptions are loaded now; load a skill's instructions",
		"when a task matches it.",
		"",
		"# Workspace",
		`- Working directory: ${options.workspace}`,
		"- read_file, write_file, edit_file, list_dir, and run_command resolve paths inside the workspace.",
		`- Platform: ${process.platform}. Current date: ${new Date().toISOString().slice(0, 10)}.`,
	];
	if (readOnly) {
		lines.push("- This session is READ-ONLY: write, edit, command, and skill-script tools are disabled.");
	}

	lines.push(
		"",
		"# Skills",
		`The catalog below lists ${visibleCount} model-invocable skill(s).${hiddenCount > 0 ? ` ${hiddenCount} hidden skill(s) are available only through the /skill:<name> command.` : ""}`,
		options.skills.catalogPrompt(),
		"",
		"Skill workflow:",
		"1. Match the task against the descriptions. If one fits, call `load_skill` BEFORE doing the work.",
		"2. Follow the loaded instructions. Paths in a skill are relative to its directory; use `read_skill_file`.",
		"3. Run bundled programs with `run_skill_script`; it sets the skill directory as cwd.",
		"4. If instructions reference a file, read it rather than guessing. If no skill fits, work directly.",
		"5. Never invent skill names. If `load_skill` fails, say so and continue without that skill.",
		"",
		"# Tools",
		"- `load_skill` — load full instructions for one skill.",
		"- `read_skill_file` — read a bundled reference/template/script.",
		readOnly
			? "- `run_skill_script`, `write_file`, `edit_file`, and `run_command` are disabled in this session."
			: "- `run_skill_script` — execute a bundled script (.sh, .js, .ts, .py, ...).",
		"- `read_file`, `list_dir` — inspect the workspace.",
		readOnly ? "" : "- `write_file`, `edit_file`, `run_command` — modify and test the workspace.",
		"",
		"# Working style",
		"- Keep tool output small: read ranges, list directories, and avoid dumping large files.",
		"- Prefer exact edits. After code changes, run the relevant check or test when possible.",
		"- Report what you did, which skill you used, and anything you could not verify.",
	);

	if (options.extraInstructions?.trim()) {
		lines.push("", "# Additional instructions", options.extraInstructions.trim());
	}

	return lines.join("\n");
}
