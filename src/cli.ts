#!/usr/bin/env node
import * as path from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import type { AgentEvent, Agent, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { createSkillAgent } from "./agent.js";
import { createDefaultModels, registerCustomEndpoint, resolveModel } from "./providers.js";
import { SkillRegistry } from "./skills.js";

const HELP = `skill-agent — a pi-ai + pi-agent-core agent that loads Agent Skills on demand

Usage:
  skill-agent [options] [prompt]

Options:
  -s, --skills <dir>      Skill root to scan (repeatable). Replaces the default roots:
                          ./skills, ./.agents/skills, ./.pi/skills, ~/.agents/skills,
                          ~/.pi/agent/skills
      --list-skills       Print discovered skills and exit
      --model <p/m>       Model as provider/model-id (default: first model with credentials)
      --base-url <url>    Register an OpenAI-compatible endpoint (provider "custom")
      --api-key <key>     API key for --base-url (or SKILL_AGENT_API_KEY)
      --thinking <level>  off | minimal | low | medium | high | xhigh | max
      --read-only         Disable write/edit/command/skill-script tools
      --cwd <dir>         Workspace directory (default: current directory)
  -h, --help              Show this help

Environment:
  SKILL_AGENT_DIRS        Extra skill roots (path-delimiter separated)
  SKILL_AGENT_MODEL       Default model
  SKILL_AGENT_BASE_URL    Default OpenAI-compatible endpoint
  SKILL_AGENT_API_KEY     API key for that endpoint
  ANTHROPIC_API_KEY / OPENAI_API_KEY / ...  Built-in provider credentials

Chat commands:
  /skills                 List discovered skills
  /skill:<name> [args]    Force-load a skill and send args as the request
  /new                    Reset the conversation
  /help                   Show commands
  /exit                   Quit
`;

interface CliOptions {
	cwd: string;
	skills?: string[];
	listSkills: boolean;
	model?: string;
	baseUrl?: string;
	apiKey?: string;
	thinking?: ThinkingLevel;
	readOnly: boolean;
	prompt?: string;
}

async function main(): Promise<void> {
	const options = parseCliOptions(process.argv.slice(2));
	const cwd = path.resolve(options.cwd);
	const registry = await SkillRegistry.discover({ cwd, dirs: options.skills });
	reportDiagnostics(registry);

	if (options.listSkills) {
		printSkills(registry);
		return;
	}

	const models = createDefaultModels();
	const baseUrl = options.baseUrl ?? process.env.SKILL_AGENT_BASE_URL;
	const modelSpec = options.model ?? process.env.SKILL_AGENT_MODEL;
	const model = baseUrl
		? registerCustomEndpoint(models, {
				model: modelSpec ?? requireCustomModel(),
				baseUrl,
				apiKey: options.apiKey ?? process.env.SKILL_AGENT_API_KEY,
			})
		: await resolveModel(models, modelSpec);

	const { agent, systemPrompt } = createSkillAgent({
		workspace: cwd,
		skills: registry,
		models,
		model,
		thinkingLevel: options.thinking,
		readOnly: options.readOnly,
	});

	subscribeRenderer(agent);

	if (options.prompt?.trim()) {
		await sendPrompt(agent, registry, options.prompt.trim());
		if (!stdout.isTTY) {
			return;
		}
	}

	if (!stdout.isTTY) {
		const piped = await readStdin();
		if (!piped.trim()) {
			throw new Error("No prompt supplied on stdin.");
		}
		await sendPrompt(agent, registry, piped.trim());
		return;
	}

	stdout.write(
		`${style.bold("skill-agent")} · ${model.provider}/${model.id} · ${registry.modelVisibleSkills.length} skill(s)\n` +
			`${style.dim(`workspace: ${cwd}  ·  /skills for list, /help for commands`)}\n\n`,
	);
	if (process.env.SKILL_AGENT_DEBUG_PROMPT === "1") {
		stdout.write(`${style.dim(systemPrompt)}\n\n`);
	}

	await repl(agent, registry);
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of stdin) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function requireCustomModel(): string {
	throw new Error("--base-url requires --model (the model id served by that endpoint) or SKILL_AGENT_MODEL");
}

async function repl(agent: Agent, registry: SkillRegistry): Promise<void> {
	const rl = createInterface({ input: stdin, output: stdout });
	rl.on("SIGINT", () => {
		if (agent.state.isStreaming) {
			agent.abort();
			return;
		}
		rl.close();
	});

	try {
		for (;;) {
			let line: string;
			try {
				line = await rl.question(style.cyan("› "));
			} catch {
				break;
			}
			const input = line.trim();
			if (!input) {
				continue;
			}
			if (input === "/exit" || input === "/quit") {
				break;
			}
			if (input === "/help") {
				stdout.write(HELP);
				continue;
			}
			if (input === "/skills") {
				printSkills(registry);
				continue;
			}
			if (input === "/new") {
				agent.reset();
				stdout.write(style.dim("Conversation reset.\n"));
				continue;
			}

			const skillCommand = /^\/skill:([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+([\s\S]*))?$/.exec(input);
			if (skillCommand) {
				const [, name, args] = skillCommand;
				try {
					const skill = await registry.load(name ?? "", { force: true });
					const request = args?.trim() || "Follow the loaded skill instructions.";
					await sendPrompt(
						agent,
						registry,
						`The user explicitly loaded skill "${skill.name}".\n\nInstructions:\n${skill.body.trim()}\n\nUser request:\n${request}`,
					);
				} catch (error) {
					renderError(errorMessage(error));
				}
				continue;
			}

			await sendPrompt(agent, registry, input);
		}
	} finally {
		rl.close();
	}
}

async function sendPrompt(agent: Agent, registry: SkillRegistry, prompt: string): Promise<void> {
	// A /skill:name input is also accepted in one-shot and piped mode.
	const forced = /^\/skill:([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s+([\s\S]*))?$/.exec(prompt.trim());
	let text = prompt;
	if (forced) {
		const [, name, args] = forced;
		const skill = await registry.load(name ?? "", { force: true });
		text = `The user explicitly loaded skill "${skill.name}".\n\nInstructions:\n${skill.body.trim()}\n\nUser request:\n${args?.trim() || "Follow the loaded skill instructions."}`;
	}
	try {
		await agent.prompt(text);
	} catch (error) {
		renderError(errorMessage(error));
	}
}

function subscribeRenderer(agent: Agent): void {
	let atLineStart = true;
	const track = (value: string) => {
		stdout.write(value);
		atLineStart = value.endsWith("\n");
	};

	agent.subscribe((event: AgentEvent) => {
		switch (event.type) {
			case "message_update": {
				const update = event.assistantMessageEvent;
				if (update.type === "text_delta") {
					track(update.delta);
				}
				break;
			}
			case "message_end": {
				if (event.message.role === "assistant" && !atLineStart) {
					track("\n");
				}
				break;
			}
			case "tool_execution_start": {
				if (!atLineStart) {
					track("\n");
				}
				const args = summarizeArgs(event.args);
				stdout.write(`${style.dim("•")} ${style.bold(event.toolName)}${args ? ` ${style.dim(args)}` : ""}\n`);
				break;
			}
			case "tool_execution_end": {
				const status = event.isError ? style.red("failed") : style.green("ok");
				const duration = event.durationMs !== undefined ? ` ${style.dim(`${event.durationMs}ms`)}` : "";
				const preview = resultPreview(event.result);
				stdout.write(`${style.dim("  ↳")} ${status}${duration}${preview ? `\n${preview}` : ""}\n`);
				break;
			}
			case "agent_end": {
				if (!atLineStart) {
					track("\n");
				}
				if (agent.state.errorMessage) {
					renderError(agent.state.errorMessage);
				}
				break;
			}
			default:
				break;
		}
	});
}

function summarizeArgs(args: unknown): string {
	if (args === undefined || args === null) {
		return "";
	}
	let text: string;
	try {
		text = JSON.stringify(args);
	} catch {
		text = String(args);
	}
	if (text.length > 160) {
		text = `${text.slice(0, 157)}…`;
	}
	return text;
}

function resultPreview(result: unknown): string {
	const content = (result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
	if (!Array.isArray(content)) {
		return "";
	}
	const text = content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n")
		.trim();
	if (!text) {
		return "";
	}
	const lines = text.split("\n");
	const preview = lines.slice(0, 6).join("\n");
	const more = lines.length > 6 ? `\n  ${style.dim(`… ${lines.length - 6} more line(s)`)}` : "";
	return preview
		.split("\n")
		.map((line) => `  ${style.dim("│")} ${line}`)
		.join("\n") + more;
}

function printSkills(registry: SkillRegistry): void {
	if (registry.skills.length === 0) {
		stdout.write(
			`No skills found. Scanned:\n${registry.roots.map((root) => `  - ${root}`).join("\n") || "  (no existing roots)"}\n`,
		);
		return;
	}
	stdout.write(`${style.bold(`${registry.skills.length} skill(s)`)}\n`);
	for (const skill of registry.skills) {
		const flags = [
			skill.frontmatter.disableModelInvocation ? style.yellow("model-invocation disabled") : undefined,
			skill.frontmatter.allowedTools?.length ? `tools: ${skill.frontmatter.allowedTools.join(", ")}` : undefined,
		].filter(Boolean);
		stdout.write(`\n  ${style.bold(skill.name)}${flags.length ? ` ${style.dim(`(${flags.join("; ")})`)}` : ""}\n`);
		stdout.write(`    ${skill.description}\n`);
		stdout.write(`    ${style.dim(skill.filePath)}\n`);
	}
	stdout.write("\n");
}

function reportDiagnostics(registry: SkillRegistry): void {
	for (const diagnostic of registry.diagnostics) {
		const prefix = diagnostic.level === "error" ? style.red("error") : style.yellow("warning");
		process.stderr.write(`${prefix}: ${diagnostic.message} (${diagnostic.path})\n`);
	}
}

function parseCliOptions(argv: string[]): CliOptions {
	let parsed;
	try {
		parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			options: {
				cwd: { type: "string" },
				skills: { type: "string", short: "s", multiple: true },
				"list-skills": { type: "boolean" },
				model: { type: "string" },
				"base-url": { type: "string" },
				"api-key": { type: "string" },
				thinking: { type: "string" },
				"read-only": { type: "boolean" },
				help: { type: "boolean", short: "h" },
			},
		});
	} catch (error) {
		process.stderr.write(`${errorMessage(error)}\n\n${HELP}`);
		process.exit(2);
	}

	if (parsed.values.help) {
		stdout.write(HELP);
		process.exit(0);
	}

	const thinking = parsed.values.thinking ?? process.env.SKILL_AGENT_THINKING;
	const allowedThinking = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	if (thinking !== undefined && !allowedThinking.includes(thinking)) {
		throw new Error(`Invalid --thinking "${thinking}". Expected one of: ${allowedThinking.join(", ")}`);
	}

	return {
		cwd: parsed.values.cwd ?? process.cwd(),
		skills: parsed.values.skills,
		listSkills: parsed.values["list-skills"] === true,
		model: parsed.values.model,
		baseUrl: parsed.values["base-url"],
		apiKey: parsed.values["api-key"],
		thinking: thinking as ThinkingLevel | undefined,
		readOnly: parsed.values["read-only"] === true,
		prompt: parsed.positionals.join(" ").trim() || undefined,
	};
}

const useColor = Boolean(stdout.isTTY) && !process.env.NO_COLOR;
const paint = (code: string) => (value: string) => (useColor ? `\x1b[${code}m${value}\x1b[0m` : value);
const style = {
	bold: paint("1"),
	dim: paint("2"),
	cyan: paint("36"),
	green: paint("32"),
	red: paint("31"),
	yellow: paint("33"),
};

function renderError(message: string): void {
	process.stderr.write(`${style.red("error")}: ${message}\n`);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

main().catch((error) => {
	renderError(errorMessage(error));
	process.exitCode = 1;
});
