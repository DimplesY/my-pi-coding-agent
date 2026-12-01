import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir, readdir, stat, access } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { readSkillFile, resolveInside, type LoadedSkill, type Skill, type SkillRegistry } from "./skills.js";

const MAX_TEXT_OUTPUT = 40_000;
const MAX_READ_BYTES = 512_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 10 * 60_000;

export interface ToolContext {
	workspace: string;
	skills: SkillRegistry;
	/** Omit write/edit/command tools and refuse script execution. */
	readOnly?: boolean;
}

type Details = Record<string, unknown>;
type ToolResult = AgentToolResult<Details>;

export function createSkillTools(context: ToolContext): AgentTool<any>[] {
	const workspace = path.resolve(context.workspace);
	const tools: AgentTool<any>[] = [
		createLoadSkillTool(context),
		createReadSkillFileTool(context),
		createReadFileTool(workspace),
		createListDirTool(workspace),
	];

	if (context.readOnly !== true) {
		tools.push(
			createWriteFileTool(workspace),
			createEditFileTool(workspace),
			createRunCommandTool(workspace),
			createRunSkillScriptTool(context),
		);
	}

	return tools;
}

// ---------------------------------------------------------------------------
// Skill tools (the dynamic loading / execution path)
// ---------------------------------------------------------------------------

const loadSkillParameters = obj({
	name: str({
		description: "Exact skill name from the <available_skills> catalog",
	}),
});

function createLoadSkillTool(context: ToolContext): AgentTool<typeof loadSkillParameters> {
	return {
		name: "load_skill",
		label: "Load skill",
		description:
			"Load a skill's full instructions by name. Call this before following a skill. Returns the SKILL.md body and the list of bundled files. Loading is cheap; do it whenever a task matches a skill description.",
		parameters: loadSkillParameters,
		execute: async (_toolCallId, params): Promise<ToolResult> => {
			try {
				const skill = await context.skills.load(params.name);
				return ok(formatLoadedSkill(skill), {
					skill: skill.name,
					directory: skill.baseDir,
					resources: skill.resources,
				});
			} catch (error) {
				return fail(errorMessage(error));
			}
		},
	};
}

const readSkillFileParameters = obj({
	skill: str({ description: "Skill name" }),
	path: str({ description: "File path relative to the skill directory, e.g. references/formats.md" }),
});

function createReadSkillFileTool(context: ToolContext): AgentTool<typeof readSkillFileParameters> {
	return {
		name: "read_skill_file",
		label: "Read skill file",
		description:
			"Read a file bundled with a skill (references, templates, scripts). Paths are relative to the skill directory.",
		parameters: readSkillFileParameters,
		execute: async (_toolCallId, params): Promise<ToolResult> => {
			try {
				const skill = getSkill(context, params.skill);
				const { content, absolutePath } = await readSkillFile(skill, params.path);
				if (Buffer.byteLength(content) > MAX_READ_BYTES) {
					return fail(`File is too large to read (${Buffer.byteLength(content)} bytes; limit ${MAX_READ_BYTES})`);
				}
				return ok(`File: ${absolutePath}\n\n${content}`, { skill: skill.name, path: params.path });
			} catch (error) {
				return fail(errorMessage(error));
			}
		},
	};
}

const runSkillScriptParameters = obj({
	skill: str({ description: "Skill name" }),
	script: str({ description: "Script path relative to the skill directory, e.g. scripts/extract.sh" }),
	args: opt(arr(str(), { description: "Arguments passed to the script" })),
	timeout_ms: opt(int({ description: "Timeout in milliseconds (default 60000)", minimum: 1_000, maximum: MAX_TIMEOUT_MS })),
});

function createRunSkillScriptTool(context: ToolContext): AgentTool<typeof runSkillScriptParameters> {
	return {
		name: "run_skill_script",
		label: "Run skill script",
		description:
			"Execute a script bundled with a skill. Runs with the skill directory as cwd. The interpreter is picked from the extension: .sh/.bash -> bash, .js/.mjs/.cjs/.ts -> node, .py -> python3, otherwise the file is executed directly.",
		parameters: runSkillScriptParameters,
		execute: async (_toolCallId, params, signal): Promise<ToolResult> => {
			if (context.readOnly) {
				return fail("Script execution is disabled in read-only mode");
			}
			try {
				const skill = getSkill(context, params.skill);
				const scriptPath = resolveInside(skill.baseDir, params.script);
				await access(scriptPath, fsConstants.F_OK);
				if (!(await stat(scriptPath)).isFile()) {
					return fail(`${params.script} is not a file`);
				}

				const args = params.args ?? [];
				const [command, commandArgs] = interpreterFor(scriptPath, args);
				const result = await runProcess({
					command,
					args: commandArgs,
					cwd: skill.baseDir,
					timeoutMs: clampTimeout(params.timeout_ms),
					signal,
					env: {
						...process.env,
						SKILL_NAME: skill.name,
						SKILL_DIR: skill.baseDir,
						SKILL_WORKSPACE: context.workspace,
					},
				});

				const summary = `$ ${[command, ...commandArgs].map(quoteForDisplay).join(" ")}\n${formatProcessResult(result, params.timeout_ms)}`;
				const isError = result.timedOut || result.exitCode !== 0;
				return { content: [{ type: "text", text: summary }], details: { skill: skill.name, script: params.script, ...result }, ...(isError ? { isError: true } : {}) };
			} catch (error) {
				return fail(errorMessage(error));
			}
		},
	};
}

// ---------------------------------------------------------------------------
// Workspace tools
// ---------------------------------------------------------------------------

const readFileParameters = obj({
	path: str({ description: "File path, relative to the workspace or absolute inside it" }),
	offset: opt(int({ description: "First line to read (1-based)", minimum: 1 })),
	limit: opt(int({ description: "Maximum number of lines to read", minimum: 1, maximum: 5_000 })),
});

function createReadFileTool(workspace: string): AgentTool<typeof readFileParameters> {
	return {
		name: "read_file",
		label: "Read file",
		description: "Read a UTF-8 text file from the workspace, optionally a line range.",
		parameters: readFileParameters,
		execute: async (_toolCallId, params): Promise<ToolResult> => {
			try {
				const filePath = resolveInside(workspace, params.path);
				const buffer = await readFile(filePath);
				if (buffer.includes(0)) {
					return fail(`${params.path} looks like a binary file`);
				}
				const text = buffer.toString("utf8");
				const lines = text.split("\n");
				const offset = Math.min((params.offset ?? 1) - 1, lines.length);
				const limit = params.limit ?? 2_000;
				const slice = lines.slice(offset, offset + limit);
				const header = `File: ${filePath} (lines ${offset + 1}-${offset + slice.length} of ${lines.length})`;
				return ok(truncate(`${header}\n\n${slice.join("\n")}`), { path: filePath, lines: lines.length });
			} catch (error) {
				return fail(errorMessage(error));
			}
		},
	};
}

const listDirParameters = obj({
	path: opt(str({ description: "Directory path, relative to the workspace (default: workspace root)" })),
});

function createListDirTool(workspace: string): AgentTool<typeof listDirParameters> {
	return {
		name: "list_dir",
		label: "List directory",
		description: "List the entries of a workspace directory. Directory names end with /.",
		parameters: listDirParameters,
		execute: async (_toolCallId, params): Promise<ToolResult> => {
			try {
				const directory = resolveInside(workspace, params.path ?? ".");
				const entries = await readdir(directory, { withFileTypes: true });
				const lines = entries
					.filter((entry) => !entry.name.startsWith("."))
					.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
					.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
				return ok(`Directory: ${directory}\n${lines.join("\n") || "(empty)"}`, { path: directory, count: lines.length });
			} catch (error) {
				return fail(errorMessage(error));
			}
		},
	};
}

const writeFileParameters = obj({
	path: str({ description: "File path, relative to the workspace" }),
	content: str({ description: "Full file content to write" }),
});

function createWriteFileTool(workspace: string): AgentTool<typeof writeFileParameters> {
	return {
		name: "write_file",
		label: "Write file",
		description: "Create or overwrite a text file in the workspace. Parent directories are created.",
		parameters: writeFileParameters,
		execute: async (_toolCallId, params): Promise<ToolResult> => {
			try {
				const filePath = resolveInside(workspace, params.path);
				await mkdir(path.dirname(filePath), { recursive: true });
				await writeFile(filePath, params.content, "utf8");
				return ok(`Wrote ${Buffer.byteLength(params.content)} bytes to ${filePath}`, { path: filePath });
			} catch (error) {
				return fail(errorMessage(error));
			}
		},
	};
}

const editFileParameters = obj({
	path: str({ description: "File path, relative to the workspace" }),
	old_text: str({ description: "Exact text to replace; must be unique unless replace_all is true" }),
	new_text: str({ description: "Replacement text" }),
	replace_all: opt(bool({ description: "Replace every occurrence instead of requiring a unique match" })),
});

function createEditFileTool(workspace: string): AgentTool<typeof editFileParameters> {
	return {
		name: "edit_file",
		label: "Edit file",
		description: "Replace exact text in a workspace file. Fails when old_text is missing or ambiguous.",
		parameters: editFileParameters,
		execute: async (_toolCallId, params): Promise<ToolResult> => {
			try {
				const filePath = resolveInside(workspace, params.path);
				const original = await readFile(filePath, "utf8");
				const replaceAll = params.replace_all === true;
				const occurrences = countOccurrences(original, params.old_text);
				if (occurrences === 0) {
					return fail(`old_text was not found in ${params.path}`);
				}
				if (occurrences > 1 && !replaceAll) {
					return fail(`old_text occurs ${occurrences} times in ${params.path}; provide more context or set replace_all: true`);
				}
				const updated = replaceAll
					? original.split(params.old_text).join(params.new_text)
					: original.replace(params.old_text, params.new_text);
				await writeFile(filePath, updated, "utf8");
				return ok(`Replaced ${replaceAll ? occurrences : 1} occurrence(s) in ${filePath}`, {
					path: filePath,
					replacements: replaceAll ? occurrences : 1,
				});
			} catch (error) {
				return fail(errorMessage(error));
			}
		},
	};
}

const runCommandParameters = obj({
	command: str({ description: "Shell command to run in the workspace" }),
	timeout_ms: opt(int({ description: "Timeout in milliseconds (default 60000)", minimum: 1_000, maximum: MAX_TIMEOUT_MS })),
});

function createRunCommandTool(workspace: string): AgentTool<typeof runCommandParameters> {
	return {
		name: "run_command",
		label: "Run command",
		description: "Run a shell command in the workspace. Prefer read_file/write_file/edit_file for file edits.",
		parameters: runCommandParameters,
		execute: async (_toolCallId, params, signal): Promise<ToolResult> => {
			const result = await runProcess({
				command: params.command,
				cwd: workspace,
				shell: true,
				timeoutMs: clampTimeout(params.timeout_ms),
				signal,
			});
			const text = `$ ${params.command}\n${formatProcessResult(result, params.timeout_ms)}`;
			const isError = result.timedOut || result.exitCode !== 0;
			return { content: [{ type: "text", text }], details: { ...result }, ...(isError ? { isError: true } : {}) };
		},
	};
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getSkill(context: ToolContext, name: string): Skill {
	const skill = context.skills.get(name);
	if (!skill) {
		const available = context.skills.names();
		throw new Error(`Unknown skill "${name}". Available: ${available.length ? available.join(", ") : "(none)"}`);
	}
	return skill;
}

function formatLoadedSkill(skill: LoadedSkill): string {
	const lines = [
		`Skill: ${skill.name}`,
		`Directory: ${skill.baseDir}`,
		skill.frontmatter.allowedTools?.length
			? `Pre-approved tools: ${skill.frontmatter.allowedTools.join(", ")}`
			: undefined,
		"",
		"Instructions:",
		skill.body.trim(),
	];
	if (skill.resources.length > 0) {
		lines.push("", "Bundled files (read with read_skill_file):");
		for (const resource of skill.resources) {
			lines.push(`- ${resource}`);
		}
	}
	lines.push("", `Run bundled scripts with run_skill_script(skill="${skill.name}", script="scripts/...").`);
	return lines.filter((line): line is string => line !== undefined).join("\n");
}

function interpreterFor(scriptPath: string, args: string[]): [string, string[]] {
	const extension = path.extname(scriptPath).toLowerCase();
	switch (extension) {
		case ".sh":
		case ".bash":
			return ["bash", [scriptPath, ...args]];
		case ".js":
		case ".mjs":
		case ".cjs":
		case ".ts":
			return [process.execPath, [scriptPath, ...args]];
		case ".py":
			return ["python3", [scriptPath, ...args]];
		case ".rb":
			return ["ruby", [scriptPath, ...args]];
		case ".pl":
			return ["perl", [scriptPath, ...args]];
		default:
			return [scriptPath, args];
	}
}

interface ProcessResult {
	stdout: string;
	stderr: string;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	truncated: boolean;
	durationMs: number;
}

interface RunProcessOptions {
	command: string;
	args?: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	shell?: boolean;
	timeoutMs: number;
	signal?: AbortSignal;
}

function runProcess(options: RunProcessOptions): Promise<ProcessResult> {
	const startedAt = Date.now();
	return new Promise((resolve, reject) => {
		const child = options.shell
			? spawn(options.command, {
					cwd: options.cwd,
					env: options.env,
					shell: true,
					detached: process.platform !== "win32",
					stdio: ["ignore", "pipe", "pipe"],
				})
			: spawn(options.command, options.args ?? [], {
					cwd: options.cwd,
					env: options.env,
					stdio: ["ignore", "pipe", "pipe"],
				});

		let stdout = "";
		let stderr = "";
		let truncated = false;
		let timedOut = false;

		const append = (current: string, chunk: Buffer): string => {
			const next = current + chunk.toString("utf8");
			if (next.length > MAX_TEXT_OUTPUT) {
				truncated = true;
				return next.slice(0, MAX_TEXT_OUTPUT);
			}
			return next;
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = append(stdout, chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = append(stderr, chunk);
		});

		const killChild = () => {
			if (child.exitCode !== null || child.killed) {
				return;
			}
			if (options.shell && child.pid !== undefined) {
				try {
					process.kill(-child.pid, "SIGKILL");
					return;
				} catch {
					// Fall back to killing the shell itself.
				}
			}
			child.kill("SIGKILL");
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killChild();
		}, options.timeoutMs);
		timer.unref();

		const onAbort = () => killChild();
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const cleanup = () => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
		};

		child.on("error", (error) => {
			cleanup();
			reject(error);
		});

		child.on("close", (exitCode, signal) => {
			cleanup();
			resolve({
				stdout,
				stderr,
				exitCode,
				signal,
				timedOut,
				truncated,
				durationMs: Date.now() - startedAt,
			});
		});
	});
}

function formatProcessResult(result: ProcessResult, requestedTimeoutMs?: number): string {
	const lines: string[] = [];
	if (result.timedOut) {
		lines.push(`Timed out after ${requestedTimeoutMs ?? DEFAULT_TIMEOUT_MS}ms`);
	}
	lines.push(`Exit code: ${result.exitCode ?? "none"}${result.signal ? ` (signal ${result.signal})` : ""}`);
	if (result.stdout.trim()) {
		lines.push("stdout:", result.stdout.trimEnd());
	}
	if (result.stderr.trim()) {
		lines.push("stderr:", result.stderr.trimEnd());
	}
	if (result.truncated) {
		lines.push(`(output truncated at ${MAX_TEXT_OUTPUT} characters)`);
	}
	return lines.join("\n");
}

function clampTimeout(value: number | undefined): number {
	return Math.min(Math.max(value ?? DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS);
}

function truncate(value: string): string {
	return value.length > MAX_TEXT_OUTPUT ? `${value.slice(0, MAX_TEXT_OUTPUT)}\n…(truncated)` : value;
}

function countOccurrences(haystack: string, needle: string): number {
	if (!needle) {
		return 0;
	}
	let count = 0;
	let index = haystack.indexOf(needle);
	while (index !== -1) {
		count++;
		index = haystack.indexOf(needle, index + needle.length);
	}
	return count;
}

function quoteForDisplay(value: string): string {
	return /^[\w@%+=:,./-]+$/.test(value) ? value : JSON.stringify(value);
}

function ok(text: string, details: Details = {}): ToolResult {
	return { content: [{ type: "text", text }], details };
}

function fail(text: string, details: Details = {}): ToolResult {
	return { content: [{ type: "text", text: `Error: ${text}` }], details, isError: true };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
