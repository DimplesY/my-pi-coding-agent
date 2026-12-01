import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type Model,
} from "@earendil-works/pi-ai";
import { createSkillAgent } from "../src/agent.js";
import { SkillRegistry } from "../src/skills.js";

let workspace: string;

before(async () => {
	workspace = await mkdtemp(path.join(tmpdir(), "skill-agent-e2e-"));
	const skillDir = path.join(workspace, "skills", "greeter");
	await mkdir(path.join(skillDir, "references"), { recursive: true });
	await mkdir(path.join(skillDir, "scripts"), { recursive: true });

	await writeFile(
		path.join(skillDir, "SKILL.md"),
		[
			"---",
			"name: greeter",
			"description: Greet people politely. Use when the user asks for a greeting.",
			"---",
			"",
			"# Greeter",
			"",
			"1. Read references/style.md with read_skill_file.",
			"2. Run scripts/hello.sh with run_skill_script, passing the user's name.",
			"3. Answer with the script output.",
		].join("\n"),
	);
	await writeFile(path.join(skillDir, "references", "style.md"), "Warm, short, no exclamation spam.\n");
	await writeFile(path.join(skillDir, "scripts", "hello.sh"), '#!/usr/bin/env bash\nset -euo pipefail\necho "Hello, ${1:-world}!"\n');
});

after(async () => {
	await rm(workspace, { recursive: true, force: true });
});

test("agent loads a skill on demand, reads a reference, and runs a bundled script", async () => {
	const registry = await SkillRegistry.discover({
		cwd: workspace,
		dirs: [path.join(workspace, "skills")],
	});

	const faux = fauxProvider();
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("load_skill", { name: "greeter" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("read_skill_file", { skill: "greeter", path: "references/style.md" }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(
			fauxToolCall("run_skill_script", { skill: "greeter", script: "scripts/hello.sh", args: ["World"] }),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Greeting complete."),
	]);

	const models = createModels();
	models.setProvider(faux.provider);
	const model = models.getModel("faux", "faux-1") as Model<any>;
	assert.ok(model);

	const events: AgentEvent[] = [];
	const { agent, systemPrompt } = createSkillAgent({
		workspace,
		skills: registry,
		models,
		model,
		onEvent: (event) => events.push(event),
	});

	// Progressive disclosure: catalog in the prompt, instructions not.
	assert.match(systemPrompt, /Greet people politely/);
	assert.match(systemPrompt, /<skill name="greeter"/);
	assert.doesNotMatch(systemPrompt, /Warm, short/);

	await agent.prompt("Please greet World.");

	const toolEnds = events.filter(
		(event): event is Extract<AgentEvent, { type: "tool_execution_end" }> => event.type === "tool_execution_end",
	);
	assert.deepEqual(
		toolEnds.map((event) => event.toolName),
		["load_skill", "read_skill_file", "run_skill_script"],
	);
	assert.ok(toolEnds.every((event) => event.isError === false), "all skill tool calls succeed");

	const scriptResult = textOf(toolEnds[2]?.result);
	assert.match(scriptResult, /Hello, World!/);
	assert.match(textOf(toolEnds[0]?.result), /# Greeter/);
	assert.match(textOf(toolEnds[1]?.result), /Warm, short/);

	const lastAssistant = agent.state.messages.filter((message) => message.role === "assistant").at(-1);
	assert.equal(textOf(lastAssistant), "Greeting complete.");
});

test("run_skill_script refuses paths outside the skill directory", async () => {
	const registry = await SkillRegistry.discover({
		cwd: workspace,
		dirs: [path.join(workspace, "skills")],
	});
	const faux = fauxProvider();
	faux.setResponses([
		fauxAssistantMessage(
			fauxToolCall("run_skill_script", { skill: "greeter", script: "../../package.json" }),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Could not run it."),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const { agent } = createSkillAgent({
		workspace,
		skills: registry,
		models,
		model: models.getModel("faux", "faux-1") as Model<any>,
	});

	await agent.prompt("run the escape script");
	const toolResult = agent.state.messages.find((message) => message.role === "toolResult");
	assert.equal(textOf(toolResult).startsWith("Error:"), true);
	assert.match(textOf(toolResult), /escapes its root/);
});

function textOf(value: unknown): string {
	const content = (value as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}
