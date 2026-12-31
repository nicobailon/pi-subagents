import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { handleManagementAction } from "../../src/agents/agent-management.ts";
import { buildBuiltinOverrideConfig, discoverAgents, discoverAgentsAll, removeBuiltinAgentOverride, resolveInheritedThinking, saveBuiltinAgentOverride } from "../../src/agents/agents.ts";
import { agentDefinitionDigest } from "../../src/shared/launch-contract.ts";
import type { ThinkingLevel } from "../../src/shared/model-info.ts";

let tempHome = "";
let tempProject = "";
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalExtraAgentDirs = process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS;

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function writeProjectAgent(cwd: string, name: string, body: string): void {
	const filePath = path.join(cwd, ".pi", "agents", `${name}.md`);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, body, "utf-8");
}

function writeUserAgent(home: string, name: string, body: string): void {
	const filePath = path.join(home, ".pi", "agent", "agents", `${name}.md`);
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, body, "utf-8");
}

function modelsText(cwd: string, agent: string): string {
	const result = handleManagementAction("models", { agent }, { cwd, modelRegistry: { getAvailable: () => [] } });
	const first = result.content[0];
	assert.ok(first?.type === "text");
	return first.text.replaceAll("\\", "/");
}

describe("builtin agent overrides", () => {
	beforeEach(() => {
		tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-home-"));
		tempProject = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-project-"));
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
		delete process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS;
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		if (originalUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = originalUserProfile;
		if (originalPiCodingAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalPiCodingAgentDir;
		if (originalExtraAgentDirs === undefined) delete process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS;
		else process.env.PI_SUBAGENT_EXTRA_AGENT_DIRS = originalExtraAgentDirs;
		fs.rmSync(tempHome, { recursive: true, force: true });
		fs.rmSync(tempProject, { recursive: true, force: true });
	});

	it("bundled builtin agents inherit the default model", () => {
		const builtins = discoverAgentsAll(tempProject).builtin;
		assert.ok(builtins.length > 0);
		assert.deepEqual(
			builtins
				.filter((agent) => agent.model !== undefined)
				.map((agent) => agent.name),
			[],
		);
	});

	it("applies subagents.defaultModel to builtin agents with explicit overrides winning", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				defaultModel: "deepseek-v4-flash",
				agentOverrides: {
					oracle: { model: "deepseek-v4-pro" },
					reviewer: { model: false },
				},
			},
		});

		const builtins = discoverAgentsAll(tempProject).builtin;
		const scout = builtins.find((agent) => agent.name === "scout");
		assert.equal(scout?.model, "deepseek-v4-flash");
		assert.equal(scout?.modelSource?.type, "subagents.defaultModel");
		assert.equal(scout?.modelSource?.scope, "user");
		assert.equal(builtins.find((agent) => agent.name === "worker")?.model, "deepseek-v4-flash");
		const oracle = builtins.find((agent) => agent.name === "oracle");
		assert.equal(oracle?.model, "deepseek-v4-pro");
		assert.equal(oracle?.modelSource, undefined);
		const reviewer = builtins.find((agent) => agent.name === "reviewer");
		assert.equal(reviewer?.model, undefined);
		assert.equal(reviewer?.modelSource, undefined);
	});

	it("applies machine placement overrides with project beating user and false clearing a pin", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { "claude-code": { machine: "workmac" }, "codex-exec": { machine: "workmac" }, "cursor-agent": { machine: "workmac" } } },
		});
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { "codex-exec": { machine: "gpu-box" }, "cursor-agent": { machine: false } } },
		});

		const builtins = discoverAgentsAll(tempProject).builtin;
		assert.equal(builtins.find((agent) => agent.name === "claude-code")?.machine, "workmac");
		assert.equal(builtins.find((agent) => agent.name === "codex-exec")?.machine, "gpu-box");
		assert.equal(builtins.find((agent) => agent.name === "cursor-agent")?.machine, undefined);
		assert.deepEqual(builtins.find((agent) => agent.name === "cursor-agent")?.override?.fields, ["machine"]);

		// The disable/reset rewrite keeps a placement: the override is rebuilt from the agent's current fields.
		const claude = builtins.find((agent) => agent.name === "claude-code")!;
		assert.deepEqual(buildBuiltinOverrideConfig({ ...claude.override!.base }, { ...claude }), { machine: "workmac" });
		assert.deepEqual(buildBuiltinOverrideConfig({ ...claude.override!.base, machine: "pinned" }, { ...claude, machine: undefined }), { machine: false });
	});

	it("rejects malformed machine overrides", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), { subagents: { agentOverrides: { "claude-code": { machine: 7 } } } });
		assert.throws(() => discoverAgentsAll(tempProject), /field 'machine' must be a non-empty string or false/u);
	});

	it("rejects launcher in builtin overrides instead of ignoring it", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), { subagents: { agentOverrides: { worker: { launcher: "net" } } } });
		assert.throws(() => discoverAgentsAll(tempProject), /Builtin override 'worker'.*sets 'launcher'/u);
	});

	it("rejects a misspelled override field with the nearest known one, in user and provider overrides", () => {
		const userSettings = path.join(tempHome, ".pi", "agent", "settings.json");
		writeJson(userSettings, { subagents: { agentOverrides: { worker: { modle: "x/y" } } } });
		assert.throws(() => discoverAgentsAll(tempProject), /Builtin override 'worker' in '.*settings\.json' has unknown field 'modle'\. Did you mean 'model'\?/u);
		writeJson(userSettings, { subagents: { agentOverridesByProvider: { openai: { worker: { toolz: ["read"] } } } } });
		assert.throws(() => discoverAgentsAll(tempProject), /'agentOverridesByProvider\.openai\.worker'.*unknown field 'toolz'\. Did you mean 'tools'\?/u);
	});

	it("accepts only known thinking levels, inherit or false in overrides", () => {
		writeJson(path.join(tempProject, ".pi", "settings.json"), { subagents: { agentOverrides: { worker: { thinking: "hgih" } } } });
		assert.throws(() => discoverAgentsAll(tempProject), /Builtin override 'worker'.*invalid 'thinking'; expected one of off, minimal, low, medium, high, xhigh, max, inherit, or false\./u);
		for (const thinking of ["high", "inherit"]) {
			writeJson(path.join(tempProject, ".pi", "settings.json"), { subagents: { agentOverrides: { worker: { thinking } } } });
			assert.equal(discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "worker")?.thinking, thinking);
		}
	});

	it("replaces and clears custom-agent allowedAgents while preserving explicit deny-all", () => {
		writeProjectAgent(tempProject, "coordinator", "---\nname: coordinator\ndescription: Coordinator\nallowedAgents: scout\n---\n\nCoordinate.\n");
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { coordinator: { allowedAgents: false } } },
		});
		assert.equal(discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "coordinator")?.allowedAgents, undefined);

		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { coordinator: { allowedAgents: [] } } },
		});
		assert.deepEqual(discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "coordinator")?.allowedAgents, []);

		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { coordinator: { allowedAgents: ["worker", "reviewer"] } } },
		});
		assert.deepEqual(discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "coordinator")?.allowedAgents, ["reviewer", "worker"]);
	});

	it("rejects removed fallbackModels in user agent overrides", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { worker: { fallbackModels: ["model/backup"] } } },
		});
		assert.throws(() => discoverAgentsAll(tempProject), /removed field 'fallbackModels'; configure one model instead/u);
	});

	it("rejects removed fallbackModels in project agent overrides", () => {
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { worker: { fallbackModels: ["model/backup"] } } },
		});
		assert.throws(() => discoverAgentsAll(tempProject), /removed field 'fallbackModels'; configure one model instead/u);
	});

	it("lets a builtin agent inherit Pi's normal tools from an override", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					researcher: { tools: "inherit" },
				},
			},
		});

		const researcher = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "researcher");
		assert.equal(researcher?.tools, undefined);
		assert.equal(researcher?.mcpDirectTools, undefined);
	});

	it("keeps strict builtin tools unless a role opts into inheritance", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					researcher: { tools: "inherit" },
				},
			},
		});

		const builtins = discoverAgentsAll(tempProject).builtin;
		assert.equal(builtins.find((agent) => agent.name === "researcher")?.tools, undefined);
		assert.deepEqual(builtins.find((agent) => agent.name === "reviewer")?.tools, ["read", "grep", "find", "ls", "watchdog_diff", "contact_supervisor"]);
		assert.deepEqual(builtins.find((agent) => agent.name === "worker")?.tools, ["read", "grep", "find", "ls", "bash", "edit", "write", "contact_supervisor"]);
		assert.deepEqual(builtins.find((agent) => agent.name === "scout")?.tools, ["read", "grep", "find", "ls", "bash", "write", "contact_supervisor"]);
	});

	it("keeps explicit empty builtin tool allowlists distinct from inherited tools", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					researcher: { tools: [] },
				},
			},
		});

		const researcher = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "researcher");
		assert.deepEqual(researcher?.tools, []);
		assert.equal(researcher?.mcpDirectTools, undefined);
	});

	it("applies excludeTools settings overrides to builtin agents", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					researcher: { excludeTools: ["write", "unknown_tool"] },
				},
			},
		});

		const researcher = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "researcher");
		assert.deepEqual(researcher?.excludeTools, ["write", "unknown_tool"]);
	});

	it("surfaces invalid string tool override settings", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		writeJson(settingsPath, {
			subagents: {
				agentOverrides: {
					researcher: { tools: "read" },
				},
			},
		});

		assert.throws(
			() => discoverAgents(tempProject, "both"),
			(error: unknown) => error instanceof Error
				&& error.message.includes(settingsPath)
				&& error.message.includes("researcher")
				&& error.message.includes("tools"),
		);
	});

	it("clears subagents.defaultModel provenance for same-value agent model overrides", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				defaultModel: "deepseek-v4-flash",
				agentOverrides: {
					worker: { model: "deepseek-v4-flash" },
				},
			},
		});

		const worker = discoverAgentsAll(tempProject).builtin.find((agent) => agent.name === "worker");
		assert.equal(worker?.model, "deepseek-v4-flash");
		assert.equal(worker?.modelSource, undefined);
	});

	it("prefers project subagents.defaultModel over user defaultModel", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { defaultModel: "deepseek-v4-flash" },
		});
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { defaultModel: "deepseek-v4-pro" },
		});

		const worker = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "worker");
		assert.ok(worker);
		assert.equal(worker.model, "deepseek-v4-pro");
	});

	it("applies default providers with per-agent overrides", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				defaultModel: "llama-3",
				defaultProvider: "gpu-a",
				agentOverrides: {
					worker: { defaultProvider: "gpu-b" },
					reviewer: { defaultProvider: false },
				},
			},
		});
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { defaultProvider: "gpu-project" },
		});

		const builtins = discoverAgentsAll(tempProject).builtin;
		const scout = builtins.find((agent) => agent.name === "scout");
		assert.equal(scout?.model, "llama-3");
		assert.equal(scout?.modelProvider, "gpu-project");
		assert.equal(scout?.modelSource?.defaultProvider, "gpu-project");
		assert.equal(builtins.find((agent) => agent.name === "worker")?.modelProvider, "gpu-b");
		assert.equal(builtins.find((agent) => agent.name === "reviewer")?.modelProvider, undefined);
	});

	it("applies default providers to custom agent frontmatter models", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { defaultProvider: "gpu-a" },
		});
		writeProjectAgent(tempProject, "worker", `---\nname: worker\ndescription: Project worker\nmodel: llama-3\n---\n\nWork.\n`);

		const worker = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "worker");
		assert.equal(worker?.model, "llama-3");
		assert.equal(worker?.modelProvider, "gpu-a");
	});

	it("applies subagents.defaultThinking only when thinking is unset", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				defaultThinking: " low ",
				agentOverrides: {
					delegate: { thinking: "xhigh" },
				},
			},
		});
		writeUserAgent(tempHome, "user-default", `---\nname: user-default\ndescription: User agent\n---\n\nUse the default.\n`);
		writeProjectAgent(tempProject, "project-default", `---\nname: project-default\ndescription: Project agent\n---\n\nUse the default.\n`);
		writeProjectAgent(tempProject, "explicit-off", `---\nname: explicit-off\ndescription: Explicitly disabled\nthinking: false\n---\n\nStay off.\n`);

		const discovered = discoverAgentsAll(tempProject);
		assert.equal(discovered.builtin.find((agent) => agent.name === "delegate")?.thinking, "xhigh");
		assert.equal(discovered.builtin.find((agent) => agent.name === "reviewer")?.thinking, "high");
		assert.equal(discovered.user.find((agent) => agent.name === "user-default")?.thinking, "low");
		assert.equal(discovered.project.find((agent) => agent.name === "project-default")?.thinking, "low");
		assert.equal(discovered.project.find((agent) => agent.name === "explicit-off")?.thinking, false);
	});

	it("gives inheriting agents the level of each lookup and keeps their definition digest", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { defaultThinking: "inherit", agentOverrides: { worker: { thinking: "inherit" } } },
		});
		const discovered = discoverAgents(tempProject, "both");
		const agentAt = (level: ThinkingLevel, name: string) => {
			const agent = resolveInheritedThinking(discovered, () => level).agents.find((candidate) => candidate.name === name);
			assert.ok(agent);
			return agent;
		};
		for (const level of ["high", "minimal"] as const) {
			assert.equal(agentAt(level, "delegate").thinking, level);
			assert.equal(agentAt(level, "worker").thinking, level);
			assert.equal(agentAt(level, "scout").thinking, "low");
		}
		assert.equal(agentDefinitionDigest(agentAt("high", "worker")), agentDefinitionDigest(agentAt("minimal", "worker")));
	});

	it("prefers project subagents.defaultThinking over user defaultThinking", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { defaultThinking: "low" },
		});
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { defaultThinking: "high" },
		});

		const delegate = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "delegate");
		assert.ok(delegate);
		assert.equal(delegate.thinking, "high");
	});

	it("preserves custom-agent thinking when disableThinking clears builtin defaults", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { defaultThinking: "low", disableThinking: true },
		});
		writeProjectAgent(tempProject, "custom-default", `---\nname: custom-default\ndescription: Custom default\n---\n\nUse the default.\n`);
		writeProjectAgent(tempProject, "custom-explicit", `---\nname: custom-explicit\ndescription: Custom explicit\nthinking: high\n---\n\nUse the explicit level.\n`);

		const discovered = discoverAgentsAll(tempProject);
		assert.equal(discovered.builtin.find((agent) => agent.name === "reviewer")?.thinking, undefined);
		assert.equal(discovered.project.find((agent) => agent.name === "custom-default")?.thinking, "low");
		assert.equal(discovered.project.find((agent) => agent.name === "custom-explicit")?.thinking, "high");
	});

	it("surfaces malformed defaultThinking settings", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		for (const defaultThinking of ["", 42]) {
			writeJson(settingsPath, { subagents: { defaultThinking } });
			assert.throws(
				() => discoverAgents(tempProject, "both"),
				(error: unknown) => error instanceof Error
					&& error.message.includes(settingsPath)
					&& error.message.includes("defaultThinking"),
			);
		}
	});

	it("rejects unknown defaultThinking levels", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		writeJson(settingsPath, { subagents: { defaultThinking: "hgih" } });
		assert.throws(
			() => discoverAgents(tempProject, "both"),
			(error: unknown) => error instanceof Error
				&& error.message.includes(settingsPath)
				&& error.message.includes("defaultThinking")
				&& error.message.includes("expected one of off, minimal, low, medium, high, xhigh, max, inherit."),
		);
	});

	it("surfaces malformed default provider settings", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		for (const defaultProvider of ["", 42]) {
			writeJson(settingsPath, { subagents: { defaultProvider } });
			assert.throws(
				() => discoverAgents(tempProject, "both"),
				(error: unknown) => error instanceof Error
					&& error.message.includes(settingsPath)
					&& error.message.includes("defaultProvider"),
			);
		}
		writeJson(settingsPath, { subagents: { agentOverrides: { worker: { defaultProvider: "" } } } });
		assert.throws(
			() => discoverAgents(tempProject, "both"),
			(error: unknown) => error instanceof Error
				&& error.message.includes(settingsPath)
				&& error.message.includes("worker")
				&& error.message.includes("defaultProvider"),
		);
	});

	it("applies subagents.defaultModel to custom agents without a frontmatter model", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				defaultModel: "deepseek-v4-flash",
				agentOverrides: {
					implementer: { model: "deepseek-v4-pro" },
				},
			},
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: TDD implementer\n---\n\nDrive the failing test first.\n`);
		writeProjectAgent(tempProject, "auditor", `---\nname: auditor\ndescription: Audit code\nmodel: google/gemini-3-pro\n---\n\nAudit the code.\n`);
		writeProjectAgent(tempProject, "scout-copy", `---\nname: scout-copy\ndescription: Scout code\n---\n\nScout the code.\n`);

		const agents = discoverAgents(tempProject, "both").agents;
		assert.equal(agents.find((agent) => agent.name === "implementer")?.model, "deepseek-v4-pro");
		assert.equal(agents.find((agent) => agent.name === "auditor")?.model, "google/gemini-3-pro");
		assert.equal(agents.find((agent) => agent.name === "scout-copy")?.model, "deepseek-v4-flash");
	});

	it("overrides builtin and custom agent descriptions from settings", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					reviewer: { description: " Priced reviewer " },
					implementer: { description: "Priced implementer" },
				},
			},
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: Original implementer\n---\n\nImplement it.\n`);

		const agents = discoverAgents(tempProject, "both").agents;
		assert.equal(agents.find((agent) => agent.name === "reviewer")?.description, "Priced reviewer");
		assert.equal(agents.find((agent) => agent.name === "implementer")?.description, "Priced implementer");
	});

	it("applies user settings overrides to builtin agents", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
					agentOverrides: {
					reviewer: {
						model: "openai/gpt-5.4",
						fast: true,
						thinking: "xhigh",
						systemPromptMode: "replace",
						inheritProjectContext: true,
						inheritSkills: true,
						allowNestedSubagents: true,
						acceptanceRole: "writer",
						subagentOnlyExtensions: ["./tools/child-review.ts"],
						mutationTools: ["replace", "undo_last_replace"],
					},
				},
			},
		});

		const reviewer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "reviewer");
		assert.ok(reviewer);
		assert.equal(reviewer.source, "builtin");
		assert.equal(reviewer.model, "openai/gpt-5.4");
		assert.equal(reviewer.fast, true);
		assert.equal(reviewer.thinking, "xhigh");
		assert.equal(reviewer.systemPromptMode, "replace");
		assert.equal(reviewer.inheritProjectContext, true);
		assert.equal(reviewer.inheritSkills, true);
		assert.equal(reviewer.allowNestedSubagents, true);
		assert.equal(reviewer.acceptanceRole, "writer");
		assert.deepEqual(reviewer.subagentOnlyExtensions, [path.join(tempHome, ".pi", "agent", "tools", "child-review.ts")]);
		assert.deepEqual(reviewer.mutationTools, ["replace", "undo_last_replace"]);
		assert.equal(reviewer.override?.scope, "user");
		assert.equal(reviewer.override?.path, path.join(tempHome, ".pi", "agent", "settings.json"));
	});

	it("globally disables builtin thinking suffix defaults from user settings", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				disableThinking: true,
			},
		});

		const builtins = discoverAgentsAll(tempProject).builtin;
		assert.ok(builtins.some((agent) => agent.name === "reviewer"));
		assert.deepEqual(
			builtins
				.filter((agent) => agent.thinking !== undefined)
				.map((agent) => agent.name),
			[],
		);
		assert.equal(
			builtins.find((agent) => agent.name === "reviewer")?.override?.path,
			path.join(tempHome, ".pi", "agent", "settings.json"),
		);
	});

	it("lets an explicit same-scope thinking override opt back in when global thinking is disabled", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				disableThinking: true,
				agentOverrides: {
					reviewer: {
						thinking: "high",
					},
				},
			},
		});

		const agents = discoverAgents(tempProject, "both").agents;
		const reviewer = agents.find((agent) => agent.name === "reviewer");
		const worker = agents.find((agent) => agent.name === "worker");
		assert.ok(reviewer);
		assert.ok(worker);
		assert.equal(reviewer.thinking, "high");
		assert.equal(worker.thinking, undefined);
	});

	it("lets project settings disable builtin thinking even when user overrides request it", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					reviewer: {
						thinking: "xhigh",
					},
				},
			},
		});
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: {
				disableThinking: true,
			},
		});

		const reviewer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "reviewer");
		assert.ok(reviewer);
		assert.equal(reviewer.thinking, undefined);
	});

	it("surfaces malformed subagent default model settings", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		writeJson(settingsPath, {
			subagents: {
				defaultModel: "",
			},
		});

		assert.throws(
			() => discoverAgents(tempProject, "both"),
			(error: unknown) => error instanceof Error
				&& error.message.includes(settingsPath)
				&& error.message.includes("defaultModel"),
		);
	});

	it("surfaces malformed global thinking settings", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		writeJson(settingsPath, {
			subagents: {
				disableThinking: "yes",
			},
		});

		assert.throws(
			() => discoverAgents(tempProject, "both"),
			(error: unknown) => error instanceof Error
				&& error.message.includes(settingsPath)
				&& error.message.includes("disableThinking"),
		);
	});

	it("prefers project settings overrides over user settings overrides", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { reviewer: { model: "openai/gpt-5.4" } } },
		});
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { reviewer: { model: "openai-codex/gpt-5.4-mini", thinking: "high" } } },
		});

		const reviewer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "reviewer");
		assert.ok(reviewer);
		assert.equal(reviewer.model, "openai-codex/gpt-5.4-mini");
		assert.equal(reviewer.thinking, "high");
		assert.equal(reviewer.override?.scope, "project");
		assert.equal(reviewer.override?.path, path.join(tempProject, ".pi", "settings.json"));
	});

	it("layers a project override on top of a user override for a builtin agent instead of discarding it", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { scout: { model: "openrouter/user-model", description: "User description" } } },
		});
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { scout: { thinking: "high", description: "Project description" } } },
		});

		const scout = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "scout");
		assert.ok(scout);
		assert.equal(scout.model, "openrouter/user-model");
		assert.equal(scout.thinking, "high");
		assert.equal(scout.description, "Project description");
		assert.equal(scout.override?.scope, "project");
		const models = modelsText(tempProject, "scout");
		assert.match(models, /Source: user override/);
		assert.match(models, /Override file:\n  .*\/\.pi\/agent\/settings\.json\n/);
	});

	it("layers active-provider overrides over default agentOverrides", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					worker: { model: "openai/gpt-5-mini", thinking: "low" },
				},
				agentOverridesByProvider: {
					"github-copilot": {
						worker: { model: "github-copilot/gpt-5-mini", thinking: "high" },
					},
					openrouter: {
						worker: { model: "openrouter/openai/gpt-5-mini" },
					},
				},
			},
		});

		const defaultWorker = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "worker");
		const copilotWorker = discoverAgents(tempProject, "both", "github-copilot").agents.find((agent) => agent.name === "worker");
		const openrouterWorker = discoverAgents(tempProject, "both", "openrouter").agents.find((agent) => agent.name === "worker");
		assert.equal(defaultWorker?.model, "openai/gpt-5-mini");
		assert.equal(defaultWorker?.thinking, "low");
		assert.equal(copilotWorker?.model, "github-copilot/gpt-5-mini");
		assert.equal(copilotWorker?.thinking, "high");
		assert.equal(openrouterWorker?.model, "openrouter/openai/gpt-5-mini");
		assert.equal(openrouterWorker?.thinking, "low");
	});

	it("keeps project precedence when provider-specific overrides are active", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverridesByProvider: { openrouter: { worker: { model: "openrouter/user-model", thinking: "low" } } } },
		});
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: {
				agentOverrides: {
					worker: { thinking: "medium" },
				},
				agentOverridesByProvider: {
					openrouter: { worker: { model: "openrouter/project-model", thinking: "high" } },
				},
			},
		});

		const worker = discoverAgents(tempProject, "both", "openrouter").agents.find((agent) => agent.name === "worker");
		assert.equal(worker?.model, "openrouter/project-model");
		assert.equal(worker?.thinking, "high");
		assert.equal(worker?.override?.scope, "project");
	});

	it("keeps provider overrides unambiguous for agents named like override fields", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverridesByProvider: {
					openrouter: {
						model: { model: "openrouter/special-model" },
						tools: { thinking: "high" },
					},
				},
			},
		});
		fs.mkdirSync(path.join(tempHome, ".pi", "agent", "agents"), { recursive: true });
		for (const name of ["model", "tools"]) {
			fs.writeFileSync(path.join(tempHome, ".pi", "agent", "agents", `${name}.md`), `---\nname: ${name}\ndescription: ${name}\n---\n`, "utf-8");
		}

		const agents = discoverAgents(tempProject, "both", "openrouter").agents;
		assert.equal(agents.find((agent) => agent.name === "model")?.model, "openrouter/special-model");
		assert.equal(agents.find((agent) => agent.name === "tools")?.thinking, "high");
	});

	it("layers a project override on top of a user override for a custom agent instead of discarding it", () => {
		// Regression test: a custom agent (e.g. a reviewer persona shipped as a .md
		// file with no model/thinking in frontmatter) that gets its
		// model pin exclusively from a *user*-scope agentOverrides entry must keep
		// that pin when a *project*-scope override adds an unrelated field (here:
		// subagentOnlyExtensions).
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					"persona-reviewer": {
						model: "anthropic/claude-opus-4-8",
						thinking: "high",
					},
				},
			},
		});
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: {
				agentOverrides: {
					"persona-reviewer": {
						subagentOnlyExtensions: ["./tools/child-only.ts"],
					},
				},
			},
		});
		writeUserAgent(tempHome, "persona-reviewer", `---\nname: persona-reviewer\ndescription: Shared review persona\n---\n\nReview the diff.\n`);

		const reviewer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "persona-reviewer");
		assert.ok(reviewer);
		assert.equal(reviewer.model, "anthropic/claude-opus-4-8");
		assert.equal(reviewer.thinking, "high");
		assert.deepEqual(reviewer.subagentOnlyExtensions, [path.join(tempProject, ".pi", "tools", "child-only.ts")]);
		assert.equal(reviewer.override?.scope, "project");
		assert.match(modelsText(tempProject, "persona-reviewer"), /Source: user override/);
	});

	it("lets a project override flip `disabled` on a custom agent even after a user override already set it", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					"disable-flip-a": { disabled: true },
					"disable-flip-b": { disabled: false },
				},
			},
		});
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: {
				agentOverrides: {
					"disable-flip-a": { disabled: false },
					"disable-flip-b": { disabled: true },
				},
			},
		});
		writeUserAgent(tempHome, "disable-flip-a", `---\nname: disable-flip-a\ndescription: User disables, project re-enables\n---\n\nBody.\n`);
		writeUserAgent(tempHome, "disable-flip-b", `---\nname: disable-flip-b\ndescription: User enables, project disables\n---\n\nBody.\n`);

		// discoverAgents filters out agents whose final `.disabled` resolves to
		// true (agents.ts: `.filter((agent) => agent.disabled !== true)`), so
		// presence/absence in the returned list is the observable signal here,
		// not a `.disabled` property on the result.
		const agents = discoverAgents(tempProject, "both").agents;
		const flipA = agents.find((agent) => agent.name === "disable-flip-a");
		const flipB = agents.find((agent) => agent.name === "disable-flip-b");
		assert.ok(flipA, "project override (disabled: false) must win over user override (disabled: true), so the agent stays enabled and listed");
		assert.equal(flipB, undefined, "project override (disabled: true) must win over user override (disabled: false), so the agent ends up disabled and unlisted");
	});

	it("applies acceptance role precedence and false clearing to builtin and custom agents", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					reviewer: { acceptanceRole: "read-only" },
					scout: { acceptanceRole: "read-only" },
					implementer: { acceptanceRole: "read-only" },
				},
			},
		});
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: {
				agentOverrides: {
					reviewer: { acceptanceRole: "writer" },
					scout: { acceptanceRole: false },
					implementer: { acceptanceRole: false },
				},
			},
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: TDD implementer\n---\n\nDrive the failing test first.\n`);

		const agents = discoverAgents(tempProject, "both").agents;
		assert.equal(agents.find((agent) => agent.name === "reviewer")?.acceptanceRole, "writer");
		assert.equal(agents.find((agent) => agent.name === "scout")?.acceptanceRole, undefined);
		assert.equal(agents.find((agent) => agent.name === "implementer")?.acceptanceRole, undefined);
		assert.equal(agents.find((agent) => agent.name === "implementer")?.override?.scope, "project");
	});

	it("does not apply project settings overrides when scope is user", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { reviewer: { model: "openai/gpt-5.4" } } },
		});
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { reviewer: { model: "openai-codex/gpt-5.4-mini" } } },
		});

		const reviewer = discoverAgents(tempProject, "user").agents.find((agent) => agent.name === "reviewer");
		assert.ok(reviewer);
		assert.equal(reviewer.model, "openai/gpt-5.4");
		assert.equal(reviewer.override?.scope, "user");
	});

	it("does not apply user settings overrides when scope is project", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { reviewer: { model: "openai/gpt-5.4" } } },
		});

		const reviewer = discoverAgents(tempProject, "project").agents.find((agent) => agent.name === "reviewer");
		assert.ok(reviewer);
		assert.notEqual(reviewer.model, "openai/gpt-5.4");
		assert.equal(reviewer.override, undefined);
	});

	it("does not read malformed out-of-scope settings files", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		fs.mkdirSync(path.join(tempHome, ".pi", "agent"), { recursive: true });
		fs.writeFileSync(path.join(tempHome, ".pi", "agent", "settings.json"), '{"subagents":', "utf-8");
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { reviewer: { model: "openai-codex/gpt-5.4-mini" } } },
		});

		const reviewer = discoverAgents(tempProject, "project").agents.find((agent) => agent.name === "reviewer");
		assert.ok(reviewer);
		assert.equal(reviewer.model, "openai-codex/gpt-5.4-mini");
		assert.equal(reviewer.override?.scope, "project");
	});

	it("agentOverrides replace frontmatter for a shadowing project agent", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { reviewer: { model: "openai/gpt-5.4" } } },
		});
		writeProjectAgent(tempProject, "reviewer", `---\nname: reviewer\ndescription: Project reviewer\nmodel: google/gemini-3-pro\n---\n\nUse the project reviewer.\n`);

		const reviewer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "reviewer");
		assert.ok(reviewer);
		assert.equal(reviewer.source, "project");
		assert.equal(reviewer.model, "openai/gpt-5.4");
		assert.equal(reviewer.override?.scope, "project");
	});

	it("applies project agentOverrides to a custom project agent", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: {
				agentOverrides: {
					implementer: {
						output: "artifacts/implementer.md",
						outputMode: "file-only",
						defaultReads: ["CONTEXT.md", "docs/spec.md"],
						model: "anthropic/claude-sonnet-4-6",
						fast: true,
						thinking: "high",
						systemPromptMode: "append",
						inheritProjectContext: true,
						inheritSkills: true,
						defaultContext: "fork",
						acceptanceRole: "writer",
						tools: ["bash", "mcp:xcodebuild_list_sims"],
						skills: ["tdd"],
						subagentOnlyExtensions: ["./tools/child-review.ts"],
					},
				},
			},
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: TDD implementer\n---\n\nDrive the failing test first.\n`);

		const implementer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "implementer");
		assert.ok(implementer);
		assert.equal(implementer.source, "project");
		assert.equal(implementer.output, "artifacts/implementer.md");
		assert.equal(implementer.outputMode, "file-only");
		assert.deepEqual(implementer.defaultReads, ["CONTEXT.md", "docs/spec.md"]);
		assert.equal(implementer.model, "anthropic/claude-sonnet-4-6");
		assert.equal(implementer.fast, true);
		assert.equal(implementer.thinking, "high");
		assert.equal(implementer.systemPromptMode, "append");
		assert.equal(implementer.inheritProjectContext, true);
		assert.equal(implementer.inheritSkills, true);
		assert.equal(implementer.defaultContext, "fork");
		assert.equal(implementer.acceptanceRole, "writer");
		assert.deepEqual(implementer.tools, ["bash"]);
		assert.deepEqual(implementer.mcpDirectTools, ["xcodebuild_list_sims"]);
		assert.deepEqual(implementer.skills, ["tdd"]);
		assert.deepEqual(implementer.subagentOnlyExtensions, [path.join(tempProject, ".pi", "tools", "child-review.ts")]);
		assert.equal(implementer.override?.scope, "project");
		assert.equal(implementer.override?.path, path.join(tempProject, ".pi", "settings.json"));
	});

	it("applies user agentOverrides to a custom user agent", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { implementer: { model: "anthropic/claude-sonnet-4-6" } } },
		});
		writeUserAgent(tempHome, "implementer", `---\nname: implementer\ndescription: TDD implementer\n---\n\nDrive the failing test first.\n`);

		const implementer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "implementer");
		assert.ok(implementer);
		assert.equal(implementer.source, "user");
		assert.equal(implementer.model, "anthropic/claude-sonnet-4-6");
		assert.equal(implementer.override?.scope, "user");
	});

	it("applies user agentOverrides to a custom project agent when project settings have no entry", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { implementer: { model: "anthropic/claude-sonnet-4-6" } } },
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: TDD implementer\n---\n\nDrive the failing test first.\n`);

		const implementer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "implementer");
		assert.ok(implementer);
		assert.equal(implementer.source, "project");
		assert.equal(implementer.model, "anthropic/claude-sonnet-4-6");
		assert.equal(implementer.override?.scope, "user");
	});

	it("prefers project agentOverrides over user agentOverrides on a custom project agent", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { implementer: { model: "anthropic/claude-sonnet-4-6", output: "user.md", defaultReads: ["user.md"] } } },
		});
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { implementer: { model: "openai/gpt-5.4", output: "project.md", defaultReads: ["project.md"] } } },
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: TDD implementer\n---\n\nDrive the failing test first.\n`);

		const implementer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "implementer");
		assert.ok(implementer);
		assert.equal(implementer.model, "openai/gpt-5.4");
		assert.equal(implementer.output, "project.md");
		assert.deepEqual(implementer.defaultReads, ["project.md"]);
		assert.equal(implementer.override?.scope, "project");
	});

	it("agentOverrides replace explicit custom frontmatter fields", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: {
				agentOverrides: {
					implementer: {
						output: "artifacts/override.md",
						outputMode: "file-only",
						defaultReads: ["override.md"],
						model: "anthropic/claude-sonnet-4-6",
						fast: true,
						thinking: "high",
						tools: ["bash"],
						skills: ["override-skill"],
						inheritProjectContext: true,
						defaultContext: "fork",
						acceptanceRole: "writer",
						systemPrompt: "Override prompt",
					},
				},
			},
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: TDD implementer\noutput: artifacts/explicit.md\noutputMode: inline\ndefaultReads: explicit.md\nmodel: google/gemini-3-pro\nfast: false\nthinking: medium\ntools: read, mcp:local_tool\nskills: agent-skill\ninheritProjectContext: false\ndefaultContext: fresh\nacceptanceRole: read-only\n---\n\nDrive the failing test first.\n`);

		const implementer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "implementer");
		assert.ok(implementer);
		assert.equal(implementer.output, "artifacts/override.md");
		assert.equal(implementer.outputMode, "file-only");
		assert.deepEqual(implementer.defaultReads, ["override.md"]);
		assert.equal(implementer.model, "anthropic/claude-sonnet-4-6");
		assert.equal(implementer.fast, true);
		assert.equal(implementer.thinking, "high");
		assert.deepEqual(implementer.tools, ["bash"]);
		assert.equal(implementer.mcpDirectTools, undefined);
		assert.deepEqual(implementer.skills, ["override-skill"]);
		assert.equal(implementer.inheritProjectContext, true);
		assert.equal(implementer.defaultContext, "fork");
		assert.equal(implementer.acceptanceRole, "writer");
		assert.equal(implementer.systemPrompt, "Override prompt");
		assert.equal(implementer.override?.scope, "project");
	});

	it("lets false overrides clear explicit output and defaultReads frontmatter", () => {
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			subagents: { agentOverrides: { implementer: { output: false, defaultReads: false } } },
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: TDD implementer\noutput: explicit.md\ndefaultReads: explicit.md\n---\n\nDrive the failing test first.\n`);

		const implementer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "implementer");
		assert.equal(implementer?.output, undefined);
		assert.deepEqual(implementer?.defaultReads, undefined);
	});

	it("keeps an explicit empty defaultReads override distinct from false", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { implementer: { defaultReads: [] } } },
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: TDD implementer\n---\n\nDrive the failing test first.\n`);

		const implementer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "implementer");
		assert.deepEqual(implementer?.defaultReads, []);
	});

	it("leaves a custom agent untouched when no agentOverrides entry matches its name", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { agentOverrides: { reviewer: { model: "openai/gpt-5.4" } } },
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: TDD implementer\n---\n\nDrive the failing test first.\n`);

		const implementer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "implementer");
		assert.ok(implementer);
		assert.equal(implementer.model, undefined);
		assert.equal(implementer.override, undefined);
	});

	it("disableBuiltins does not disable custom agents", () => {
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: { disableBuiltins: true },
		});
		writeProjectAgent(tempProject, "implementer", `---\nname: implementer\ndescription: TDD implementer\n---\n\nDrive the failing test first.\n`);

		const implementer = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "implementer");
		assert.ok(implementer);
		assert.notEqual(implementer.disabled, true);
	});

	it("does not create a settings file when removing a non-existent override", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		assert.equal(fs.existsSync(settingsPath), false);
		removeBuiltinAgentOverride(tempProject, "reviewer", "user");
		assert.equal(fs.existsSync(settingsPath), false);
	});

	it("does not preserve empty or whitespace machine values when clearing other override fields", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		for (const machine of ["", " \t "]) {
			writeJson(settingsPath, { subagents: { agentOverrides: { reviewer: { machine, model: "openai/gpt-5.4" } } } });
			removeBuiltinAgentOverride(tempProject, "reviewer", "user", { preserveMachine: true });
			assert.equal((JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as { subagents?: unknown }).subagents, undefined);
		}
	});

	it("surfaces malformed settings files instead of silently ignoring them", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
		fs.writeFileSync(settingsPath, '{"subagents":', "utf-8");

		assert.throws(
			() => discoverAgents(tempProject, "both"),
			(error: unknown) => error instanceof Error
				&& error.message.includes(settingsPath)
				&& error.message.includes("Failed to parse settings file"),
		);
	});

	it("surfaces settings read failures without mislabeling them as parse errors", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		fs.mkdirSync(settingsPath, { recursive: true });

		assert.throws(
			() => discoverAgents(tempProject, "both"),
			(error: unknown) => error instanceof Error
				&& error.message.includes(settingsPath)
				&& error.message.includes("Failed to read settings file"),
		);
	});

	it("surfaces malformed builtin override entries instead of silently ignoring them", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		writeJson(settingsPath, {
			subagents: {
				agentOverrides: {
					reviewer: {
						inheritProjectContext: "true",
					},
				},
			},
		});

		assert.throws(
			() => discoverAgents(tempProject, "both"),
			(error: unknown) => error instanceof Error
				&& error.message.includes(settingsPath)
				&& error.message.includes("reviewer")
				&& error.message.includes("inheritProjectContext"),
		);
	});

	it("surfaces malformed acceptance role override values", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		writeJson(settingsPath, {
			subagents: {
				agentOverrides: {
					reviewer: {
						acceptanceRole: "observer",
					},
				},
			},
		});

		assert.throws(
			() => discoverAgents(tempProject, "both"),
			(error: unknown) => error instanceof Error
				&& error.message.includes(settingsPath)
				&& error.message.includes("reviewer")
				&& error.message.includes("acceptanceRole"),
		);
	});

	it("surfaces malformed description override values", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		for (const description of ["", 42]) {
			writeJson(settingsPath, {
				subagents: { agentOverrides: { reviewer: { description } } },
			});
			assert.throws(
				() => discoverAgents(tempProject, "both"),
				(error: unknown) => error instanceof Error
					&& error.message.includes(settingsPath)
					&& error.message.includes("reviewer")
					&& error.message.includes("description"),
			);
		}
	});

	it("rejects unsupported outputMode override values", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		for (const outputMode of ["artifact-only", false]) {
			writeJson(settingsPath, {
				subagents: {
					agentOverrides: {
						reviewer: { outputMode },
					},
				},
			});

			assert.throws(
				() => discoverAgents(tempProject, "both"),
				(error: unknown) => error instanceof Error
					&& error.message.includes(settingsPath)
					&& error.message.includes("reviewer")
					&& error.message.includes("outputMode"),
			);
		}
	});

	it("applies output and defaultReads overrides to bundled and package agents and supports false clears", () => {
		const packageRoot = path.join(tempProject, "package-agents");
		fs.mkdirSync(path.join(packageRoot, "agents"), { recursive: true });
		writeJson(path.join(packageRoot, "package.json"), { "pi-subagents": { agents: ["agents"] } });
		fs.writeFileSync(path.join(packageRoot, "agents", "package-scout.md"), `---\nname: package-scout\ndescription: Package scout\noutput: package-frontmatter.md\ndefaultReads: PACKAGE-FRONTMATTER.md\n---\n\nScout the package.\n`, "utf-8");
		writeJson(path.join(tempProject, ".pi", "settings.json"), {
			packages: [packageRoot],
			subagents: { agentOverrides: { "package-scout": { output: "package.md", defaultReads: ["PACKAGE.md"] } } },
		});
		writeJson(path.join(tempHome, ".pi", "agent", "settings.json"), {
			subagents: {
				agentOverrides: {
					scout: { output: "research-scout-results.md", defaultReads: ["AGENTS.md"] },
					reviewer: { output: false, defaultReads: false },
				},
			},
		});

		const agents = discoverAgents(tempProject, "both").agents;
		assert.equal(agents.find((agent) => agent.name === "scout")?.output, "research-scout-results.md");
		assert.deepEqual(agents.find((agent) => agent.name === "scout")?.defaultReads, ["AGENTS.md"]);
		assert.equal(agents.find((agent) => agent.name === "reviewer")?.output, undefined);
		assert.equal(agents.find((agent) => agent.name === "reviewer")?.defaultReads, undefined);
		assert.equal(agents.find((agent) => agent.name === "package-scout")?.output, "package.md");
		assert.deepEqual(agents.find((agent) => agent.name === "package-scout")?.defaultReads, ["PACKAGE.md"]);
	});

	it("surfaces malformed output and defaultReads override values", () => {
		const settingsPath = path.join(tempHome, ".pi", "agent", "settings.json");
		for (const [field, value] of [["output", 42], ["output", ""], ["output", "  "], ["defaultReads", ["ok", 42]]] as const) {
			writeJson(settingsPath, { subagents: { agentOverrides: { reviewer: { [field]: value } } } });
			assert.throws(
				() => discoverAgents(tempProject, "both"),
				(error: unknown) => error instanceof Error && error.message.includes(settingsPath) && error.message.includes("reviewer") && error.message.includes(field),
			);
		}
	});

	it("builds description changes and false sentinels when an override clears builtin fields", () => {
		const override = buildBuiltinOverrideConfig(
			{
				description: "Base description",
				output: "base-output.md",
				defaultReads: ["base-read.md"],
				model: "openai-codex/gpt-5.4-mini",
				thinking: "high",
				systemPromptMode: "append",
				inheritProjectContext: true,
				inheritGlobalContext: true,
				inheritSkills: false,
				defaultContext: "fork",
				acceptanceRole: "read-only",
				systemPrompt: "Base prompt",
				skills: ["safe-bash"],
				tools: ["bash"],
				mcpDirectTools: ["xcodebuild_list_sims"],
				subagentOnlyExtensions: ["./tools/base-child.ts"],
			},
			{
				description: "Override description",
				output: undefined,
				defaultReads: undefined,
				model: undefined,
				thinking: undefined,
				systemPromptMode: "replace",
				inheritProjectContext: false,
				inheritGlobalContext: false,
				inheritSkills: false,
				defaultContext: undefined,
				acceptanceRole: undefined,
				systemPrompt: "Base prompt",
				skills: undefined,
				tools: undefined,
				mcpDirectTools: undefined,
				subagentOnlyExtensions: undefined,
			},
		);

		assert.deepEqual(override, {
			description: "Override description",
			output: false,
			defaultReads: false,
			model: false,
			thinking: false,
			systemPromptMode: "replace",
			inheritProjectContext: false,
			inheritGlobalContext: false,
			defaultContext: false,
			acceptanceRole: false,
			skills: false,
			tools: false,
			subagentOnlyExtensions: false,
		});
		assert.ok(override);
		fs.mkdirSync(path.join(tempProject, ".pi"), { recursive: true });
		saveBuiltinAgentOverride(tempProject, "reviewer", "project", override);
		const savedOverride = JSON.parse(fs.readFileSync(path.join(tempProject, ".pi", "settings.json"), "utf-8"));
		assert.equal(savedOverride.subagents.agentOverrides.reviewer.output, false);
		assert.equal(savedOverride.subagents.agentOverrides.reviewer.defaultReads, false);
		assert.equal(discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "reviewer")?.description, "Override description");

		saveBuiltinAgentOverride(tempProject, "scout", "project", { output: "research.md", defaultReads: ["CONTEXT.md"] });
		const scout = discoverAgents(tempProject, "both").agents.find((agent) => agent.name === "scout");
		assert.equal(scout?.output, "research.md");
		assert.deepEqual(scout?.defaultReads, ["CONTEXT.md"]);

		const whitespaceDescription = buildBuiltinOverrideConfig(
			{ description: "Base description" },
			{ description: "   " } as Parameters<typeof buildBuiltinOverrideConfig>[1],
		);
		assert.equal(whitespaceDescription, undefined);
	});
});
