import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type Message } from "@earendil-works/pi-ai";
import { createCodemodeExtension, createToolSearchExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession, type ExtensionAPI, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import registerSubagentExtension from "../../src/extension/index.ts";
import { unreachableRareToolText } from "../../src/extension/rare-tools.ts";

let root: string;
let cwd: string;
let agentDir: string;
const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
const priorChild = process.env.PI_SUBAGENT_CHILD;

before(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-rare-tools-"));
	cwd = path.join(root, "project");
	agentDir = path.join(root, "agent");
	fs.mkdirSync(cwd);
	fs.mkdirSync(agentDir);
	fs.writeFileSync(path.join(cwd, "nightly.js"), 'return await runs.run("main", { agent: "scout", task: "Look around", label: "Look around" });\n');
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_SUBAGENT_CHILD;
});

after(() => {
	if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
	if (priorChild === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = priorChild;
	fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function writeConfig(config: Record<string, unknown>): void {
	fs.mkdirSync(path.join(agentDir, "extensions", "subagent"), { recursive: true });
	fs.writeFileSync(path.join(agentDir, "extensions", "subagent", "config.json"), JSON.stringify(config));
}

type Step = [string, Record<string, unknown>] | string;

/** Runs one prompt in a Pi session that loads pi-subagents; returns every request's messages, the tool results and the registered tools. */
async function runSession(options: { steps: Step[]; sessionManager?: SessionManager; extensions?: ExtensionFactory[]; config?: Record<string, unknown> }) {
	writeConfig(options.config ?? {});
	const faux = fauxProvider({ provider: "rare-tools", models: [{ id: "local" }], tokensPerSecond: 100_000 });
	const requests: Message[][] = [];
	const steps = [...options.steps];
	faux.setResponses(Array.from({ length: steps.length + 1 }, () => (context) => {
		requests.push(context.messages);
		const next = steps.shift() ?? "done";
		return typeof next === "string" ? fauxAssistantMessage(next) : fauxAssistantMessage([fauxToolCall(next[0], next[1])], { stopReason: "toolUse" });
	}));
	let api: ExtensionAPI | undefined;
	const settingsManager = SettingsManager.inMemory({});
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [registerSubagentExtension, ...(options.extensions ?? []), (pi) => { api = pi; pi.registerProvider(faux.provider); }],
	});
	await resourceLoader.reload();
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json"), allowModelNetwork: false });
	const sessionManager = options.sessionManager ?? SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime, model: faux.getModel("local"), sessionManager, noTools: "builtin" });
	try {
		await session.bindExtensions({});
		const registered = api!.getAllTools().map((tool) => tool.name);
		await session.prompt("Go.");
		const results = (session.messages as Array<{ role: string; toolName?: string; isError?: boolean; content?: Array<{ text?: string }> }>)
			.filter((message) => message.role === "toolResult")
			.map((message) => ({ tool: message.toolName, isError: message.isError === true, text: (message.content ?? []).map((part) => part.text ?? "").join("\n") }));
		return { requests, results, registered, sessionManager };
	} finally {
		// SAFETY: AgentSession exposes its extension runner; its public type omits emit.
		await (session.extensionRunner as unknown as { emit(event: unknown): Promise<unknown> }).emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
}

const declared = (messages: Message[]) => getCurrentTools(messages).map((tool) => tool.name);

it("an old rare action names its tool and how to reach it when Pi's tool_search is not registered", () => {
	assert.match(unreachableRareToolText("schedule.create")!, /^subagent: 'schedule\.create' is done by subagent_schedule, .*tool_search is not registered here\. Start Pi with -e builtin:tool-search .*searchTools\(\)/);
	assert.match(unreachableRareToolText("mission.close")!, /subagent_mission/);
	assert.equal(unreachableRareToolText("status"), undefined, "a core action is not a rare tool's");
});

describe("rare tools", () => {
	it("are found by tool_search, which pi-subagents turns on, and a found schedule tool creates a schedule", { timeout: 60_000 }, async () => {
		const { requests, results } = await runSession({
			extensions: [createToolSearchExtension()],
			steps: [
				["tool_search", { query: "schedule" }],
				["subagent_schedule", { op: "create", name: "nightly", file: "nightly.js", every: "day", at: "09:00", timezone: "UTC" }],
				["subagent_schedule", { op: "list" }],
			],
		});
		assert.ok(declared(requests[0]!).includes("tool_search"), declared(requests[0]!).join(", "));
		assert.ok(!declared(requests[0]!).includes("subagent_schedule"), "a rare tool is not declared before a search loads it");
		assert.ok(declared(requests[1]!).includes("subagent_schedule"), declared(requests[1]!).join(", "));
		const [, created, listed] = results;
		assert.equal(created?.isError, false, created?.text);
		assert.match(listed!.text, /nightly/);
	});

	it("are registered only when their feature is on", { timeout: 60_000 }, async () => {
		const all = await runSession({ steps: [] });
		assert.ok(all.registered.includes("subagent_schedule") && all.registered.includes("subagent_mission"), all.registered.join(", "));
		const noSchedules = await runSession({ steps: [], config: { scheduledRuns: { enabled: false } } });
		assert.ok(!noSchedules.registered.includes("subagent_schedule"));
		assert.ok(noSchedules.registered.includes("subagent_mission"));
		const noMissions = await runSession({ steps: [], config: { disabledFeatures: ["missions"] } });
		assert.ok(!noMissions.registered.includes("subagent_mission"));
		assert.ok(noMissions.registered.includes("subagent_schedule"));
	});

	it("give a resumed session that never had tool_search an appended tool change, not a new first system message", { timeout: 60_000 }, async () => {
		const first = await runSession({ steps: ["ok"] });
		assert.ok(!declared(first.requests[0]!).includes("tool_search"));
		const entries = structuredClone(first.sessionManager.getEntries());
		const resumed = await runSession({ extensions: [createToolSearchExtension()], steps: ["ok"], sessionManager: SessionManager.inMemory(cwd, undefined, entries) });
		const request = resumed.requests[0]!;
		assert.deepEqual(request[0], first.requests[0]![0], "the first system message is unchanged");
		const added = request.slice(1).filter((message) => message.role === "system").flatMap((message) => message.role === "system" ? (message.toolsAdded ?? []).map((tool) => tool.name) : []);
		assert.deepEqual(added, ["tool_search"]);
	});

	it("refuse a codemode script's schedule create when the authority policy asks the user to confirm", { timeout: 60_000 }, async () => {
		const { results } = await runSession({
			config: { authorityPolicy: { scheduleCreate: "confirm" } },
			extensions: [createCodemodeExtension({ models: false }), (pi) => pi.on("session_start", () => pi.setActiveTools([...pi.getActiveTools(), "codemode"]))],
			steps: [["codemode", { code: `let refusal = "ran";
try { await tools.subagent_schedule({ op: "create", name: "refused-nightly", file: "nightly.js", every: "day", at: "09:00", timezone: "UTC" }); } catch (error) { refusal = String(error.message); }
return refusal + "\\n" + await tools.subagent_schedule({ op: "list" });` }]],
		});
		assert.match(results[0]!.text, /subagent_schedule create cannot run from a codemode script: authorityPolicy\.scheduleCreate is "confirm"/);
		assert.doesNotMatch(results[0]!.text, /refused-nightly/, "no schedule was stored");
	});
});
