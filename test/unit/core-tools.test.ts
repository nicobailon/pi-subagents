import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHILD_LAUNCH_FACT, coreFronts, launchFacts, waitFront, type CoreToolOptions } from "../../src/extension/core-tools.ts";
import { flattenSubagentToolOptions } from "../../src/extension/subagent-options.ts";
import { registerFronts } from "../../src/extension/typed-tools.ts";
import { resolveDisabledFeatureSurface } from "../../src/shared/disabled-features.ts";
import type { Details } from "../../src/shared/types.ts";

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
			["subagent_agents", {}, [{ action: "list" }]],
			["subagent_agents", { search: "review" }, [{ action: "list", search: "review" }]],
			["subagent_agents", { agent: "scout" }, [{ action: "get", agent: "scout" }]],
			["subagent_status", { id: "r1" }, [{ action: "status", id: "r1" }]],
			["subagent_status", { id: "r1", view: "transcript", index: 1, lines: 20 }, [{ action: "status", id: "r1", view: "transcript", index: 1, lines: 20 }]],
			["subagent_status", { id: "r1", view: "children" }, [{ action: "children.list", id: "r1" }]],
			["subagent_status", { id: "r1", view: "debug" }, [{ action: "debug.run", id: "r1" }]],
			["subagent_steer", { id: "r1", message: "m", index: 0, mode: "follow_up" }, [{ action: "steer", id: "r1", message: "m", index: 0, mode: "follow_up" }]],
			["subagent_resume", { id: "r1", message: "m", options: { model: "p/m", timeoutMs: 5000 } }, [{ action: "resume", id: "r1", message: "m", model: "p/m", timeoutMs: 5000 }]],
			["subagent_resume", { id: "wf1" }, [{ action: "resume", id: "wf1" }]],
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
			["subagent", { agent: "a", task: "t", tasks: [{ agent: "a", task: "t" }] }, /^Error: subagent: pass agent and task, or tasks, not both\.$/],
			["subagent", { agent: "a", task: "t", options: { view: "fleet" } }, /^Error: subagent: unknown options key 'view'\. Valid options: acceptance, /],
			["subagent_resume", { id: "r1", options: { context: "fork" } }, /^Error: subagent_resume: unknown options key 'context'\. Valid options: acceptance, async, baseRef, model, output, timeoutMs, toolBudget, usageBudget, worktree\.$/],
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

	it("without workflow scripts, launch several children as top-level tasks and a chain from options", async () => {
		const disabled = resolveDisabledFeatureSurface({ disabledFeatures: ["workflow-scripts"] });
		const { tools, requests } = coreToolsWithRecorder({ disabled });
		assert.equal(tools.has("subagent_workflow"), false);
		await tools.get("subagent")!("call", { tasks: [{ agent: "a", task: "x" }] }, undefined, undefined, {});
		await tools.get("subagent")!("call", { task: "goal", options: { chain: [{ agent: "a" }, { agent: "b", task: "{previous}" }] } }, undefined, undefined, {});
		assert.deepEqual(requests, [{ tasks: [{ agent: "a", task: "x" }] }, { task: "goal", chain: [{ agent: "a" }, { agent: "b", task: "{previous}" }] }]);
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
});

describe("core tool definitions", () => {
	it("are the same for parent and children: children that cannot launch get the same subagent_wait", () => {
		const parent = coreFronts();
		assert.deepEqual(parent.map((front) => front.name), ["subagent", "subagent_agents", "subagent_status", "subagent_steer", "subagent_resume", "subagent_stop", "subagent_wait", "subagent_reply", "subagent_workflow"]);
		assert.equal(parent.find((front) => front.name === "subagent_wait"), waitFront());
		assert.equal(JSON.stringify(coreFronts().map(({ name, description, parameters }) => ({ name, description, parameters }))), JSON.stringify(parent.map(({ name, description, parameters }) => ({ name, description, parameters }))));
	});
});
