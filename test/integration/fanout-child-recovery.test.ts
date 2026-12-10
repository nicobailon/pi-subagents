import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import registerFanoutChildSubagentExtension, { createChildSafeState } from "../../src/extension/fanout-child.ts";
import { createEventBus, makeMinimalCtx } from "../support/helpers.ts";
import { available, installSingleExecutionHooks, mockPi, readCall, tempDir } from "../support/single-execution-fixture.ts";

const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content.flatMap((item) => item.type === "text" ? [item.text ?? ""] : []).join("\n");

// Each open is a new host and state; only the coordinator's session file and run records survive.
function openCoordinator(sessionFile: string) {
	// Tool schemas and event handler signatures differ; the calls below supply each one's concrete input.
	const tools = new Map<string, any>();
	const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
	const pi = {
		events: createEventBus(),
		on(event: string, handler: (...args: any[]) => unknown) { handlers.set(event, [...handlers.get(event) ?? [], handler]); },
		registerTool(tool: { name: string }) { tools.set(tool.name, tool); },
		getAllTools() { return [...tools.values()]; },
		getSessionName() { return "coordinator"; },
	} as any;
	const ctx = makeMinimalCtx(tempDir);
	ctx.sessionManager.getSessionFile = () => sessionFile;
	ctx.sessionManager.getSessionId = () => "coordinator";
	registerFanoutChildSubagentExtension(pi, { fanoutChild: true, depth: 1, maxDepth: 3, fast: false, runtimeState: createChildSafeState() });
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	return {
		call: (tool: string, params: Record<string, unknown>) => tools.get(tool).execute("recovery-test", params, new AbortController().signal, undefined, ctx),
		close: () => { for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx); },
	};
}

describe("fanout coordinator reopen", { skip: !available ? "pi packages not available" : undefined }, () => {
	installSingleExecutionHooks();

	it("inspects and resumes the foreground workflow child it launched before reopening", async () => {
		const agentFile = path.join(tempDir, ".pi", "agents", "echo.md");
		fs.mkdirSync(path.dirname(agentFile), { recursive: true });
		fs.writeFileSync(agentFile, "---\nname: echo\ndescription: Echo\ncontext: fresh\n---\nEcho the task.\n");
		const sessionFile = path.join(tempDir, "coordinator.jsonl");
		fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: "coordinator", cwd: tempDir }) + "\n");

		const first = openCoordinator(sessionFile);
		mockPi.onCall({ output: "first reply" });
		const launched = await first.call("subagent_workflow", {
			async: false,
			script: 'return await runs.run("leaf", { agent: "echo", task: "First request", async: false, acceptance: false, output: false });',
		});
		first.close();
		const runId: string = launched.details.workflow.value.runId;
		const childSessionFile = readCall().launch!.storage.sessionFile!;

		const reopened = openCoordinator(sessionFile);
		try {
			const status = await reopened.call("subagent_status", { id: runId });
			assert.match(text(status), /State: remembered foreground/);
			assert.match(text(status), /first reply/);

			mockPi.onCall({ output: "continued reply" });
			const resumed = await reopened.call("subagent_workflow", {
				async: false,
				script: `return await runs.run("continued", { resume: ${JSON.stringify(runId)}, task: "Continue", async: false });`,
			});
			assert.equal(resumed.details.workflow.value.output, "continued reply", text(resumed));
			assert.equal(readCall().launch!.storage.sessionFile, childSessionFile, "resume reopens the original child session");
		} finally {
			reopened.close();
		}
	});
});
