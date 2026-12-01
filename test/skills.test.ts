import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { discoverSkills, normalizeFrontmatter, parseSkillDocument, SkillRegistry } from "../src/skills.js";

let root: string;

before(async () => {
	root = await mkdtemp(path.join(tmpdir(), "skill-agent-test-"));

	await mkdir(path.join(root, "skills", "greeter", "references"), { recursive: true });
	await writeFile(
		path.join(root, "skills", "greeter", "SKILL.md"),
		[
			"---",
			"name: greeter",
			"description: Greet people politely. Use when the user asks for a greeting.",
			"allowed-tools: [read_file, run_skill_script]",
			"metadata:",
			"  version: '1.0'",
			"---",
			"",
			"# Greeter",
			"",
			"Read references/style.md, then greet the user.",
		].join("\n"),
	);
	await writeFile(path.join(root, "skills", "greeter", "references", "style.md"), "Be warm and brief.\n");

	await mkdir(path.join(root, "skills", "hidden"), { recursive: true });
	await writeFile(
		path.join(root, "skills", "hidden", "SKILL.md"),
		"---\nname: hidden\ndescription: Only for explicit /skill:hidden use.\ndisable-model-invocation: true\n---\n\nHidden steps.\n",
	);

	// Duplicate name in a nested root: first discovered wins.
	await mkdir(path.join(root, "extra", "greeter"), { recursive: true });
	await writeFile(
		path.join(root, "extra", "greeter", "SKILL.md"),
		"---\nname: greeter\ndescription: Duplicate.\n---\n\nDuplicate body.\n",
	);

	await mkdir(path.join(root, "mismatch"), { recursive: true });
	await writeFile(
		path.join(root, "mismatch", "SKILL.md"),
		"---\nname: different-name\ndescription: Name differs from directory.\n---\n\nbody\n",
	);

	await mkdir(path.join(root, "broken"), { recursive: true });
	await writeFile(path.join(root, "broken", "SKILL.md"), "---\nname: Broken_Name\ndescription: nope\n---\n\nbody\n");
});

after(async () => {
	await rm(root, { recursive: true, force: true });
});

test("parseSkillDocument reads frontmatter and body", () => {
	const { frontmatter, body } = parseSkillDocument(
		[
			"---",
			"name: pdf-tools",
			"description: Extract text from PDFs. Use for reading PDF files.",
			"allowed-tools: Bash",
			"metadata:",
			"  owner: docs",
			"---",
			"",
			"Run scripts/extract.sh.",
		].join("\n"),
	);
	assert.equal(frontmatter.name, "pdf-tools");
	assert.deepEqual(frontmatter.allowedTools, ["Bash"]);
	assert.deepEqual(frontmatter.metadata, { owner: "docs" });
	assert.equal(frontmatter.disableModelInvocation, false);
	assert.equal(body.trim(), "Run scripts/extract.sh.");
});

test("normalizeFrontmatter rejects invalid names and missing descriptions", () => {
	assert.throws(() => normalizeFrontmatter({ name: "Bad Name", description: "x" }), /lowercase/);
	assert.throws(() => normalizeFrontmatter({ name: "bad-name" }), /description/);
	assert.throws(() => normalizeFrontmatter({ name: "bad-name", description: "x", metadata: [] }), /metadata/);
});

test("discoverSkills finds nested skills, dedupes, and reports diagnostics", async () => {
	const discovered = await discoverSkills({
		cwd: root,
		dirs: [
			path.join(root, "skills"),
			path.join(root, "extra"),
			path.join(root, "mismatch"),
			path.join(root, "broken"),
		],
	});

	assert.deepEqual(
		discovered.skills.map((skill) => skill.name),
		["different-name", "greeter", "hidden"],
	);
	assert.equal(discovered.diagnostics.filter((diagnostic) => diagnostic.level === "error").length, 1);
	assert.ok(discovered.diagnostics.some((diagnostic) => /Duplicate skill name/.test(diagnostic.message)));
	assert.ok(discovered.diagnostics.some((diagnostic) => /differs from its directory/.test(diagnostic.message)));
});

test("SkillRegistry lists only model-visible skills in the catalog", async () => {
	const registry = await SkillRegistry.discover({
		cwd: root,
		dirs: [path.join(root, "skills"), path.join(root, "mismatch")],
	});
	const catalog = registry.catalogPrompt();

	assert.match(catalog, /<skill name="greeter"/);
	assert.match(catalog, /<skill name="different-name"/);
	assert.doesNotMatch(catalog, /name="hidden"/);
	assert.deepEqual(
		registry.modelVisibleSkills.map((skill) => skill.name),
		["different-name", "greeter"],
	);
});

test("SkillRegistry.load is lazy, returns resources, and enforces disable-model-invocation", async () => {
	const registry = await SkillRegistry.discover({ cwd: root, dirs: [path.join(root, "skills")] });

	// Discovery never loads the instruction body into the catalog.
	assert.equal(registry.cached("greeter"), undefined);

	const loaded = await registry.load("greeter");
	assert.match(loaded.body, /# Greeter/);
	assert.deepEqual(loaded.resources, ["references/style.md"]);
	assert.equal(registry.cached("greeter")?.body, loaded.body);

	await assert.rejects(() => registry.load("hidden"), /disable-model-invocation/);
	const forced = await registry.load("hidden", { force: true });
	assert.match(forced.body, /Hidden steps/);
	await assert.rejects(() => registry.load("nope"), /Unknown skill/);
});
