import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, type Message } from "@earendil-works/pi-ai";
import { createCodemodeExtension, createToolSearchExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession, type ExtensionAPI, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import registerSubagentExtension from "../../src/extension/index.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { rareFronts } from "../../src/extension/rare-tools.ts";
import { resolveDisabledFeatureSurface, type SubagentFeature } from "../../src/shared/disabled-features.ts";
import { frontsWithRecorder } from "../support/fronts-recorder.ts";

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

/**
 * Runs prompts (default one) in a Pi session that loads pi-subagents, with `/reload` before each later one when
 * `reload` is set; returns every request's messages, the tool results and the registered tools.
 */
async function runSession(options: { steps: Step[]; sessionManager?: SessionManager; extensions?: ExtensionFactory[]; config?: Record<string, unknown>; tools?: string[]; prompts?: number; reload?: boolean }) {
	writeConfig(options.config ?? {});
	const faux = fauxProvider({ provider: "rare-tools", models: [{ id: "local" }], tokensPerSecond: 100_000 });
	const requests: Message[][] = [];
	const steps = [...options.steps];
	const prompts = options.prompts ?? 1;
	faux.setResponses(Array.from({ length: steps.length + prompts }, () => (context) => {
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
	const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime, model: faux.getModel("local"), sessionManager, noTools: "builtin", ...(options.tools ? { tools: options.tools } : {}) });
	try {
		await session.bindExtensions({});
		const registered = api!.getAllTools().map((tool) => tool.name);
		for (let prompt = 0; prompt < prompts; prompt++) {
			if (prompt > 0 && options.reload) await session.reload();
			await session.prompt("Go.");
		}
		const results = (session.messages as Array<{ role: string; toolName?: string; isError?: boolean; content?: Array<{ text?: string }>; details?: { schedules?: { records?: Array<Record<string, unknown>> } } }>)
			.filter((message) => message.role === "toolResult")
			.map((message) => ({ tool: message.toolName, isError: message.isError === true, text: (message.content ?? []).map((part) => part.text ?? "").join("\n"), schedules: message.details?.schedules?.records }));
		return { requests, results, registered, sessionManager };
	} finally {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
}

const declared = (messages: Message[]) => getCurrentTools(messages).map((tool) => tool.name);

const rareToolsWithRecorder = () => frontsWithRecorder(rareFronts(undefined));

it("send the executor each rare tool op as its old action with the flat fields", async () => {
	const { tools, requests } = rareToolsWithRecorder();
	const table: Array<[string, Record<string, string>, Record<string, unknown>]> = [
		["subagent_schedule", { list: "schedule.list", show: "schedule.show", history: "schedule.history", pause: "schedule.pause", resume: "schedule.resume", run: "schedule.run", "run-due": "schedule.run-due", delete: "schedule.delete" }, { id: "s1" }],
		["subagent_mission", { create: "mission.create", list: "mission.list", show: "mission.show", update: "mission.update", "resolve-decision": "mission.resolve-decision", "attach-run": "mission.attach-run", close: "mission.close" }, { missionId: "m1", id: "r1" }],
		["subagent_lane", { status: "lane.status", recordMerge: "lane.recordMerge", recordSupersession: "lane.recordSupersession" }, { handoffPath: "h.json", laneId: "l1" }],
		["subagent_worktree", { cleanup: "worktree.cleanup", discard: "worktree.discard" }, { repo: "/repo", mode: "plan" }],
		["subagent_agent_edit", { create: "create", update: "update", delete: "delete", eject: "eject", disable: "disable", enable: "enable", reset: "reset" }, { agent: "auditor", agentScope: "user" }],
		["subagent_refine", { refine: "refine", show: "refine.show", rollback: "refine.rollback" }, { agent: "reviewer" }],
		["subagent_watchdog", { status: "watchdog.status", check: "watchdog.check", configure: "watchdog.configure", "recommend-model": "watchdog.recommend-model" }, { scope: "session", target: "main" }],
		["subagent_inspector", { open: "inspector.open", command: "inspector.command", status: "inspector.status", close: "inspector.close" }, { id: "r1", index: 0 }],
		["subagent_project", { open: "project.open", status: "project.status", close: "project.close" }, { cwd: "/repo", message: "Start here." }],
		["subagent_child_command", { status: "command.status", yield: "command.yield", cancel: "command.cancel" }, { id: "r1", index: 0, toolCallId: "call-1" }],
	];
	for (const [name, actions, fields] of table) {
		for (const [op, action] of Object.entries(actions)) {
			requests.length = 0;
			await tools.get(name)!("call", { op, ...fields }, undefined, undefined, {});
			assert.deepEqual(requests, [{ action, ...fields }], `${name} ${op}`);
		}
	}
	const single: Array<[string, Record<string, unknown>, unknown[]]> = [
		["subagent_schedule", { op: "create", name: "nightly", every: "6h", script: "return 1;" }, [{ action: "schedule.create", name: "nightly", every: "6h", workflowScript: "return 1;" }]],
		["subagent_schedule", { op: "create", name: "nightly", every: "6h", file: "nightly.js" }, [{ action: "schedule.create", name: "nightly", every: "6h", workflow: "./nightly.js" }]],
		["subagent_schedule", { op: "create", name: "nightly", every: "6h" }, [{ action: "schedule.create", name: "nightly", every: "6h", workflow: true }]],
		["subagent_spawn_budget", { additional: 2 }, [{ action: "grant-spawn-budget", additional: 2 }]],
		["subagent_dismiss", { ids: ["r1", "r2"] }, [{ action: "dismiss", id: "r1" }, { action: "dismiss", id: "r2" }]],
	];
	for (const [name, params, expected] of single) {
		requests.length = 0;
		await tools.get(name)!("call", params, undefined, undefined, {});
		assert.deepEqual(requests, expected, `${name} ${JSON.stringify(params)}`);
	}
});

it("omits exact \"null\" placeholders in rare tool arguments before validation", async () => {
	const { tools, requests } = rareToolsWithRecorder();
	const prepared = tools.get("subagent_schedule")!.prepare!({
		op: "create", name: "nightly", every: "1h", script: "return 1;",
		file: "null", args: "null", cwd: "null", timeoutMs: "null", quiet: "null", missionId: "null", baseRef: "null",
	}) as Record<string, unknown>;
	assert.deepEqual(prepared, { op: "create", name: "nightly", every: "1h", script: "return 1;" });
	await tools.get("subagent_schedule")!("glm", prepared, undefined, undefined, {});
	assert.deepEqual(requests, [{ action: "schedule.create", name: "nightly", every: "1h", workflowScript: "return 1;" }]);
	assert.deepEqual(tools.get("subagent_agent_edit")!.prepare!({ op: "null", agent: "reviewer", cwd: "null" }), { op: "null", agent: "reviewer" }, "a required value is not silently dropped");
});

it("preserves a targeted schedule id but omits create's unused id placeholder", async () => {
	const { tools, requests } = rareToolsWithRecorder();
	const paused = tools.get("subagent_schedule")!.prepare!({ op: "pause", id: "null" }) as Record<string, unknown>;
	assert.deepEqual(paused, { op: "pause", id: "null" });
	await tools.get("subagent_schedule")!("glm", paused, undefined, undefined, {});
	assert.deepEqual(requests, [{ action: "schedule.pause", id: "null" }]);
	requests.length = 0;
	const created = tools.get("subagent_schedule")!.prepare!({ op: "create", id: "null", name: "nightly", every: "1h", script: "return 1;" }) as Record<string, unknown>;
	assert.deepEqual(created, { op: "create", name: "nightly", every: "1h", script: "return 1;" });
	await tools.get("subagent_schedule")!("glm", created, undefined, undefined, {});
	assert.deepEqual(requests, [{ action: "schedule.create", name: "nightly", every: "1h", workflowScript: "return 1;" }]);
});

it("leave out exactly the rare tools of each disabled feature", () => {
	const names = (config: Parameters<typeof resolveDisabledFeatureSurface>[0]) => rareFronts(resolveDisabledFeatureSurface(config)).map((front) => front.name);
	const all = names({});
	assert.deepEqual(all, ["subagent_schedule", "subagent_mission", "subagent_lane", "subagent_worktree", "subagent_agent_edit", "subagent_refine", "subagent_watchdog", "subagent_inspector", "subagent_project", "subagent_spawn_budget", "subagent_child_command", "subagent_dismiss"]);
	const removed: Array<[SubagentFeature, string[]]> = [
		["missions", ["subagent_mission"]],
		["lane-management", ["subagent_lane", "subagent_worktree"]],
		["agent-management", ["subagent_agent_edit", "subagent_refine"]],
		["watchdog", ["subagent_watchdog"]],
		["panes", ["subagent_inspector", "subagent_project"]],
		["spawn-budget-grants", ["subagent_spawn_budget"]],
		["workflow-scripts", []],
	];
	for (const [feature, gone] of removed) assert.deepEqual(names({ disabledFeatures: [feature] }), all.filter((name) => !gone.includes(name)), feature);
	assert.deepEqual(names({ scheduledRuns: { enabled: false } }), all.filter((name) => name !== "subagent_schedule"));
});

it("refuse subagent_refine from a codemode script, which cannot wait for its reviewer child", async () => {
	const { tools, requests, fromScript } = rareToolsWithRecorder();
	fromScript("subagent_refine", "nested-1");
	await assert.rejects(tools.get("subagent_refine")!("nested-1", { op: "refine", agent: "reviewer" }, undefined, undefined, {}), /^Error: subagent_refine cannot run from a codemode script: it waits for a foreground reviewer child to finish\. Call subagent_refine directly outside codemode\.$/);
	assert.deepEqual(requests, []);
	await tools.get("subagent_refine")!("model-1", { op: "show", agent: "reviewer" }, undefined, undefined, {});
	assert.deepEqual(requests, [{ action: "refine.show", agent: "reviewer" }], "the model itself may call it");
});

it("declare the fields a model could send the old subagent tool for their actions", () => {
	const fronts = new Map(rareFronts(undefined).map((front) => [front.name, front]));
	const accepted: Array<[string, Record<string, unknown>]> = [
		["subagent_schedule", { op: "create", every: "6h", file: "nightly.js", baseRef: "main", timeoutMs: 600000, cwd: "/repo" }],
		["subagent_mission", { op: "show", missionId: "m1", cwd: "/repo" }],
		["subagent_lane", { op: "status", laneId: "l1", handoffPath: "h.json", cwd: "/repo" }],
		["subagent_worktree", { op: "cleanup", mode: "plan", cwd: "/repo" }],
		["subagent_agent_edit", { op: "update", agent: "auditor", config: { tools: "read, bash" }, cwd: "/repo" }],
		["subagent_refine", { op: "show", agent: "reviewer", cwd: "/repo" }],
		["subagent_watchdog", { op: "configure", target: "child", agent: "worker", scope: "project", model: "p/m" }],
		["subagent_inspector", { op: "open", id: "r1", cwd: "/repo" }],
	];
	for (const [name, params] of accepted) assert.ok(Value.Check(fronts.get(name)!.parameters, params), `${name} ${JSON.stringify(params)}`);
});

describe("rare tools", () => {
	it("are found by tool_search, which pi-subagents turns on, and a found schedule tool creates a schedule", { timeout: 60_000 }, async () => {
		const { requests, results } = await runSession({
			extensions: [createToolSearchExtension()],
			steps: [
				["tool_search", { query: "schedule" }],
				["subagent_schedule", { op: "create", name: "nightly", file: "nightly.js", every: "day", at: "09:00", timezone: "UTC", baseRef: "refs/heads/main", timeoutMs: 600000 }],
				["subagent_schedule", { op: "list" }],
			],
		});
		assert.ok(declared(requests[0]!).includes("tool_search"), declared(requests[0]!).join(", "));
		assert.ok(!declared(requests[0]!).includes("subagent_schedule"), "a rare tool is not declared before a search loads it");
		assert.ok(declared(requests[1]!).includes("subagent_schedule"), declared(requests[1]!).join(", "));
		const [, created, listed] = results;
		assert.equal(created?.isError, false, created?.text);
		assert.deepEqual(created!.schedules?.map((schedule) => [(schedule.target as Record<string, unknown>).baseRef, schedule.timeoutMs]), [["refs/heads/main", 600000]]);
		assert.match(listed!.text, /nightly/);
	});

	it("does not undo a live tool restriction at startup", async () => {
		const { requests } = await runSession({
			extensions: [createToolSearchExtension(), (pi) => pi.on("before_agent_start", () => pi.setActiveTools(["subagent_status"]))],
			steps: [],
		});
		assert.deepEqual(declared(requests[0]!), ["subagent_status"]);
	});

	it("does not add discovery when switching from codemode to a restricted tool set", async () => {
		const { requests } = await runSession({
			tools: ["+codemode"],
			extensions: [createCodemodeExtension({ models: false }), (pi) => pi.on("tool_result", () => pi.setActiveTools(["subagent_status"]))],
			steps: [["codemode", { code: "return 1" }]],
		});
		assert.deepEqual(declared(requests[1]!), ["subagent_status"]);
	});

	for (const pinToolDeclarations of [true, false]) {
		it(`keeps search and a previously loaded tool on resume with codemode (pinToolDeclarations: ${pinToolDeclarations})`, async () => {
			const extensions = [createCodemodeExtension({ models: false }), createToolSearchExtension()], config = { pinToolDeclarations };
			const first = await runSession({ config, tools: ["+codemode", "+tool_search"], extensions, steps: [["tool_search", { query: "refine", limit: 1 }]] });
			assert.ok(declared(first.requests[0]!).includes("tool_search"));
			assert.ok(declared(first.requests[1]!).includes("subagent_refine"));
			const resumed = await runSession({
				config, tools: ["+codemode"], extensions, steps: [],
				sessionManager: SessionManager.inMemory(cwd, undefined, structuredClone(first.sessionManager.getEntries())),
			});
			assert.deepEqual(getCurrentTools(resumed.requests[0]!), getCurrentTools(first.requests[1]!));
		});
	}

	it("respects a later startup hook that disables tool search but keeps management", async () => {
		const { requests } = await runSession({
			tools: ["+tool_search"],
			extensions: [createToolSearchExtension(), (pi) => pi.on("session_start", () => {
				pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "tool_search"));
			})], steps: [],
		});
		assert.ok(!declared(requests[0]!).includes("tool_search"));
	});

	it("does not offer a direct retry to a restricted role", async () => {
		const { requests, results } = await runSession({
			tools: ["+codemode"], extensions: [createCodemodeExtension({ models: false }), (pi) => {
				pi.on("session_start", () => pi.setActiveTools(["codemode", "subagent_status"]));
			}],
			steps: [["codemode", { code: 'return await tools.subagent_refine({op:"show", agent:"scout"})' }]],
		});
		assert.match(results[0]!.text, /subagent_refine cannot run from a codemode script/);
		assert.doesNotMatch(results[0]!.text, /Call subagent_refine directly/);
		assert.deepEqual(declared(requests[1]!), declared(requests[0]!));
	});

	it("supports management without launch and respects a later removal of tool_search", { timeout: 60_000 }, async () => {
		const { requests } = await runSession({
			extensions: [createToolSearchExtension(), (pi) => {
				pi.on("session_start", () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "subagent")));
				pi.on("tool_result", () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "tool_search")));
			}],
			steps: [["subagent_status", {}]],
		});
		assert.ok(!declared(requests[0]!).includes("subagent"));
		assert.ok(declared(requests[0]!).includes("tool_search"));
		assert.ok(!declared(requests[1]!).includes("tool_search"));
	});

	it("are declared from the start and work when Pi has no tool_search, so nothing has to load them", { timeout: 60_000 }, async () => {
		const { requests, results } = await runSession({
			steps: [["subagent_schedule", { op: "create", id: "nightly-direct", file: "nightly.js", every: "day", at: "09:00", timezone: "UTC" }]],
		});
		const first = declared(requests[0]!);
		assert.ok(!first.includes("tool_search"), first.join(", "));
		for (const front of rareFronts(undefined)) assert.ok(first.includes(front.name), `${front.name} is declared: ${first.join(", ")}`);
		const [created] = results;
		assert.equal(created?.isError, false, created?.text);
		assert.match(created!.text, /^Created schedule nightly-direct\./);
	});

	it("are registered only when their feature is on", { timeout: 60_000 }, async () => {
		const { registered } = await runSession({ steps: [], config: { disabledFeatures: ["missions"], scheduledRuns: { enabled: false } } });
		assert.ok(!registered.includes("subagent_mission") && !registered.includes("subagent_schedule"), registered.join(", "));
		assert.ok(registered.includes("subagent_lane"), registered.join(", "));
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
		const params = { op: "create", name: "refused-nightly", file: "nightly.js", every: "day", at: "09:00", timezone: "UTC" };
		const { requests, results } = await runSession({
			config: { authorityPolicy: { scheduleCreate: "confirm" } },
			extensions: [createCodemodeExtension({ models: false }), (pi) => pi.on("session_start", () => pi.setActiveTools([...pi.getActiveTools(), "codemode"]))],
			steps: [
				["codemode", { code: `return await tools.subagent_schedule(${JSON.stringify(params)})` }],
				["subagent_schedule", params],
				["subagent_schedule", { op: "list" }],
			],
		});
		assert.match(results[0]!.text, /authorityPolicy\.scheduleCreate is "confirm"/);
		assert.deepEqual(declared(requests[1]!), [...declared(requests[0]!), "subagent_schedule"]);
		assert.match(results[1]!.text, /requires user confirmation.*no interactive UI/);
		assert.equal(results[2]!.isError, false);
		assert.doesNotMatch(results[2]!.text, /refused-nightly/, "no schedule was stored");
	});
});

describe("a session with codemode active", () => {
	const MANAGEMENT = ["subagent_agents", "subagent_status", "subagent_steer", "subagent_resume", "subagent_stop", "subagent_reply", "subagent_workflow"];
	const script = `const group = await describeNamespace("subagents");
return [group.tools.join(","), await tools.subagent_agents({}), await tools.subagent_status({}), await tools.subagent_schedule({ op: "list" })].join("\\n---\\n");`;
	const waitDescription = (messages: Message[]) => getCurrentTools(messages).find((tool) => tool.name === "subagent_wait")!.description;
	const HINT = /Scripts call subagent_status\(\{id\}\), subagent_stop\(\{ids\}\)/;

	it("declares subagent and subagent_wait of the nine, and lets scripts call management and rare tools without declaring tool_search", { timeout: 60_000 }, async () => {
		const { requests, results } = await runSession({
			tools: ["+codemode"],
			extensions: [createToolSearchExtension(), createCodemodeExtension({ models: false })],
			steps: [["codemode", { code: script }]],
		});
		const first = declared(requests[0]!);
		assert.ok(first.includes("codemode") && first.includes("subagent") && first.includes("subagent_wait") && !first.includes("tool_search"), first.join(", "));
		for (const name of [...MANAGEMENT, ...rareFronts(undefined).map((front) => front.name)]) assert.ok(!first.includes(name), `${name} is not declared: ${first.join(", ")}`);
		assert.match(waitDescription(requests[0]!), HINT, "subagent_wait says how scripts reach the others");
		assert.equal(results[0]?.isError, false, results[0]?.text);
		const [names] = results[0]!.text.split("---");
		for (const name of ["subagent_schedule", "subagent_refine"]) assert.ok(names!.includes(name), names);
		assert.ok(!names!.includes("subagent_status"), `the nine stay outside the rare tools' namespace: ${names}`);
		assert.deepEqual(declared(requests[1]!), first);
	});

	it("appends just the refused tool for a direct retry, even without tool_search", { timeout: 60_000 }, async () => {
		const params = { op: "show", agent: "reviewer" };
		const { requests, results, sessionManager } = await runSession({
			tools: ["+codemode"], extensions: [createCodemodeExtension({ models: false })],
			steps: [["codemode", { code: `return await tools.subagent_refine(${JSON.stringify(params)})` }], ["subagent_refine", params]],
		});
		assert.match(results[0]!.text, /Call subagent_refine directly/);
		assert.deepEqual(declared(requests[1]!), [...declared(requests[0]!), "subagent_refine"]);
		assert.deepEqual(requests[1]!.slice(0, requests[0]!.length), requests[0], "the previous request stays a prefix");
		assert.match(results[1]!.text, /No refinement overlay exists/);
		const restricted = await runSession({
			sessionManager: SessionManager.inMemory(cwd, undefined, structuredClone(sessionManager.getEntries())),
			tools: ["+codemode"], steps: [],
			extensions: [createCodemodeExtension({ models: false }), (pi) => pi.on("session_start", () => {
				pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "subagent_refine"));
			})],
		});
		assert.ok(!declared(restricted.requests[0]!).includes("subagent_refine"));
	});

	it("does not declare a rare tool for a refused script call the script can fix", { timeout: 60_000 }, async () => {
		const { requests, results } = await runSession({
			tools: ["+codemode"], extensions: [createCodemodeExtension({ models: false })],
			steps: [["codemode", { code: 'return await tools.subagent_schedule({ op: "create", every: "6h" })' }]],
		});
		assert.match(results[0]!.text, /reads a ```js block from the reply/);
		assert.doesNotMatch(results[0]!.text, /directly outside codemode/);
		assert.deepEqual(declared(requests[1]!), declared(requests[0]!));
	});

	const toggle: ExtensionFactory = (pi) => pi.registerTool({
		name: "toggle_codemode", label: "Toggle", description: "Turns codemode on or off.", parameters: Type.Object({}),
		async execute() {
			const active = pi.getActiveTools();
			pi.setActiveTools(active.includes("codemode") ? active.filter((name) => name !== "codemode") : [...active, "codemode"]);
			return { content: [{ type: "text", text: "ok" }], details: undefined };
		},
	});
	const declaresAll = (tools: string[]) => MANAGEMENT.every((name) => tools.includes(name));
	const declaresNone = (tools: string[]) => MANAGEMENT.every((name) => !tools.includes(name));

	it("keeps all nine declared when codemode turns on after the session's first request", { timeout: 60_000 }, async () => {
		const { requests } = await runSession({
			extensions: [createToolSearchExtension(), createCodemodeExtension({ models: false }), toggle],
			steps: [["toggle_codemode", {}]],
		});
		const [off, on] = requests.map(declared);
		assert.ok(declaresAll(off!) && !off!.includes("codemode") && off!.includes("tool_search"), off!.join(", "));
		assert.ok(declaresAll(on!) && on!.includes("codemode"), on!.join(", "));
		assert.doesNotMatch(waitDescription(requests[1]!), HINT);
	});

	it("keeps the nine declared after /reload when codemode turned on after the session's first request", { timeout: 60_000 }, async () => {
		const { requests } = await runSession({
			extensions: [createToolSearchExtension(), createCodemodeExtension({ models: false }), toggle],
			steps: [["toggle_codemode", {}]],
			prompts: 2,
			reload: true,
		});
		const [beforeReload, afterReload] = requests.slice(-2).map(declared);
		assert.ok(declaresAll(beforeReload!) && beforeReload!.includes("codemode"), beforeReload!.join(", "));
		assert.deepEqual(afterReload, beforeReload, "the request after /reload declares what the one before it did");
	});

	it("keeps the nine declared after a resume when codemode turned on after the session's first request", { timeout: 60_000 }, async () => {
		const dir = path.join(root, "resumed-sessions");
		const first = await runSession({
			sessionManager: SessionManager.create(cwd, dir),
			extensions: [createToolSearchExtension(), createCodemodeExtension({ models: false }), toggle],
			steps: [["toggle_codemode", {}]],
		});
		const beforeResume = declared(first.requests.at(-1)!);
		// Codemode is active again when the session resumes, as Pi's MCP support or --tools would make it.
		const resumed = await runSession({
			sessionManager: SessionManager.open(first.sessionManager.getSessionFile()!, dir),
			tools: ["+codemode"],
			extensions: [createToolSearchExtension(), createCodemodeExtension({ models: false }), toggle],
			steps: [],
		});
		const afterResume = declared(resumed.requests[0]!);
		assert.ok(declaresAll(beforeResume) && beforeResume.includes("codemode"), beforeResume.join(", "));
		assert.ok(declaresAll(afterResume) && afterResume.includes("codemode"), afterResume.join(", "));
		assert.doesNotMatch(waitDescription(resumed.requests[0]!), HINT);
	});

	it("declares the other seven while codemode is off, after it was on at the session's first request", { timeout: 60_000 }, async () => {
		const { requests } = await runSession({
			tools: ["+codemode"],
			extensions: [createToolSearchExtension(), createCodemodeExtension({ models: false }), toggle],
			steps: [["toggle_codemode", {}], ["toggle_codemode", {}]],
		});
		const [on, off, onAgain] = requests.map(declared);
		assert.ok(declaresNone(on!), on!.join(", "));
		assert.ok(declaresAll(off!) && !off!.includes("codemode") && off!.includes("tool_search"), off!.join(", "));
		assert.doesNotMatch(waitDescription(requests[1]!), HINT);
		assert.ok(declaresNone(onAgain!) && onAgain!.includes("codemode"), onAgain!.join(", "));
	});

	it("leaves subagent_workflow out of the hint when workflow scripts are disabled", { timeout: 60_000 }, async () => {
		const { requests } = await runSession({
			config: { disabledFeatures: ["workflow-scripts"] },
			tools: ["+codemode"],
			extensions: [createToolSearchExtension(), createCodemodeExtension({ models: false })],
			steps: [],
		});
		const hint = waitDescription(requests[0]!);
		assert.match(hint, HINT);
		assert.doesNotMatch(hint, /subagent_workflow/);
		assert.match(hint, /searchTools finds one by task \("schedule"\)\.$/);
	});

	it("declares the nine and turns tool_search on when codemode is off, with subagent_wait's own description", { timeout: 60_000 }, async () => {
		const { requests } = await runSession({ extensions: [createToolSearchExtension(), createCodemodeExtension({ models: false })], steps: [] });
		const first = declared(requests[0]!);
		assert.ok(declaresAll(first) && first.includes("subagent_wait") && first.includes("tool_search") && !first.includes("codemode"), first.join(", "));
		assert.equal(waitDescription(requests[0]!), "Block until runs finish; only when this turn needs the result.");
	});
});
