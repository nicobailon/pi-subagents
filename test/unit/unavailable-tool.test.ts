import assert from "node:assert/strict";
import { it } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { makeAgentConfigs } from "../support/helpers.ts";
import { runChildSession } from "../../src/runs/background/run-child-session.ts";
import { unavailableToolName } from "../../src/runs/shared/unavailable-tool.ts";
import type { ChildSession, ChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import type { InProcessChildLaunch } from "../../src/runs/shared/child-launch.ts";

const launch = { capture: { finalDrainHeld: () => false }, session: {
	cwd: process.cwd(), storage: { kind: "memory" }, extensionPaths: [], ambientExtensions: false,
	hooks: [], noSkills: true, noContextFiles: true,
	runtime: { fanoutChild: false, fast: false, depth: 1 },
} } as InProcessChildLaunch;

for (const mode of ["foreground", "background"] as const) {
	it(`${mode}: stops on the first unavailable tool result instead of retrying`, { timeout: 5_000 }, async () => {
		let listener: Parameters<ChildSession["subscribe"]>[0] = () => {};
		const messages: ChildSession["messages"] = [];
		let iterations = 0;
		let aborts = 0;
		const session: ChildSession = {
			subscribe(handler) { listener = handler; return () => {}; },
			async prompt() {
				for (let index = 0; index < 5; index++) {
					if (aborts > 0) throw new Error("aborted by the mock session");
					iterations++;
					const call = { role: "assistant", content: [{ type: "toolCall", id: `call-${index}`, name: "subagent", arguments: {} }], stopReason: "toolUse" };
					const result = { role: "toolResult", toolCallId: `call-${index}`, toolName: "subagent", content: [{ type: "text", text: "Tool subagent not found" }], isError: true };
					messages.push(call, result);
					listener({ type: "message_end", message: call });
					listener({ type: "message_end", message: result });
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
		const factory: ChildSessionFactory = { create: async () => session, async dispose() {} };
		const result = mode === "foreground"
			? await runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", "Stop the unavailable call", { childSessionFactory: factory })
			: await runChildSession({ factory, launch, prompt: "Stop the unavailable call", appendChildEvent() {}, writeOutputLine() {} });

		assert.equal(result.exitCode, 1);
		assert.equal(iterations, 1, "the unavailable call must not become a retry loop");
		assert.equal(aborts, 1, "the runner must abort the child session");
		assert.match(result.error ?? result.finalOutput ?? "", /unavailable tool.*subagent/i);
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
		const factory: ChildSessionFactory = { create: async () => session, async dispose() {} };
		const result = mode === "foreground"
			? await runSync(process.cwd(), makeAgentConfigs(["worker"]), "worker", "Continue after an ordinary failure", { childSessionFactory: factory })
			: await runChildSession({ factory, launch, prompt: "Continue after an ordinary failure", appendChildEvent() {}, writeOutputLine() {} });

		assert.equal(result.exitCode, 0);
		assert.equal(aborts, 0);
		assert.match(result.finalOutput ?? "", /Completed after an ordinary tool failure/);
	});
}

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
