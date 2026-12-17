import assert from "node:assert/strict";
import { it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { makeAgentConfigs } from "../support/helpers.ts";
import { runChildSession, type StepSteerHandler } from "../../src/runs/background/run-child-session.ts";
import { unavailableToolName } from "../../src/runs/shared/unavailable-tool.ts";
import type { ChildSession, ChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import type { InProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";

const launch = { capture: { finalDrainHeld: () => false }, session: {
	cwd: process.cwd(), storage: { kind: "memory" }, extensionPaths: [], ambientExtensions: false,
	hooks: [], noSkills: true, noContextFiles: true,
	runtime: { fanoutChild: false, fast: false, depth: 1 },
} } as InProcessChildLaunch;

/** One assistant turn whose calls all name `tool`, followed by Pi's results, which arrive after every call ran. */
const missingTurn = (ids: string[], tool = "subagent") => [
	{ role: "assistant", content: ids.map((id) => ({ type: "toolCall", id, name: tool, arguments: {} })), stopReason: "toolUse" },
	...ids.map((id) => ({ role: "toolResult", toolCallId: id, toolName: tool, content: [{ type: "text", text: `Tool ${tool} not found` }], isError: true })),
];
const missingCall = (id: string, tool = "subagent") => missingTurn([id], tool);
const workingCall = (id: string) => [
	{ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path: "README.md" } }], stopReason: "toolUse" },
	{ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "# README" }], isError: false },
];

for (const mode of ["foreground", "background"] as const) {
	const run = (factory: ChildSessionFactory, task: string) => mode === "foreground"
		? runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", task, { childSessionFactory: factory })
		: runChildSession({ factory, launch, prompt: task, appendChildEvent() {}, writeOutputLine() {} });

	it(`${mode}: stops after three turns in a row of unavailable tool calls instead of retrying until the timeout`, { timeout: 5_000 }, async () => {
		let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
		const messages: ChildSession["messages"] = [];
		let iterations = 0;
		let aborts = 0;
		const session: ChildSession = {
			subscribe(handler) { listener = handler; return () => {}; },
			async prompt() {
				for (let index = 0; index < 6; index++) {
					if (aborts > 0) throw new Error("aborted by the mock session");
					iterations++;
					for (const message of missingCall(`call-${index}`)) {
						messages.push(message);
						listener({ type: "message_end", message });
					}
					await new Promise((resolve) => setImmediate(resolve));
				}
				const done = fauxAssistantMessage("This retry must not be reached");
				messages.push(done);
				listener({ type: "message_end", message: done });
			},
			async steer() {}, async followUp() {}, async dispose() {},
			async abort() { aborts++; },
			messages, sessionId: `unavailable-${mode}`, modelId: "mock/model",
		};
		const result = await run({ create: async () => session, async dispose() {} }, "Stop the unavailable call");

		assert.equal(result.exitCode, 1);
		assert.equal(iterations, 3, "the unavailable calls must not become a retry loop");
		assert.equal(aborts, 1, "the runner must abort the child session");
		assert.match(result.error ?? result.finalOutput ?? "", /only unavailable tools for 3 turns in a row \('subagent'\)/);
	});

	for (const [name, misses] of [
		["two missed turns, a working call, then two more", [...missingCall("miss-1"), ...missingCall("miss-2", "Bash"), ...workingCall("read-1"), ...missingCall("miss-3"), ...missingCall("miss-4")]],
		["one turn of three parallel misses", [...missingTurn(["miss-1", "miss-2", "miss-3"], "read_file"), ...workingCall("read-1")]],
	] as const) it(`${mode}: keeps a child that recovers after ${name}`, { timeout: 5_000 }, async () => {
		let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
		const messages: ChildSession["messages"] = [];
		let aborts = 0;
		const session: ChildSession = {
			subscribe(handler) { listener = handler; return () => {}; },
			async prompt() {
				for (const message of [...misses, fauxAssistantMessage("Recovered with the tools I have")]) {
					messages.push(message);
					listener({ type: "message_end", message });
				}
			},
			async steer() {}, async followUp() {}, async dispose() {},
			async abort() { aborts++; },
			messages, sessionId: `recovers-${mode}`, modelId: "mock/model",
		};
		const result = await run({ create: async () => session, async dispose() {} }, "Recover from a wrong tool name");

		assert.equal(result.exitCode, 0);
		assert.equal(aborts, 0);
		assert.match(result.finalOutput ?? "", /Recovered with the tools I have/);
	});

	it(`${mode}: does not stop for an ordinary failed tool result`, { timeout: 5_000 }, async () => {
		let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
		const messages: ChildSession["messages"] = [];
		let aborts = 0;
		const session: ChildSession = {
			subscribe(handler) { listener = handler; return () => {}; },
			async prompt() {
				const result = { role: "toolResult", toolCallId: "call-ordinary", toolName: "bash", content: [{ type: "text", text: "permission denied" }], isError: true };
				const done = fauxAssistantMessage("Completed after an ordinary tool failure");
				messages.push(result, done);
				listener({ type: "message_end", message: result });
				listener({ type: "message_end", message: done });
			},
			async steer() {}, async followUp() {}, async dispose() {},
			async abort() { aborts++; },
			messages, sessionId: `ordinary-failure-${mode}`, modelId: "mock/model",
		};
		const result = await run({ create: async () => session, async dispose() {} }, "Continue after an ordinary failure");

		assert.equal(result.exitCode, 0);
		assert.equal(aborts, 0);
		assert.match(result.finalOutput ?? "", /Completed after an ordinary tool failure/);
	});
}

it("background: does not report a steer that Pi drains after the unavailable-tool stop as delivered", { timeout: 5_000 }, async () => {
	let register!: (handler: StepSteerHandler) => void;
	const registered = new Promise<StepSteerHandler>((resolve) => { register = resolve; });
	let markTwoMisses!: () => void;
	const twoMisses = new Promise<void>((resolve) => { markTwoMisses = resolve; });
	let steerQueued!: () => void;
	const queuedSteer = new Promise<void>((resolve) => { steerQueued = resolve; });
	let listener: ((event: any) => void) | undefined;
	let steeredText: string | undefined;
	const outcomes: unknown[] = [];
	const session: ChildSession = {
		subscribe(callback) { listener = callback; return () => {}; },
		async prompt() {
			for (const message of [...missingCall("miss-1"), ...missingCall("miss-2")]) listener?.({ type: "message_end", message });
			markTwoMisses();
			await queuedSteer;
			for (const message of missingCall("miss-3")) listener?.({ type: "message_end", message });
			// Pi's order after an abort: the queued steer as a user message, then an aborted assistant.
			listener?.({ type: "message_end", message: { role: "user", content: [{ type: "text", text: steeredText }] } });
			listener?.({ type: "message_end", message: { role: "assistant", content: [], stopReason: "aborted", errorMessage: "This operation was aborted", model: "mock/model" } });
			listener?.({ type: "agent_end", messages: [], willRetry: false });
		},
		async steer(text) { steeredText = text; },
		async followUp() {}, async abort() {}, async dispose() {},
		messages: [], sessionId: "steer-after-unavailable-stop", modelId: "mock/model",
	};
	const factory: ChildSessionFactory = { async create() { return session; }, async dispose() {} };
	const run = runChildSession({
		factory, launch, prompt: "Call the parent's tool",
		appendChildEvent() {}, writeOutputLine() {},
		registerSteer(handler) { if (handler) register(handler); },
		onSteerOutcome(_request, outcome) { outcomes.push(outcome); },
	});
	const steer = await registered;
	await twoMisses;
	const queued = await steer({ type: "steer", id: "steer-1", ts: Date.now(), message: "Use read instead." });
	assert.equal(queued.state, "queued");
	assert.ok(steeredText);
	steerQueued();
	const result = await run;

	assert.equal(result.exitCode, 1);
	assert.match(result.error ?? "", /only unavailable tools for 3 turns in a row/);
	assert.deepEqual(outcomes, [{
		state: "failed",
		failureKind: "unconsumed",
		message: "child stopped after repeated unavailable tool calls before acting on steering",
	}]);
});

it("matches only Pi's exact unavailable-tool result", () => {
	const result = (text: string, isError = true, toolName = "subagent") => ({
		role: "toolResult" as const, toolName, content: [{ type: "text" as const, text }], isError,
	});
	assert.equal(unavailableToolName(result("Tool subagent not found")), "subagent");
	assert.equal(unavailableToolName(result("Tool subagent not found.")), "subagent");
	assert.equal(unavailableToolName(result("Tool subagent not found", true, "another-tool")), undefined);
	assert.equal(unavailableToolName(result("Tool subagent not found", false)), undefined);
	assert.equal(unavailableToolName(result("Tool subagent not found\nwith details")), undefined);
	assert.equal(unavailableToolName(result("permission denied")), undefined);
	assert.equal(unavailableToolName({ ...result("Tool subagent not found"), role: "assistant" as const }), undefined);
});
