import assert from "node:assert/strict";
import { it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { makeAgentConfigs } from "../support/helpers.ts";
import { runChildSession } from "../../src/runs/background/run-child-session.ts";
import type { ChildSession, ChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import type { InProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";
import { createStructuredOutputRuntime } from "../../src/runs/shared/structured-output.ts";

const launch = { capture: { finalDrainHeld: () => false }, session: {
	cwd: process.cwd(), storage: { kind: "memory" }, extensionPaths: [], ambientExtensions: false,
	hooks: [], noSkills: true, noContextFiles: true,
	runtime: { fanoutChild: false, fast: false, depth: 1 },
} } as InProcessChildLaunch;

// Without the abort backstop this run never settles, so bound the test instead of hanging the suite.
it("settles a timed-out run whose session creation never returns, and contains late disposal rejection", { timeout: 10_000 }, async () => {
	let releaseCreate!: (session: ChildSession) => void;
	const createBlocked = new Promise<ChildSession>((resolve) => { releaseCreate = resolve; });
	let timeout: (() => void) | undefined;
	let prompted = false;
	let disposeAttempted = false;
	const session: ChildSession = {
		subscribe() { return () => {}; },
		async prompt() { prompted = true; },
		async steer() {}, async followUp() {}, async abort() {},
		async dispose() {
			disposeAttempted = true;
			throw new Error("late disposal failed");
		},
		messages: [], sessionId: "late-session", modelId: "mock/model",
	};
	const factory: ChildSessionFactory = { create: () => createBlocked, async dispose() {} };
	const run = runChildSession({
		factory,
		launch,
		prompt: "never starts",
		timeoutMessage: "Subagent timed out after 1ms.",
		appendChildEvent() {}, writeOutputLine() {},
		registerTimeout(handler) { timeout = handler; },
	});
	assert.ok(timeout, "runChildSession must register its timeout handler before the session exists");
	timeout();
	const result = await run;
	assert.equal(result.timedOut, true);
	assert.equal(result.exitCode, 1);
	assert.equal(result.error, "Subagent timed out after 1ms.");

	releaseCreate(session);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(disposeAttempted, true);
	assert.equal(prompted, false);
});

for (const control of ["stop", "timeout", "interrupt"] as const) {
	it(`cancels background session startup on ${control} before a session is returned`, { timeout: 5_000 }, async () => {
		let cancel!: () => void;
		let observedAbort = false;
		const factory: ChildSessionFactory = {
			create(input) {
				assert.ok(input.signal, "startup must receive a cancellation signal");
				return new Promise((_resolve, reject) => {
					input.signal!.addEventListener("abort", () => { observedAbort = true; reject(new Error("startup cancelled")); }, { once: true });
				});
			},
			async dispose() {},
		};
		const run = runChildSession({
			factory, launch, prompt: "must not reach the model", appendChildEvent() {}, writeOutputLine() {},
			registerStop(handler) { if (control === "stop" && handler) cancel = handler; },
			registerTimeout(handler) { if (control === "timeout" && handler) cancel = handler; },
			registerInterrupt(handler) { if (control === "interrupt" && handler) cancel = handler; },
		});
		cancel();
		const result = await run;
		assert.equal(observedAbort, true);
		assert.equal(result.toolCount, 0);
		assert.equal(result[control === "stop" ? "stopped" : control === "timeout" ? "timedOut" : "interrupted"], true);
	});
}

for (const control of ["stop", "timeout", "interrupt"] as const) {
	it(`cancels foreground session startup on ${control} before a session is returned`, { timeout: 5_000 }, async () => {
		const controller = new AbortController();
		let observedAbort = false;
		const factory: ChildSessionFactory = {
			create(input) {
				assert.ok(input.signal, "startup must receive a cancellation signal");
				return new Promise((_resolve, reject) => {
					input.signal!.addEventListener("abort", () => { observedAbort = true; reject(new Error("startup cancelled")); }, { once: true });
					if (control !== "timeout") controller.abort();
				});
			},
			async dispose() {},
		};
		const result = await runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", "must not reach the model", {
			childSessionFactory: factory,
			...(control === "stop" ? { signal: controller.signal } : control === "interrupt" ? { interruptSignal: controller.signal } : { timeoutMs: 100 }),
		});
		assert.equal(observedAbort, true);
		assert.deepEqual(result.messages, []);
		if (control === "timeout") assert.equal(result.timedOut, true);
		if (control === "interrupt") assert.equal(result.interrupted, true);
	});
}

for (const [control, status, register] of [
	["stop", "stopped", "registerStop"],
	["timeout", "timedOut", "registerTimeout"],
	["interrupt", "interrupted", "registerInterrupt"],
] as const) {
	for (const mode of ["foreground", "background"] as const) {
		it(`does not prompt a ${mode} session returned after startup ${control}`, { timeout: 5_000 }, async () => {
			const controller = new AbortController();
			let cancel = mode === "foreground" && control !== "timeout" ? () => controller.abort() : undefined;
			const prompts: string[] = [];
			let disposals = 0;
			const session: ChildSession = {
				subscribe() { return () => {}; },
				async prompt(text) { prompts.push(text); },
				async steer() {}, async followUp() {}, async abort() {},
				async dispose() { disposals++; },
				messages: [], sessionId: "cancelled-startup", modelId: "mock/model",
			};
			const factory: ChildSessionFactory = {
				create({ signal }) {
					assert.ok(signal);
					return new Promise((resolve) => {
						signal.addEventListener("abort", () => resolve(session), { once: true });
						cancel?.();
					});
				},
				async dispose() {},
			};
			const result = mode === "foreground"
				? await runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", "Do not start", {
					childSessionFactory: factory,
					structuredOutput: createStructuredOutputRuntime({ type: "object" }),
					...(control === "stop" ? { signal: controller.signal, abortedAsStopped: true }
						: control === "interrupt" ? { interruptSignal: controller.signal } : { timeoutMs: 100 }),
				})
				: await runChildSession({
					factory, launch, prompt: "Do not start", appendChildEvent() {}, writeOutputLine() {},
					[register](handler: (() => void) | undefined) { cancel = handler; },
				});
			assert.deepEqual(prompts, []);
			assert.equal(disposals, 1);
			assert.equal(result[status], true);
			assert.equal(result.exitCode, control === "interrupt" ? 0 : 1);
		});
	}
}

it("reports the created child's context window before prompting", { timeout: 10_000 }, async () => {
	const reported: number[] = [];
	let timeout: (() => void) | undefined;
	let promptedAfterReport = false;
	const session: ChildSession = {
		subscribe() { return () => {}; },
		async prompt() { promptedAfterReport = reported.length === 1; timeout?.(); },
		async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
		messages: [], sessionId: "window-session", modelId: "openai-codex/gpt-6-sol", contextWindow: 1_050_000,
	};
	const factory: ChildSessionFactory = { create: async () => session, async dispose() {} };
	await runChildSession({
		factory,
		launch,
		prompt: "report window",
		timeoutMessage: "done",
		appendChildEvent() {}, writeOutputLine() {},
		registerTimeout(handler) { timeout = handler; },
		onContextWindow: (contextWindow) => { reported.push(contextWindow); },
	});
	assert.deepEqual(reported, [1_050_000]);
	assert.equal(promptedAfterReport, true);
});


for (const mode of ["foreground", "background"] as const) {
	it(`rejects unfinished commands at authoritative ${mode} settlement and still disposes the child`, async () => {
		let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
		let prompted = false;
		let finalized = 0;
		let disposed = false;
		const messages = [];
		const session: ChildSession = {
			subscribe(handler) { listener = handler; return () => {}; },
			async prompt() {
				const message = fauxAssistantMessage("Done");
				messages.push(message);
				listener({ type: "message_end", message });
				listener({ type: "agent_end", messages });
				listener({ type: "agent_settled" });
				prompted = true;
			},
			async finishCommands() {
				assert.equal(prompted, true);
				finalized++;
				throw new Error("Child finished with unfinished commands: service. Commands were cancelled.");
			},
			async steer() {}, async followUp() {}, async abort() {}, async dispose() { disposed = true; },
			messages, sessionId: "command-settlement-session", modelId: "mock/model",
		};
		const factory: ChildSessionFactory = { create: async () => session, async dispose() {} };
		const result = mode === "foreground"
			? await runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", "Finish", { childSessionFactory: factory })
			: await runChildSession({ factory, launch, prompt: "Finish", timeoutMessage: "timed out", appendChildEvent() {}, writeOutputLine() {} });
		assert.equal(result.exitCode, 1);
		assert.match(result.error ?? "", /unfinished commands: service/);
		assert.equal(finalized, 1);
		assert.equal(disposed, true);
	});
}

it("verifies a virtual-model child against its selection and keeps the dispatched model", { timeout: 10_000 }, async () => {
	let listener: Parameters<ChildSession["subscribe"]>[0] | undefined;
	const session: ChildSession = {
		subscribe(next) { listener = next; return () => {}; },
		async prompt() {
			listener?.({ type: "message_end", message: { ...fauxAssistantMessage("done"), provider: "openai-codex", model: "gpt-6.1-sol", thinkingLevel: "high" } });
		},
		async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
		messages: [], sessionId: "virtual-session", modelId: "router/auto", virtualModelId: "router/auto",
	};
	const result = await runChildSession({
		factory: { create: async () => session, async dispose() {} },
		launch,
		prompt: "route",
		appendChildEvent() {}, writeOutputLine() {},
		expectedModelForVerification: "router/auto:medium",
		modelVerificationRegistry: [{ provider: "router", id: "auto", fullId: "router/auto" }],
	});
	assert.equal(result.error, undefined);
	assert.equal(result.exitCode, 0);
	assert.equal(result.model, "openai-codex/gpt-6.1-sol");

	const foreground = await runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", "route", {
		childSessionFactory: { create: async () => session, async dispose() {} },
		modelOverride: "router/auto",
	});
	assert.equal(foreground.exitCode, 0, foreground.error);
	assert.equal(foreground.progress?.model, result.model);
	assert.equal(foreground.progress?.thinking, "high");
	assert.equal(foreground.thinking, undefined, "an automatic level must not become a resume override");
});

// Unfinished streamed text recovered on timeout or a thrown session error.
type PartialScenario = "timeout" | "child error" | "completed reply" | "provider error" | "recovered tool call";

async function runPartialScenario(mode: "foreground" | "background", scenario: PartialScenario) {
	let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
	let timeout: (() => void) | undefined;
	let releasePrompt!: () => void;
	const hung = new Promise<void>((resolve) => { releasePrompt = resolve; });
	const messages: ChildSession["messages"] = [];
	const streaming = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
	const session: ChildSession = {
		subscribe(handler) { listener = handler; return () => {}; },
		async prompt() {
			listener({ type: "message_update", message: streaming("half a th"), assistantMessageEvent: { type: "text_delta", delta: "half a th" } });
			listener({ type: "message_update", message: streaming("half a thought"), assistantMessageEvent: { type: "text_delta", delta: "ought" } });
			if (scenario === "completed reply") {
				const message = fauxAssistantMessage("half a thought, finished");
				messages.push(message);
				listener({ type: "message_end", message });
			}
			if (scenario === "provider error") {
				const message = { ...fauxAssistantMessage("text before the provider error"), stopReason: "error", errorMessage: "overloaded" };
				messages.push(message);
				listener({ type: "message_end", message });
				throw new Error("overloaded");
			}
			if (scenario === "recovered tool call") {
				// A retried provider error whose recovered reply only calls a tool, which then outlives the timeout.
				const failed = { ...fauxAssistantMessage("stale failed attempt"), stopReason: "error", errorMessage: "overloaded" };
				const toolOnly = { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 100" } }], stopReason: "toolUse" };
				messages.push(failed, toolOnly);
				listener({ type: "message_end", message: failed });
				listener({ type: "message_end", message: toolOnly });
				listener({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "sleep 100" } });
			}
			if (scenario === "child error") throw new Error("session blew up");
			if (mode === "background") timeout?.();
			await hung;
		},
		async steer() {}, async followUp() {}, async abort() { releasePrompt(); }, async dispose() {},
		messages, sessionId: "partial-session", modelId: "mock/model",
	};
	const factory: ChildSessionFactory = { create: async () => session, async dispose() {} };
	return mode === "foreground"
		? runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", "Finish", { childSessionFactory: factory, timeoutMs: 100 })
		: runChildSession({
			factory, launch, prompt: "Finish", timeoutMessage: "Subagent timed out.",
			appendChildEvent() {}, writeOutputLine() {},
			registerTimeout(handler) { timeout = handler; },
		});
}

for (const mode of ["foreground", "background"] as const) {
	it(`${mode}: returns unfinished streamed text as flagged partial output on timeout`, { timeout: 10_000 }, async () => {
		const result = await runPartialScenario(mode, "timeout");
		assert.equal(result.timedOut, true);
		assert.equal(result.exitCode, 1);
		assert.equal(result.outputState, "present");
		assert.equal(result.outputPartial, true);
		assert.match(result.finalOutput ?? "", /Partial output before timeout:\nhalf a thought$/);
	});

	it(`${mode}: returns unfinished streamed text as flagged partial output on a thrown session error`, { timeout: 10_000 }, async () => {
		const result = await runPartialScenario(mode, "child error");
		assert.equal(result.exitCode, 1);
		assert.equal(result.outputPartial, true);
		assert.equal(result.finalOutput, "Partial output before child error:\nhalf a thought");
		assert.match(result.error ?? "", /session blew up/);
	});

	it(`${mode}: keeps the text of a failed provider message as partial output`, { timeout: 10_000 }, async () => {
		const result = await runPartialScenario(mode, "provider error");
		assert.equal(result.exitCode, 1);
		assert.equal(result.outputPartial, true);
		assert.equal(result.finalOutput, "Partial output before child error:\ntext before the provider error");
	});

	it(`${mode}: does not return a failed attempt's text after a completed tool-only reply`, { timeout: 10_000 }, async () => {
		const result = await runPartialScenario(mode, "recovered tool call");
		assert.equal(result.timedOut, true);
		assert.equal(result.outputPartial, undefined);
		assert.doesNotMatch(result.finalOutput ?? "", /stale failed attempt/);
	});

	it(`${mode}: never marks a completed reply as partial`, { timeout: 10_000 }, async () => {
		const result = await runPartialScenario(mode, "completed reply");
		assert.equal(result.timedOut, true);
		assert.equal(result.outputPartial, undefined);
		assert.doesNotMatch(result.finalOutput ?? "", /Partial output before child error/);
		assert.match(result.finalOutput ?? "", /half a thought, finished/);
	});
}

for (const mode of ["foreground", "background"] as const) {
	it(`${mode}: reports a provider stop with its reply text`, { timeout: 10_000 }, async () => {
		let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
		const messages: ChildSession["messages"] = [];
		const session: ChildSession = {
			subscribe(handler) { listener = handler; return () => {}; },
			async prompt() {
				const message = { ...fauxAssistantMessage("Blocked by the provider's usage policy."), stopReason: "error", rawStopReason: "content_filter", errorMessage: "Provider finish_reason: content_filter" };
				messages.push(message);
				listener({ type: "message_end", message });
			},
			async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
			messages, sessionId: "filtered-session", modelId: "mock/model",
		};
		const factory: ChildSessionFactory = { create: async () => session, async dispose() {} };
		const result = mode === "foreground"
			? await runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", "Study", { childSessionFactory: factory })
			: await runChildSession({ factory, launch, prompt: "Study", appendChildEvent() {}, writeOutputLine() {} });
		assert.equal(result.exitCode, 1);
		assert.equal(result.error, "Provider finish_reason: content_filter\nReply text: Blocked by the provider's usage policy.");
	});
}

/** Runs a child whose prompt emits a final "Done" reply ending on agent_end, then runs `after` before prompt() returns. */
function runFinalReply(sessionId: string, abort: () => Promise<void>, after: (emit: Parameters<ChildSession["subscribe"]>[0]) => Promise<void>) {
	let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
	const messages: ChildSession["messages"] = [];
	const session: ChildSession = {
		subscribe(handler) { listener = handler; return () => {}; },
		async prompt() {
			const message = fauxAssistantMessage("Done");
			messages.push(message);
			listener({ type: "agent_start" });
			listener({ type: "message_end", message });
			listener({ type: "turn_end" });
			listener({ type: "agent_end", messages });
			await after((event) => listener(event));
		},
		async steer() {}, async followUp() {}, async dispose() {}, abort,
		messages, sessionId, modelId: "mock/model",
	};
	return runChildSession({
		factory: { create: async () => session, async dispose() {} }, launch, prompt: "Finish",
		timeoutMessage: "timed out", appendChildEvent() {}, writeOutputLine() {},
	});
}

// A child that stops after its terminal assistant message emits `agent_end` but Pi may
// never follow it with `agent_settled`; the run still has to settle and publish its reply.
it("settles and keeps the reply when the child ends on agent_end without agent_settled", { timeout: 10_000 }, async () => {
	let releasePrompt!: () => void;
	let aborted = false;
	let emit!: Parameters<ChildSession["subscribe"]>[0];
	const result = await runFinalReply("terminal-agent-end-session", async () => {
		aborted = true;
		emit({ type: "agent_settled" });
		releasePrompt();
	}, (listener) => {
		emit = listener;
		// The real child resolves this only once its agent loop is settled or aborted.
		return new Promise<void>((resolve) => { releasePrompt = resolve; });
	});
	assert.equal(result.error, undefined, "a clean terminal stop must not be reported as a settle timeout");
	assert.equal(result.exitCode, 0);
	assert.equal(result.finalOutput, "Done");
	assert.equal(aborted, true, "the re-armed drain must abort the child so its loop can end");
});

// Pi's order after a final reply: agent_end, then a threshold auto-compaction (a model call that
// can take seconds), then agent_settled. Ending the run early would cancel the compaction.
it("lets a compaction that runs after the final agent_end finish", { timeout: 10_000 }, async () => {
	let aborted = false;
	const result = await runFinalReply("compaction-after-final-session", async () => { aborted = true; }, async (emit) => {
		emit({ type: "compaction_start", reason: "threshold" });
		await new Promise((resolve) => setTimeout(resolve, 1500));
		emit({ type: "compaction_end", reason: "threshold", willRetry: false, aborted });
		emit({ type: "agent_settled" });
	});
	assert.equal(result.finalOutput, "Done");
	assert.equal(aborted, false, "the child must not be aborted while it compacts");
});

// Pi streams a tool's raw output in `tool_execution_update.partialResult` before any child-side
// `tool_result` hook can redact the finished result, so events.jsonl must not keep it (#3406).
it("records tool updates in the child event log without their raw partial output", { timeout: 10_000 }, async () => {
	const secret = "API_KEY=SECRET_VALUE_i3406";
	const redacted = { content: [{ type: "text", text: "API_KEY=[REDACTED]" }], details: {} };
	const recorded: Record<string, unknown>[] = [];
	let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
	const messages: ChildSession["messages"] = [];
	const session: ChildSession = {
		subscribe(handler) { listener = handler; return () => {}; },
		async prompt() {
			const call = { toolCallId: "call-1", toolName: "bash", args: { command: "env" } };
			listener({ type: "agent_start" });
			listener({ type: "tool_execution_start", ...call });
			listener({ type: "tool_execution_update", ...call, partialResult: { content: [{ type: "text", text: secret }], details: {} } });
			listener({ type: "tool_execution_end", ...call, result: redacted, isError: false });
			const message = fauxAssistantMessage("Done");
			messages.push(message);
			listener({ type: "message_end", message });
			listener({ type: "turn_end" });
			listener({ type: "agent_end", messages });
			listener({ type: "agent_settled" });
		},
		async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
		messages, sessionId: "partial-result-session", modelId: "mock/model",
	};
	const result = await runChildSession({
		factory: { create: async () => session, async dispose() {} }, launch, prompt: "Print the environment",
		timeoutMessage: "timed out", childEventContext: { runId: "run-3406", stepIndex: 0, agent: "worker" },
		appendChildEvent(event) { recorded.push(event); }, writeOutputLine() {},
	});
	assert.equal(result.finalOutput, "Done");
	const update = recorded.find((event) => event.type === "tool_execution_update");
	assert.ok(update, "the update itself is still recorded");
	assert.equal(update.toolCallId, "call-1");
	assert.equal("partialResult" in update, false);
	assert.equal(recorded.some((event) => JSON.stringify(event).includes(secret)), false);
	assert.deepEqual(recorded.find((event) => event.type === "tool_execution_end")?.result, redacted);
});

for (const mode of ["foreground", "background"] as const) {
	it(`${mode}: attributes assistant-message usage when the child has no entry reader`, { timeout: 10_000 }, async () => {
		let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
		const messages: ChildSession["messages"] = [];
		const session: ChildSession = {
			subscribe(handler) { listener = handler; return () => {}; },
			async prompt() {
				const message = {
					...fauxAssistantMessage("Done"),
					provider: "mock",
					model: "test-model",
					usage: {
						input: 100,
						output: 50,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 150,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
					},
				};
				messages.push(message);
				listener({ type: "message_end", message });
				listener({ type: "agent_end", messages });
				listener({ type: "agent_settled" });
			},
			async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
			messages, sessionId: "usage-message-fallback", modelId: "mock/test-model",
		};
		const factory: ChildSessionFactory = { create: async () => session, async dispose() {} };
		const result = mode === "foreground"
			? await runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", "Finish", { childSessionFactory: factory })
			: await runChildSession({ factory, launch, prompt: "Finish", appendChildEvent() {}, writeOutputLine() {} });
		assert.equal(result.exitCode, 0, result.error);
		assert.equal(result.modelUsage?.[0]?.provider, "mock");
		assert.equal(result.modelUsage?.[0]?.model, "test-model");
		assert.equal(result.modelUsageError, undefined);
	});

	it(`${mode}: reports an entry-reader failure while keeping message attribution and a successful run`, { timeout: 10_000 }, async () => {
		let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
		const messages: ChildSession["messages"] = [];
		const session: ChildSession = {
			subscribe(handler) { listener = handler; return () => {}; },
			async prompt() {
				const message = {
					...fauxAssistantMessage("Done"),
					provider: "mock",
					model: "test-model",
					usage: {
						input: 100,
						output: 50,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 150,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
					},
				};
				messages.push(message);
				listener({ type: "message_end", message });
				listener({ type: "agent_end", messages });
				listener({ type: "agent_settled" });
			},
			async steer() {}, async followUp() {}, async abort() {}, async dispose() {},
			messages, sessionId: "usage-entry-reader-error", modelId: "mock/test-model",
			readSessionEntries: () => { throw new Error("boom"); },
		};
		const factory: ChildSessionFactory = { create: async () => session, async dispose() {} };
		const result = mode === "foreground"
			? await runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", "Finish", { childSessionFactory: factory })
			: await runChildSession({ factory, launch, prompt: "Finish", appendChildEvent() {}, writeOutputLine() {} });
		assert.equal(result.exitCode, 0, result.error);
		assert.equal(result.modelUsage?.[0]?.provider, "mock");
		assert.equal(result.modelUsage?.[0]?.model, "test-model");
		assert.match(result.modelUsageError ?? "", /boom/);
	});
}
