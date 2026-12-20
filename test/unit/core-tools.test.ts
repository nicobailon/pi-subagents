import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, toToolDeclaration, type Message } from "@earendil-works/pi-ai";
import { createToolSearchExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { Type } from "typebox";
import registerSubagentExtension from "../../src/extension/index.ts";
import { CHILD_LAUNCH_FACT, coreFronts, forkedReviewer, launchFacts, waitFront, type CoreToolOptions } from "../../src/extension/core-tools.ts";
import { flattenSubagentToolOptions } from "../../src/extension/subagent-options.ts";
import { registerFronts } from "../../src/extension/typed-tools.ts";
import { resolveDisabledFeatureSurface } from "../../src/shared/disabled-features.ts";
import { registerWorkflowResource } from "../../src/workflows/workflow-resources.ts";
import type { Details } from "../../src/shared/types.ts";
import { DIRS } from "../../src/shared/types.ts";
import { createMockPi } from "../support/mock-pi.ts";

const reply = (details: Partial<Details>, isError = false) => ({ content: [{ type: "text" as const, text: "ok" }], ...(isError ? { isError: true } : {}), details: { mode: "single", results: [], ...details } as Details });

type Execute = (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: object) => Promise<{ content: Array<{ text: string }> }>;

/** The core tools on a stand-in Pi; each request they send the executor is recorded instead of run. */
function coreToolsWithRecorder(options: CoreToolOptions = {}) {
	const tools = new Map<string, Execute & { prepare?: (args: unknown) => unknown }>();
	const handlers: Array<(event: Record<string, unknown>) => void> = [];
	const requests: unknown[] = [];
	const pi = { on: (_event: string, handler: (event: Record<string, unknown>) => void) => handlers.push(handler), registerTool: (tool: { name: string; execute: Execute; prepareArguments?: (args: unknown) => unknown }) => tools.set(tool.name, Object.assign(tool.execute, { prepare: tool.prepareArguments })) };
	registerFronts(pi as never, coreFronts(options), {
		flatten: (params) => flattenSubagentToolOptions(params, options.disabled),
		run: async (_id, request) => { requests.push(request); return { content: [{ type: "text", text: "ok" }], details: { mode: "management", results: [] } }; },
	});
	const fromScript = (name: string, id: string) => { for (const handler of handlers) handler({ toolName: name, toolCallId: id, parentToolCallId: "codemode-call" }); };
	return { tools, requests, fromScript };
}

describe("each core tool", () => {
	it("sends the executor the flat request it stands for", async () => {
		const { tools, requests } = coreToolsWithRecorder();
		const cases: Array<[string, Record<string, unknown>, unknown[]]> = [
			["subagent", { agent: "scout", task: "t", context: "fork", label: "Scan", options: { acceptance: false } }, [{ agent: "scout", task: "t", context: "fork", label: "Scan", acceptance: false }]],
			["subagent", { tasks: [{ agent: "a", task: "x", model: "p/m" }], worktree: true, output: false }, [{ workflow: "parallel", args: { tasks: [{ agent: "a", task: "x", model: "p/m" }] }, worktree: true, output: false }]],
			["subagent", { agent: "scout", task: "t", output: "false" }, [{ agent: "scout", task: "t", output: false }]],
			["subagent", { tasks: [{ agent: "a", task: "x" }], options: { globalConcurrencyLimit: 2, reuseFrom: "wf0" } }, [{ workflow: "parallel", args: { tasks: [{ agent: "a", task: "x" }] }, globalConcurrencyLimit: 2, reuseFrom: "wf0" }]],
			["subagent_agents", {}, [{ action: "list" }]],
			["subagent_agents", { search: "review" }, [{ action: "list", search: "review" }]],
			["subagent_agents", { agent: "scout" }, [{ action: "get", agent: "scout" }]],
			["subagent_agents", { agentScope: "project", cwd: "/repo" }, [{ action: "list", agentScope: "project", cwd: "/repo" }]],
			["subagent_status", { id: "r1" }, [{ action: "status", id: "r1" }]],
			["subagent_status", { id: "r1", view: "transcript", index: 1, lines: 20 }, [{ action: "status", id: "r1", view: "transcript", index: 1, lines: 20 }]],
			["subagent_status", { id: "r1", view: "children" }, [{ action: "children.list", id: "r1" }]],
			["subagent_status", { id: "r1", view: "debug" }, [{ action: "debug.run", id: "r1" }]],
			["subagent_steer", { id: "r1", message: "m", index: 0, mode: "follow_up" }, [{ action: "steer", id: "r1", message: "m", index: 0, mode: "follow_up" }]],
			["subagent_resume", { id: "r1", message: "m", options: { model: "p/m", timeoutMs: 5000 } }, [{ action: "resume", id: "r1", message: "m", model: "p/m", timeoutMs: 5000 }]],
			["subagent_resume", { id: "wf1" }, [{ action: "resume", id: "wf1" }]],
			["subagent_resume", { id: "r1", options: { machine: "local", context: "fork", skill: "git", outputMode: "file-only" } }, [{ action: "resume", id: "r1", machine: "local", context: "fork", skill: "git", outputMode: "file-only" }]],
			["subagent_stop", { ids: ["r1"], interrupt: true }, [{ action: "interrupt", id: "r1" }]],
			["subagent_stop", { ids: ["r1"], drain: true }, [{ action: "stop", id: "r1", drain: true }]],
			["subagent_stop", { ids: ["r1", "r2"] }, [{ action: "stop", id: "r1" }, { action: "stop", id: "r2" }]],
			["subagent_wait", { all: true, stopOnAttention: false }, [{ action: "wait", all: true, stopOnAttention: false }]],
			["subagent_wait", { id: "r1", nonBlocking: true, timeoutMs: 60000 }, [{ action: "wait", id: "r1", nonBlocking: true, timeoutMs: 60000 }]],
			["subagent_reply", { replyTo: "q1", message: "yes", to: "r1" }, [{ action: "reply", replyTo: "q1", message: "yes", to: "r1" }]],
			["subagent_workflow", {}, [{ workflow: true }]],
			["subagent_workflow", { file: "scan.js", args: { n: 1 }, cwd: "/repo" }, [{ workflow: "./scan.js", args: { n: 1 }, cwd: "/repo" }]],
			["subagent_workflow", { file: "ci/scan.js" }, [{ workflow: "ci/scan.js" }]],
			["subagent_workflow", { name: "review", options: { reuseFrom: "wf0", toolBudget: { hard: 5 } } }, [{ workflow: "review", reuseFrom: "wf0", toolBudget: { hard: 5 } }]],
			["subagent_workflow", { script: "return 1;", async: true }, [{ async: true, workflowScript: "return 1;" }]],
			["subagent_workflow", { file: "scan.js", validate: true }, [{ action: "validate", workflow: "./scan.js" }]],
			["subagent_workflow", { name: "extension-flow", options: { timeoutMs: 600000, model: "p/m", output: "report.md", label: "Nightly", context: "fresh" } }, [{ workflow: "extension-flow", timeoutMs: 600000, model: "p/m", output: "report.md", label: "Nightly", context: "fresh" }]],
			["subagent_workflow", { script: "return 1;", options: { output: "false" } }, [{ workflowScript: "return 1;", output: false }]],
		];
		for (const [name, params, expected] of cases) {
			requests.length = 0;
			await tools.get(name)!("call", params, undefined, undefined, {});
			assert.deepEqual(requests, expected, `${name} ${JSON.stringify(params)}`);
		}
	});

	it("refuses mixed or unknown fields with a text naming the valid ones", async () => {
		const { tools, requests } = coreToolsWithRecorder();
		const refusals: Array<[string, Record<string, unknown>, RegExp]> = [
			["subagent", { agent: "a", task: "t", tasks: [{ agent: "a", task: "t" }] }, /^Error: subagent: omit top-level agent and task when passing tasks\. Set agent and task inside each tasks entry\.$/],
			["subagent", { agent: "a", task: "t", options: { view: "fleet" } }, /^Error: subagent: unknown options key 'view'\. Valid options: acceptance, /],
			["subagent_resume", { id: "r1", options: { view: "fleet" } }, /^Error: subagent_resume: unknown options key 'view'\. Valid options: acceptance, agentContract, agentScope, artifacts, async, baseRef, context, control, fast, lane, machine, maxOutput, model, output, outputMode, outputSchema, share, skill, timeoutMs, toolBudget, usageBudget, worktree\.$/],
			["subagent_workflow", { script: "return 1;", file: "a.js" }, /^Error: subagent_workflow: pass one of script, file or name\.$/],
			["subagent_status", { view: "debug" }, /^Error: subagent_status: view "debug" needs id\.$/],
			["subagent_stop", { ids: ["r1", "r2"], childId: "c" }, /^Error: subagent_stop: drain and childId take a single id\.$/],
		];
		for (const [name, params, pattern] of refusals) await assert.rejects(tools.get(name)!("call", params, undefined, undefined, {}), pattern, name);
		assert.deepEqual(requests, [], "nothing reached the executor");
	});

	it("refuses a codemode script's subagent_workflow without a source, and runs its launches in the background", async () => {
		const { tools, requests, fromScript } = coreToolsWithRecorder();
		fromScript("subagent_workflow", "nested-1");
		await assert.rejects(tools.get("subagent_workflow")!("nested-1", {}, undefined, undefined, {}), (error: Error) => error.message === "subagent_workflow reads a ```js block from the reply, which a codemode script has none of. Pass the script source as script, or a path as file.");
		fromScript("subagent", "nested-2");
		await assert.rejects(tools.get("subagent")!("nested-2", { agent: "a", task: "t", async: false }, undefined, undefined, {}), /^Error: subagent launches from a codemode script must be async: omit async or pass async:true\./);
		assert.deepEqual(requests, []);
		fromScript("subagent_workflow", "nested-3");
		await tools.get("subagent_workflow")!("nested-3", { script: "return 1;" }, undefined, undefined, {});
		assert.deepEqual(requests, [{ workflowScript: "return 1;", async: true }]);
	});

	it("give scripts a launch's run ids as structured content, which the model's declaration leaves out", async () => {
		const registered = new Map<string, { execute: Execute; outputSchema?: unknown; parameters: unknown; description: string }>();
		const pi = { on: () => {}, registerTool: (tool: { name: string; execute: Execute; outputSchema?: unknown; parameters: unknown; description: string }) => registered.set(tool.name, tool) };
		registerFronts(pi as never, coreFronts(), {
			flatten: (params) => flattenSubagentToolOptions(params),
			run: async (_id, request) => ({ content: [{ type: "text", text: "Async: probe [run-1]" }], details: { mode: request.action ? "management" : "single", results: [], ...(request.action ? {} : { asyncId: "run-1", runId: "run-1" }) } }),
		});
		const launched = await registered.get("subagent")!.execute("call", { agent: "probe", task: "t" }, undefined, undefined, {}) as { structuredContent?: unknown };
		assert.deepEqual(launched.structuredContent, { runIds: ["run-1"], background: true, text: "Async: probe [run-1]" });
		const workflow = await registered.get("subagent_workflow")!.execute("call", { script: "return 1;" }, undefined, undefined, {}) as { structuredContent?: unknown };
		assert.deepEqual(workflow.structuredContent, { runIds: ["run-1"], background: true, text: "Async: probe [run-1]" });
		assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(registered.get("subagent")!.outputSchema)).properties), ["runIds", "background", "text"]);
		const status = await registered.get("subagent_status")!.execute("call", {}, undefined, undefined, {}) as { structuredContent?: unknown };
		assert.equal(status.structuredContent, undefined, "management tools return text only");
		assert.equal("outputSchema" in toToolDeclaration(registered.get("subagent") as never), false, "the model is not sent the output schema");
	});

	it("without workflow scripts, launch several children as top-level tasks and a chain from options", async () => {
		const disabled = resolveDisabledFeatureSurface({ disabledFeatures: ["workflow-scripts"] });
		const { tools, requests } = coreToolsWithRecorder({ disabled });
		assert.equal(tools.has("subagent_workflow"), false);
		const tasks = [{ agent: "a", task: "x", label: "Review A" }];
		await tools.get("subagent")!("call", { tasks }, undefined, undefined, {});
		await tools.get("subagent")!("call", { task: "goal", options: { chain: [{ agent: "a" }, { agent: "b", task: "{previous}" }] } }, undefined, undefined, {});
		assert.deepEqual(requests, [{ tasks }, { task: "goal", chain: [{ agent: "a" }, { agent: "b", task: "{previous}" }] }]);
		assert.throws(() => tools.get("subagent")!.prepare!({ workflow: "parallel", args: { tasks: [] } }), { message: "subagent: for several children at once pass tasks:[{agent, task}], or steps in order as options.chain." });
		assert.throws(() => coreToolsWithRecorder().tools.get("subagent")!.prepare!({ args: {} }), { message: "subagent: for several children at once pass tasks:[{agent, task}]; for a workflow script use subagent_workflow." });
	});

	it("declare the fields a model could send the old subagent tool for these actions", () => {
		const fronts = new Map(coreFronts().map((front) => [front.name, front]));
		const accepted: Array<[string, Record<string, unknown>]> = [
			["subagent_workflow", { name: "extension-flow" }],
			["subagent_agents", { agent: "scout", agentScope: "project", cwd: "/repo" }],
		];
		for (const [name, params] of accepted) assert.ok(Value.Check(fronts.get(name)!.parameters, params), `${name} ${JSON.stringify(params)}`);
	});
});

describe("launch reply facts", () => {
	it("name how to continue a finished or paused foreground run", () => {
		assert.deepEqual(launchFacts({ agent: "scout", task: "t" }, reply({ runId: "1234567890ab", results: [{ agent: "scout" } as never] }), {}), ['Run 12345678 is done. To continue it: subagent_resume({id:"12345678", message})']);
		assert.deepEqual(launchFacts({ agent: "scout", task: "t" }, reply({ runId: "1234567890ab", results: [{ agent: "scout", interrupted: true } as never] }), {}), ['Run 12345678 is paused. To continue it: subagent_resume({id:"12345678", message})']);
	});

	it("tell a fanout child that its background launch does not wake it", () => {
		assert.deepEqual(launchFacts({ agent: "scout", task: "t" }, reply({ asyncId: "abcdef12-run" }), { child: true }), [CHILD_LAUNCH_FACT]);
		assert.equal(CHILD_LAUNCH_FACT, "Its result does not wake you: collect it with subagent_wait before you finish.");
		assert.deepEqual(launchFacts({ agent: "scout", task: "t" }, reply({ asyncId: "abcdef12-run" }), {}), [], "a parent's background launch needs no fact: its result wakes the parent");
	});

	it("list a fork's size, other live runs in the folder and a capped writer, and nothing for errors or management calls", () => {
		const facts = launchFacts({ agent: "worker", task: "t" }, reply({ asyncId: "abcdef12-run" }), {
			fork: { sessionBytes: 2048, folder: "/sessions/forks" },
			liveRunsInCwd: { cwd: "/repo", runs: [{ label: "worker", id: "aaaa1111" }] },
			cappedWriter: "worker",
		});
		assert.match(facts[0]!, /^Fork: the child got a copy of this session \(2\.0 KB\) under \/sessions\/forks\./);
		assert.equal(facts[1], "⚠ Also running from /repo: worker aaaa1111.");
		assert.match(facts[2]!, /^⚠ worker is a writer \(acceptanceRole: writer\) with a toolBudget/);
		assert.equal(facts.some((fact) => /One writer per folder/.test(fact)), false, "the rule lives in worktree's description now");
		assert.deepEqual(launchFacts({ agent: "worker", task: "t" }, reply({}, true), { child: true }), []);
		assert.deepEqual(launchFacts({ action: "status" }, reply({}), { child: true }), []);
	});

	it("tell a reviewer launched with context fork that it works better fresh, and say nothing for a forked worker, a fresh reviewer or a fork the config chose", () => {
		const agents = [
			{ name: "worker", acceptanceRole: "writer", defaultContext: "fresh" },
			{ name: "reviewer", acceptanceRole: "read-only" },
			{ name: "oracle", acceptanceRole: "read-only", defaultContext: "fork" },
		];
		const find = (launched: { name: string }) => agents.find((agent) => agent.name === launched.name);
		const fork = { sessionBytes: 2048, folder: "/sessions/forks" };
		const reviewerLine = "⚠ reviewer reviews from a fork; reviewers usually work better with fresh context, since a fork inherits the conversation it should judge.";
		const factsFor = (request: Record<string, unknown>, details: Partial<Details> = {}) => {
			const result = reply({ asyncId: "abcdef12-run", ...details });
			const reviewer = forkedReviewer(request, find);
			return launchFacts(request, result, { fork, ...(reviewer ? { forkedReviewer: reviewer } : {}) });
		};
		for (const request of [
			{ agent: "reviewer", task: "t", context: "fork" },
			{ tasks: [{ agent: "worker", task: "a" }, { agent: "reviewer", task: "b" }], context: "fork" },
			{ workflow: "parallel", args: { tasks: [{ agent: "worker", task: "a" }, { agent: "reviewer", task: "b" }] }, context: "fork" },
		]) {
			const facts = factsFor(request);
			assert.equal(facts.length, 2, JSON.stringify(request));
			assert.match(facts[0]!, /^Fork: /);
			assert.equal(facts[1], reviewerLine);
		}
		for (const [request, details] of [
			[{ agent: "worker", task: "t", context: "fork" }, {}],
			[{ agent: "oracle", task: "t", context: "fork" }, {}],
			[{ agent: "reviewer", task: "t" }, { context: "fork" }],
			[{ tasks: [{ agent: "oracle", task: "a" }, { agent: "reviewer", task: "b" }] }, { context: "mixed" }],
		] as Array<[Record<string, unknown>, Partial<Details>]>) {
			const facts = factsFor(request, details);
			assert.equal(facts.length, 1, JSON.stringify(request));
			assert.match(facts[0]!, /^Fork: /);
		}
		assert.equal(forkedReviewer({ agent: "reviewer", task: "t", context: "fresh" }, find), undefined);
		assert.deepEqual(launchFacts({ agent: "reviewer", task: "t" }, reply({ asyncId: "abcdef12-run" }), {}), [], "a fresh launch gets no fact");
	});

	it("end the error reply of a background launch that could not start with what to do, and leave refused calls and foreground failures as they were", async () => {
		const startLine = "Retry the same call once; if it fails again, report this error and the run's state to the user, since doing the work another way needs their approval.";
		const replies: Array<{ content: Array<{ type: "text"; text: string }>; isError: true; details: Details }> = [];
		const tools = new Map<string, Execute>();
		registerFronts({ on: () => undefined, registerTool: (tool: { name: string; execute: Execute }) => tools.set(tool.name, tool.execute) } as never, coreFronts(), {
			flatten: (params) => flattenSubagentToolOptions(params),
			run: async () => replies.shift()!,
		});
		// A failed call reaches Pi as the error it throws, with the reply's text parts on their own lines.
		const call = async (tool: string, params: Record<string, unknown>, details?: Partial<Details>): Promise<string> => {
			if (details) replies.push({ content: [{ type: "text", text: "failed" }], isError: true, details: { mode: "single", results: [], ...details } as Details });
			return tools.get(tool)!("c1", params, undefined, undefined, {}).then(() => assert.fail("the call succeeded"), (error: Error) => error.message);
		};
		assert.equal(await call("subagent", { agent: "probe", task: "t" }, { startFailed: true }), `failed\n${startLine}`, "a background runner that could not start");
		assert.equal(await call("subagent_workflow", { script: "return 1;" }, { mode: "workflow", startFailed: true }), `failed\n${startLine}`, "a background workflow that could not start");
		assert.equal(await call("subagent_workflow", { script: "return 1;", async: false }, { mode: "workflow", workflow: { failureKind: "runtime" } as never }), "failed", "a foreground workflow whose runtime failed may have finished work a retry would repeat");
		assert.equal(await call("subagent", { tasks: [{ agent: "probe", task: "t" }], async: false }, { mode: "workflow", workflow: { failureKind: "runtime" } as never }), "failed", "so may foreground tasks");
		assert.equal(await call("subagent", { agent: "probe", task: "t" }, {}), "failed", "an executor refusal");
		assert.equal(await call("subagent_workflow", { script: "return 1;", async: false }, { mode: "workflow", workflow: { failureKind: "validation" } as never }), "failed", "a refused workflow");
		const refused = await call("subagent", { agent: "probe", task: "t", options: { bogus: 1 } });
		assert.match(refused, /^subagent: unknown options key 'bogus'\./);
		assert.ok(!refused.includes(startLine), refused);
	});
});

describe("core tool definitions", () => {
	it("are the same for parent and children: children that cannot launch get the same subagent_wait", () => {
		const parent = coreFronts();
		assert.deepEqual(parent.map((front) => front.name), ["subagent", "subagent_agents", "subagent_status", "subagent_steer", "subagent_resume", "subagent_stop", "subagent_wait", "subagent_reply", "subagent_workflow"]);
		assert.equal(parent.find((front) => front.name === "subagent_wait"), waitFront());
		assert.equal(JSON.stringify(coreFronts().map(({ name, description, parameters }) => ({ name, description, parameters }))), JSON.stringify(parent.map(({ name, description, parameters }) => ({ name, description, parameters }))));
	});
});

type Session = Awaited<ReturnType<typeof createAgentSession>>["session"];
type Call = [string, Record<string, unknown>];
type Step = Call | Call[] | string;

const mockPi = createMockPi();
const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
const sessions: Session[] = [];
let root: string;
let agentDir: string;

const UI_CONTEXT = {
	...Object.fromEntries(["select", "confirm", "input", "onTerminalInput", "setStatus", "setWorkingMessage", "setWorkingVisible", "setWorkingIndicator", "setHiddenThinkingLabel", "setWidget", "setFooter", "setHeader", "setTitle", "custom", "pasteToEditor", "setEditorText", "getEditorText", "editor", "addAutocompleteProvider", "setEditorComponent", "getEditorComponent", "getAllThemes", "getTheme", "setTheme", "getToolsExpanded", "setToolsExpanded", "notify"].map((name) => [name, () => undefined])),
	theme: new Proxy({}, { get: () => (...args: unknown[]) => String(args.at(-1) ?? "") }),
};

/** `cwd` defaults to the test root; `persisted` saves the session to a file, which a fork needs. */
async function startParent(steps: Step[], options: { ui?: boolean; extensions?: ExtensionFactory[]; onRequest?: (messages: Message[]) => void; cwd?: string; persisted?: boolean } = {}): Promise<Session> {
	const cwd = options.cwd ?? root;
	const faux = fauxProvider({ provider: "core-tools", models: [{ id: "local" }], tokensPerSecond: 100_000 });
	faux.setResponses(Array.from({ length: 40 }, () => (context) => {
		options.onRequest?.(context.messages as Message[]);
		const next = steps.shift() ?? "ok";
		if (typeof next === "string") return fauxAssistantMessage(next);
		const calls = (Array.isArray(next[0]) ? next : [next]) as Call[];
		return fauxAssistantMessage(calls.map(([name, args]) => fauxToolCall(name, args)), { stopReason: "toolUse" });
	}));
	const settingsManager = SettingsManager.inMemory({});
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [registerSubagentExtension, ...(options.extensions ?? []), (pi) => pi.registerProvider(faux.provider)],
	});
	await resourceLoader.reload();
	const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json"), allowModelNetwork: false });
	const sessionManager = options.persisted ? SessionManager.create(cwd, path.join(root, "sessions")) : SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime, model: faux.getModel("local"), sessionManager, noTools: "builtin" });
	await session.bindExtensions(options.ui ? { uiContext: UI_CONTEXT as never } : {});
	sessions.push(session);
	return session;
}

const results = (session: Session) => (session.messages as Array<{ role: string; toolName?: string; isError?: boolean; details?: { timeoutMs?: number }; content?: Array<{ text?: string }> }>)
	.filter((message) => message.role === "toolResult")
	.map((message) => ({ tool: message.toolName, isError: message.isError === true, timeoutMs: message.details?.timeoutMs, text: (message.content ?? []).map((part) => part.text ?? "").join("\n") }));
const notices = (session: Session) => (session.messages as Array<{ role: string; customType?: string; content?: unknown }>)
	.filter((message) => message.role === "custom" && message.customType === "subagent-notify").map((message) => String(message.content));

describe("the parent session's subagent tools", () => {
	before(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-core-tools-"));
		agentDir = path.join(root, "agent");
		fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "agents", "probe.md"), "---\nname: probe\ndescription: Probe\ntools: read\ndefaultContext: fresh\n---\nDo the task.\n");
		fs.writeFileSync(path.join(agentDir, "agents", "timed.md"), "---\nname: timed\ndescription: Timed\ntools: read\ntimeoutMs: 7200000\ndefaultContext: fresh\n---\nDo the task.\n");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		mockPi.install();
	});

	after(async () => {
		for (const session of sessions) {
			await (session.extensionRunner as unknown as { emit(event: unknown): Promise<void> }).emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
		mockPi.uninstall();
		if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	});

	it("refuse unknown fields and the old call shapes with a text naming what replaced them", { timeout: 60_000 }, async () => {
		const refused: Step[] = [
			["subagent", { agent: "probe", task: "Inspect", bogus: 1 }],
			["subagent", { action: "status" }],
			["subagent", { action: "schedule.create", name: "nightly" }],
			["subagent", { agent: "probe", task: "Inspect", options: { action: "schedule.create" } }],
			["subagent", { workflow: "parallel", args: { tasks: [{ agent: "probe", task: "a" }] } }],
			"done",
		];
		const withSearch = await startParent([...refused], { extensions: [createToolSearchExtension()] });
		await withSearch.prompt("go");
		const [unknown, action, rare, packed, workflow] = results(withSearch);
		assert.match(unknown!.text, /bogus/);
		assert.equal(action!.text, 'subagent: action was replaced by tools of its own: subagent_agents, subagent_status, subagent_steer, subagent_resume, subagent_stop, subagent_wait (not from scripts), subagent_reply. Schedules, missions, worktrees, agent files and the rest have tools of their own, such as subagent_schedule. If they are not in your tool list, find them with tool_search, by what you want to do (for example "schedule").');
		for (const reply of [rare!, packed!]) assert.equal(reply.text, action!.text, "a rare action gets the same text as any other");
		assert.equal(workflow!.text, "subagent: for several children at once pass tasks:[{agent, task}]; for a workflow script use subagent_workflow.");
		assert.ok([unknown, action, rare, packed, workflow].every((reply) => reply!.isError));

		const withoutSearch = await startParent([...refused]);
		await withoutSearch.prompt("go");
		assert.deepEqual(results(withoutSearch).map((reply) => reply.text), results(withSearch).map((reply) => reply.text), "without tool_search the texts are the same");
		assert.equal(mockPi.callCount(), 0, "nothing launched");
	});

	it("tell a call that names no child how to name one, and end the turn when the same refused call comes again", { timeout: 60_000 }, async () => {
		mockPi.reset();
		mockPi.onCall({ output: "done" });
		const empty: Call = ["subagent", { options: {} }];
		const steps: Step[] = [empty, empty];
		let requests = 0;
		const session = await startParent(steps, { onRequest: () => { requests++; } });
		await session.prompt("go");
		const [first, repeated] = results(session);
		assert.equal(first!.text, 'subagent: this call names no child, so nothing ran. Pass agent and task for one, subagent({agent, task}), or tasks:[{agent, task}] for several in parallel; run a workflow script, or this reply\'s ```js workflow block, with subagent_workflow.');
		assert.equal(repeated!.text, `${first!.text}\nThis turn stopped: subagent was refused the same call twice in a row, so nothing ran: {"options":{}}. Fix the call as the error says before calling again.`);
		assert.ok(first!.isError && repeated!.isError);
		assert.equal(requests, 2, "no model request after the repeat");

		steps.push(empty, ["subagent", { agent: "probe", task: "Inspect", async: false }], empty, "done");
		await session.prompt("go");
		const later = results(session).slice(2);
		assert.equal(requests, 6, "a new prompt and a valid call each start the count again");
		assert.deepEqual(later.map((reply) => reply.isError), [true, false, true]);
		assert.ok(later.every((reply) => !reply.text.includes("This turn stopped")), JSON.stringify(later));
		assert.equal(mockPi.callCount(), 1);
	});

	it("end the turn when the same call is refused again before Pi validates it", { timeout: 60_000 }, async () => {
		mockPi.reset();
		const status: Call = ["subagent", { action: "status" }];
		let requests = 0;
		const session = await startParent([status, status, "unreached"], { onRequest: () => { requests++; } });
		await session.prompt("go");
		const [first, repeated] = results(session);
		assert.ok(first!.text.startsWith("subagent: action was replaced by tools of its own"), first!.text);
		assert.equal(repeated!.text, `${first!.text}\nThis turn stopped: subagent was refused the same call twice in a row, so nothing ran: {"action":"status"}. Fix the call as the error says before calling again.`);
		assert.equal(requests, 2, "no model request after the repeat");
	});

	it("start the count again when another extension's tool runs between two refused calls", { timeout: 60_000 }, async () => {
		mockPi.reset();
		const empty: Call = ["subagent", { options: {} }];
		let requests = 0;
		const noop: ExtensionFactory = (pi) => pi.registerTool({ name: "noop", label: "Noop", description: "Does nothing.", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "nothing" }], details: undefined }) });
		const session = await startParent([empty, ["noop", {}], empty, "done"], { extensions: [noop], onRequest: () => { requests++; } });
		await session.prompt("go");
		const replies = results(session);
		assert.deepEqual(replies.map((reply) => [reply.tool, reply.isError]), [["subagent", true], ["noop", false], ["subagent", true]]);
		assert.equal(replies[2]!.text, replies[0]!.text, "the second refusal does not stop the turn");
		assert.equal(requests, 4);
	});

	for (const scripts of [true, false]) it(`corrects malformed batch calls before hooks or launches with workflow scripts ${scripts ? "on" : "off"}`, { timeout: 60_000 }, async () => {
		mockPi.reset();
		const configPath = path.join(agentDir, "extensions", "subagent", "config.json");
		if (!scripts) {
			fs.mkdirSync(path.dirname(configPath), { recursive: true });
			fs.writeFileSync(configPath, JSON.stringify({ disabledFeatures: ["workflow-scripts"] }));
		}
		try {
			const tasks = [{ agent: "probe", task: "a" }];
			const steps: Step[] = [
				["subagent", { tasks: JSON.stringify(tasks) }],
				["subagent", { tasks: [{ task: "a" }], agent: "probe" }],
				["subagent", { tasks, task: "extra brief" }],
				"done",
			];
			let callsSeen = 0;
			const session = await startParent(steps, { extensions: [(pi) => pi.on("tool_call", (event) => {
				if (event.toolName === "subagent") callsSeen++;
			})] });
			await session.prompt("go");
			const replies = results(session);
			assert.equal(replies.length, 3);
			assert.ok(replies.every((reply) => reply.isError));
			assert.match(replies[0]!.text, /subagent: pass tasks as a JSON array of objects, not a string\./);
			assert.match(replies[1]!.text, /subagent: omit top-level agent when passing tasks\./);
			assert.match(replies[2]!.text, /subagent: omit top-level task when passing tasks\./);
			assert.equal(callsSeen, 0, "invalid calls did not reach tool_call hooks");
			assert.equal(mockPi.callCount(), 0, "nothing launched");

			mockPi.onCall({ output: "done" });
			steps.push(["subagent", { agent: null, task: null, tasks, async: false }], "done");
			await session.prompt("go");
			assert.equal(results(session).at(-1)!.isError, false, "optional JSON null is still omitted");
			assert.equal(callsSeen, 1);
			assert.equal(mockPi.callCount(), 1);
		} finally {
			if (!scripts) fs.rmSync(configPath);
		}
	});

	it("launch several labeled children from tasks, and end a foreground reply with how to continue it, with no tips and no notes on the notice", { timeout: 60_000 }, async () => {
		mockPi.reset();
		mockPi.onCall({ output: "done" });
		const steps: Step[] = [
			["subagent", { tasks: [{ agent: "probe", task: "a", label: "Review A" }, { agent: "probe", task: "b", label: "Review B" }], async: false }],
			["subagent", { agent: "probe", task: "Inspect", label: "Inspect alone", async: false }],
			["subagent", { agent: "reviewer", task: "Review" }],
			"launched",
		];
		const session = await startParent(steps);
		await session.prompt("go");
		const [parallel, single, background] = results(session);
		assert.equal(parallel!.isError, false, parallel!.text);
		const [batchDetails, singleDetails] = session.messages.flatMap((message) => message.role === "toolResult" && message.toolName === "subagent" ? [message.details as Details] : []);
		assert.deepEqual(batchDetails!.workflowChildren?.children.map((child) => child.sessionName).sort(), ["probe: Review A", "probe: Review B"]);
		assert.equal(singleDetails!.results[0]?.sessionName, "probe: Inspect alone");
		const id = /\nRun ([0-9a-f]{8}) is done\. To continue it: subagent_resume\(\{id:"\1", message\}\)$/.exec(single!.text)?.[1];
		assert.ok(id, single!.text);
		assert.equal(background!.isError, false, background!.text);
		for (const reply of results(session)) assert.doesNotMatch(reply.text, /Next:|Other agents here|action:"guide"|subagent guide|\{action:/);
		const deadline = Date.now() + 30_000;
		while (notices(session).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
		await session.waitForIdle();
		assert.equal(mockPi.callCount(), 4, "two tasks, one foreground run, one background review");
		const [notice] = notices(session);
		assert.ok(notice, "the background run's completion notice arrived");
		assert.doesNotMatch(notice!, /Results are evidence|Reviewer findings|A failed run blocks its lane/);
	});

	it("give default background launches and resumes no deadline with a UI and 30 minutes without one, and keep an agent's own timeoutMs on resume", { timeout: 120_000 }, async () => {
		for (const ui of [true, false]) {
			mockPi.reset();
			mockPi.onCall({ output: "done" });
			mockPi.onCall({ output: "slow", delay: 20_000 });
			const steps: Step[] = [["subagent", { agent: "probe", task: "Inspect", async: false }], ["subagent", { agent: "probe", task: "Background" }], ["subagent", { agent: "timed", task: "Timed", async: false }], "launched"];
			mockPi.onCall({ output: "done" });
			const session = await startParent(steps, { ui });
			await session.prompt("go");
			const [ran, , timed] = results(session);
			const id = /\nRun ([0-9a-f]{8}) is done\./.exec(ran!.text)?.[1];
			const timedId = /\nRun ([0-9a-f]{8}) is done\./.exec(timed!.text)?.[1];
			assert.ok(id && timedId, `${ran!.text}\n${timed!.text}`);
			steps.push(["subagent_resume", { id, message: "More" }], ["subagent_resume", { id: timedId, message: "More" }], "resumed");
			await session.prompt("go");
			const [, launched, , resumed, resumedTimed] = results(session);
			assert.deepEqual([launched!.timeoutMs, resumed!.timeoutMs], ui ? [undefined, undefined] : [1_800_000, 1_800_000], results(session).map((reply) => reply.text).join("\n---\n"));
			assert.equal(resumedTimed!.timeoutMs, 7_200_000, resumedTimed!.text);
		}
	});

	it("end a background launch whose runner could not start with what to do, and leave a refused cwd or workflow script as it was", { timeout: 60_000 }, async () => {
		const startLine = "Retry the same call once; if it fails again, report this error and the run's state to the user, since doing the work another way needs their approval.";
		mockPi.reset();
		const session = await startParent([
			["subagent", { agent: "probe", task: "Inspect" }],
			["subagent", { agent: "probe", task: "Inspect", cwd: path.join(root, "missing") }],
			["subagent_workflow", { script: "return (", async: false }],
			"done",
		]);
		const execPath = process.execPath;
		const pathEnv = process.env.PATH;
		// No node to start the background runner with.
		process.execPath = path.join(root, "pi");
		process.env.PATH = root;
		try {
			await session.prompt("go");
		} finally {
			process.execPath = execPath;
			process.env.PATH = pathEnv;
		}
		const [failed, missingCwd, badScript] = results(session);
		assert.equal(failed!.isError, true);
		assert.match(failed!.text, /\nFailed to start async run '[^']+': /);
		assert.ok(failed!.text.endsWith(`\n${startLine}`), failed!.text);
		assert.equal(missingCwd!.isError, true);
		assert.match(missingCwd!.text, /cwd does not exist/);
		assert.ok(!missingCwd!.text.includes(startLine), missingCwd!.text);
		assert.equal(badScript!.isError, true);
		assert.match(badScript!.text, /Unexpected token/);
		assert.ok(!badScript!.text.includes(startLine), badScript!.text);
		assert.equal(mockPi.callCount(), 0, "nothing ran");
	});

	it("end a background tasks or workflow launch whose run could not be created with what to do", { timeout: 60_000 }, async () => {
		const startLine = "Retry the same call once; if it fails again, report this error and the run's state to the user, since doing the work another way needs their approval.";
		mockPi.reset();
		const session = await startParent([
			["subagent", { tasks: [{ agent: "probe", task: "a" }, { agent: "probe", task: "b" }] }],
			["subagent_workflow", { script: "return 1;" }],
			"done",
		]);
		// Nowhere to create the run's folder: the runs root is a regular file.
		const runsRoot = DIRS.async;
		DIRS.async = path.join(root, "runs-root-is-a-file");
		fs.writeFileSync(DIRS.async, "");
		try {
			await session.prompt("go");
		} finally {
			DIRS.async = runsRoot;
		}
		const [tasks, workflow] = results(session);
		for (const reply of [tasks!, workflow!]) {
			assert.equal(reply.isError, true);
			assert.match(reply.text, /Failed to create async workflow storage: /);
			assert.ok(reply.text.endsWith(`\n${startLine}`), reply.text);
		}
		assert.equal(mockPi.callCount(), 0, "nothing ran");
	});

	it("tell a forked reviewer from the agent the launch ran, found at the call's cwd, not this session's folder", { timeout: 60_000 }, async () => {
		const here = path.join(root, "here-proj");
		const elsewhere = path.join(root, "elsewhere-proj");
		// The same name: a writer in this session's folder, a reviewer in the other.
		for (const [dir, role] of [[here, "writer"], [elsewhere, "read-only"]]) {
			fs.mkdirSync(path.join(dir, ".pi", "agents"), { recursive: true });
			fs.writeFileSync(path.join(dir, ".pi", "agents", "critic.md"), `---\nname: critic\ndescription: Critic\ntools: read\nacceptanceRole: ${role}\ndefaultContext: fresh\n---\nDo the task.\n`);
		}
		mockPi.reset();
		mockPi.onCall({ output: "done" });
		const session = await startParent([
			["subagent", { agent: "critic", task: "Review", context: "fork", cwd: elsewhere }],
			["subagent", { agent: "critic", task: "Review", context: "fork" }],
			"launched",
		], { cwd: here, persisted: true });
		await session.prompt("go");
		const deadline = Date.now() + 30_000;
		while (mockPi.callCount() < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
		const [reviewer, writer] = results(session);
		const reviewerLine = "⚠ critic reviews from a fork; reviewers usually work better with fresh context, since a fork inherits the conversation it should judge.";
		assert.equal(reviewer!.isError, false, reviewer!.text);
		assert.match(reviewer!.text, /\nFork: the child got a copy/);
		assert.ok(reviewer!.text.includes(`\n${reviewerLine}`), reviewer!.text);
		assert.equal(writer!.isError, false, writer!.text);
		assert.match(writer!.text, /\nFork: the child got a copy/);
		assert.ok(!writer!.text.includes("reviews from a fork"), writer!.text);
	});

	it("keep a fork launch's reply when this session's folder has settings that fail agent discovery", { timeout: 60_000 }, async () => {
		const cwd = path.join(root, "bad-settings-proj");
		fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ subagents: { disableBuiltins: "yes" } }));
		mockPi.reset();
		mockPi.onCall({ output: "done" });
		const session = await startParent([["subagent", { agent: "probe", task: "Inspect", context: "fork", options: { agentScope: "user" } }], "launched"], { cwd, persisted: true });
		await session.prompt("go");
		const deadline = Date.now() + 30_000;
		while (mockPi.callCount() < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
		const [launched] = results(session);
		assert.equal(launched!.isError, false, launched!.text);
		assert.match(launched!.text, /\nFork: the child got a copy/);
		assert.equal(mockPi.callCount(), 1, "the child ran");
	});

	it("name the fork folder inside the run's sessionDir root in a fork launch's reply", { timeout: 60_000 }, async () => {
		const sessionDir = path.join(root, "fork-session-dir");
		mockPi.reset();
		mockPi.onCall({ output: "done" });
		const session = await startParent([["subagent", { agent: "probe", task: "Inspect", context: "fork", options: { agentScope: "user", sessionDir } }], "launched"], { persisted: true });
		await session.prompt("go");
		const deadline = Date.now() + 30_000;
		while (mockPi.callCount() < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
		const [launched] = results(session);
		assert.equal(launched!.isError, false, launched!.text);
		const runId = fs.readdirSync(sessionDir).find((name) => name !== "forks");
		assert.ok(runId, launched!.text);
		const folder = path.join(sessionDir, runId, "forks");
		assert.ok(launched!.text.split("\n").some((line) => line.startsWith("Fork: the child got a copy of this session (") && (line.includes(` under ${folder};`) || line.includes(` under ${folder}.`))), launched!.text);
	});

	it("give a whole workflow the deadline in options.timeoutMs, and run a workflow another extension registered by name", { timeout: 60_000 }, async () => {
		const registerFlow: ExtensionFactory = (pi) => pi.on("session_start", (_event, ctx) => {
			registerWorkflowResource({ sessionId: ctx.sessionManager.getSessionId(), definition: { name: "extension-flow", version: 1, resolve: () => ({ script: "return 'flow ok';" }) } });
		});
		const session = await startParent([["subagent_workflow", { script: "return 'done';", options: { timeoutMs: 45_000 } }], ["subagent_workflow", { name: "extension-flow", async: false }], "ok"], { extensions: [registerFlow] });
		await session.prompt("go");
		const [timed, named] = results(session);
		assert.equal(timed!.isError, false, timed!.text);
		const asyncDir = (session.messages as Array<{ role: string; details?: { asyncDir?: string } }>).find((message) => message.role === "toolResult")?.details?.asyncDir;
		assert.ok(asyncDir, timed!.text);
		const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8")) as { timeoutMs?: number; deadlineAt?: number; startedAt: number };
		assert.deepEqual([status.timeoutMs, status.deadlineAt! - status.startedAt], [45_000, 45_000]);
		assert.equal(named!.isError, false, named!.text);
		assert.match(named!.text, /flow ok/);
	});

	it("stop or interrupt a list of ids in one call, one line per entry", { timeout: 90_000 }, async () => {
		mockPi.reset();
		mockPi.onCall({ output: "slow", delay: 20_000 });
		const steps: Step[] = [["subagent", { agent: "probe", task: "Live" }], ["subagent", { agent: "probe", task: "Ended" }]];
		let live = "";
		let ended = "";
		const session = await startParent(steps, {
			onRequest: (messages) => {
				if (live || steps.length > 0) return;
				const texts = messages.filter((message) => message.role === "toolResult").map((message) => (message.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n"));
				[live, ended] = texts.flatMap((text) => /Async: probe \[([^\]]+)\]/.exec(text)?.[1] ?? []);
				steps.push(["subagent_stop", { ids: [ended] }], ["subagent_wait", { id: ended }], ["subagent_stop", { ids: [live, ended, "x9-missing"] }], ["subagent_stop", { ids: [ended, "x9-missing"], interrupt: true }], "stopped");
			},
		});
		await session.prompt("go");
		const [stopped, interrupted] = results(session).slice(-2);
		assert.equal(stopped!.text, `Stop requested for async run ${live}.\nNo running or queued async run was found for '${ended}'.\nNo stoppable async run found for 'x9-missing'.`);
		assert.equal(interrupted!.text, `No running async run with an interrupt-capable pid was found for '${ended}'.\nNo interrupt-capable run found for 'x9-missing'.`);
	});
});
