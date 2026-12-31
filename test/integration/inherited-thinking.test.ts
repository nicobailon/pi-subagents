/** `thinking: "inherit"` launches a child at the level its parent session has at that moment. */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import registerFanoutChildSubagentExtension, { createChildSafeState } from "../../src/extension/fanout-child.ts";
import registerSubagentExtension from "../../src/extension/index.ts";
import { SUBAGENT_CHILD_ENV } from "../../src/runs/shared/child-runtime-config.ts";
import { DIRS, type AsyncStatus } from "../../src/shared/types.ts";
import { createEventBus, makeMinimalCtx } from "../support/helpers.ts";
import { agentDir, available, installSingleExecutionHooks, mockPi, readCall, tempDir } from "../support/single-execution-fixture.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
type ToolResult = { content: Array<{ type: string; text?: string }>; details: { asyncId?: string; runId?: string } };
type Tool = { name: string; execute(id: string, params: unknown, signal: AbortSignal, onUpdate: undefined, ctx: unknown): Promise<ToolResult> };

function writeSubagentSettings(subagents: Record<string, unknown>): void {
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ subagents }));
}

function registerParent(pi: never): void {
	const previousChildEnv = process.env[SUBAGENT_CHILD_ENV];
	delete process.env[SUBAGENT_CHILD_ENV];
	try {
		registerSubagentExtension(pi);
	} finally {
		if (previousChildEnv !== undefined) process.env[SUBAGENT_CHILD_ENV] = previousChildEnv;
	}
}

/** A session on `mock/test-model` whose thinking level the test switches, with the registered tools to call in it. */
async function openSession(register: (pi: never) => void, level: string) {
	const tools = new Map<string, Tool>();
	const handlers = new Map<string, Handler[]>();
	const pi = new Proxy({
		events: createEventBus(),
		on(event: string, handler: Handler) { handlers.set(event, [...handlers.get(event) ?? [], handler]); },
		registerTool(tool: Tool) { tools.set(tool.name, tool); },
		getAllTools: () => [...tools.values()],
		getThinkingLevel: () => level,
	}, { get: (target, prop) => prop in target ? target[prop as keyof typeof target] : () => undefined });
	const ctx = {
		...makeMinimalCtx(tempDir),
		model: { provider: "mock", id: "test-model" },
		sessionManager: {
			getSessionId: () => "inheriting-parent",
			getSessionFile: () => path.join(tempDir, "inheriting-parent.jsonl"),
			getEntries: () => [],
			getBranch: () => [],
			buildContextEntries: () => [],
		},
	};
	register(pi as never);
	for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
	return {
		switchLevel(next: string) { level = next; },
		async call(tool: string, params: Record<string, unknown>): Promise<ToolResult> {
			mockPi.onCall({ output: "done" });
			return tools.get(tool)!.execute("call", { ...params, options: { acceptance: false } }, new AbortController().signal, undefined, ctx);
		},
		/** Runs `agent` in the foreground and returns the model its child session was opened with. */
		async childModel(agent: string): Promise<string | undefined> {
			await this.call("subagent", { agent, task: "Say done", async: false });
			return readCall().launch?.model;
		},
		async close() { for (const handler of handlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx); },
	};
}

async function finishedStep(launch: ToolResult) {
	assert.ok(launch.details.asyncId, launch.content.map((item) => item.text ?? "").join("\n"));
	const statusPath = path.join(DIRS.async, launch.details.asyncId, "status.json");
	const deadline = Date.now() + 20_000;
	for (;;) {
		let status: AsyncStatus | undefined;
		try {
			// SAFETY: the background runner writes status.json from an AsyncStatus value.
			status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
		} catch {}
		if (status?.state === "complete") return status.steps![0]!;
		if (Date.now() > deadline || status?.state === "failed") throw new Error(`Run did not complete: ${JSON.stringify(status)}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

describe("thinking: inherit", { skip: !available ? "pi packages not available" : undefined }, () => {
	installSingleExecutionHooks();

	it("follows the parent's level from launch to launch and leaves an agent's own level alone", async () => {
		writeSubagentSettings({ defaultThinking: "inherit", agentOverrides: { worker: { thinking: "inherit" } } });
		const parent = await openSession(registerParent, "xhigh");
		try {
			assert.equal(await parent.childModel("delegate"), "mock/test-model:xhigh");
			assert.equal(await parent.childModel("worker"), "mock/test-model:xhigh");
			assert.equal(await parent.childModel("scout"), "mock/test-model:low");
			parent.switchLevel("medium");
			assert.equal(await parent.childModel("delegate"), "mock/test-model:medium");
			assert.equal(await parent.childModel("worker"), "mock/test-model:medium");
		} finally {
			await parent.close();
		}
	});

	for (const [mode, level] of [["background", "high"], ["foreground", "off"]] as const) {
		it(`keeps a ${mode} child's launch level when it is resumed after the parent switched`, { timeout: 60_000 }, async () => {
			writeSubagentSettings({ defaultThinking: "inherit" });
			const parent = await openSession(registerParent, level);
			try {
				const launched = await parent.call("subagent", { agent: "delegate", task: "Say done", async: mode === "background" });
				if (mode === "background") await finishedStep(launched);
				parent.switchLevel("low");
				const resumed = await parent.call("subagent_resume", { id: launched.details.asyncId ?? launched.details.runId, message: "Continue" });
				assert.equal((await finishedStep(resumed)).thinking, level);
			} finally {
				await parent.close();
			}
		});
	}

	it("gives a nested child the level of the child that launched it", async () => {
		writeSubagentSettings({ defaultThinking: "inherit" });
		const coordinator = await openSession((pi) => registerFanoutChildSubagentExtension(pi, { fanoutChild: true, depth: 1, maxDepth: 3, fast: false, runtimeState: createChildSafeState() }), "high");
		try {
			assert.equal(await coordinator.childModel("delegate"), "mock/test-model:high");
		} finally {
			await coordinator.close();
		}
	});

	it("refuses a launch while the parent's level is above maxThinking", async () => {
		writeSubagentSettings({ defaultThinking: "inherit", maxThinking: "medium" });
		const parent = await openSession(registerParent, "high");
		try {
			await assert.rejects(parent.childModel("delegate"), /Thinking level 'high' exceeds configured maximum 'medium'/);
			assert.equal(mockPi.callCount(), 0);
		} finally {
			await parent.close();
		}
	});
});
