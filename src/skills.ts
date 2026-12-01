import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * Agent Skills（https://agentskills.io/specification）的发现与懒加载。
 *
 * 发现阶段只读取 YAML frontmatter，让模型只看到一份紧凑目录（name + description）。
 * 指令正文由 {@link SkillRegistry.load} 在需要时重新读取，这就是加载器的
 * “动态”部分。
 */

export const SKILL_FILE = "SKILL.md";

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const MAX_RESOURCE_FILES = 200;
const MAX_SCAN_DEPTH = 6;

const SKIP_DIRECTORIES = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	"out",
	"coverage",
	".venv",
	"venv",
	"__pycache__",
	".next",
	".turbo",
]);

export interface SkillFrontmatter {
	name: string;
	description: string;
	license?: string;
	compatibility?: string;
	metadata?: Record<string, unknown>;
	allowedTools?: string[];
	disableModelInvocation: boolean;
	/** 额外的 frontmatter 字段会原样保留，供调用方使用。 */
	[key: string]: unknown;
}

export interface Skill {
	name: string;
	description: string;
	/** SKILL.md 的绝对路径。 */
	filePath: string;
	/** 技能目录的绝对路径。 */
	baseDir: string;
	/** 发现该技能时所处的根目录。 */
	sourceRoot: string;
	frontmatter: SkillFrontmatter;
}

export interface LoadedSkill extends Skill {
	/** 不含 frontmatter 块的 Markdown 指令正文。 */
	body: string;
	/** 随技能附带的文件，相对于技能目录，统一用 `/` 分隔。 */
	resources: string[];
}

export interface SkillDiagnostic {
	level: "warning" | "error";
	path: string;
	message: string;
}

export interface DiscoveredSkills {
	skills: Skill[];
	diagnostics: SkillDiagnostic[];
	/** 实际扫描过的已存在目录。 */
	roots: string[];
}

export interface DiscoverOptions {
	cwd: string;
	/** 额外或替换用的技能根目录；相对路径按 `cwd` 解析。 */
	dirs?: string[];
	maxDepth?: number;
}

export interface ParsedSkillDocument {
	frontmatter: SkillFrontmatter;
	body: string;
}

/**
 * 默认扫描的根目录：先项目内，后用户级。显式传入的 `--skills` 目录会
 * 替换整个列表。
 */
export function defaultSkillRoots(cwd: string): string[] {
	const roots: string[] = [];
	const configured = process.env.SKILL_AGENT_DIRS?.trim();
	if (configured) {
		roots.push(...configured.split(path.delimiter).filter(Boolean));
	}
	roots.push(
		path.join(cwd, "skills"),
		path.join(cwd, ".agents", "skills"),
		path.join(cwd, ".pi", "skills"),
		path.join(homedir(), ".agents", "skills"),
		path.join(homedir(), ".pi", "agent", "skills"),
	);
	return roots;
}

export function parseSkillDocument(raw: string, filePath = "SKILL.md"): ParsedSkillDocument {
	const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
	if (!match) {
		throw new Error(`${filePath}: missing YAML frontmatter (the file must start with "---")`);
	}

	let data: unknown;
	try {
		data = parseYaml(match[1] ?? "");
	} catch (error) {
		throw new Error(`${filePath}: invalid YAML frontmatter: ${errorMessage(error)}`);
	}
	if (data === null || typeof data !== "object" || Array.isArray(data)) {
		throw new Error(`${filePath}: frontmatter must be a YAML mapping`);
	}

	return {
		frontmatter: normalizeFrontmatter(data as Record<string, unknown>, filePath),
		body: raw.slice(match[0].length).trimStart(),
	};
}

export function normalizeFrontmatter(data: Record<string, unknown>, filePath = "SKILL.md"): SkillFrontmatter {
	const name = stringField(data.name, filePath, "name");
	if (name.length > MAX_NAME_LENGTH) {
		throw new Error(`${filePath}: "name" must be at most ${MAX_NAME_LENGTH} characters`);
	}
	if (!NAME_PATTERN.test(name)) {
		throw new Error(`${filePath}: "name" must be lowercase letters, numbers, and single hyphens (${name})`);
	}

	const description = stringField(data.description, filePath, "description").trim();
	if (!description) {
		throw new Error(`${filePath}: "description" is required`);
	}
	if (description.length > MAX_DESCRIPTION_LENGTH) {
		throw new Error(`${filePath}: "description" must be at most ${MAX_DESCRIPTION_LENGTH} characters`);
	}

	const metadata = data.metadata;
	if (metadata !== undefined && (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))) {
		throw new Error(`${filePath}: "metadata" must be a mapping`);
	}

	const disable = data["disable-model-invocation"];
	if (disable !== undefined && typeof disable !== "boolean") {
		throw new Error(`${filePath}: "disable-model-invocation" must be a boolean`);
	}

	const allowedToolsRaw = data["allowed-tools"];
	let allowedTools: string[] | undefined;
	if (typeof allowedToolsRaw === "string") {
		allowedTools = allowedToolsRaw
			.split(/[,\s]+/)
			.map((tool) => tool.trim())
			.filter(Boolean);
	} else if (Array.isArray(allowedToolsRaw)) {
		allowedTools = allowedToolsRaw.map((tool) => {
			if (typeof tool !== "string") {
				throw new Error(`${filePath}: "allowed-tools" must contain strings`);
			}
			return tool.trim();
		});
	} else if (allowedToolsRaw !== undefined && allowedToolsRaw !== null) {
		throw new Error(`${filePath}: "allowed-tools" must be a string or a list of strings`);
	}

	const license = optionalString(data.license, filePath, "license");
	const compatibility = optionalString(data.compatibility, filePath, "compatibility");

	return {
		...data,
		name,
		description,
		license,
		compatibility,
		metadata: metadata as Record<string, unknown> | undefined,
		allowedTools,
		disableModelInvocation: disable === true,
	};
}

export async function discoverSkills(options: DiscoverOptions): Promise<DiscoveredSkills> {
	const diagnostics: SkillDiagnostic[] = [];
	const requestedRoots = options.dirs?.length ? options.dirs : defaultSkillRoots(options.cwd);
	const roots = unique(
		requestedRoots.map((root) => path.resolve(options.cwd, expandHome(root))).filter((root) => existsSync(root)),
	);

	const discovered: Array<{ skill: Skill; root: string }> = [];
	const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH;

	for (const root of roots) {
		await scanDirectory(root, root, 0);
	}

	const byName = new Map<string, Skill>();
	for (const discoveredSkill of discovered) {
		const existing = byName.get(discoveredSkill.skill.name);
		if (existing) {
			diagnostics.push({
				level: "warning",
				path: discoveredSkill.skill.filePath,
				message: `Duplicate skill name "${discoveredSkill.skill.name}"; keeping ${existing.filePath}`,
			});
			continue;
		}
		byName.set(discoveredSkill.skill.name, discoveredSkill.skill);
	}

	const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
	return { skills, diagnostics, roots };

	async function scanDirectory(directory: string, root: string, depth: number): Promise<void> {
		if (depth > maxDepth) {
			return;
		}

		let entries;
		try {
			entries = await readdir(directory, { withFileTypes: true });
		} catch (error) {
			diagnostics.push({ level: "warning", path: directory, message: `Cannot read directory: ${errorMessage(error)}` });
			return;
		}

		if (entries.some((entry) => entry.isFile() && entry.name === SKILL_FILE)) {
			await addSkill(directory, root);
			return; // 技能目录下不会再嵌套技能。
		}

		for (const entry of entries) {
			if (!entry.isDirectory() || SKIP_DIRECTORIES.has(entry.name)) {
				continue;
			}
			// 隐藏目录不属于技能树；根目录自身可能是隐藏的。
			if (entry.name.startsWith(".")) {
				continue;
			}
			await scanDirectory(path.join(directory, entry.name), root, depth + 1);
		}
	}

	async function addSkill(directory: string, root: string): Promise<void> {
		const filePath = path.join(directory, SKILL_FILE);
		try {
			const raw = await readFile(filePath, "utf8");
			const { frontmatter, body } = parseSkillDocument(raw, filePath);
			if (!body.trim()) {
				diagnostics.push({ level: "warning", path: filePath, message: "Skill has no instruction body" });
			}
			const directoryName = path.basename(directory);
			if (frontmatter.name !== directoryName) {
				diagnostics.push({
					level: "warning",
					path: filePath,
					message: `Skill name "${frontmatter.name}" differs from its directory "${directoryName}"`,
				});
			}
			discovered.push({
				root,
				skill: {
					name: frontmatter.name,
					description: frontmatter.description,
					filePath,
					baseDir: directory,
					sourceRoot: root,
					frontmatter,
				},
			});
		} catch (error) {
			diagnostics.push({ level: "error", path: filePath, message: errorMessage(error) });
		}
	}
}

/** 发现结果的内存视图，正文懒加载并带缓存。 */
export class SkillRegistry {
	readonly skills: Skill[];
	readonly diagnostics: SkillDiagnostic[];
	readonly roots: string[];

	#cache = new Map<string, LoadedSkill>();

	constructor(discovered: DiscoveredSkills) {
		this.skills = discovered.skills;
		this.diagnostics = discovered.diagnostics;
		this.roots = discovered.roots;
	}

	static async discover(options: DiscoverOptions): Promise<SkillRegistry> {
		return new SkillRegistry(await discoverSkills(options));
	}

	get(name: string): Skill | undefined {
		return this.skills.find((skill) => skill.name === name);
	}

	names(): string[] {
		return this.skills.map((skill) => skill.name);
	}

	/** 模型可以自动调用的技能（disable-model-invocation 会隐藏某个技能）。 */
	get modelVisibleSkills(): Skill[] {
		return this.skills.filter((skill) => !skill.frontmatter.disableModelInvocation);
	}

	/** 注入系统提示词的 `<available_skills>` 目录。 */
	catalogPrompt(): string {
		const visible = this.modelVisibleSkills;
		if (visible.length === 0) {
			return "<available_skills>\n  (no skills discovered)\n</available_skills>";
		}
		const lines = ["<available_skills>"];
		for (const skill of visible) {
			lines.push(`  <skill name="${escapeXmlAttribute(skill.name)}" location="${escapeXmlAttribute(skill.filePath)}">`);
			lines.push(`    ${escapeXmlText(skill.description)}`);
			lines.push("  </skill>");
		}
		lines.push("</available_skills>");
		return lines.join("\n");
	}

	/**
	 * 加载完整指令和随附文件列表。
	 *
	 * @param force 即使技能设置了 `disable-model-invocation` 也强制加载
	 * （`/skill:<name>` 命令会用到）。
	 */
	async load(name: string, options: { force?: boolean } = {}): Promise<LoadedSkill> {
		const skill = this.get(name);
		if (!skill) {
			const available = this.names();
			throw new Error(`Unknown skill "${name}". Available: ${available.length ? available.join(", ") : "(none)"}`);
		}

		const raw = await readFile(skill.filePath, "utf8");
		const { frontmatter, body } = parseSkillDocument(raw, skill.filePath);
		if (frontmatter.name !== skill.name) {
			throw new Error(
				`${skill.filePath}: skill name changed from "${skill.name}" to "${frontmatter.name}"; restart or reload skills`,
			);
		}
		if (frontmatter.disableModelInvocation && options.force !== true) {
			throw new Error(`Skill "${name}" is hidden from the model (disable-model-invocation); use "/skill:${name}"`);
		}

		const loaded: LoadedSkill = {
			...skill,
			description: frontmatter.description,
			frontmatter,
			body,
			resources: await listSkillResources(skill.baseDir),
		};
		this.#cache.set(name, loaded);
		return loaded;
	}

	/** 最近一次成功加载的正文（不会读磁盘）。 */
	cached(name: string): LoadedSkill | undefined {
		return this.#cache.get(name);
	}
}

export async function listSkillResources(baseDir: string, limit = MAX_RESOURCE_FILES): Promise<string[]> {
	const resources: string[] = [];

	async function walk(directory: string, depth: number): Promise<void> {
		if (resources.length >= limit || depth > 4) {
			return;
		}
		let entries;
		try {
			entries = await readdir(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (resources.length >= limit) {
				return;
			}
			const absolute = path.join(directory, entry.name);
			const relative = path.relative(baseDir, absolute).split(path.sep).join("/");
			if (entry.isDirectory()) {
				if (SKIP_DIRECTORIES.has(entry.name) || entry.name.startsWith(".")) {
					continue;
				}
				await walk(absolute, depth + 1);
				continue;
			}
			if (!entry.isFile() || entry.name === SKILL_FILE) {
				continue;
			}
			resources.push(relative);
		}
	}

	await walk(baseDir, 0);
	return resources.sort();
}

function stringField(value: unknown, filePath: string, field: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`${filePath}: "${field}" is required and must be a non-empty string`);
	}
	return value.trim();
}

function optionalString(value: unknown, filePath: string, field: string): string | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new Error(`${filePath}: "${field}" must be a string`);
	}
	return value;
}

function expandHome(input: string): string {
	if (input === "~") {
		return homedir();
	}
	if (input.startsWith("~/")) {
		return path.join(homedir(), input.slice(2));
	}
	return input;
}

function unique(values: string[]): string[] {
	return [...new Set(values)];
}

function escapeXmlAttribute(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escapeXmlText(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function readSkillFile(skill: Skill, relativePath: string): Promise<{ absolutePath: string; content: string }> {
	const absolutePath = resolveInside(skill.baseDir, relativePath);
	const buffer = await readFile(absolutePath);
	if (buffer.includes(0)) {
		throw new Error(`${relativePath} looks like a binary file`);
	}
	return { absolutePath, content: buffer.toString("utf8") };
}

export function resolveInside(root: string, input: string): string {
	const resolved = path.resolve(root, input);
	const relative = path.relative(root, resolved);
	if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
		if (relative === "") {
			return resolved;
		}
		throw new Error(`Path escapes its root: ${input}`);
	}
	return resolved;
}
