import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { SubagentOptionParams } from "../../src/extension/schemas.ts";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { coreFronts } from "../../src/extension/core-tools.ts";
import { flattenSubagentToolOptions } from "../../src/extension/subagent-options.ts";
import { resolveDisabledFeatureSurface } from "../../src/shared/disabled-features.ts";
import { SUBAGENT_CHILD_ENV } from "../../src/runs/shared/child-runtime-config.ts";
import { frontsWithRecorder } from "../support/fronts-recorder.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// One valid value per management/control field the model passes inside options.
const OPTION_SAMPLES: Record<string, unknown> = {
	extensionBindings: { "pkg/1": {} }, search: "review", name: "nightly", dir: "/tmp/run", handoffPath: "handoff.json",
	repo: "/repo", planId: "plan-1", laneId: "lane-1", merge: {}, supersession: {}, index: 0, childId: "child-1", drain: true,
	toolCallId: "call-1", view: "transcript", lines: 5, topic: "workflows", all: true, nonBlocking: false, stopOnAttention: false,
	replyTo: "request-1", to: "run-1", mode: "follow_up", steeringRecovery: false,
	additional: 1, scope: "session", target: "children", focus: true, thinking: "low", at: "10m", every: "1h",
	sessionOnly: true, quiet: true, on: ["mon"], timezone: "UTC", overlap: "skip", catchUp: "none", missionId: "mission-1",
	mission: false, missionUpdate: {}, missionStatus: "open", missionScope: "project", runMode: "single", runStatus: "running",
	summary: "done", config: { name: "reviewer" }, globalConcurrencyLimit: 2, maxSubagentSpawnsPerRun: 3,
	preflight: { version: 1, lanes: [] }, reuseFrom: "run-1", chatProgress: "off", baseRef: "main", lane: { version: 1, key: "lane-a" },
	context: "fresh", timeoutMs: 1000, checkpointBeforeDeadlineMs: 100, toolTimeoutMs: 100, toolBudget: { hard: 3 },
	usageBudget: { tokens: { hard: 10 } }, agentScope: "user", machine: "box", artifacts: false, includeProgress: true,
	share: false, sessionDir: "/tmp/sessions", control: { enabled: false }, outputMode: "file-only", skill: "review",
	fast: false, outputSchema: { type: "object" }, agentContract: { version: 1 }, acceptance: "checked", gate: "npm test", maxOutput: { bytes: 1000 },
	requireLauncher: { name: "net", definitionDigest: "a".repeat(64) },
};

describe("subagent tool options", () => {
	it("lowers every options field to the flat params the executor reads", () => {
		assert.deepEqual(Object.keys(OPTION_SAMPLES).sort(), Object.keys(SubagentOptionParams.properties).sort());
		assert.deepEqual(flattenSubagentToolOptions({ action: "status", options: OPTION_SAMPLES }), { action: "status", ...OPTION_SAMPLES });
		assert.deepEqual(flattenSubagentToolOptions({ agent: "worker", task: "scan" }), { agent: "worker", task: "scan" });
	});

	it("keeps top-level management fields and aliases, and rejects a field given in both places with different values", () => {
		const flat = { action: "status", runId: "r1", view: "transcript", lines: 5, isolation: "worktree", maxRuntimeMs: 1000 };
		assert.deepEqual(flattenSubagentToolOptions(flat), flat);
		assert.deepEqual(flattenSubagentToolOptions({ action: "status", view: "fleet", options: { view: "fleet", lines: 5 } }), { action: "status", view: "fleet", lines: 5 });
		assert.throws(() => flattenSubagentToolOptions({ action: "status", view: "fleet", lines: 5, options: { view: "transcript", lines: 6 } }), { message: "subagent: 'view', 'lines' given both at the top level and in options with different values; give each once." });
	});

	it("takes requireLauncher only from options, so the tool schema the model sees does not change", () => {
		const requireLauncher = { name: "net", definitionDigest: "a".repeat(64) };
		assert.deepEqual(flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { requireLauncher } }), { agent: "worker", task: "scan", requireLauncher });
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { requireLauncher: { name: "net", definitionDigest: "ABC" } } }), /options\.requireLauncher\.definitionDigest must match pattern/);
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { requireLauncher: { name: "-net", definitionDigest: "a".repeat(64) } } }), /options\.requireLauncher\.name must match pattern/);
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { requireLauncher: { name: "net" } } }), /options\.requireLauncher must have required properties definitionDigest/);
		assert.equal(JSON.stringify(coreFronts().find((front) => front.name === "subagent")!.parameters).includes("requireLauncher"), false);
	});

	it("converts option scalars a provider sent as strings to their declared types", () => {
		assert.deepEqual(flattenSubagentToolOptions({ action: "status", options: { includeProgress: "true" } }), { action: "status", includeProgress: true });
		assert.deepEqual(flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { timeoutMs: "120000", toolBudget: { hard: "3" } } }), { agent: "worker", task: "scan", timeoutMs: 120000, toolBudget: { hard: 3 } });
		assert.deepEqual(flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { skill: "false", thinking: "false" } }), { agent: "worker", task: "scan", skill: "false", thinking: "false" });
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { timeoutMs: "soon" } }), /options\.timeoutMs must be integer/);
	});

	it("refuses options keys it does not know and options values of the wrong type", () => {
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { acceptence: "checked" } }), /options must not have additional properties/);
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { acceptence: "null" } }), /options must not have additional properties/);
		assert.throws(() => flattenSubagentToolOptions({ action: "status", options: { lines: 0 } }), /options\.lines must be >= 1/);
		assert.throws(() => flattenSubagentToolOptions({ action: "status", options: [] }), /options must be an object/);
	});

	it("rejects a disabled option by its options path and leaves it out of the valid list", () => {
		const disabled = resolveDisabledFeatureSurface({ disabledFeatures: ["gates"] });
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { gate: "npm test" } }, disabled), { message: `subagent option 'options.gate' is disabled by config disabledFeatures "gates".` });
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { gat: "npm test" } }, disabled), (error: Error) => {
			assert.doesNotMatch(error.message, /\bgate\b/);
			return true;
		});
	});

	it("rejects options.share when session sharing is disabled", () => {
		const disabled = resolveDisabledFeatureSurface({ disabledFeatures: ["session-sharing"] });
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { share: true } }, disabled), { message: `subagent option 'options.share' is disabled by config disabledFeatures "session-sharing".` });
		// A near miss must not name the option the setting removed, or the model would retry it.
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { shar: true } }, disabled), (error: Error) => {
			assert.doesNotMatch(error.message, /\bshare\b/);
			return true;
		});
	});

	it("leaves converting a provider's text values to Pi, whose validation turns them into each typed field's type", () => {
		const launch = coreFronts().find((front) => front.name === "subagent")!;
		const args = validateToolArguments({ name: "subagent", description: launch.description, parameters: launch.parameters }, { type: "toolCall", id: "text-values", name: "subagent", arguments: { agent: "worker", task: "true", worktree: "true", timeoutMs: "600000", async: "false" } });
		assert.deepEqual(args, { agent: "worker", task: "true", worktree: true, timeoutMs: 600000, async: false });
	});

	it("rejects an unknown or wrongly typed top-level field with the fix", () => {
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", contxt: "fork" }), { message: "subagent: unknown field(s) 'contxt'" });
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", worktree: "yes" }), { message: /^subagent: 'worktree' must be boolean \(got "yes"\)\.$/ });
		assert.throws(() => flattenSubagentToolOptions({ agent: "worker", task: "scan", context: "forked" }), { message: /^subagent: 'context' must be equal to one of the allowed values/ });
	});

	it("strips exact \"null\" placeholders before Pi validation and lowers calls as if omitted (#3285)", async () => {
		const fronts = coreFronts();
		const run = async (name: string, raw: Record<string, unknown>) => {
			const { tools, requests } = frontsWithRecorder(fronts);
			const tool = tools.get(name)!;
			const prepared = tool.prepare!(raw) as Record<string, unknown>;
			const front = fronts.find((candidate) => candidate.name === name)!;
			const validated = validateToolArguments({ name: front.name, description: front.description, parameters: front.parameters }, { type: "toolCall", id: "glm", name, arguments: prepared });
			await tool("glm", validated, undefined, undefined, {});
			return { prepared, validated, requests };
		};

		const single = await run("subagent", {
			agent: "worker", task: "scan the repo", tasks: "null", cwd: "null", model: "null", context: "null",
			worktree: "null", output: "null", label: "null", timeoutMs: "null", async: "null", options: "null",
		});
		assert.deepEqual(single.prepared, { agent: "worker", task: "scan the repo" });
		assert.deepEqual(single.validated, { agent: "worker", task: "scan the repo" });
		assert.deepEqual(single.requests, [{ agent: "worker", task: "scan the repo" }]);

		const parallel = await run("subagent", {
			agent: "null", task: "null", tasks: [{ agent: "worker", task: "scan the null", cwd: "null", model: "null", label: "null" }],
			async: "null", worktree: "null", timeoutMs: "null", options: "null",
		});
		assert.deepEqual(parallel.prepared, { tasks: [{ agent: "worker", task: "scan the null" }] });
		assert.deepEqual(parallel.requests, [{ workflow: "parallel", args: { tasks: [{ agent: "worker", task: "scan the null" }] } }]);

		const emptyOptions = await run("subagent", { agent: "worker", task: "scan", options: { acceptance: "null", fast: "null", skill: "null", gate: "null" } });
		assert.deepEqual(emptyOptions.requests, [{ agent: "worker", task: "scan" }]);
		const mixedOptions = await run("subagent", { agent: "worker", task: "scan", options: { acceptance: "null", skill: "review", fast: "null" } });
		assert.deepEqual(mixedOptions.requests, [{ agent: "worker", task: "scan", skill: "review" }]);
		const nestedOptions = await run("subagent", { agent: "worker", task: "scan", options: { gate: { command: "npm test", output: "null", timeoutMs: "null" }, control: { enabled: true, needsAttentionAfterMs: "null" } } });
		assert.deepEqual(nestedOptions.prepared, { agent: "worker", task: "scan", options: { gate: { command: "npm test" }, control: { enabled: true } } });
		assert.deepEqual(nestedOptions.validated, nestedOptions.prepared);
		assert.deepEqual(nestedOptions.requests, [{ agent: "worker", task: "scan", gate: { command: "npm test" }, control: { enabled: true } }]);

		const workflow = await run("subagent_workflow", { script: "return 1;", file: "null", name: "null", args: "null", cwd: "null", worktree: "null", async: "null", validate: "null", options: "null" });
		assert.deepEqual(workflow.requests, [{ workflowScript: "return 1;" }]);

		const status = await run("subagent_status", { id: "r1", view: "null", index: "null", lines: "null" });
		assert.deepEqual(status.requests, [{ action: "status", id: "r1" }]);
		const agents = await run("subagent_agents", { agent: "null", search: "null", agentScope: "null", cwd: "null" });
		assert.deepEqual(agents.requests, [{ action: "list" }]);
		const resume = await run("subagent_resume", { id: "r1", message: "null", index: "null", options: { model: "null", timeoutMs: "null", skill: "review" } });
		assert.deepEqual(resume.requests, [{ action: "resume", skill: "review", id: "r1" }]);
		const wait = await run("subagent_wait", { id: "r1", all: "null", nonBlocking: "null", stopOnAttention: "null", timeoutMs: "null" });
		assert.deepEqual(wait.requests, [{ action: "wait", id: "r1" }]);
		const reply = await run("subagent_reply", { replyTo: "null", message: "Approved", to: "null" });
		assert.deepEqual(reply.requests, [{ action: "reply", replyTo: "null", message: "Approved", to: "null" }]);
		const steer = await run("subagent_steer", { id: "null", message: "Approved", index: "null", mode: "null" });
		assert.deepEqual(steer.requests, [{ action: "steer", id: "null", message: "Approved" }]);
		const requiredResume = await run("subagent_resume", { id: "null", message: "null", index: "null", options: { skill: "null", timeoutMs: "null" } });
		assert.deepEqual(requiredResume.requests, [{ action: "resume", id: "null" }]);
		const stopChild = await run("subagent_stop", { ids: ["wf1"], childId: "null", drain: "null" });
		assert.deepEqual(stopChild.prepared, { ids: ["wf1"], childId: "null" });
		assert.deepEqual(stopChild.requests, [{ action: "stop", id: "wf1", childId: "null" }]);
	});

	it("leaves real nulls, null-containing text, and genuine bad values alone (#3285)", async () => {
		const fronts = coreFronts();
		const { tools, requests } = frontsWithRecorder(fronts);
		const prepareAndValidate = (name: string, raw: Record<string, unknown>) => {
			const tool = tools.get(name)!;
			const prepared = tool.prepare!(raw) as Record<string, unknown>;
			const front = fronts.find((candidate) => candidate.name === name)!;
			return validateToolArguments({ name: front.name, description: front.description, parameters: front.parameters }, { type: "toolCall", id: "check", name, arguments: prepared });
		};
		const run = async (name: string, raw: Record<string, unknown>) => {
			const validated = prepareAndValidate(name, raw);
			await tools.get(name)!("check", validated, undefined, undefined, {});
			return requests.at(-1);
		};

		assert.deepEqual(await run("subagent", { agent: "worker", task: "scan", tasks: null, cwd: null, model: null, context: null, worktree: null, output: null, label: null, timeoutMs: null, async: null, options: null }), { agent: "worker", task: "scan" });
		assert.deepEqual(await run("subagent", { agent: "worker", task: "find the null check", label: "null-check audit", options: { skill: "nullify" } }), { agent: "worker", task: "find the null check", label: "null-check audit", skill: "nullify" });

		assert.deepEqual(prepareAndValidate("subagent", { agent: "nullx", task: "scan", model: "missing/model" }), { agent: "nullx", task: "scan", model: "missing/model" });
		assert.throws(() => prepareAndValidate("subagent", { agent: "worker", task: "scan", worktree: "yes" }), /worktree: must be boolean/);
		assert.throws(() => prepareAndValidate("subagent", { agent: "worker", task: "scan", timeoutMs: "soon" }), /timeoutMs: must be integer/);
		assert.throws(() => prepareAndValidate("subagent", { agent: "worker", task: "scan", context: "forked" }), /context: must be equal to one of the allowed values/);

		assert.throws(() => tools.get("subagent")!.prepare!({ action: "null", agent: "worker", task: "scan" }), /action was replaced/);
		assert.throws(() => tools.get("subagent")!.prepare!({ agent: "worker", task: "scan", options: { action: "null" } }), /action was replaced/);
		assert.throws(() => tools.get("subagent")!.prepare!({ workflow: "false", agent: "worker", task: "scan" }), /for several children at once/);
		await assert.rejects(run("subagent", { agent: "worker", task: "scan", options: { contxt: "null" } }), /unknown options key 'contxt'/);

		const required = tools.get("subagent_steer")!.prepare!({ id: "null", message: "m", index: "null", mode: "null" }) as Record<string, unknown>;
		assert.deepEqual(required, { id: "null", message: "m" }, "required values keep their exact value; only optional placeholders are omitted");
		const nestedRequired = tools.get("subagent")!.prepare!({ tasks: [{ agent: "null", task: "real", cwd: "null" }] }) as Record<string, unknown>;
		assert.deepEqual(nestedRequired, { tasks: [{ agent: "null", task: "real" }] }, "required task fields keep their exact value; only optional task fields are omitted");
		assert.deepEqual(tools.get("subagent_stop")!.prepare!({ ids: "null", drain: "null" }), { ids: "null" }, "a required field is not silently dropped");
	});

	it("strips exact \"null\" placeholders at the flat boundary without mutating the input (#3285)", () => {
		assert.deepEqual(flattenSubagentToolOptions({ agent: "null", task: "null", tasks: "null", cwd: "null", model: "null", context: "null", output: "null", label: "null", timeoutMs: "null", worktree: "null", async: "null", options: "null" }), {});
		assert.deepEqual(flattenSubagentToolOptions({
			agent: "null", task: "null",
			tasks: [{ agent: "a", task: "scan the null", cwd: "null", model: "null", label: "null" }],
			options: { timeoutMs: "null", fast: "null", skill: "review" },
			cwd: "null", model: "null", context: "null", output: "null", label: "null", timeoutMs: "null", worktree: "null", async: "null",
		}), { tasks: [{ agent: "a", task: "scan the null" }], skill: "review" });
		assert.deepEqual(flattenSubagentToolOptions({ task: "goal", chain: [{ agent: "a", task: "first", cwd: "null", model: "null" }, { parallel: [{ agent: "c", task: "y", cwd: "null" }] }] }), { task: "goal", chain: [{ agent: "a", task: "first" }, { parallel: [{ agent: "c", task: "y" }] }] });
		assert.deepEqual(flattenSubagentToolOptions({ action: "status", options: { lines: "null", view: "transcript" } }), { action: "status", view: "transcript" });
		assert.deepEqual(flattenSubagentToolOptions({ agent: "worker", task: "scan", options: { gate: { command: "npm test", output: "null", timeoutMs: "null" }, control: { enabled: true, needsAttentionAfterMs: "null" } } }), { agent: "worker", task: "scan", gate: { command: "npm test" }, control: { enabled: true } });
		assert.deepEqual(flattenSubagentToolOptions({ action: "reply", replyTo: "null", message: "Approved", to: "null" }), { action: "reply", replyTo: "null", message: "Approved", to: "null" });
		assert.deepEqual(flattenSubagentToolOptions({ action: "reply", message: "Approved", options: { replyTo: "null", to: "null" } }), { action: "reply", message: "Approved", replyTo: "null", to: "null" });
		assert.deepEqual(flattenSubagentToolOptions({ action: "steer", id: "null", message: "Approved" }), { action: "steer", id: "null", message: "Approved" });
		assert.deepEqual(flattenSubagentToolOptions({ action: "stop", id: "wf1", childId: "null", drain: "null" }), { action: "stop", id: "wf1", childId: "null" });
		assert.deepEqual(flattenSubagentToolOptions({ action: "null", agent: "worker", task: "scan" }), { action: "null", agent: "worker", task: "scan" });
		assert.deepEqual(flattenSubagentToolOptions({ agent: "worker", task: "find the null check", options: { skill: "nullify" } }), { agent: "worker", task: "find the null check", skill: "nullify" });

		const raw = { agent: "worker", task: "scan", options: { timeoutMs: "null" } };
		assert.deepEqual(flattenSubagentToolOptions(raw), { agent: "worker", task: "scan" });
		assert.deepEqual(raw.options, { timeoutMs: "null" }, "the input object is not mutated");
	});
});

describe("registered subagent tools with options", () => {
	it("run management, control, schedule, and launch fields through the typed tools end to end", () => {
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-options-"));
		fs.writeFileSync(path.join(cwd, "flow.js"), "return 1;\n");
		const script = String.raw`
			import assert from "node:assert/strict";
			import { validateToolArguments } from "@earendil-works/pi-ai";
			import registerSubagentExtension from "./index.ts";
			import registerFanoutChildSubagentExtension from "./src/extension/fanout-child.ts";
			const tools = {};
			const makePi = (name) => new Proxy({
				events: { on() { return () => {}; }, emit() {} },
				registerTool(tool) { tools[name + ":" + tool.name] = tool; },
				registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			registerSubagentExtension(makePi("parent"));
			registerFanoutChildSubagentExtension(makePi("fanout"), { fanoutChild: true, depth: 1, fast: false });
			const ctx = {
				cwd: ${JSON.stringify(cwd)}, isIdle() { return true; }, hasUI: false,
				sessionManager: { getSessionId() { return "session-test"; }, getSessionFile() { return null; }, getBranch() { return []; }, getEntries() { return []; }, buildContextEntries() { return []; } },
				modelRegistry: { getAvailable() { return []; } },
			};
			const text = (result) => result.content.map((part) => part.text ?? "").join("\n");
			const call = (tool, params) => tools[tool.includes(":") ? tool : "parent:" + tool].execute("options-e2e", params, new AbortController().signal, undefined, ctx);

			assert.doesNotMatch(text(await call("subagent_status", {})), /No active subagent fleet/);
			assert.match(text(await call("subagent_status", { view: "fleet" })), /No active subagent fleet/);
			await assert.rejects(call("subagent_status", { id: "missing-run", view: "transcript" }), /Transcript target: run missing-run/);
			await assert.rejects(call("fanout:subagent_status", { view: "fleet" }), /Child-safe subagent fleet view is unavailable/);
			await assert.rejects(call("subagent_status", { id: "missing-run", view: "transcript", lines: 5 }), /Transcript target: run missing-run/);
			assert.throws(() => validateToolArguments(tools["parent:subagent_steer"], { type: "toolCall", id: "steer", name: "subagent_steer", arguments: { id: "missing-run", message: "focus", mode: "plan" } }), /mode: must be equal to one of the allowed values/);
			assert.match(text(await call("subagent_schedule", { op: "create", file: "./flow.js", every: "1h", name: "nightly" })), /Trigger: every 1h/);
			assert.match(text(await call("subagent_workflow", { validate: true, script: "return 1;" })), /"ok":true/);
			await assert.rejects(call("subagent_workflow", { file: "./flow.js", script: "return 1;" }), /subagent_workflow: pass one of script, file or name/);
			await assert.rejects(call("subagent", { agent: "worker", task: "scan", timeoutMs: 3000000000, options: { acceptance: "checked" } }), /timeoutMs must be a positive integer no larger/);
			const theme = { fg(_name, value) { return value; }, bold(value) { return value; } };
			assert.match(tools["parent:subagent_workflow"].renderCall({ options: { preflight: { version: 1, lanes: [] } } }, theme).text, /preflight/);
			const placeholderRow = tools["parent:subagent_workflow"].renderCall({ name: "review", file: "null", options: { preflight: "null" } }, theme).text;
			assert.match(placeholderRow, /review/);
			assert.doesNotMatch(placeholderRow, /null|preflight/);
		`;
		const env = { ...process.env };
		delete env[SUBAGENT_CHILD_ENV];
		try {
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env, stdio: "pipe" });
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
		}
	});
});
