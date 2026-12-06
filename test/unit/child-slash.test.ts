import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { requestAsyncSlash, watchAsyncControlInbox, type SlashRequest } from "../../src/runs/background/control-channel.ts";
import { runChildSession } from "../../src/runs/background/run-child-session.ts";
import { buildRunnerChildLaunch } from "../../src/runs/background/runner-child-launch.ts";
import { formatChildSessionStats } from "../../src/runs/foreground/async-slash-action.ts";
import { PARENT_COMPACTION_CONTINUE, parseChildSlashCommand, runExtensionChildSlash, runLocalChildSlash, type ChildSlashCommand, type ChildSlashResult } from "../../src/runs/shared/child-slash.ts";
import type { ChildSession, ChildSessionEvent, ChildSessionFactory } from "../../src/runs/shared/child-session.ts";

describe("parsing a parent's slash command", () => {
	it("accepts the supported commands with their arguments", () => {
		assert.deepEqual(parseChildSlashCommand("/compact"), { name: "compact", args: "" });
		assert.deepEqual(parseChildSlashCommand("  /compact keep the failing test names  "), { name: "compact", args: "keep the failing test names" });
		assert.deepEqual(parseChildSlashCommand("/model anthropic/claude-sonnet-4"), { name: "model", args: "anthropic/claude-sonnet-4" });
		assert.deepEqual(parseChildSlashCommand("/thinking high"), { name: "thinking", args: "high" });
		assert.deepEqual(parseChildSlashCommand("/name review auth"), { name: "name", args: "review auth" });
		assert.deepEqual(parseChildSlashCommand("/session"), { name: "session", args: "" });
	});

	it("refuses anything else, saying what is supported", () => {
		assert.throws(() => parseChildSlashCommand("compact"), /starts with "\/"/u);
		assert.throws(() => parseChildSlashCommand("/quit"), /\/quit is not available for a child; supported: \/compact, \/model/u);
		assert.throws(() => parseChildSlashCommand("/model"), /needs an argument/u);
		assert.throws(() => parseChildSlashCommand("/model sonnet"), /provider\/id/u);
		assert.throws(() => parseChildSlashCommand("/thinking extreme"), /off, minimal, low, medium, high, xhigh, max/u);
		assert.throws(() => parseChildSlashCommand("/session now"), /no arguments/u);
	});
});

describe("running a slash command in a child", () => {
	it("maps to the AgentSession calls Pi's RPC mode uses", async () => {
		const calls: string[] = [];
		const session = {
			modelRuntime: { getAvailableSnapshot: () => [{ provider: "anthropic", id: "claude-sonnet-4" }] },
			async setModel(model: { provider: string; id: string }) { calls.push(`model ${model.provider}/${model.id}`); },
			setThinkingLevel(level: string) { calls.push(`thinking ${level}`); },
			thinkingLevel: "high",
			setSessionName(name: string) { calls.push(`name ${name}`); },
			getSessionStats: () => ({ totalMessages: 3 }),
			async compact(instructions?: string) { calls.push(`compact ${instructions ?? ""}`); return { tokensBefore: 84_000 }; },
		};
		assert.match((await runLocalChildSlash(session, parseChildSlashCommand("/model anthropic/claude-sonnet-4"))).text, /Model set to anthropic\/claude-sonnet-4/u);
		await assert.rejects(runLocalChildSlash(session, parseChildSlashCommand("/model openai/gpt-x")), /Model not found in the child: openai\/gpt-x/u);
		assert.equal((await runLocalChildSlash(session, parseChildSlashCommand("/thinking high"))).text, "Thinking set to high.");
		assert.match((await runLocalChildSlash(session, parseChildSlashCommand("/thinking xhigh"))).text, /set to high \(the model does not support xhigh\)/u);
		await runLocalChildSlash(session, parseChildSlashCommand("/name review auth"));
		assert.deepEqual((await runLocalChildSlash(session, parseChildSlashCommand("/session"))).stats, { totalMessages: 3 });
		assert.equal((await runLocalChildSlash(session, parseChildSlashCommand("/compact keep notes"))).text, "Compacted the child's context (was 84k tokens).");
		assert.deepEqual(calls, ["model anthropic/claude-sonnet-4", "thinking high", "thinking xhigh", "name review auth", "compact keep notes"]);
	});

	it("does the same through a placed child's extension API", async () => {
		const calls: string[] = [];
		const pi = { async setModel() { calls.push("model"); return true; }, setThinkingLevel(level: string) { calls.push(`thinking ${level}`); }, getThinkingLevel: () => "low", setSessionName(name: string) { calls.push(`name ${name}`); } };
		const ctx = {
			modelRegistry: { find: (provider: string, id: string) => provider === "anthropic" ? { provider, id } : undefined },
			model: { provider: "anthropic", id: "claude-sonnet-4" },
			getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000 }),
			compact(options: { customInstructions?: string; onComplete?: (result: unknown) => void }) { calls.push(`compact ${options.customInstructions ?? ""}`); setImmediate(() => options.onComplete?.({ tokensBefore: 120_000 })); },
		};
		await runExtensionChildSlash(pi, ctx, parseChildSlashCommand("/model anthropic/claude-sonnet-4"));
		await assert.rejects(runExtensionChildSlash({ ...pi, async setModel() { return false; } }, ctx, parseChildSlashCommand("/model anthropic/claude-sonnet-4")), /no credentials/u);
		const stats = (await runExtensionChildSlash(pi, ctx, parseChildSlashCommand("/session"))).stats;
		assert.deepEqual(formatChildSessionStats(stats), ["Model: anthropic/claude-sonnet-4 · thinking low", "Context: 50k/200k (25%)"]);
		assert.equal((await runExtensionChildSlash(pi, ctx, parseChildSlashCommand("/compact"))).text, "Compacted the child's context (was 120k tokens).");
		assert.deepEqual(calls, ["model", "compact "]);
	});
});

describe("delivering a parent's slash command", () => {
	it("reaches the runner's control inbox once", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-slash-inbox-"));
		const received: SlashRequest[] = [];
		const dispose = watchAsyncControlInbox(dir, { onSlash: (request) => received.push(request), pollIntervalMs: 20 } as Parameters<typeof watchAsyncControlInbox>[1]);
		try {
			const request: SlashRequest = { type: "slash", id: "11111111-2222-3333-4444-555555555555", command: "/compact", targetIndex: 1, deadlineAt: Date.now() + 10_000 };
			requestAsyncSlash(dir, request);
			for (let i = 0; i < 100 && received.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
			assert.deepEqual(received, [request]);
			assert.throws(() => requestAsyncSlash(dir, { ...request, id: "not-a-uuid" }), /Malformed slash command request/u);
		} finally { dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
	});
});

describe("a parent's /compact on a running child", () => {
	const assistant = (text: string, toolUse = false) => ({ role: "assistant", content: toolUse ? [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }] : [{ type: "text", text }], stopReason: toolUse ? "toolUse" : "stop", model: "mock/test", usage: { input: 10, output: 5 } }) as unknown as AgentMessage;

	function scriptedChild(calls: string[], options: { endTurnWithTools: boolean }): { factory: ChildSessionFactory; registered: Promise<(command: ChildSlashCommand) => Promise<ChildSlashResult>>; setHandler(handler: (command: ChildSlashCommand) => Promise<ChildSlashResult>): void } {
		let setHandler!: (handler: (command: ChildSlashCommand) => Promise<ChildSlashResult>) => void;
		const registered = new Promise<(command: ChildSlashCommand) => Promise<ChildSlashResult>>((resolve) => { setHandler = resolve; });
		const factory: ChildSessionFactory = {
			async create() {
				const listeners = new Set<(event: ChildSessionEvent) => void>();
				const emit = (event: unknown) => { for (const listener of listeners) listener(event as ChildSessionEvent); };
				let messages: AgentMessage[] = [];
				let release: (() => void) | undefined;
				let prompts = 0;
				const child: ChildSession = {
					subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
					async prompt(text) {
						prompts++;
						calls.push(prompts === 1 ? "prompt task" : text === PARENT_COMPACTION_CONTINUE ? "prompt continue" : `prompt ${text}`);
						if (prompts === 1) {
							const handler = await registered;
							calls.push((await handler({ name: "compact", args: "keep notes" })).text.startsWith("Compaction scheduled") ? "scheduled" : "not scheduled");
							const first = assistant("", options.endTurnWithTools);
							messages = [first];
							// The runner aborts while turn_end is being delivered, as with a real session.
							const aborted = new Promise<void>((resolve) => { release = resolve; });
							emit({ type: "message_end", message: first });
							emit({ type: "turn_end", message: first, toolResults: options.endTurnWithTools ? [{ role: "toolResult", toolCallId: "t1" }] : [] });
							if (options.endTurnWithTools) await aborted;
							return;
						}
						const done = assistant("done");
						messages = [...messages, done];
						emit({ type: "message_end", message: done });
					},
					async steer() {}, async followUp() {},
					async abort() { calls.push("abort"); release?.(); },
					async dispose() {},
					async slash(command) { calls.push(`slash ${command.name} ${command.args}`); return { text: "Compacted the child's context." }; },
					get messages() { return messages; },
					get sessionFile() { return undefined; },
					get sessionId() { return "slash-test"; },
					get modelId() { return "mock/test"; },
				};
				return child;
			},
			async dispose() {},
			async disposeForParent() {},
		};
		return { factory, registered, setHandler };
	}

	const launch = (id: string) => buildRunnerChildLaunch({ agent: "worker", task: "work", cwd: process.cwd(), inheritProjectContext: false, inheritGlobalContext: false, inheritSkills: false }, { cwd: process.cwd(), id, flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} });

	it("waits for the turn to end, compacts, then tells the child to continue, in the same run", async () => {
		const calls: string[] = []; const events: Record<string, unknown>[] = [];
		const child = scriptedChild(calls, { endTurnWithTools: true });
		const result = await runChildSession({ factory: child.factory, launch: launch("slash-mid"), prompt: "Task: work", childEventContext: { runId: "slash-mid", stepIndex: 0, agent: "worker" }, appendChildEvent: (event) => events.push(event), writeOutputLine() {}, registerSlash: (handler) => { if (handler) child.setHandler(handler); } });
		assert.deepEqual(calls, ["prompt task", "scheduled", "abort", "slash compact keep notes", "prompt continue"]);
		assert.equal(result.exitCode, 0, result.error);
		assert.ok(events.some((event) => event.type === "subagent.parent_compaction" && event.state === "completed"));
	});

	it("compacts after a final turn without telling a finished child to continue", async () => {
		const calls: string[] = [];
		const child = scriptedChild(calls, { endTurnWithTools: false });
		const result = await runChildSession({ factory: child.factory, launch: launch("slash-final"), prompt: "Task: work", appendChildEvent() {}, writeOutputLine() {}, registerSlash: (handler) => { if (handler) child.setHandler(handler); } });
		assert.deepEqual(calls, ["prompt task", "scheduled", "slash compact keep notes"]);
		assert.equal(result.exitCode, 0, result.error);
	});
});
