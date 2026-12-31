import { describe, it } from "node:test";
import {
	tempDir, agentDir, mockPi, available, runSync, getFinalOutput, utils,
	createSubagentExecutor, escapeRegExp, pathContainsSegments, waitForFileContent,
	mockAssistantMessage, readCall, readCallArgs, readAllCallArgs, makeExecutor,
	installSingleExecutionHooks,
} from "../support/single-execution-fixture.ts";
import { waitForAsyncEvent, waitForAsyncResultFile, waitForAsyncState } from "../support/async-execution-fixture.ts";
import assert from "node:assert/strict";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	createEventBus,
	makeAgentConfigs,
	makeAgent,
	makeMinimalCtx,
	events,
} from "../support/helpers.ts";
import registerSubagentExtension from "../../src/extension/index.ts";
import { handleSubagentControlNotice } from "../../src/extension/control-notices.ts";
import { discoverAgents } from "../../src/agents/agents.ts";
import { resolveSubagentLaunchContract } from "../../src/api/preflight.ts";
import { INTERCOM_BRIDGE_MARKER, resolveIntercomSessionTarget } from "../../src/intercom/intercom-bridge.ts";
import { stableJsonDigest } from "../../src/shared/launch-contract.ts";
import { cleanupOldArtifacts } from "../../src/shared/artifacts.ts";
import { createStructuredOutputRuntime } from "../../src/runs/shared/structured-output.ts";
import {
	SUBAGENT_DELEGATION_REQUEST_EVENT,
	SUBAGENT_DELEGATION_RESPONSE_EVENT,
	SUBAGENT_DELEGATION_STARTED_EVENT,
	type SubagentDelegationRequest,
	type SubagentDelegationResponse,
	type SubagentDelegationStarted,
} from "../../src/api/delegation.ts";
import { CHAIN_RUNS_DIR, DIRS, INTERCOM_DETACH_REQUEST_EVENT, INTERCOM_DETACH_RESPONSE_EVENT, SUBAGENT_CONTROL_EVENT, SUBAGENT_PROCESS_TERMINAL_EVENT, TEMP_ARTIFACTS_DIR, type AsyncStatus, type ChildWatchdogProgress, type ControlEvent, type SubagentLifecycleEvent, type SubagentState } from "../../src/shared/types.ts";
import { ACTIVE_RUN_INDEX_DIR, updateActiveRunIndex } from "../../src/runs/background/active-run-index.ts";
import { encodeIndexSegment } from "../../src/runs/background/index-segment.ts";
import { removeResultIndex, writeAsyncResultFile, writePendingAsyncResultFile } from "../../src/runs/background/result-files.ts";
import { listAsyncRuns } from "../../src/runs/background/async-status.ts";
import { CHILD_WATCHDOG_STATUS_EVENT } from "../../src/watchdog/child-status.ts";
import { createRunFanoutBudget } from "../../src/runs/shared/run-fanout-budget.ts";
import { MainWatchdogRuntime } from "../../src/watchdog/runtime.ts";
import { SUBAGENT_CHILD_ENV, type ChildRuntimeConfig } from "../../src/runs/shared/child-runtime-config.ts";
import { createNestedRoute, NESTED_EVENTS_DIR, parseNestedEventRecords } from "../../src/runs/shared/nested-events.ts";
import { resolveMissionStoreLocation } from "../../src/missions/store.ts";
import { missionStatePath } from "../../src/missions/workflow-state.ts";
import { discardPreservedWorktrees } from "../../src/runs/shared/parallel-handoff.ts";
import { createWorktrees } from "../../src/runs/shared/worktree.ts";
import { resolveAsyncResumeTarget } from "../../src/runs/background/async-resume.ts";
import { createResultWatcher } from "../../src/runs/background/result-watcher.ts";
import { createWorkflowChildPermit, workflowChildPermitConsumed } from "../../src/shared/workflow-child-permit.ts";
import { toSubagentDelegationExecutionParams } from "../../src/slash/delegation-adapters.ts";
import { registerWorkflowResource } from "../../src/api/workflow-resources.ts";
import { registerSubagentCapabilityCeiling } from "../../src/api/capability-ceiling.ts";
import { appendWorkflowChildJournal, runtimeReplacedAbortReason, workflowChildFingerprint } from "../../src/workflows/workflow-reuse.ts";
import { updateTerminalRunIndex } from "../../src/runs/background/terminal-run-index.ts";
import { ACTIVE_ASYNC_CAPACITY_DIR, activeAsyncCapacitySessionKey, getActiveAsyncCapacitySnapshot } from "../../src/runs/background/active-async-capacity.ts";
import { recoveryDescriptorPath, runLaunchDir } from "../../src/runs/shared/run-launch-folder.ts";
import { writeFileCreatingDir } from "../support/helpers.ts";

function writeRetainedEchoRun(runId: string, options: { outputPath: string; state: "complete" | "failed"; steps: number }) {
	const asyncDir = path.join(DIRS.async, runId);
	const sessionFile = path.join(tempDir, "retained-session.jsonl");
	const runFanoutBudget = createRunFanoutBudget(runId, 10);
	fs.mkdirSync(asyncDir, { recursive: true });
	fs.writeFileSync(sessionFile, "{}\n", "utf-8");
	fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
		runId,
		sessionId: "session-123",
		state: options.state,
		cwd: tempDir,
		sessionFile,
		steps: Array.from({ length: options.steps }, () => ({ agent: "echo", status: options.state, sessionFile })),
	}), "utf-8");
	writeFileCreatingDir(recoveryDescriptorPath(path.dirname(asyncDir), path.basename(asyncDir)), JSON.stringify({
		version: 1,
		runFanoutBudget,
		sourceRunId: runId,
		sessionId: "session-123",
		agent: "echo",
		sessionFile,
		cwd: tempDir,
		systemPromptMode: "append",
		inheritProjectContext: true,
		inheritSkills: true,
		outputPath: options.outputPath,
		outputMode: "inline",
		maxSubagentDepth: 1,
		share: false,
	}), "utf-8");
	return () => {
		fs.rmSync(asyncDir, { recursive: true, force: true });
		fs.rmSync(runFanoutBudget.directory, { recursive: true, force: true });
	};
}

describe("single sync execution", { skip: !available ? "pi packages not available" : undefined }, () => {
	installSingleExecutionHooks();

	it("streams bounded concurrent synchronous workflow activity with chatProgress off", async () => {
		for (const [task, tool] of [["Child A", "read"], ["Child B", "bash"]]) {
			mockPi.onCall({ matchArgIncludes: task, steps: [
				{ jsonl: Array.from({ length: 100 }, () => ({ type: "tool_execution_start", toolCallId: tool, toolName: tool, args: { secret: "not-forwarded" } })) },
				{ delay: 450, jsonl: [events.toolEnd(tool)] },
				{ delay: 250, jsonl: [events.assistantMessage("done")] },
			] });
		}
		const updates: any[] = [];
		const result = await makeExecutor([makeAgent("worker")]).execute("wf-activity", {
			workflowScript: `return await runs.all([{ key: "a", agent: "worker", task: "Child A", async: false }, { key: "b", agent: "worker", task: "Child B", async: false }]);`,
			async: false, chatProgress: "off",
		}, undefined, (update) => updates.push(structuredClone(update.details)), makeMinimalCtx(tempDir));
		assert.equal(result.isError, undefined, JSON.stringify(result.content));
		for (const [key, tool] of [["a", "read"], ["b", "bash"]]) {
			const row = updates.flatMap((update) => update.workflowChildren?.children ?? []).find((row) => row.childId === key && row.activity?.currentTool === tool);
			assert.ok(row, `missing mid-run activity for ${key}`);
			assert.equal(row.agent, "worker");
			assert.ok(row.activity.durationMs >= 0);
			assert.ok(row.activity.toolCount >= 1);
			assert.equal(JSON.stringify(row).includes("not-forwarded"), false);
		}
		assert.ok(result.details.workflowChildren.children.every((row) => row.activity === undefined));
		assert.ok(updates.length < 25, `burst was not coalesced: ${updates.length} updates`);
		assert.ok(updates.some((update) => update.workflowChildren?.children.some((row) => row.activity && !row.activity.currentTool && row.activity.toolCount > 0)), "tool completion clears currentTool while running");
		const count = updates.length;
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(updates.length, count, "no trailing timer after settlement");
	});

	it("names a running background workflow child and its run id from launch", async () => {
		mockPi.onCall({ matchArgIncludes: "Child A", delay: 300, output: "A done" });
		const updates: any[] = [];
		const result = await makeExecutor([makeAgent("worker")], {}, true).execute("wf-launch-identity", {
			workflowScript: `return await runs.run("a", { agent: "worker", task: "Child A" });`,
			async: false, chatProgress: "off",
		}, undefined, (update) => updates.push(structuredClone(update.details)), makeMinimalCtx(tempDir));
		assert.equal(result.isError, undefined, JSON.stringify(result.content));
		const settledRunId = result.details.workflowChildren.children.find((row) => row.childId === "a")?.runId;
		assert.ok(settledRunId);
		const running = updates.flatMap((update) => update.workflowChildren?.children ?? []).find((row) => row.childId === "a" && row.state === "running" && row.runId);
		assert.deepEqual({ agent: running?.agent, runId: running?.runId }, { agent: "worker", runId: settledRunId });
	});

	it("names a running foreground workflow child's session file from launch", async () => {
		mockPi.onCall({ matchArgIncludes: "Child A", delay: 300, output: "A done" });
		const updates: any[] = [];
		const result = await makeExecutor([makeAgent("worker")]).execute("wf-launch-session-file", {
			workflowScript: `return await runs.run("a", { agent: "worker", task: "Child A", async: false });`,
			async: false, chatProgress: "off",
		}, undefined, (update) => updates.push(structuredClone(update.details)), makeMinimalCtx(tempDir));
		assert.equal(result.isError, undefined, JSON.stringify(result.content));
		const running = updates.flatMap((update) => update.workflowChildren?.children ?? []).find((row) => row.childId === "a" && row.state === "running" && row.sessionFile);
		assert.ok(running, "no running row named the child's session file");
		assert.match(running.sessionFile, /\.jsonl$/);
		assert.equal(result.details.workflowChildren.children.find((row) => row.childId === "a")?.sessionFile, running.sessionFile);
	});

	it("still runs a background workflow child when the host's progress callback throws at its launch", async () => {
		mockPi.onCall({ matchArgIncludes: "Child A", delay: 100, output: "A done" });
		const result = await makeExecutor([makeAgent("worker")], {}, true).execute("wf-launch-update-throws", {
			workflowScript: `const a = await runs.run("a", { agent: "worker", task: "Child A" }); return a.ok ? "ok" : a.error;`,
			async: false, chatProgress: "off",
		}, undefined, (update) => {
			if (update.details.workflowChildren?.children.some((row: { runId?: string }) => row.runId)) throw new Error("host update failed");
		}, makeMinimalCtx(tempDir));
		assert.equal(result.isError, undefined, JSON.stringify(result.content));
		assert.equal(result.details.workflowChildren.children.find((row) => row.childId === "a")?.state, "completed");
	});

	it("names the workflow child that has no agent", async () => {
		const result = await makeExecutor([makeAgent("worker")]).execute("wf-missing-agent", {
			workflowScript: `const [child] = await runs.all([{ key: "r1", task: "Review", async: false }]); return child.ok ? "ok" : child.error;`,
			async: false,
		}, undefined, undefined, makeMinimalCtx(tempDir));
		const text = JSON.stringify(result.content);
		assert.match(text, /Workflow child 'r1' has no agent\. Pass \{ key, agent, task \}\. Agents: worker/);
		assert.doesNotMatch(text, /Provide exactly one mode/);
	});

	for (const { name, asyncByDefault, id } of [
		{ name: "foreground", asyncByDefault: false, id: "workflow-foreground-sibling-stop" },
		{ name: "async", asyncByDefault: true, id: "workflow-sibling-stop" },
	]) {
		it(`lists ${name} workflow siblings stopped by a failed script in the workflow result, without a separate notice`, { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			// hangUntilAbort still emits agent_settled first, which lets the 1s final-drain grace finish the sibling as failed before the stop lands.
			// A release path that never appears keeps it mid-run, and its polling keeps a detached runner process alive, until the stop aborts it.
			mockPi.onCall({ matchArgIncludes: "Slow sibling", waitForPath: path.join(tempDir, "never-released") });
			mockPi.onCall({ matchArgIncludes: "Fails at launch", createError: "launch failed" });
			const sent: Array<{ customType?: string; content?: string }> = [];
			const executor = makeExecutor([makeAgent("echo")], {}, asyncByDefault, undefined, true, new Map(), undefined, undefined, createEventBus(), undefined, undefined, (message: unknown) => sent.push(message as { customType?: string; content?: string }));
			const launch = await executor.execute(id, {
				async: true,
				workflowScript: `await Promise.all([runs.run("a", { agent: "echo", task: "Slow sibling" }), runs.run("b", { agent: "echo", task: "Fails at launch" })]);`,
			}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.equal(launch.isError, undefined, launch.content[0]?.text ?? "workflow launch failed");
			const resultPath = path.join(DIRS.results, `${launch.details.asyncId}.json`);
			const eventsPath = path.join(launch.details.asyncDir!, "events.jsonl");
			const aSettled = () => fs.existsSync(eventsPath) && fs.readFileSync(eventsPath, "utf-8").includes(`"type":"subagent.workflow.child_settled","childKey":"a"`);
			for (let attempt = 0; attempt < 250 && !(fs.existsSync(resultPath) && aSettled()); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
			assert.ok(aSettled(), "the stopped sibling should settle");
			const persisted = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { results?: Array<{ workflowKey?: string; runId?: string; stopped?: boolean; success?: boolean }>; workflowChildren?: { children?: Array<{ childId?: string; state?: string; runId?: string }> } };
			const sibling = persisted.results?.find((child) => child.workflowKey === "a");
			assert.equal(sibling?.stopped, true, "the workflow result should list the stopped sibling");
			assert.equal(sibling?.success, false);
			assert.ok(sibling?.runId, "the stopped sibling should keep its run id");
			const row = persisted.workflowChildren?.children?.find((child) => child.childId === "a");
			assert.deepEqual({ state: row?.state, runId: row?.runId }, { state: "stopped", runId: sibling.runId });
			assert.equal(sent.some((message) => message.customType === "subagent-incremental-child-notify" && message.content?.includes("**a**")), false);
		});
	}

	it("keeps successful children of a running async workflow out of the parent's context and wakes it for a failed one", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ matchArgIncludes: "Child A", output: "A done" });
		mockPi.onCall({ matchArgIncludes: "Child B", output: "B done" });
		mockPi.onCall({ matchArgIncludes: "Child C", createError: "launch failed" });
		const sent: Array<{ message: { customType?: string; content?: string; details?: unknown }; options?: { triggerTurn?: boolean } }> = [];
		const sendMessage = (message: unknown, options?: unknown) => {
			sent.push({
				message: message as { customType?: string; content?: string; details?: unknown },
				options: options as { triggerTurn?: boolean } | undefined,
			});
		};
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, new Map(), undefined, undefined, createEventBus(), undefined, undefined, sendMessage);
		const launch = await executor.execute("workflow-child-wakes", {
			async: true,
			workflowScript: `await runs.all([{ key: "a", agent: "echo", task: "Child A" }, { key: "b", agent: "echo", task: "Child B" }]); return await runs.run("c", { agent: "echo", task: "Child C" });`,
		}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(launch.isError, undefined, launch.content[0]?.text ?? "workflow launch failed");

		const childMessages = () => sent.filter(({ message }) => message.customType === "subagent-incremental-child-notify");
		for (let attempt = 0; attempt < 250 && !childMessages().some(({ message }) => message.content?.includes("**c**")); attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		// a and b settled before c launched, so any notice of theirs would already be here.
		assert.deepEqual(childMessages().map(({ message }) => message.content?.split("\n", 1)[0]), ["Workflow child failed: **c**"]);
		assert.equal(childMessages()[0]!.options?.triggerTurn, true);
		assert.match(childMessages()[0]!.message.content ?? "", /Status: workflow still running/);
	});

	it("spawns agent and captures output", async () => {
		mockPi.onCall({ output: "Hello from mock agent" });
		const agents = makeAgentConfigs(["echo"]);

		const sessionFile = path.join(tempDir, "child-session.jsonl");
		const result = await runSync(tempDir, agents, "echo", "Say hello", { sessionFile });

		assert.equal(result.exitCode, 0);
		assert.equal(result.agent, "echo");
		assert.equal(result.sessionFile, sessionFile);
		assert.ok(result.messages.length > 0, "should have messages");

		const output = getFinalOutput(result.messages);
		assert.equal(output, "Hello from mock agent");
	});

	it("derives a child session name and passes it to the child runtime config", async () => {
		mockPi.onCall({ output: "hello" });
		const agents = makeAgentConfigs(["echo"]);

		const result = await runSync(tempDir, agents, "echo", "Say hello to the world", {});

		assert.equal(result.exitCode, 0);
		assert.equal(result.sessionName, "echo: Say hello to the world");
		assert.equal(result.progressSummary?.sessionName, "echo: Say hello to the world");
		assert.equal(readCall().runtime?.sessionName, "echo: Say hello to the world");
	});

	it("addresses a nested child's supervisor by the parent child's intercom route, not its session name", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "ok" });
		const parentChild = { intercomSessionName: "subagent-planner-run1-1" } as ChildRuntimeConfig;
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, new Map(), undefined, undefined, createEventBus(), undefined, parentChild);

		const result = await executor.execute("nested-route", { agent: "echo", task: "Hi", intercomBridge: { mode: "always" } }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));

		assert.equal(result.isError, undefined, result.content[0]?.text);
		assert.equal(readCall().runtime?.orchestratorTarget, "subagent-planner-run1-1");
	});

	it("rejects invalid foreground cwd before spawning Pi", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const requestedCwd = "missing-local-cwd";
		const effectiveCwd = path.resolve(tempDir, requestedCwd);

		const missing = await executor.executePublic(
			"invalid-foreground-cwd",
			{ agent: "echo", task: "Do not spawn", async: false, cwd: requestedCwd },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(missing.isError, true);
		assert.match(missing.content[0]?.text ?? "", new RegExp(`cwd does not exist: ${effectiveCwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
		assert.match(missing.content[0]?.text ?? "", /resolved from "missing-local-cwd"/);

		const fileCwd = path.join(tempDir, "not-a-directory");
		fs.writeFileSync(fileCwd, "file");
		const notDirectory = await executor.executePublic(
			"invalid-foreground-file-cwd",
			{ agent: "echo", task: "Do not spawn", async: false, cwd: fileCwd },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(notDirectory.isError, true);
		assert.match(notDirectory.content[0]?.text ?? "", /cwd is not a directory/);
		assert.match(notDirectory.content[0]?.text ?? "", new RegExp(fileCwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
		assert.equal(mockPi.callCount(), 0);
	});

	it("rejects invalid async cwd before spawning the native runner", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const requestedCwd = "missing-async-cwd";
		const effectiveCwd = path.resolve(tempDir, requestedCwd);

		const result = await executor.executePublic(
			"invalid-async-cwd",
			{ agent: "echo", task: "Do not spawn", async: true, cwd: requestedCwd },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", new RegExp(`cwd does not exist: ${effectiveCwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
		assert.match(result.content[0]?.text ?? "", /resolved from "missing-async-cwd"/);
		assert.equal(mockPi.callCount(), 0);
	});

	it("runs public structured single-child requests directly", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "Structured child completed" });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.executePublic(
			"structured-single",
			{ agent: "echo", task: "Run through workflow", async: false, context: "fresh" },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "");
		assert.equal(result.details.mode, "single");
		assert.equal(mockPi.callCount(), 1);
		assert.doesNotMatch(result.content[0]?.text ?? "", /Console:/);
	});

	it("binds each public foreground launch to its invoking model registry", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "A completed" });
		mockPi.onCall({ output: "B completed" });
		const executor = makeExecutor([makeAgent("echo")]);
		const ctxA = makeMinimalCtx(tempDir);
		const ctxB = makeMinimalCtx(tempDir);

		const resultA = await executor.executePublic("provider-owner-a", { agent: "echo", task: "Run A", async: false }, new AbortController().signal, undefined, ctxA);
		const resultB = await executor.executePublic("provider-owner-b", { agent: "echo", task: "Run B", async: false }, new AbortController().signal, undefined, ctxB);

		assert.equal(resultA.isError, undefined, resultA.content[0]?.text ?? "");
		assert.equal(resultB.isError, undefined, resultB.content[0]?.text ?? "");
		assert.equal(mockPi.sessions.length, 2);
		assert.equal(mockPi.sessions[0]!.launch.parentProviderRegistry, ctxA.modelRegistry);
		assert.equal(mockPi.sessions[1]!.launch.parentProviderRegistry, ctxB.modelRegistry);
		assert.notEqual(mockPi.sessions[0]!.launch.parentProviderRegistry, mockPi.sessions[1]!.launch.parentProviderRegistry);
	});

	it("keeps public structured children alive after a tool call completes", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({
			steps: [
				{ jsonl: [{ type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash", args: { command: "echo PROBE_OK" } }] },
				{ delay: 25, jsonl: [
					{ type: "tool_execution_end", toolCallId: "bash-1", toolName: "bash", isError: false },
					{ type: "message_end", message: { role: "toolResult", toolCallId: "bash-1", toolName: "bash", isError: false, content: [{ type: "text", text: "PROBE_OK" }] } },
					events.assistantMessage("PROBE_OK"),
				] },
			],
			keepAliveAfterFinalMessageMs: 400,
		});
		const executor = makeExecutor([makeAgent("bash-worker")]);

		const result = await executor.executePublic(
			"structured-single-tool-backfill",
			{ agent: "bash-worker", task: "Run exactly one tool: bash with command echo PROBE_OK.", async: false, toolTimeoutMs: 100, timeoutMs: 5_000 },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.match(result.content[0]?.text ?? "", /PROBE_OK/);
		assert.equal(result.details.results[0]?.timedOut, undefined);
	});

	it("reports a blocked foreground delegated tool call from Pi's tool result message", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const blockedMessage = "Tool budget hard limit reached after 1 tool call (hard 0). The 'bash' tool is blocked so you can finalize from the context you already have.";
		mockPi.onCall({
			steps: [
				{ jsonl: [
					// Pi's sequence for a call blocked by a tool_call handler: start, end with isError, then the toolResult message.
					{ type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash", args: { command: "cat canary" } },
					// A later overlapping call must not be attributed as the blocked tool.
					{ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "notes.md" } },
					{ type: "tool_execution_end", toolCallId: "bash-1", toolName: "bash", isError: true },
					{ type: "message_start", message: { role: "toolResult", toolCallId: "bash-1", toolName: "bash", isError: true, content: [{ type: "text", text: blockedMessage }] } },
					{ type: "message_end", message: { role: "toolResult", toolCallId: "bash-1", toolName: "bash", isError: true, content: [{ type: "text", text: blockedMessage }] } },
					{ type: "tool_execution_end", toolCallId: "read-1", toolName: "read", isError: false },
					{ type: "message_end", message: { role: "toolResult", toolCallId: "read-1", toolName: "read", isError: false, content: [{ type: "text", text: "ordinary notes" }] } },
					// A call that starts after the block keeps the recorded block in the budget state.
					{ type: "tool_execution_start", toolCallId: "ls-1", toolName: "ls", args: {} },
					{ type: "tool_execution_end", toolCallId: "ls-1", toolName: "ls", isError: false },
					{ type: "message_end", message: { role: "toolResult", toolCallId: "ls-1", toolName: "ls", isError: false, content: [{ type: "text", text: "notes.md" }] } },
				] },
				{ jsonl: [events.assistantMessage("I could not read the required canary because bash was blocked.")] },
			],
		});
		const request: SubagentDelegationRequest = {
			requestId: "delegated-tool-budget-blocked",
			ownerRunId: "owner-1",
			nodeId: "node-1",
			agent: "bash-worker",
			task: "Use bash to read the required canary.",
			context: "fresh",
			cwd: tempDir,
			model: "mock/model",
			toolBudget: { hard: 0, block: "*" },
			result: { kind: "text" },
		};
		const result = await makeExecutor([makeAgent("bash-worker")]).executeDelegated(
			request.requestId,
			toSubagentDelegationExecutionParams(request),
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		const child = result.details?.results?.[0];
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "delegated execution failed");
		assert.equal(child?.toolBudgetBlocked, true);
		assert.equal(child?.toolBudget?.blockedTool, "bash");
		assert.equal(child?.toolBudget?.outcome, "hard-blocked");
		assert.equal(child?.finalOutput, "I could not read the required canary because bash was blocked.");

		mockPi.onCall({ output: "No tool needed." });
		const normal = await makeExecutor([makeAgent("bash-worker")]).executeDelegated(
			"delegated-no-tool",
			toSubagentDelegationExecutionParams({ ...request, requestId: "delegated-no-tool", task: "Answer without tools." }),
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(normal.details?.results?.[0]?.toolBudgetBlocked, undefined);
		assert.equal(normal.details?.results?.[0]?.finalOutput, "No tool needed.");
	});

	it("does not classify ordinary tool output that merely quotes the block message", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const quoted = `src/log.md:12:Tool budget hard limit reached after 1 tool call (hard 0). The 'bash' tool is blocked so you can finalize from the context you already have.`;
		mockPi.onCall({
			steps: [
				{ jsonl: [
					{ type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash", args: { command: "grep -rn 'Tool budget hard limit reached' src/" } },
					{ type: "tool_execution_end", toolName: "bash" },
					{ type: "message_end", message: { role: "toolResult", toolCallId: "bash-1", toolName: "bash", isError: false, content: [{ type: "text", text: quoted }] } },
				] },
				{ jsonl: [events.assistantMessage("The phrase appears in a log; nothing was blocked.")] },
			],
		});
		const request: SubagentDelegationRequest = {
			requestId: "delegated-tool-budget-quoted",
			ownerRunId: "owner-1",
			nodeId: "node-1",
			agent: "bash-worker",
			task: "Search the repository for budget log lines.",
			context: "fresh",
			cwd: tempDir,
			model: "mock/model",
			toolBudget: { hard: 5, block: "*" },
			result: { kind: "text" },
		};
		const result = await makeExecutor([makeAgent("bash-worker")]).executeDelegated(
			request.requestId,
			toSubagentDelegationExecutionParams(request),
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		const child = result.details?.results?.[0];
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "delegated execution failed");
		assert.equal(child?.toolBudgetBlocked, undefined);
		assert.equal(child?.toolBudget?.outcome, "within-budget");
		assert.equal(child?.finalOutput, "The phrase appears in a log; nothing was blocked.");
	});

	it("keeps public structured single-child calls foreground when async is disabled by default", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "Structured child used the foreground default" });
		const executor = makeExecutor([makeAgent("echo")], {}, false);

		const result = await executor.executePublic(
			"structured-single-foreground-default",
			{ agent: "echo", task: "Run through workflow" },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "");
		assert.match(result.content[0]?.text ?? "", /Structured child used the foreground default/);
		assert.equal(result.details.asyncId, undefined);
	});

	it("does not override structured single output unless configured by the agent", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		for (const params of [
			{ agent: "echo", task: "Use the task output path", async: false },
			{ agent: "echo", task: "Disable file output", output: false, async: false },
		] as const) {
			mockPi.onCall({ output: "Structured child completed" });
			const result = await makeExecutor([makeAgent("echo")]).executePublic(
				"structured-single-output",
				params,
				new AbortController().signal,
				undefined,
				makeMinimalCtx(tempDir),
			);

			assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
			assert.doesNotMatch(readCallArgs().join("\n"), /This path is authoritative for this run/);
		}

		mockPi.onCall({ output: "Agent report" });
		const configuredPath = path.join(tempDir, "agent-report.md");
		const configured = await makeExecutor([makeAgent("echo", { output: configuredPath })]).executePublic(
			"structured-single-agent-output",
			{ agent: "echo", task: "Use agent output", async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(configured.isError, undefined, configured.content[0]?.text ?? "workflow failed");
		const configuredTask = readCallArgs().join("\n");
		assert.match(configuredTask, new RegExp(escapeRegExp(configuredPath)));
		assert.match(configuredTask, /This path is authoritative for this run/);
		assert.equal(fs.readFileSync(configuredPath, "utf-8"), "Agent report");
	});

	it("preserves agent output defaults for structured prompt-template delegation", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const configuredPath = path.join(tempDir, "delegated-agent-report.md");
		mockPi.onCall({
			stdoutRaw: [
				{ type: "tool_execution_start", toolName: "structured_output", args: { value: { ok: true } } },
				{ type: "tool_execution_end", toolName: "structured_output" },
				{ type: "message_end", message: { role: "toolResult", toolName: "structured_output", content: [{ type: "text", text: "Structured output captured." }] } },
			].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
			structuredOutputCapture: { ok: true },
		});
		const executor = makeExecutor([makeAgent("echo", { output: configuredPath, outputMode: "file-only" })]);
		const request: SubagentDelegationRequest = {
			requestId: "delegated-output-default",
			ownerRunId: "owner-1",
			nodeId: "node-1",
			agent: "echo",
			task: "Return structured data",
			context: "fresh",
			cwd: tempDir,
			model: "mock/model",
			result: { kind: "structured", schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } },
		};

		const result = await executor.executeDelegated(
			request.requestId,
			toSubagentDelegationExecutionParams(request),
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "delegated execution failed");
		const child = result.details?.results?.[0];
		assert.equal(child?.savedOutputPath, configuredPath);
		assert.equal(child?.outputMode, "file-only");
		assert.deepEqual(child?.structuredOutput, { ok: true });
		assert.deepEqual(JSON.parse(fs.readFileSync(configuredPath, "utf-8")), { ok: true });
	});

	it("fails foreground settlement when required file-only output cannot be written", { skip: !runSync ? "execution not importable" : undefined }, async () => {
		const blockedParent = path.join(tempDir, `blocked-fg-parent-${Date.now().toString(36)}`);
		fs.writeFileSync(blockedParent, "regular file collision", "utf-8");
		const outputPath = path.join(blockedParent, "report.md");
		try {
			mockPi.onCall({ output: "review findings text" });
			const agents = makeAgentConfigs(["echo"]);
			const updates: Array<{ details?: { progress?: Array<{ status?: string; error?: string }> } }> = [];
			const result = await runSync(tempDir, agents, "echo", "Write report", {
				outputPath,
				outputMode: "file-only",
				onUpdate: (update) => {
					updates.push(update as { details?: { progress?: Array<{ status?: string; error?: string }> } });
				},
			});

			assert.equal(result.exitCode, 1);
			assert.equal(result.savedOutputPath, undefined);
			assert.match(result.error ?? "", /EEXIST|EISDIR|ENOTDIR|EPERM|EACCES|file already exists|not a directory|permission denied/i);
			assert.equal(result.progress?.status, "failed");
			assert.match(result.progress?.error ?? "", /EEXIST|EISDIR|ENOTDIR|EPERM|EACCES|file already exists|not a directory|permission denied/i);
			const lastUpdate = updates[updates.length - 1];
			assert.equal(lastUpdate?.details?.progress?.[0]?.status, "failed");
			assert.match(lastUpdate?.details?.progress?.[0]?.error ?? "", /EEXIST|EISDIR|ENOTDIR|EPERM|EACCES|file already exists|not a directory|permission denied/i);
			assert.equal(fs.existsSync(outputPath), false);
		} finally {
			fs.rmSync(blockedParent, { recursive: true, force: true });
		}
	});

	it("matches preflight launch digest for structured foreground execution with a project-local refinement", { skip: !runSync ? "execution not importable" : undefined }, async () => {
		const agentName = `digest-probe-${Date.now().toString(36)}`;
		const task = "Answer only from the supplied synthetic text and return the requested structured result.";
		const outputSchema = { type: "object" as const, required: ["ok"], properties: { ok: { type: "boolean" }, note: { type: "string" } } };
		const permissionExtDir = path.join(agentDir, "extensions", "pi-permission-system");
		fs.mkdirSync(path.join(permissionExtDir, "src"), { recursive: true });
		fs.writeFileSync(path.join(permissionExtDir, "src", "index.ts"), "export default () => {};", "utf-8");
		fs.writeFileSync(path.join(permissionExtDir, "package.json"), JSON.stringify({ name: "test", pi: { extensions: ["./src/index.ts"] } }), "utf-8");
		const agentPath = path.join(tempDir, ".pi", "agents", `${agentName}.md`);
		fs.mkdirSync(path.dirname(agentPath), { recursive: true });
		fs.writeFileSync(agentPath, `---
name: ${agentName}
description: Structured digest probe
tools:
extensions:
systemPromptMode: replace
inheritProjectContext: false
inheritSkills: false
defaultContext: fresh
---

Answer only from the supplied synthetic text and return the requested structured result.
`, "utf-8");
		const refinementPath = path.join(tempDir, ".pi", "subagents", "refinements", `${agentName}.md`);
		fs.mkdirSync(path.dirname(refinementPath), { recursive: true });
		fs.writeFileSync(refinementPath, `<!-- pi-subagents-refinement:v1
{
  "agent": ${JSON.stringify(agentName)},
  "revision": 1,
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "base": {
    "source": "project",
    "filePath": ${JSON.stringify(agentPath)},
    "systemPromptSha256": "0000000000000000000000000000000000000000000000000000000000000000"
  },
  "evidence": {
    "maxItems": 8,
    "maxAgeDays": 14,
    "itemBytes": 2048,
    "totalBytes": 16384
  }
}
-->

# Current refinement for \`${agentName}\`

\`\`\`pi-subagents-refinement-current
When the task asks for a structured result, keep field names exactly as requested.
\`\`\`

# Snapshots

\`\`\`pi-subagents-refinement-snapshots-json
[]
\`\`\`
`, "utf-8");

		const discovered = discoverAgents(tempDir).agents.find((agent) => agent.name === agentName);
		assert.ok(discovered, "expected temporary agent definition to be discovered");
		const launchInput = {
			agent: agentName,
			cwd: tempDir,
			task,
			context: "fresh" as const,
			outputSchema,
			skill: false,
			output: false,
			artifacts: false,
			// runSync sits below the executor step that applies the bridge.
			intercomBridge: { mode: "off" as const },
		};
		const preflight = await resolveSubagentLaunchContract(launchInput);
		assert.equal(preflight.ok, true);
		if (!preflight.ok) return;
		const overlayMarkdown = fs.readFileSync(refinementPath, "utf-8");
		fs.rmSync(refinementPath);
		const withoutOverlay = await resolveSubagentLaunchContract(launchInput);
		assert.equal(withoutOverlay.ok, true);
		if (!withoutOverlay.ok) return;
		assert.notEqual(withoutOverlay.contract.launchContractDigest, preflight.contract.launchContractDigest);
		fs.writeFileSync(refinementPath, overlayMarkdown, "utf-8");

		const structured = createStructuredOutputRuntime(outputSchema, tempDir);
		mockPi.onCall({ structuredOutput: { ok: true, note: "captured" } });
		const foreground = await runSync(tempDir, [discovered], agentName, task, {
			runId: "digest-probe-foreground",
			acceptance: false,
			structuredOutput: structured,
		});
		assert.equal(foreground.exitCode, 0, foreground.error);
		assert.deepEqual(foreground.structuredOutput, { ok: true, note: "captured" });
		assert.equal((foreground as { launchContractDigest?: string }).launchContractDigest, preflight.contract.launchContractDigest);
	});

	it("matches preflight launch digest for structured delegation with the Intercom bridge active", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const outputSchema = { type: "object" as const, required: ["ok"], properties: { ok: { type: "boolean" } } };
		const task = "Return the requested structured result.";
		const structuredCall = {
			stdoutRaw: [
				{ type: "tool_execution_start", toolName: "structured_output", args: { value: { ok: true } } },
				{ type: "tool_execution_end", toolName: "structured_output" },
				{ type: "message_end", message: { role: "toolResult", toolName: "structured_output", content: [{ type: "text", text: "Structured output captured." }] } },
			].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
			structuredOutputCapture: { ok: true },
		};
		// Both shapes matter: the bridge rewrites the prompt for every agent and
		// widens the tool list only when the agent declares one.
		for (const declaredTools of ["", "\n  - read"]) {
			const agentName = `bridge-digest-${declaredTools ? "tools" : "prompt"}-${Date.now().toString(36)}`;
			const agentPath = path.join(tempDir, ".pi", "agents", `${agentName}.md`);
			fs.mkdirSync(path.dirname(agentPath), { recursive: true });
			fs.writeFileSync(agentPath, `---
name: ${agentName}
description: Bridge digest probe
tools:${declaredTools}
extensions:
systemPromptMode: replace
inheritProjectContext: false
inheritSkills: false
defaultContext: fresh
---

Answer only from the supplied synthetic text.
`, "utf-8");
			const discovered = discoverAgents(tempDir).agents.find((agent) => agent.name === agentName);
			assert.ok(discovered, "expected temporary agent definition to be discovered");

			const preflight = await resolveSubagentLaunchContract({
				agent: agentName,
				cwd: tempDir,
				task,
				context: "fresh",
				model: "mock/model",
				outputSchema,
				skill: false,
				output: false,
				artifacts: false,
			});
			assert.equal(preflight.ok, true);
			if (!preflight.ok) return;
			assert.deepEqual(preflight.contract.intercomBridge, { mode: "always", active: true });
			assert.equal(preflight.contract.tools.effectiveAllowlist.includes("contact_supervisor"), Boolean(declaredTools));

			mockPi.onCall(structuredCall);
			const request: SubagentDelegationRequest = {
				requestId: `${agentName}-attempt`,
				ownerRunId: "owner-bridge-digest",
				nodeId: agentName,
				agent: agentName,
				task,
				context: "fresh",
				cwd: tempDir,
				model: "mock/model",
				skill: false,
				artifacts: false,
				result: { kind: "structured", schema: outputSchema },
			};
			const result = await makeExecutor([discovered]).executeDelegated(
				request.requestId,
				toSubagentDelegationExecutionParams(request),
				new AbortController().signal,
				undefined,
				makeMinimalCtx(tempDir),
			);
			assert.equal(result.isError, undefined, result.content[0]?.text ?? "delegated execution failed");
			const child = result.details?.results?.[0];
			assert.deepEqual(child?.structuredOutput, { ok: true });
			assert.equal(child?.launchContractDigest, preflight.contract.launchContractDigest);

			const call = readCall();
			const childPrompt = call.systemPrompts.map((entry) => entry.text ?? (entry.path ? fs.readFileSync(entry.path, "utf-8") : "")).join("\n");
			assert.ok(childPrompt.includes(INTERCOM_BRIDGE_MARKER), "child prompt should carry the bridge instruction");
			assert.equal(call.launch?.tools?.includes("contact_supervisor") ?? false, Boolean(declaredTools));
		}
	});

	it("matches preflight launch digest when a delegation override turns the Intercom bridge off", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const agentName = `bridge-off-${Date.now().toString(36)}`;
		const task = "Return the plain result.";
		const agentPath = path.join(tempDir, ".pi", "agents", `${agentName}.md`);
		fs.mkdirSync(path.dirname(agentPath), { recursive: true });
		fs.writeFileSync(agentPath, `---\nname: ${agentName}\ndescription: Bridge override probe\ntools:\n  - read\n---\nAnswer from the task only.\n`, "utf-8");
		const discovered = discoverAgents(tempDir).agents.find((agent) => agent.name === agentName);
		assert.ok(discovered, "expected temporary agent definition to be discovered");
		const intercomBridge = { mode: "off" as const };

		const preflight = await resolveSubagentLaunchContract({ agent: agentName, cwd: tempDir, task, context: "fresh", model: "mock/model", skill: false, output: false, artifacts: false, intercomBridge });
		assert.equal(preflight.ok, true);
		if (!preflight.ok) return;
		assert.deepEqual(preflight.contract.intercomBridge, { active: false, mode: "off" });
		assert.equal(preflight.contract.tools.effectiveAllowlist.includes("contact_supervisor"), false);

		mockPi.onCall({ output: "bridge off" });
		const request: SubagentDelegationRequest = {
			requestId: `${agentName}-attempt`,
			ownerRunId: "owner-bridge-off",
			nodeId: agentName,
			agent: agentName,
			task,
			context: "fresh",
			cwd: tempDir,
			model: "mock/model",
			skill: false,
			artifacts: false,
			intercomBridge,
			result: { kind: "text" },
		};
		const result = await makeExecutor([discovered]).executeDelegated(request.requestId, toSubagentDelegationExecutionParams(request), new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "delegated execution failed");
		assert.equal(result.details?.results?.[0]?.launchContractDigest, preflight.contract.launchContractDigest);
		const call = readCall();
		const childPrompt = call.systemPrompts.map((entry) => entry.text ?? (entry.path ? fs.readFileSync(entry.path, "utf-8") : "")).join("\n");
		assert.equal(childPrompt.includes(INTERCOM_BRIDGE_MARKER), false, "override must keep the bridge out of the child prompt");
		assert.equal(call.launch?.tools?.includes("contact_supervisor") ?? false, false);
	});

	it("matches preflight launch digest for a custom bridge template when the host supplies the session target", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const agentName = `bridge-template-${Date.now().toString(36)}`;
		const task = "Return the plain result.";
		const agentPath = path.join(tempDir, ".pi", "agents", `${agentName}.md`);
		fs.mkdirSync(path.dirname(agentPath), { recursive: true });
		fs.writeFileSync(agentPath, `---\nname: ${agentName}\ndescription: Bridge template probe\n---\nAnswer from the task only.\n`, "utf-8");
		const discovered = discoverAgents(tempDir).agents.find((agent) => agent.name === agentName);
		assert.ok(discovered, "expected temporary agent definition to be discovered");
		const instructionFile = path.join(tempDir, "custom-bridge.md");
		fs.writeFileSync(instructionFile, "Custom bridge for {orchestratorTarget}\nUse ask then send.\n", "utf-8");
		const intercomBridge = { mode: "always" as const, instructionFile };
		// The executor derives this from the parent session; a host reproduces it with the public helper.
		const ctx = makeMinimalCtx(tempDir);
		const orchestratorTarget = resolveIntercomSessionTarget(undefined, ctx.sessionManager.getSessionId());

		const withoutTarget = await resolveSubagentLaunchContract({ agent: agentName, cwd: tempDir, task, context: "fresh", model: "mock/model", skill: false, output: false, artifacts: false, intercomBridge });
		assert.equal(withoutTarget.ok, true);
		if (!withoutTarget.ok) return;
		assert.ok(withoutTarget.contract.diagnostics.some((diagnostic) => diagnostic.code === "host_required" && /orchestratorTarget/.test(diagnostic.message)));
		const preflight = await resolveSubagentLaunchContract({ agent: agentName, cwd: tempDir, task, context: "fresh", model: "mock/model", skill: false, output: false, artifacts: false, intercomBridge, orchestratorTarget });
		assert.equal(preflight.ok, true);
		if (!preflight.ok) return;
		assert.deepEqual(preflight.contract.intercomBridge, { active: true, mode: "always" });

		mockPi.onCall({ output: "custom bridge" });
		const request: SubagentDelegationRequest = {
			requestId: `${agentName}-attempt`,
			ownerRunId: "owner-bridge-template",
			nodeId: agentName,
			agent: agentName,
			task,
			context: "fresh",
			cwd: tempDir,
			model: "mock/model",
			skill: false,
			artifacts: false,
			intercomBridge,
			result: { kind: "text" },
		};
		const result = await makeExecutor([discovered]).executeDelegated(request.requestId, toSubagentDelegationExecutionParams(request), new AbortController().signal, undefined, ctx);
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "delegated execution failed");
		assert.equal(result.details?.results?.[0]?.launchContractDigest, preflight.contract.launchContractDigest);
		assert.notEqual(result.details?.results?.[0]?.launchContractDigest, withoutTarget.contract.launchContractDigest);
		const childPrompt = readCall().systemPrompts.map((entry) => entry.text ?? (entry.path ? fs.readFileSync(entry.path, "utf-8") : "")).join("\n");
		assert.ok(childPrompt.includes(`Custom bridge for ${orchestratorTarget}`), "child prompt should carry the session-named custom instruction");
	});

	it("does not inject a workflow child output without an aggregate or explicit output", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "Workflow child completed" });
		const result = await makeExecutor([makeAgent("echo")]).execute(
			"workflow-omitted-output",
			{ async: false, workflowScript: `return runs.run("main", { agent: "echo", task: "Use the task output path" });` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.doesNotMatch(readCallArgs().join("\n"), /This path is authoritative for this run/);
	});

	it("consumes one exact host-only workflow child permit before spawn", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo"), makeAgent("other"), makeAgent("external", { runner: { type: "external-cli", command: "external" } })]);
		const ctx = makeMinimalCtx(tempDir);
		const script = `return runs.run("main", { agent: "echo", task: "Exact task", acceptance: false });`;
		mockPi.onCall({ output: "projection probe" });
		const probe = await executor.execute("probe", { async: false, workflowScript: script }, new AbortController().signal, undefined, ctx);
		const launchContractDigest = (probe.details as { results?: Array<{ launchContractDigest?: string }> }).results?.[0]?.launchContractDigest;
		assert.ok(launchContractDigest);

		const permitFor = (workflowRunId: string, overrides: Partial<Parameters<typeof createWorkflowChildPermit>[0]> = {}) => createWorkflowChildPermit({
			issuerPackage: "permit-secret-package",
			workflowRunId,
			childKey: "main",
			agent: "echo",
			launchContractDigest,
			context: "fresh",
			...overrides,
		});
		const run = (id: string, workflowScript: string, permit: ReturnType<typeof permitFor>, async = false) => executor.executeDelegated(
			id,
			{ async, workflowScript, delegatedWorkflowPermit: permit },
			new AbortController().signal,
			undefined,
			ctx,
		);

		mockPi.onCall({ output: "permitted child" });
		const longRunId = `permitted-${"x".repeat(300)}`;
		const boundedLongRunId = encodeIndexSegment(longRunId);
		const permit = permitFor(boundedLongRunId);
		const allowed = await run(longRunId, script, permit);
		assert.equal(allowed.isError, undefined, allowed.content[0]?.text ?? "long permitted workflow failed");
		assert.equal(allowed.details.runId, boundedLongRunId);
		assert.equal(workflowChildPermitConsumed(permit), true);
		assert.equal(mockPi.callCount(), 2);
		assert.doesNotMatch(JSON.stringify(allowed), /permit-secret-package|__workflowChildPermit/);

		const reused = await run(longRunId, script, permit);
		assert.equal(reused.isError, true);
		assert.match(reused.content[0]?.text ?? "", /already consumed/);
		assert.equal(mockPi.callCount(), 2);

		mockPi.onCall({ stderr: "child failed", exitCode: 1 });
		const failedPermit = permitFor("spawn-failure");
		const spawnFailure = await run("spawn-failure", script, failedPermit);
		assert.equal(spawnFailure.isError, true);
		assert.equal(workflowChildPermitConsumed(failedPermit), true);
		assert.equal(mockPi.callCount(), 3, "a consumed permit must not start a retry");

		const denied = [
			await run("wrong-key", `return runs.run("other", { agent: "echo", task: "Exact task", acceptance: false });`, permitFor("wrong-key")),
			await run("wrong-agent", `return runs.run("main", { agent: "other", task: "Exact task", acceptance: false });`, permitFor("wrong-agent")),
			await run("wrong-task", `return runs.run("main", { agent: "echo", task: "Changed task", acceptance: false });`, permitFor("wrong-task")),
			await run("runs-all", `return runs.all([{ key: "main", agent: "echo", task: "Exact task", acceptance: false }]);`, permitFor("runs-all")),
			await run("resume", `return runs.run("main", { resume: "retained-run", task: "Continue" });`, permitFor("resume")),
			await run("external", `return runs.run("main", { agent: "external", task: "Exact task", async: false });`, permitFor("external")),
			await run("async-root", script, permitFor("async-root"), true),
		];
		const denialText = denied.map((result) => result.content[0]?.text ?? "").join("\n");
		assert.match(denialText, /child key mismatch.*agent mismatch.*final launch projection.*runs\.all.*retained resume.*native Pi children.*foreground workflow roots/s);
		const wrongThenRightPermit = permitFor("wrong-then-right");
		const wrongThenRight = await run("wrong-then-right", `
			try { await runs.run("other", { agent: "echo", task: "Exact task", acceptance: false }); } catch {}
			return runs.run("main", { agent: "echo", task: "Exact task", acceptance: false });
		`, wrongThenRightPermit);
		assert.equal(wrongThenRight.isError, true);
		assert.match(wrongThenRight.content[0]?.text ?? "", /already consumed/);
		assert.equal(workflowChildPermitConsumed(wrongThenRightPermit), true);
		assert.equal(mockPi.callCount(), 3, "wrong-then-right must not spawn");
	});

	it("resolves workflow child profile context from its agent default", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "Workflow child completed" });
		const result = await makeExecutor([makeAgent("echo", { defaultContext: "fresh" })], { defaultSubagentContext: "fork" }).execute(
			"workflow-profile-context",
			{ async: false, workflowScript: `return runs.run("main", { agent: "echo", task: "Use profile context", context: "profile" });` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(result.details?.results?.[0]?.context, "fresh");
	});

	it("reports a user-requested foreground detach without supervisor guidance", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ steps: [{ delay: 500, jsonl: [events.assistantMessage("completed after user detach")] }] });
		const state: SubagentState = {
			baseCwd: tempDir,
			currentSessionId: null,
			asyncJobs: new Map(),
			foregroundControls: new Map(),
			lastForegroundControlId: null,
		};
		const executor = createSubagentExecutor!({
			pi: { events: createEventBus(), getSessionName: () => undefined },
			state,
			config: {},
			asyncByDefault: false,
			tempArtifactsDir: tempDir,
			getSubagentSessionRoot: () => path.join(tempDir, ".pi/subagents", "sessions"),
			expandTilde: (value: string) => value,
			discoverAgents: () => ({ agents: [makeAgent("echo")] }),
			allowMutatingManagementActions: true,
		});

		const pending = executor.execute(
			"user-detach-guidance",
			{ agent: "echo", task: "Keep working", label: "Keep the fix going", async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		let control = state.lastForegroundControlId ? state.foregroundControls.get(state.lastForegroundControlId) : undefined;
		for (let attempt = 0; attempt < 100 && !control?.detach; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			control = state.lastForegroundControlId ? state.foregroundControls.get(state.lastForegroundControlId) : undefined;
		}
		assert.ok(control?.detach, "foreground detach control should become available");
		assert.equal(control.activeChildren?.get(0)?.description, "Keep the fix going", "the Fleet row reads the launch label");
		assert.equal(control.detach(), true);

		const result = await pending;
		const text = result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
		assert.equal(result.details.results[0]?.detachedReason, "user request");
		assert.match(text, /Detached at user request/);
		assert.match(text, /subagent_wait\(\{id:"[^"]+", nonBlocking:true\}\)/);
		assert.doesNotMatch(text, /intercom coordination|supervisor request|Wait with subagent/);
		assert.doesNotMatch(text, /subagent_wait\(\{id:"[^"]+"\}\)/);

		let terminalChild = state.foregroundRuns?.get(control.runId)?.children[0];
		for (let attempt = 0; attempt < 250 && terminalChild?.status !== "completed"; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			terminalChild = state.foregroundRuns?.get(control.runId)?.children[0];
		}
		assert.equal(terminalChild?.status, "completed", "detached child should reach its terminal callback before teardown");
		assert.equal(terminalChild.finalOutput, "completed after user detach");
	});

	it("emits task:subagent:lifecycle for a foreground run that completes and for one that fails", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const bus = createEventBus();
		const lifecycle: SubagentLifecycleEvent[] = [];
		// SAFETY: only the executor emits on this channel, and it always sends a SubagentLifecycleEvent.
		bus.on("task:subagent:lifecycle", (payload) => lifecycle.push(payload as SubagentLifecycleEvent));
		const state: SubagentState = {
			baseCwd: tempDir,
			currentSessionId: null,
			asyncJobs: new Map(),
			foregroundControls: new Map(),
			lastForegroundControlId: null,
		};
		const executor = createSubagentExecutor!({
			pi: { events: bus, getSessionName: () => undefined },
			state,
			config: {},
			asyncByDefault: false,
			tempArtifactsDir: tempDir,
			getSubagentSessionRoot: () => path.join(tempDir, ".pi/subagents", "sessions"),
			expandTilde: (value: string) => value,
			discoverAgents: () => ({ agents: [makeAgent("echo")] }),
			allowMutatingManagementActions: true,
		});

		mockPi.onCall({ matchArgIncludes: "Secret task A", output: "A done" });
		await executor.execute("lifecycle-ok", { agent: "echo", task: "Secret task A", async: false }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.deepEqual(lifecycle.map((event) => event.status), ["started", "completed"]);
		const [started, completed] = lifecycle;
		assert.ok(started!.id);
		assert.equal(completed!.id, started!.id);
		for (const event of lifecycle) {
			assert.equal(event.agent, "echo");
			assert.equal(event.description, "Test agent: echo");
			assert.equal(event.mode, "foreground");
			assert.doesNotMatch(JSON.stringify(event), /Secret task/);
		}
		assert.equal(completed!.success, true);

		lifecycle.length = 0;
		mockPi.onCall({ matchArgIncludes: "Secret task B", stderr: "child failed", exitCode: 1 });
		await executor.execute("lifecycle-fail", { agent: "echo", task: "Secret task B", label: "Validate sanitizer tests", async: false }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.deepEqual(lifecycle.map(({ status, description }) => ({ status, description })), [{ status: "started", description: "Validate sanitizer tests" }, { status: "failed", description: "Validate sanitizer tests" }]);
		assert.equal(lifecycle[1]!.id, lifecycle[0]!.id);
		assert.equal(lifecycle[1]!.success, false);

		// An agentContract run keeps exitCode 0 when acceptance rejects, so the tool result and the saved run report success.
		lifecycle.length = 0;
		mockPi.onCall({ matchArgIncludes: "Secret task C", output: "C done" });
		const contractResult = await executor.execute("lifecycle-contract-rejected", {
			agent: "echo",
			task: "Secret task C",
			async: false,
			agentContract: { version: 1 },
			acceptance: { level: "verified", verify: [{ id: "fails", command: `${JSON.stringify(process.execPath)} -e "process.exit(1)"` }] },
		}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(contractResult.details?.results[0]?.acceptance?.status, "rejected");
		assert.notEqual(contractResult.isError, true);
		assert.deepEqual(lifecycle.map((event) => event.status), ["started", "completed"]);
	});

	it("rejects action='single' with execution fields", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const result = await executor.executePublic("single-alias", { action: "single", agent: "echo", task: "work" }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /action='single' is not supported/);
	});

	it("rejects internal fan-out fields from public workflows", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		for (const params of [
			{ workflowScript: `return runs.run("main", { agent: "echo", task: "work" })`, runFanoutBudget: { version: 1 } },
			{ workflowScript: `return runs.run("main", { agent: "echo", task: "work" })`, runFanoutAdmitted: true },
		] as const) {
			const result = await executor.executePublic("private-fanout", params, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.equal(result.isError, true);
			assert.match(result.content[0]?.text ?? "", /does not accept internal run fan-out fields/);
		}
		assert.equal(mockPi.callCount(), 0);
	});

	it("runs isolation none outside Git and keeps worktree isolation strict", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		assert.equal(fs.existsSync(path.join(tempDir, ".git")), false);
		mockPi.onCall({ output: "shared cwd" });
		const executor = makeExecutor([makeAgent("echo")]);
		const script = `return runs.run("main", { agent: "echo", task: "work" })`;

		const shared = await executor.executePublic(
			"isolation-none",
			{ async: false, isolation: "none", workflowScript: script },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(shared.isError, undefined, shared.content[0]?.text ?? "shared workflow failed");

		const isolated = await executor.executePublic(
			"isolation-worktree",
			{ async: false, isolation: "worktree", workflowScript: script },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(isolated.isError, true);
		assert.match(isolated.content[0]?.text ?? "", /worktree isolation requires a git repository/i);
		assert.equal(mockPi.callCount(), 1);
	});

	it("allows schedule.create to load its workflow script target from a path", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		let forwarded;
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, new Map(), undefined, async (params) => {
			forwarded = params;
			return { content: [{ type: "text", text: "created" }], details: { mode: "management", results: [] } };
		});
		fs.writeFileSync(path.join(tempDir, "scheduled.js"), "return runs.run('main', { agent: 'echo' })");

		const result = await executor.executePublic(
			"schedule-create",
			{ action: "schedule.create", id: "nightly", every: "1h", workflow: "./scheduled.js", args: { task: "nightly review" } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined);
		assert.equal(result.content[0]?.text, "created");
		assert.equal(forwarded?.workflowScript, "return runs.run('main', { agent: 'echo' })");
		assert.deepEqual(forwarded?.args, { task: "nightly review" });
	});

	it("rejects a static spawn-budget mismatch before launching children", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const before = fs.readdirSync(tempDir).sort();
		const executor = makeExecutor([makeAgent("echo")]);
		const script = [
			`const results = await runs.all([`,
			`  { key: "a", agent: "echo", task: "A" },`,
			`  { key: "b", agent: "echo", task: "B" },`,
			`  { key: "c", agent: "echo", task: "C" },`,
			`]);`,
			`const owner = await runs.run("owner", { agent: "echo", task: results[0].output });`,
			`const review = await runs.run("review", { agent: "echo", task: owner.output });`,
			`return runs.run("owner-fix", { resume: owner.runId, task: review.output });`,
		].join("\n");

		const result = await executor.executePublic(
			"static-budget-mismatch",
			{ async: false, workflowScript: script, maxSubagentSpawnsPerRun: 5 },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		const payload = JSON.parse(result.content[0]?.text ?? "null") as { ok?: boolean; errors?: Array<{ kind?: string; message?: string }> };
		assert.equal(payload.ok, false);
		assert.equal(payload.errors?.[0]?.kind, "spawn-budget");
		assert.match(payload.errors?.[0]?.message ?? "", /'a', 'b', 'c', 'owner', 'review', 'owner-fix'/);
		assert.match(payload.errors?.[0]?.message ?? "", /minimum required: 6; configured: 5/);
		assert.equal(mockPi.callCount(), 0);
		assert.deepEqual(fs.readdirSync(tempDir).sort(), before);
	});

	it("validates workflow scripts without launching children or creating artifacts", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const before = fs.readdirSync(tempDir).sort();
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.executePublic(
			"offline-validation",
			{ action: "validate", workflowScript: `return runs.run("bad key", { agent: "echo" });` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.equal(result.details.mode, "management");
		assert.deepEqual(JSON.parse(result.content[0]?.text ?? "null"), {
			ok: false,
			errors: [{ message: "runs.run key must be 1-128 characters using letters, numbers, '.', '_' or '-', and start with a letter or number.", line: 1, column: 17 }],
		});
		const budgetValidation = await executor.executePublic(
			"offline-budget-validation",
			{ action: "validate", maxSubagentSpawnsPerRun: 1, workflowScript: `await runs.run("first", { agent: "echo" }); return runs.run("second", { agent: "echo" });` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(budgetValidation.isError, true);
		const budgetPayload = JSON.parse(budgetValidation.content[0]?.text ?? "null") as { errors?: Array<{ kind?: string; message?: string }> };
		assert.equal(budgetPayload.errors?.[0]?.kind, "spawn-budget");
		assert.match(budgetPayload.errors?.[0]?.message ?? "", /'first', 'second'.*minimum required: 2; configured: 1/);
		const invalidPreflight = await executor.executePublic(
			"invalid-preflight",
			{ workflowScript: `return runs.run("child", { agent: "echo" });`, preflight: { version: 1, lanes: [{ key: "bad key" }] } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(invalidPreflight.isError, true);
		assert.match(invalidPreflight.content[0]?.text ?? "", /preflight\.lanes\[0\]\.key/);
		const offlinePreflight = await executor.executePublic(
			"offline-preflight",
			{ action: "validate", workflowScript: "return 1;", preflight: { version: 1, lanes: [{ key: "bad key" }] } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(offlinePreflight.isError, true);
		const offlinePreflightValidation = JSON.parse(offlinePreflight.content[0]?.text ?? "null") as { ok?: boolean; errors?: unknown[] };
		assert.equal(offlinePreflightValidation.ok, false);
		assert.match(JSON.stringify(offlinePreflightValidation.errors ?? []), /preflight\.lanes\[0\]\.key/);
		assert.equal(mockPi.callCount(), 0);
		assert.deepEqual(fs.readdirSync(tempDir).sort(), before);
	});

	it("rejects malformed public async workflows before creating run state", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, new Map(), undefined, undefined, createEventBus(), () => {
			throw new Error("invalid workflows must not discover or launch agents");
		});
		const script = ["const value = 1;", "return (;"].join("\n");
		const asyncDirsBefore = fs.existsSync(DIRS.async) ? fs.readdirSync(DIRS.async).sort() : [];
		const callsBefore = mockPi.callCount();
		const ctx = makeMinimalCtx(tempDir);
		const validation = await executor.executePublic("malformed-validation", { action: "validate", workflowScript: script }, new AbortController().signal, undefined, ctx);
		const result = await executor.executePublic("malformed-async", { workflowScript: script }, new AbortController().signal, undefined, ctx);

		assert.equal(result.isError, true);
		assert.equal(validation.details.mode, "management");
		assert.equal(result.details.mode, "workflow");
		assert.deepEqual(JSON.parse(result.content[0]?.text ?? "null"), JSON.parse(validation.content[0]?.text ?? "null"));
		const payload = JSON.parse(result.content[0]?.text ?? "null") as { errors?: Array<{ line?: number; column?: number }> };
		assert.deepEqual(payload.errors?.map(({ line, column }) => ({ line, column })), [{ line: 2, column: 9 }]);
		assert.equal(mockPi.callCount(), callsBefore);
		assert.equal(result.details.asyncId, undefined);
		assert.equal(result.details.workflow?.receipt, undefined);
		assert.deepEqual(fs.existsSync(DIRS.async) ? fs.readdirSync(DIRS.async).sort() : [], asyncDirsBefore);
	});

	it("rejects invalid public workflow acceptance defaults before mission or script work", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const ctx = makeMinimalCtx(tempDir);
		const params = { async: false, workflowScript: `return "workflow-default-ran";` };
		const projectBefore = fs.readdirSync(tempDir, { recursive: true });
		const agentBefore = fs.readdirSync(agentDir, { recursive: true });
		const rejected = await executor.executePublic("invalid-workflow-default", { ...params, acceptance: true }, new AbortController().signal, undefined, ctx);
		assert.equal(rejected.isError, true);
		assert.match(rejected.content[0]?.text ?? "", /acceptance must be a string level, false, or an object/);
		assert.equal(rejected.details.workflow, undefined, "invalid default must not execute the workflow");
		assert.deepEqual(fs.readdirSync(tempDir, { recursive: true }), projectBefore, "invalid default must not create mission or workflow files");
		assert.deepEqual(fs.readdirSync(agentDir, { recursive: true }), agentBefore, "invalid default must not create mission index files");
		const accepted = await executor.executePublic("false-workflow-default", { ...params, acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(accepted.isError, undefined, accepted.content[0]?.text);
		assert.match(accepted.content[0]?.text ?? "", /workflow-default-ran/);
		assert.equal(mockPi.callCount(), 0);
	});

	it("runs a workflow host command without launching a child", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const scriptPath = path.join(tempDir, "host-command.cjs");
		fs.writeFileSync(scriptPath, `process.stdout.write("host command passed\\n");`);
		const executor = makeExecutor([makeAgent("echo")]);
		const result = await executor.execute(
			"host-command",
			{
				async: false,
				output: "reports/host-command.log",
				workflowScript: `return await runs.host("tests", { kind: "command", command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`)}, timeoutMs: 5000, output: "reports/host-command.log", role: "ci", provider: "local" });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "host command workflow failed");
		assert.equal(mockPi.callCount(), 0);
		const savedOutput = fs.readFileSync(path.join(tempDir, "reports", "host-command.log"), "utf8");
		assert.match(savedOutput, /host command passed/);
		assert.doesNotMatch(savedOutput, /Workflow completed/);
		assert.deepEqual(result.details.workflow?.receipt?.hostSteps?.map(({ monitorKind, state, reportPath, exitCode }) => ({ monitorKind, state, reportPath, exitCode })), [{ monitorKind: "command", state: "done", reportPath: "reports/host-command.log", exitCode: 0 }]);

		const failedScriptPath = path.join(tempDir, "host-command-failed.cjs");
		fs.writeFileSync(failedScriptPath, `process.stderr.write("host command failed\\n"); process.exit(4);`);
		const failed = await executor.execute(
			"host-command-failed",
			{
				async: false,
				workflowScript: `return await runs.host("tests", { kind: "command", command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(failedScriptPath)}`)}, timeoutMs: 5000, output: "reports/host-command-failed.log" });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(failed.isError, true);
		assert.deepEqual(failed.details.workflow?.receipt?.hostSteps?.map(({ state, reasonCode, exitCode }) => ({ state, reasonCode, exitCode })), [{ state: "error", reasonCode: "command_failed", exitCode: 4 }]);
	});

	it("resolves a named workflow resource internally and exposes its provenance", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "Named review completed" });
		const result = await makeExecutor([makeAgent("reviewer")]).executePublic(
			"named-review-resource",
			{ workflow: "review", args: { task: "Review the change" }, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "named workflow failed");
		assert.match(result.content[0]?.text ?? "", /Named review completed/);
		assert.equal(result.details.workflow?.resource?.kind, "workflow");
		assert.equal(result.details.workflow?.resource?.name, "review");
		assert.equal(result.details.workflow?.resource?.invocation, "named");
		assert.equal(result.details.workflow?.receipt?.resource?.id, result.details.workflow?.resource?.id);
		assert.equal(mockPi.callCount(), 1);
	});

	it("runs the built-in parallel workflow's tasks as children of one named workflow", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "Parallel child completed" });
		const result = await makeExecutor([makeAgent("reviewer"), makeAgent("scout")]).executePublic(
			"named-parallel-resource",
			{ workflow: "parallel", args: { tasks: [{ agent: "reviewer", task: "Review src/api" }, { agent: "scout", task: "Map the tests" }] }, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "parallel workflow failed");
		assert.equal(result.details.workflow?.resource?.name, "parallel");
		assert.equal(mockPi.callCount(), 2);
	});

	it("runs the built-in parallel workflow's tasks one at a time under a top-level globalConcurrencyLimit", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const release = path.join(tempDir, "serial-parallel.release");
		mockPi.onCall({ waitForPath: release, output: "Serial child completed" });
		const running = makeExecutor([makeAgent("reviewer"), makeAgent("scout")]).executePublic(
			"named-parallel-serial",
			{ workflow: "parallel", globalConcurrencyLimit: 1, args: { tasks: [{ agent: "reviewer", task: "Review src/api" }, { agent: "scout", task: "Map the tests" }] }, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		let settled = false;
		void running.finally(() => { settled = true; });
		for (const deadline = Date.now() + 10_000; mockPi.callCount() < 1 && !settled && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 20));
		await new Promise((resolve) => setTimeout(resolve, 500));
		const concurrent = mockPi.callCount();
		fs.writeFileSync(release, "go");
		const result = await running;
		assert.equal(concurrent, 1, "the second child waits while the first holds the only slot");
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "parallel workflow failed");
		assert.equal(mockPi.callCount(), 2);
	});

	it("names each failed parallel child's provider stop text without the workflow fan-out line", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const filtered = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Blocked by the provider's usage policy." }], model: "mock/model", stopReason: "error", rawStopReason: "content_filter", errorMessage: "Provider finish_reason: content_filter", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } };
		mockPi.onCall({ exitCode: 1, jsonl: [filtered] });
		mockPi.onCall({ exitCode: 1, jsonl: [filtered] });
		const result = await makeExecutor([makeAgent("reviewer"), makeAgent("scout")]).executePublic(
			"named-parallel-provider-stop",
			{ workflow: "parallel", args: { tasks: [{ agent: "reviewer", task: "Review src/api" }, { agent: "scout", task: "Map the tests" }] }, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(result.isError, true);
		const text = result.content[0]?.text ?? "";
		const failure = text.slice(text.indexOf("Workflow failed:"));
		assert.match(failure, /task-1 \(reviewer\) failed: Provider finish_reason: content_filter\nReply text: Blocked by the provider's usage policy\./);
		assert.match(failure, /task-2 \(scout\) failed: Provider finish_reason: content_filter\nReply text: Blocked/);
		assert.doesNotMatch(failure, /failed: Run fan-out:/);
	});

	it("executes a registered mixed foreground workflow without widening session or child authority", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const ctx = makeMinimalCtx(tempDir);
		// A persistent session's file path is not its SDK session ID.
		ctx.sessionManager.getSessionFile = () => path.join(tempDir, "parent.jsonl");
		const marker = path.join(tempDir, "registered-marker");
		fs.writeFileSync(path.join(tempDir, "registered-check.cjs"), `require("node:fs").writeFileSync("registered-marker", "ran"); console.log("finite check passed");`);
		const command = `${JSON.stringify(process.execPath)} registered-check.cjs`;
		const host = `return await runs.host("check", ${JSON.stringify({ kind: "command", command, timeoutMs: 5000, output: "registered-check.log" })});`;
		const script = `const child = await runs.run("review", { agent: "reviewer", task: "Review the change", capabilityCeiling: { version: 1, allowedAgents: ["reviewer"], sources: ["resource"] } }); if (!child.ok) throw new Error("Required review failed"); ${host}`;
		const registration = registerWorkflowResource({ sessionId: ctx.sessionManager.getSessionId(), definition: {
			name: "test.mixed", version: 1, resolve: () => ({ script, hostCommands: [{ key: "check", command }] }),
		} });
		const executor = makeExecutor([makeAgent("reviewer")]);
		try {
			const other = makeMinimalCtx(tempDir);
			other.sessionManager.getSessionId = () => "other-session";
			const wrongSession = await executor.executePublic("wrong-session", { workflow: "test.mixed", args: { sessionId: ctx.sessionManager.getSessionId() }, async: false }, new AbortController().signal, undefined, other);
			assert.equal(wrongSession.isError, true);
			assert.match(wrongSession.content[0]?.text ?? "", /Unknown workflow/);
			assert.equal(fs.existsSync(marker), false);
			assert.equal(mockPi.callCount(), 0);

			const ceiling = registerSubagentCapabilityCeiling({ sessionId: ctx.sessionManager.getSessionId(), source: "test", ceiling: { allowedAgents: ["echo"] } });
			try {
				const denied = await executor.executePublic("ceiling-denied", { workflow: "test.mixed", async: false, capabilityCeiling: { version: 1, allowedAgents: ["reviewer"], sources: ["caller"] } }, new AbortController().signal, undefined, ctx);
				assert.equal(denied.isError, true);
				assert.match(denied.content[0]?.text ?? "", /Capability ceiling from caller, test does not allow agent 'reviewer'/);
				assert.equal(fs.existsSync(marker), false);
				assert.equal(mockPi.callCount(), 0);
			} finally { ceiling.dispose(); }

			mockPi.onCall({ output: "Registered review completed" });
			const result = await executor.executePublic("registered-mixed", { workflow: "test.mixed", async: false }, new AbortController().signal, undefined, ctx);
			assert.equal(result.isError, undefined, result.content[0]?.text);
			assert.equal(mockPi.callCount(), 1);
			assert.equal(fs.readFileSync(marker, "utf8"), "ran");
			assert.match(fs.readFileSync(path.join(tempDir, "registered-check.log"), "utf8"), /finite check passed/);
			assert.equal(result.details.workflow?.receipt?.resource?.name, "test.mixed");
			assert.equal(result.details.workflow?.receipt?.state, "complete");
			assert.equal(result.details.workflow?.receipt?.entries.review.agent, "reviewer");
			assert.ok(result.details.workflow?.receipt?.entries.review.latestRunId);
			assert.deepEqual(result.details.workflow?.receipt?.hostSteps?.map(({ id, state, exitCode }) => ({ id, state, exitCode })), [{ id: "check", state: "done", exitCode: 0 }]);
		} finally { registration.dispose(); }
	});

	it("denies untrusted and out-of-grant registered commands before spawning", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const marker = path.join(tempDir, "denied-marker");
		fs.writeFileSync(path.join(tempDir, "denied-check.cjs"), `require("node:fs").writeFileSync("denied-marker", "ran");`);
		const command = `${JSON.stringify(process.execPath)} denied-check.cjs`;
		const script = `return await runs.host("check", ${JSON.stringify({ kind: "command", command, timeoutMs: 5000 })});`;
		const ctx = makeMinimalCtx(tempDir);
		const executor = makeExecutor([]);
		const registration = registerWorkflowResource({ sessionId: ctx.sessionManager.getSessionId(), definition: {
			name: "test.denied", version: 1, resolve: () => ({ script, hostCommands: [{ key: "different-key", command }, { key: "check", command: `${command} unused` }] }),
		} });
		fs.writeFileSync(path.join(tempDir, "raw-workflow.js"), script);
		try {
			for (const params of [
				{ workflowScript: script },
				{ workflow: "./raw-workflow.js" },
				{ workflow: "test.denied", workflowResourcePermit: {} },
				{ workflow: "test.denied" },
			]) {
				const result = await executor.executePublic("denied-command", { ...params, async: false }, new AbortController().signal, undefined, ctx);
				assert.equal(result.isError, true);
				assert.match(result.content[0]?.text ?? "", /runs\.host is unavailable|provenance or permit|not allowed/);
				assert.equal(fs.existsSync(marker), false);
				assert.equal(mockPi.callCount(), 0);
			}
		} finally { registration.dispose(); }
	});

	it("denies host calls from raw public workflow scripts without resource authority", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const script = `return await runs.host("ci", { kind: "command", command: "npm test", timeoutMs: 1000 });`;
		fs.writeFileSync(path.join(tempDir, "raw-host.js"), script);
		for (const source of [{ workflowScript: script }, { workflow: "./raw-host.js" }]) {
			const result = await makeExecutor([makeAgent("echo")]).executePublic(
				"raw-host-denied",
				{ ...source, args: { resource: "trusted", permit: true, hostCommands: ["npm test"] }, async: false },
				new AbortController().signal,
				undefined,
				makeMinimalCtx(tempDir),
			);
			assert.equal(result.isError, true);
			assert.match(result.content[0]?.text ?? "", /runs\.host is unavailable/);
			assert.equal(result.details.workflow?.resource, undefined);
			assert.equal(result.details.workflow?.receipt?.resource, undefined);
		}
		assert.equal(mockPi.callCount(), 0);
	});

	it("denies host calls when scheduled raw workflows replay", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const markerPath = path.join(tempDir, "scheduled-host-marker.txt");
		const script = `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "ran");`;
		const result = await makeExecutor([makeAgent("echo")]).executeScheduled(
			"scheduled-raw-host-denied",
			{
				workflowScript: `return await runs.host("ci", { kind: "command", command: ${JSON.stringify(`${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`)}, timeoutMs: 1000 });`,
				async: false,
				scheduleOrigin: { id: "nightly" },
			},
			new AbortController().signal,
			makeMinimalCtx(tempDir),
		);
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /runs\.host is unavailable/);
		assert.equal(fs.existsSync(markerPath), false);
		assert.equal(result.details.workflow?.resource, undefined);
		assert.equal(mockPi.callCount(), 0);
	});

	it("admits only the host command granted by a named workflow resource", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const result = await makeExecutor([makeAgent("echo")]).executePublic(
			"named-ci-resource",
			{ workflow: "run-ci", args: { command: "npm run typecheck", timeoutMs: 120_000 }, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(path.resolve(".")),
		);
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "named CI workflow failed");
		assert.equal(result.details.workflow?.resource?.name, "run-ci");
		assert.equal(result.details.workflow?.receipt?.resource?.name, "run-ci");
		assert.deepEqual(result.details.workflow?.receipt?.hostSteps?.map(({ id, state, exitCode }) => ({ id, state, exitCode })), [{ id: "ci", state: "done", exitCode: 0 }]);
		assert.equal(mockPi.callCount(), 0);
	});

	it("explains the cwd workaround instead of launching a host step", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const result = await executor.executePublic(
			"host-command-cwd",
			{
				async: false,
				workflowScript: `return await runs.host("tests", { kind: "command", command: "npm test", timeoutMs: 5000, cwd: "/tmp" });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /does not accept per-step cwd.*workflow cwd.*outer subagent request.*cd \/path\/to\/worktree/);
		assert.equal(mockPi.callCount(), 0);
	});

	it("rejects a child output claimed by an earlier host command", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const scriptPath = path.join(tempDir, "host-output-owner.cjs");
		fs.writeFileSync(scriptPath, `process.stdout.write("host owns output\\n");`);
		const sharedOutput = path.join(tempDir, "reports", "shared.log");
		const executor = makeExecutor([makeAgent("echo")]);
		const result = await executor.execute(
			"host-output-collision",
			{
				async: false,
				workflowScript: `await runs.host("tests", { kind: "command", command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`)}, timeoutMs: 5000, output: "reports/shared.log" }); return runs.run("child", { agent: "echo", task: "unused", output: ${JSON.stringify(sharedOutput)} });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.match(result.content[0]?.text ?? "", /output path is already claimed|resolve output to the same path/);
		assert.equal(mockPi.callCount(), 0);
	});

	it("rejects host and child output aliases through symlinks", { skip: !createSubagentExecutor || process.platform === "win32" ? "symlink output aliases are not portable on Windows CI" : undefined }, async () => {
		const scriptPath = path.join(tempDir, "host-output-alias-owner.cjs");
		const reportsDir = path.join(tempDir, "reports");
		fs.mkdirSync(reportsDir);
		fs.symlinkSync(reportsDir, path.join(tempDir, "linked-reports"), "dir");
		fs.writeFileSync(scriptPath, `process.stdout.write("host owns output alias\\n");`);
		const executor = makeExecutor([makeAgent("echo")]);
		const result = await executor.execute(
			"host-output-alias-collision",
			{
				async: false,
				workflowScript: `await runs.host("tests", { kind: "command", command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`)}, timeoutMs: 5000, output: "linked-reports/shared.log" }); return runs.run("child", { agent: "echo", task: "unused", output: ${JSON.stringify(path.join(reportsDir, "shared.log"))} });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.match(result.content[0]?.text ?? "", /output path is already claimed|resolve output to the same path/);
		assert.equal(mockPi.callCount(), 0);
	});

	it("rejects host output aliases created after claim registration", { skip: !createSubagentExecutor || process.platform === "win32" ? "symlink output aliases are not portable on Windows CI" : undefined }, async () => {
		const reportsDir = path.join(tempDir, "reports");
		fs.mkdirSync(reportsDir);
		const firstScriptPath = path.join(tempDir, "host-output-first.cjs");
		const aliasScriptPath = path.join(tempDir, "host-output-alias.cjs");
		fs.writeFileSync(firstScriptPath, `process.stdout.write("first evidence\\n");`);
		fs.writeFileSync(aliasScriptPath, `const fs = require("node:fs"); fs.rmSync(${JSON.stringify(path.join(tempDir, "late-link"))}, { recursive: true, force: true }); fs.symlinkSync(${JSON.stringify(reportsDir)}, ${JSON.stringify(path.join(tempDir, "late-link"))}, "dir"); process.stdout.write("second evidence\\n");`);
		const result = await makeExecutor([makeAgent("echo")]).execute(
			"host-output-late-alias-collision",
			{
				async: false,
				workflowScript: `await runs.host("first", { kind: "command", command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(firstScriptPath)}`)}, timeoutMs: 5000, output: "reports/shared.log" }); return await runs.host("second", { kind: "command", command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(aliasScriptPath)}`)}, timeoutMs: 5000, output: "late-link/shared.log" });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /output path changed after it was claimed/);
		assert.match(fs.readFileSync(path.join(reportsDir, "shared.log"), "utf-8"), /first evidence/);
	});

	it("rejects child output aliases created after claim registration", { skip: !createSubagentExecutor || process.platform === "win32" ? "symlink output aliases are not portable on Windows CI" : undefined }, async () => {
		const reportsDir = path.join(tempDir, "reports");
		fs.mkdirSync(reportsDir);
		const sharedOutput = path.join(reportsDir, "shared.log");
		fs.writeFileSync(sharedOutput, "prior output\n", "utf-8");
		const lateLink = path.join(tempDir, "late-link");
		const claimedOutput = path.join(lateLink, "shared.log");
		const releasePath = path.join(tempDir, "release-child-output");
		mockPi.onCall({ waitForPath: releasePath, output: "child fallback output" });

		const pending = makeExecutor([makeAgent("echo")]).executePublic(
			"child-output-late-alias-collision",
			{
				async: false,
				workflowScript: `return await runs.run("child", { agent: "echo", task: "unused", output: ${JSON.stringify(claimedOutput)} });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		for (let attempt = 0; attempt < 100 && mockPi.callCount() === 0; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
		if (mockPi.callCount() !== 1) {
			fs.writeFileSync(releasePath, "go", "utf-8");
			await pending.catch(() => undefined);
		}
		assert.equal(mockPi.callCount(), 1);
		fs.symlinkSync(reportsDir, lateLink, "dir");
		fs.writeFileSync(releasePath, "go", "utf-8");

		const result = await pending;
		const child = (result.details as { results?: Array<{ exitCode?: number; outputSaveError?: string; savedOutputPath?: string }> } | undefined)?.results?.[0];
		assert.equal(child?.exitCode, 1);
		assert.match(child?.outputSaveError ?? "", /Output path changed after it was claimed/);
		assert.equal(child?.savedOutputPath, undefined);
		assert.equal(fs.readFileSync(sharedOutput, "utf-8"), "prior output\n");
	});

	it("persists async host command status and receipt evidence", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const scriptPath = path.join(tempDir, "async-host-command.cjs");
		fs.writeFileSync(scriptPath, `process.stdout.write("async host passed\\n");`);
		const executor = makeExecutor([makeAgent("echo")]);
		const result = await executor.execute(
			"async-host-command",
			{
				async: true,
				mission: false,
				workflowScript: `return await runs.host("tests", { kind: "command", command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`)}, timeoutMs: 5000, output: "reports/async-host.log", role: "ci", provider: "local" });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.ok(result.details.asyncDir);
		const statusPath = path.join(result.details.asyncDir!, "status.json");
		let status: { state?: string; workflowGraph?: { nodes?: Array<{ hostStep?: { monitorKind?: string; state?: string; role?: string; reportPath?: string; exitCode?: number | null; updatedAt?: number; deadlineAt?: number } }> } } = {};
		for (let attempt = 0; attempt < 100; attempt++) {
			status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
			if (status.state === "complete" || status.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(status.state, "complete");
		assert.deepEqual(status.workflowGraph?.nodes?.[0]?.hostStep, {
			version: 1, kind: "host-step", monitorKind: "command", id: "tests", label: "tests", role: "ci", provider: "local", state: "done", verdict: "pass", detail: "async host passed", reportPath: "reports/async-host.log", exitCode: 0,
			updatedAt: status.workflowGraph?.nodes?.[0]?.hostStep?.updatedAt,
			deadlineAt: status.workflowGraph?.nodes?.[0]?.hostStep?.deadlineAt,
		});
		const receipt = JSON.parse(fs.readFileSync(path.join(result.details.asyncDir!, "workflow-receipt.json"), "utf8")) as { hostSteps?: Array<{ monitorKind?: string; state?: string; reportPath?: string }> };
		assert.deepEqual(receipt.hostSteps?.map(({ monitorKind, state, reportPath }) => ({ monitorKind, state, reportPath })), [{ monitorKind: "command", state: "done", reportPath: "reports/async-host.log" }]);
		assert.match(fs.readFileSync(path.join(tempDir, "reports", "async-host.log"), "utf8"), /async host passed/);
		fs.rmSync(result.details.asyncDir!, { recursive: true, force: true });
		if (result.details.asyncId) fs.rmSync(path.join(DIRS.results, `${result.details.asyncId}.json`), { force: true });

		const failedScript = path.join(tempDir, "async-host-command-failed.cjs");
		fs.writeFileSync(failedScript, `process.stderr.write("async host failed\\n"); process.exit(3);`);
		const failed = await executor.execute(
			"async-host-command-failed",
			{
				async: true,
				mission: false,
				workflowScript: `return await runs.host("tests", { kind: "command", command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(failedScript)}`)}, timeoutMs: 5000, output: "reports/async-host-failed.log" });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.ok(failed.details.asyncDir);
		const failedStatusPath = path.join(failed.details.asyncDir!, "status.json");
		let failedStatus: Partial<Pick<AsyncStatus, "state" | "workflow" | "workflowGraph">> = {};
		for (let attempt = 0; attempt < 100; attempt += 1) {
			failedStatus = JSON.parse(fs.readFileSync(failedStatusPath, "utf8"));
			if (failedStatus.state === "complete" || failedStatus.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(failedStatus.state, "failed");
		assert.equal(failedStatus.workflow?.failureKind, "script");
		assert.deepEqual(failedStatus.workflowGraph?.nodes?.map((node) => node.hostStep && { state: node.hostStep.state, reasonCode: node.hostStep.reasonCode, exitCode: node.hostStep.exitCode }), [{ state: "error", reasonCode: "command_failed", exitCode: 3 }]);
		const failedReceipt = JSON.parse(fs.readFileSync(path.join(failed.details.asyncDir!, "workflow-receipt.json"), "utf8")) as { state?: string; hostSteps?: Array<{ state?: string; reasonCode?: string; exitCode?: number | null }> };
		assert.equal(failedReceipt.state, "failed");
		assert.deepEqual(failedReceipt.hostSteps?.map(({ state, reasonCode, exitCode }) => ({ state, reasonCode, exitCode })), [{ state: "error", reasonCode: "command_failed", exitCode: 3 }]);
		assert.match(fs.readFileSync(path.join(tempDir, "reports", "async-host-failed.log"), "utf8"), /async host failed/);
		fs.rmSync(failed.details.asyncDir!, { recursive: true, force: true });
		if (failed.details.asyncId) fs.rmSync(path.join(DIRS.results, `${failed.details.asyncId}.json`), { force: true });
	});

	it("loads a workflow script path from the request cwd for validation without launching", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const requestCwd = path.join(tempDir, "request-cwd");
		fs.mkdirSync(requestCwd);
		fs.writeFileSync(path.join(requestCwd, "workflow.js"), `return runs.run("bad key", { agent: "echo" });`);
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, new Map(), undefined, undefined, createEventBus(), (cwd) => {
			assert.equal(cwd, requestCwd);
			return [makeAgent("echo")];
		});

		const result = await executor.executePublic(
			"file-validation",
			{ action: "validate", cwd: "request-cwd", workflow: "./workflow.js", args: { task: "review" } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.deepEqual(JSON.parse(result.content[0]?.text ?? "null"), {
			ok: false,
			errors: [{ message: "runs.run key must be 1-128 characters using letters, numbers, '.', '_' or '-', and start with a letter or number.", line: 1, column: 17 }],
		});
		assert.equal(mockPi.callCount(), 0);
	});

	it("validate reports workflow args errors beside script errors without launching (#2608)", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const workflowScript = `return runs.run("bad key", { agent: "echo" });`;
		const tooManyFields = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`field${index}`, "x"]));
		const oversize = { a: "x".repeat(9000), b: "y".repeat(9000) };
		const scriptError = { message: "runs.run key must be 1-128 characters using letters, numbers, '.', '_' or '-', and start with a letter or number.", line: 1, column: 17 };

		for (const [args, argsError] of [[tooManyFields, "workflow args contains too many fields."], [oversize, "workflow args exceed 16384 bytes."]] as const) {
			const result = await executor.executePublic("args-validation", { action: "validate", workflowScript, args }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.equal(result.isError, true);
			assert.equal(result.details.mode, "management");
			assert.deepEqual(JSON.parse(result.content[0]?.text ?? "null"), { ok: false, errors: [scriptError, { message: argsError }] });
		}
		const argsOnly = await executor.executePublic("args-only-validation", { action: "validate", workflowScript: "return 1;", args: oversize }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.deepEqual(JSON.parse(argsOnly.content[0]?.text ?? "null"), { ok: false, errors: [{ message: "workflow args exceed 16384 bytes." }] });
		assert.equal(mockPi.callCount(), 0);
	});

	it("reports missing and empty workflow script files before validation", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		fs.writeFileSync(path.join(tempDir, "empty.js"), " \n");
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, new Map(), undefined, undefined, createEventBus(), () => {
			throw new Error("file input errors must not discover or launch agents");
		});

		const missing = await executor.executePublic("missing-file", { action: "validate", workflow: "./missing.js" }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(missing.isError, true);
		assert.match(missing.content[0]?.text ?? "", /Failed to read workflow script.*missing\.js/);
		assert.doesNotMatch(missing.content[0]?.text ?? "", /validation failed|valid JavaScript/);

		const scheduleMissing = await executor.executePublic("missing-schedule-file", { action: "schedule.create", every: "6h", workflow: "./missing.js" }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(scheduleMissing.isError, true);
		assert.match(scheduleMissing.content[0]?.text ?? "", /Failed to read workflow script.*missing\.js.* subagent_schedule takes a script file path as file\. To schedule script text, pass it as subagent_schedule\(\{op:"create", script\}\)/s);
		assert.doesNotMatch(scheduleMissing.content[0]?.text ?? "", /subagent_workflow/);

		const empty = await executor.executePublic("empty-file", { action: "validate", workflow: "./empty.js" }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(empty.isError, true);
		assert.match(empty.content[0]?.text ?? "", /Workflow script file .*empty\.js.* is empty/);

		// Seen live: a model put the script itself in the workflow string.
		const scriptText = await executor.executePublic("script-text", { workflow: "return 1", async: false }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(scriptText.isError, true);
		assert.match(scriptText.content[0]?.text ?? "", /write it in one ```js workflow block in the same reply and call subagent_workflow\(\{\}\)/);
		assert.match(missing.content[0]?.text ?? "", /pass it as subagent_workflow\(\{script\}\)/);

		const multiLine = `const r = await runs.run("scan", { agent: "echo", task: "Read /Users/someone/repo/src/index.ts" });\nreturn r.output;`;
		const multiLineText = await executor.executePublic("multi-line-script-text", { workflow: multiLine, async: false }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(multiLineText.isError, true);
		assert.match(multiLineText.content[0]?.text ?? "", /line breaks, so it is script text, not a file path.*pass it as subagent_workflow\(\{script\}\)/);
		assert.doesNotMatch(multiLineText.content[0]?.text ?? "", /Failed to read workflow script|ENOENT|ENAMETOOLONG/);

		const resourceCtx = makeMinimalCtx(tempDir);
		const registration = registerWorkflowResource({ sessionId: resourceCtx.sessionManager.getSessionId(), definition: { name: "test.nl", version: 1, resolve: () => ({ script: "return 'resource ok'" }) } });
		try {
			const trailing = await makeExecutor([makeAgent("echo")]).executePublic("trailing-newline-resource", { workflow: "test.nl\n", async: false }, new AbortController().signal, undefined, resourceCtx);
			assert.equal(trailing.isError, undefined, trailing.content[0]?.text);
			assert.match(trailing.content[0]?.text ?? "", /resource ok/);
		} finally { registration.dispose(); }
		assert.doesNotMatch(empty.content[0]?.text ?? "", /validation failed|valid JavaScript/);
		assert.equal(mockPi.callCount(), 0);
	});

	it("rejects invalid raw workflow arguments before reading a script path", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const result = await makeExecutor([makeAgent("echo")]).executePublic(
			"invalid-workflow-args",
			{ workflow: "./missing.js", args: { task: "" } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /args\.task must not be empty/);
		assert.doesNotMatch(result.content[0]?.text ?? "", /missing\.js/);
	});

	it("omits scriptTextHint on named resource argument errors and allows >16 KiB parallel tasks", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const oversizedReview = await makeExecutor([makeAgent("reviewer")]).executePublic(
			"oversized-review-args",
			{ workflow: "review", args: { task: "x".repeat(16 * 1024 + 1) }, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(oversizedReview.isError, true);
		assert.match(oversizedReview.content[0]?.text ?? "", /exceeds 16384 bytes/);
		assert.doesNotMatch(oversizedReview.content[0]?.text ?? "", /subagent_workflow takes a named workflow/);

		mockPi.onCall({ output: "large parallel ok" });
		const largeParallel = await makeExecutor([makeAgent("echo")]).executePublic(
			"large-parallel-task",
			{ workflow: "parallel", args: { tasks: [{ agent: "echo", task: "x".repeat(27_000) }] }, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(largeParallel.isError, undefined, largeParallel.content[0]?.text);
		assert.match(largeParallel.content[0]?.text ?? "", /large parallel ok/);
	});

	it("executes the ```js workflow block from the reply that issued the call", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "reply workflow" });
		const ctx = makeMinimalCtx(tempDir);
		const reply = {
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Plan:\n```js workflow\nconst child = await runs.run(\"main\", { agent: \"echo\", task: args.task });\nreturn { task: args.task, child: child.output };\n```" },
					{ type: "toolCall", id: "call-reply", name: "subagent", arguments: { workflow: true } },
				],
			},
		};
		const result = await makeExecutor([makeAgent("echo")]).executePublic(
			"call-reply",
			{ workflow: true, args: { task: "from reply" }, async: false },
			new AbortController().signal,
			undefined,
			{ ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: () => [reply] } },
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "reply workflow failed");
		assert.deepEqual(result.details.workflow?.value, { task: "from reply", child: "reply workflow" });
		assert.equal(mockPi.callCount(), 1);
	});

	it("treats workflow: \"true\" from MCP clients as the reply block, not a resource named 'true' (#2600)", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "reply workflow" });
		const ctx = makeMinimalCtx(tempDir);
		const reply = {
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "```js workflow\nconst child = await runs.run(\"main\", { agent: \"echo\", task: args.task });\nreturn child.output;\n```" },
					{ type: "toolCall", id: "call-string-true", name: "subagent", arguments: { workflow: "true" } },
				],
			},
		};
		const replyCtx = { ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: () => [reply] } };
		const executor = makeExecutor([makeAgent("echo")]);

		const validation = await executor.executePublic("call-string-true", { action: "validate", workflow: "true", args: { task: "from reply" } }, new AbortController().signal, undefined, replyCtx);
		assert.equal(validation.isError, undefined, validation.content[0]?.text ?? "reply workflow validation failed");

		const result = await executor.executePublic("call-string-true", { workflow: "true", args: { task: "from reply" }, async: false }, new AbortController().signal, undefined, replyCtx);
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "reply workflow failed");
		assert.equal(result.details.workflow?.value, "reply workflow");
		assert.equal(mockPi.callCount(), 1);
	});

	it("tags each foreground workflow result with its child run id", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "first" });
		mockPi.onCall({ output: "second" });
		const result = await makeExecutor([makeAgent("echo")]).execute(
			"workflow-result-run-ids",
			{
				async: false,
				workflowScript: `const a = await runs.run("a", { agent: "echo", task: "A" }); const b = await runs.run("b", { agent: "echo", task: "B" }); return { a: a.runId, b: b.runId };`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		const value = result.details.workflow?.value as { a?: string; b?: string };
		assert.ok(value.a && value.b && value.a !== value.b);
		assert.deepEqual(result.details.results.map((entry) => ({ key: entry.workflowKey, runId: entry.runId })), [{ key: "a", runId: value.a }, { key: "b", runId: value.b }]);
	});

	it("executes a workflow loaded from a script path", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		fs.writeFileSync(path.join(tempDir, "workflow.js"), `return runs.run("main", { agent: "echo", task: "from file" });`);
		mockPi.onCall({ output: "loaded workflow" });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.executePublic(
			"file-execution",
			{ async: false, workflow: path.join(tempDir, "workflow.js"), preflight: { version: 1, coverage: "complete", lanes: [{ key: "main", mode: "mutation" }] } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "file workflow failed");
		assert.deepEqual(result.details.preflight, { version: 1, coverage: "complete", lanes: [{ key: "main", mode: "mutation" }] });
		assert.deepEqual(result.details.workflow?.args, {});
		assert.equal(result.details.workflow?.argsDigest, stableJsonDigest({}));
		assert.equal(mockPi.callCount(), 1);
	});

	it("passes normalized arguments to inline and file-backed workflow sandboxes with bound receipt evidence", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const script = `const child = await runs.run("main", { agent: "echo", task: args.task }); return { input: args, child: child.output };`;
		fs.writeFileSync(path.join(tempDir, "parameterized-workflow.js"), script);
		const args = { task: "from args", options: { labels: ["one"] } };
		const digests: string[] = [];

		for (const { source, invocationArgs } of [
			{ source: { workflowScript: script }, invocationArgs: args },
			{ source: { workflow: "./parameterized-workflow.js" }, invocationArgs: { options: { labels: ["one"] }, task: "from args" } },
			{ source: { workflowScript: script }, invocationArgs: { task: "from args", options: { labels: ["two"] } } },
		]) {
			mockPi.onCall({ output: "parameterized workflow" });
			const result = await makeExecutor([makeAgent("echo")]).executePublic(
				"parameterized-workflow",
				{ ...source, args: invocationArgs, async: false },
				new AbortController().signal,
				undefined,
				makeMinimalCtx(tempDir),
			);

			assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
			assert.deepEqual(result.details.workflow?.value, { input: invocationArgs, child: "parameterized workflow" });
			assert.deepEqual(result.details.workflow?.args, invocationArgs);
			assert.equal(result.details.workflow?.argsDigest, stableJsonDigest(invocationArgs));
			assert.equal(result.details.workflow?.receipt?.argsDigest, stableJsonDigest(invocationArgs));
			digests.push(result.details.workflow!.argsDigest!);
		}
		assert.equal(digests[0], digests[1], "object key order must not affect the canonical digest");
		assert.notEqual(digests[1], digests[2], "nested argument changes must affect the canonical digest");
		const failed = await makeExecutor([makeAgent("echo")]).executePublic(
			"parameterized-workflow-failure",
			{ workflowScript: `throw new Error("expected failure");`, args, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(failed.isError, true);
		assert.deepEqual(failed.details.workflow?.args, args);
		assert.equal(failed.details.workflow?.receipt?.argsDigest, stableJsonDigest(args));
	});

	it("starts workflow scripts asynchronously with a portable internal run id", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "async child done" });
		const asyncJobs: SubagentState["asyncJobs"] = new Map();
		const executor = makeExecutor([makeAgent("echo", { aliases: ["helper"], defaultAsync: true })], { missions: { globalIndex: false } }, false, undefined, true, asyncJobs);
		const workflowCwd = path.join(tempDir, "workflow-cwd");
		fs.mkdirSync(workflowCwd);
		const toolCallId = "call_demo|fc_demo";
		const workflowArgs = { batch: "argument-sentinel-2233" };
		const context = makeMinimalCtx(tempDir);
		context.sessionManager.getSessionFile = () => path.join(tempDir, "parent-session.jsonl");

		const result = await executor.execute(
			toolCallId,
			{
				cwd: workflowCwd,
				args: workflowArgs,
				workflowScript: `emit("starting"); await runs.run("work", { agent: "helper", label: "Run async child", phase: "Execution", task: "Async work" }); return { answer: 42 };`,
				preflight: { version: 1, coverage: "complete", lanes: [{ key: "work", mode: "mutation", claims: ["src/work.ts"], expectedOutput: "child report" }] },
				mission: { summary: "Review the active backlog", labels: ["github-backlog", "review"] },
			},
			new AbortController().signal,
			undefined,
			context,
		);

		assert.equal(result.isError, undefined);
		assert.equal(result.details.mode, "workflow");
		assert.equal(result.details.toolCallId, toolCallId);
		assert.ok(result.details.asyncId);
		const workflowRunId = result.details.asyncId;
		assert.equal(result.details.runId, workflowRunId);
		assert.deepEqual(result.details.preflight, { version: 1, coverage: "complete", lanes: [{ key: "work", mode: "mutation", claims: ["src/work.ts"], expectedOutput: "child report" }] });
		assert.notEqual(workflowRunId, toolCallId);
		assert.match(workflowRunId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		assert.equal(path.basename(result.details.asyncDir!), workflowRunId);
		assert.equal(asyncJobs.has(workflowRunId), true);
		assert.equal(asyncJobs.get(workflowRunId)?.cwd, workflowCwd);
		assert.equal(asyncJobs.get(workflowRunId)?.sessionRoot, path.join(tempDir, ".pi/subagents", "sessions"));
		assert.deepEqual(asyncJobs.get(workflowRunId)?.preflight, { version: 1, coverage: "complete", lanes: [{ key: "work", mode: "mutation", claims: ["src/work.ts"], expectedOutput: "child report" }] });
		assert.equal(asyncJobs.has(toolCallId), false);
		assert.equal(fs.existsSync(path.join(DIRS.async, toolCallId)), false);
		assert.match(result.content[0]?.text ?? "", /Preflight: v1 · complete · 1 lane/);
		assert.match(result.content[0]?.text ?? "", /Async workflow/);
		assert.doesNotMatch(result.content[0]?.text ?? "", /argument-sentinel-2233/);
		type WorkflowStatus = { runId?: string; toolCallId?: string; cwd?: string; sessionRoot?: string; state?: string; preflight?: unknown; steps?: Array<{ agent?: string; sessionName?: string; label?: string; phase?: string; workflowKey?: string; parentWorkflowRunId?: string; async?: boolean }>; workflow?: { value?: unknown; args?: Record<string, unknown>; argsDigest?: string; emits?: unknown[]; trace?: Array<{ key?: string; agent?: string; label?: string; phase?: string; state?: string }> } };
		const status = await waitForAsyncState(
			workflowRunId,
			(candidate) => ["complete", "failed", "partial", "paused", "stopped", "rejected"].includes(candidate.state ?? ""),
			60_000,
		) as WorkflowStatus;
		assert.equal(status.state, "complete");
		assert.equal(status.runId, workflowRunId);
		assert.equal(status.toolCallId, toolCallId);
		assert.equal(status.cwd, workflowCwd);
		assert.equal(status.sessionRoot, path.join(tempDir, ".pi/subagents", "sessions"));
		assert.deepEqual(status.preflight, { version: 1, coverage: "complete", lanes: [{ key: "work", mode: "mutation", claims: ["src/work.ts"], expectedOutput: "child report" }] });
		const statusResult = await executor.execute(
			"status-preflight",
			{ action: "status", id: workflowRunId },
			new AbortController().signal,
			undefined,
			context,
		);
		assert.match(statusResult.content[0]?.text ?? "", /Plan: 1 lane · work/);
		assert.doesNotMatch(statusResult.content[0]?.text ?? "", /argument-sentinel-2233/);
		assert.doesNotMatch(statusResult.content[0]?.text ?? "", /key \| mode \| decision \| claims \| expected output \| independence/);
		assert.deepEqual(statusResult.details.preflight, { version: 1, coverage: "complete", lanes: [{ key: "work", mode: "mutation", claims: ["src/work.ts"], expectedOutput: "child report" }] });
		assert.equal(status.steps?.length, 1);
		assert.deepEqual(status.steps?.map(({ agent, sessionName, label, phase, workflowKey }) => ({ agent, sessionName, label, phase, workflowKey })), [
			{ agent: "echo", sessionName: "echo: Run async child", label: "Run async child", phase: "Execution", workflowKey: "work" },
		]);
		assert.ok(status.steps?.every((step) => step.parentWorkflowRunId === workflowRunId));
		assert.equal(status.steps?.[0]?.async, true);
		assert.deepEqual(status.workflow?.value, { answer: 42 });
		assert.deepEqual(status.workflow?.args, workflowArgs);
		assert.equal(status.workflow?.argsDigest, stableJsonDigest(workflowArgs));
		assert.deepEqual(status.workflow?.emits, ["starting"]);
		assert.equal(mockPi.callCount(), 1);
		assert.ok(status.workflow?.trace?.some((entry) => entry.key === "work" && entry.agent === "echo" && entry.label === "Run async child" && entry.phase === "Execution" && entry.state === "completed"));
		const workflowEvents = fs.readFileSync(path.join(result.details.asyncDir!, "events.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type?: string; argsDigest?: string; trace?: Array<{ key?: string; state?: string }> });
		assert.equal(workflowEvents.find((event) => event.type === "subagent.workflow.started")?.argsDigest, stableJsonDigest(workflowArgs));
		assert.equal(workflowEvents.find((event) => event.type === "subagent.workflow.completed")?.argsDigest, stableJsonDigest(workflowArgs));
		const traceEvents = workflowEvents.filter((event) => event.type === "subagent.workflow.trace");
		assert.equal(traceEvents.length, 2);
		assert.deepEqual(traceEvents[0]?.trace?.map(({ key, state }) => ({ key, state })), [{ key: "work", state: "started" }]);
		assert.deepEqual(traceEvents[1]?.trace?.map(({ key, state }) => ({ key, state })), [
			{ key: "work", state: "started" },
			{ key: "work", state: "completed" },
		]);
		const resultPath = path.join(DIRS.results, `${workflowRunId}.json`);
		const persistedResult = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { id?: string; runId?: string; toolCallId?: string; agent?: string; cwd?: string; summary?: string; workflow?: { value?: unknown; args?: Record<string, unknown>; argsDigest?: string; receipt?: unknown }; workflowReceipt?: { path?: string; receipt?: { workflowRunId?: string; argsDigest?: string; entries?: Record<string, { key?: string; agent?: string; latestRunId?: string; resumability?: { state?: string; reason?: string }; continuation?: { runIds?: string[] } }> } }; results?: Array<{ agent?: string; sessionName?: string; workflowKey?: string; runId?: string; output?: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; turns: number } }> };
		assert.equal(persistedResult.id, workflowRunId);
		assert.equal(persistedResult.runId, workflowRunId);
		assert.equal(persistedResult.toolCallId, toolCallId);
		assert.equal(persistedResult.agent, "workflow");
		assert.equal(persistedResult.cwd, workflowCwd);
		assert.deepEqual(persistedResult.results?.map(({ agent, sessionName, workflowKey }) => ({ agent, sessionName, workflowKey })), [
			{ agent: "echo", sessionName: "echo: Run async child", workflowKey: "work" },
		]);
		assert.deepEqual(persistedResult.results?.[0]?.usage, { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.001, turns: 1 });
		assert.equal(readCall().runtime?.steerInbox, undefined, "in-process workflow children are steered through their session, not a file inbox");
		assert.equal(fs.existsSync(path.join(result.details.asyncDir!, "control", "workflow-foreground")), false);
		assert.match(persistedResult.summary ?? "", /Return: \{\n  "answer": 42\n\}/);
		assert.deepEqual(persistedResult.workflow?.value, { answer: 42 });
		assert.deepEqual(persistedResult.workflow?.args, workflowArgs);
		assert.equal(persistedResult.workflow?.argsDigest, stableJsonDigest(workflowArgs));
		assert.equal(persistedResult.workflow?.receipt, undefined, "status/result workflow projection must stay receipt-free");
		assert.equal(persistedResult.workflowReceipt?.path, path.join(result.details.asyncDir!, "workflow-receipt.json"));
		assert.equal(persistedResult.workflowReceipt?.receipt?.workflowRunId, workflowRunId);
		assert.equal(persistedResult.workflowReceipt?.receipt?.argsDigest, stableJsonDigest(workflowArgs));
		assert.equal(persistedResult.workflowReceipt?.receipt?.entries?.work?.key, "work");
		assert.equal(persistedResult.workflowReceipt?.receipt?.entries?.work?.agent, "echo");
		assert.equal(persistedResult.workflowReceipt?.receipt?.entries?.work?.latestRunId, persistedResult.results?.[0]?.runId);
		const childAsyncDir = path.join(DIRS.async, persistedResult.results?.[0]?.runId ?? "missing");
		assert.equal(fs.existsSync(childAsyncDir), true);
		assert.deepEqual(persistedResult.workflowReceipt?.receipt?.entries?.work?.continuation?.runIds, [persistedResult.results?.[0]?.runId]);
		assert.deepEqual(persistedResult.workflowReceipt?.receipt?.entries?.work?.resumability, { state: "resumable" });
		assert.deepEqual(JSON.parse(fs.readFileSync(persistedResult.workflowReceipt!.path!, "utf-8")), persistedResult.workflowReceipt?.receipt);
		assert.equal(fs.existsSync(path.join(DIRS.results, `${toolCallId}.json`)), false);
		fs.rmSync(result.details.asyncDir!, { recursive: true, force: true });
		fs.rmSync(resultPath, { force: true });
		fs.rmSync(childAsyncDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
	});

	it("flushes async workflow assembly after cleanup once children are terminal", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "child output" });
		const asyncJobs: SubagentState["asyncJobs"] = new Map();
		const workflowControllers = new Map<string, AbortController>();
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, asyncJobs, workflowControllers);
		const started = await executor.execute(
			`workflow-reload-assembly-${Date.now()}`,
			{
				async: true,
				mission: false,
				workflowScript: `const child = await runs.run("work", { agent: "echo", task: "Finish child" }); let checksum = 0; for (let index = 0; index < 100000000; index += 1) checksum = (checksum + index) % 97; return { phase: "assembled", output: child.output, checksum };`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(started.isError, undefined, started.content[0]?.text ?? "workflow launch failed");
		const workflowRunId = started.details.asyncId;
		assert.ok(workflowRunId);
		const asyncDir = started.details.asyncDir;
		assert.ok(asyncDir);
		const statusPath = path.join(asyncDir, "status.json");
		let childCompleted = false;
		for (let attempt = 0; attempt < 500; attempt += 1) {
			const status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as { workflow?: { trace?: Array<{ key?: string; state?: string }> } };
			childCompleted = status.workflow?.trace?.some((entry) => entry.key === "work" && entry.state === "completed") ?? false;
			if (childCompleted) break;
			await new Promise((resolve) => setTimeout(resolve, 2));
		}
		assert.equal(childCompleted, true, "expected the child to settle before simulating session cleanup");
		const controller = workflowControllers.get(workflowRunId);
		assert.ok(controller, "expected a live workflow controller before simulated cleanup");
		controller.abort(runtimeReplacedAbortReason());
		workflowControllers.clear();
		asyncJobs.clear();

		let finalStatus: { state?: string; workflow?: { value?: unknown } } = {};
		for (let attempt = 0; attempt < 500; attempt += 1) {
			finalStatus = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as typeof finalStatus;
			if (finalStatus.state === "complete" || finalStatus.state === "failed" || finalStatus.state === "stopped") break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(finalStatus.state, "complete");
		assert.deepEqual(finalStatus.workflow?.value, { phase: "assembled", output: "child output", checksum: 39 });
		const resultPath = path.join(DIRS.results, `${workflowRunId}.json`);
		const result = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { state?: string; workflow?: { value?: unknown } };
		assert.equal(result.state, "complete");
		assert.deepEqual(result.workflow?.value, finalStatus.workflow?.value);
		fs.rmSync(asyncDir, { recursive: true, force: true });
		fs.rmSync(resultPath, { force: true });
	});

	describe("saving an async workflow's launch", () => {
		const skip = !createSubagentExecutor ? "executor not importable" : undefined;
		const readLaunch = (runId: string) => JSON.parse(fs.readFileSync(path.join(runLaunchDir(DIRS.async, runId), "launch.json"), "utf-8"));
		const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
		const launchAndSettle = async (executor: ReturnType<typeof makeExecutor>, id: string, params: Record<string, unknown>, ctx = makeMinimalCtx(tempDir)) => {
			const started = await executor.executePublic(id, { async: true, mission: false, ...params }, new AbortController().signal, undefined, ctx);
			assert.equal(started.isError, undefined, started.content[0]?.text ?? "workflow launch failed");
			const runId = started.details.asyncId!;
			await waitForAsyncState(runId, (status) => status.state === "complete", 15_000);
			await waitForAsyncResultFile(runId, 15_000);
			return runId;
		};

		it("saves a raw script inline with an absolute cwd and without per-run fields", { timeout: 30_000, skip }, async () => {
			const script = "return args;";
			const cwd = path.join(tempDir, "sub");
			fs.mkdirSync(cwd);
			// An interrupted run of the same script to reuse, so reuseFrom is accepted.
			const sourceId = `launch-source-${Date.now().toString(36)}`;
			fs.mkdirSync(path.join(DIRS.async, sourceId), { recursive: true });
			fs.writeFileSync(path.join(DIRS.async, sourceId, "status.json"), JSON.stringify({
				runId: sourceId, sessionId: "session-123", mode: "workflow", state: "failed", startedAt: 1, endedAt: 2, cwd,
				workflow: { trace: [], emits: [], console: [], scriptDigest: sha256(script), stopCause: "runtime-replaced" },
			}));
			const runId = await launchAndSettle(makeExecutor([makeAgent("echo")]), "launch-raw", {
				workflowScript: script, args: { n: 1 }, cwd: "sub", reuseFrom: sourceId, scheduleOrigin: { id: "schedule-1" }, resumeOrigin: { sourceRunId: sourceId, attempt: 1 },
			});
			assert.deepEqual(readLaunch(runId), {
				version: 2,
				sessionId: "session-123",
				source: "script",
				params: { async: true, mission: false, workflowScript: script, args: { n: 1 }, cwd },
				scriptDigest: sha256(script),
			});
		});

		it("saves the reply's workflow block inline", { timeout: 30_000, skip }, async () => {
			const block = "return { task: args.task };";
			const ctx = makeMinimalCtx(tempDir);
			const reply = { type: "message", message: { role: "assistant", content: [
				{ type: "text", text: `\`\`\`js workflow\n${block}\n\`\`\`` },
				{ type: "toolCall", id: "launch-reply", name: "subagent", arguments: { workflow: true } },
			] } };
			const runId = await launchAndSettle(makeExecutor([makeAgent("echo")]), "launch-reply", { workflow: true, args: { task: "t" } }, { ...ctx, sessionManager: { ...ctx.sessionManager, getBranch: () => [reply] } });
			const launch = readLaunch(runId);
			assert.equal(launch.source, "script");
			assert.equal(launch.params.workflow, undefined);
			assert.equal(launch.params.workflowScript, block);
			assert.equal(launch.scriptDigest, sha256(block));
		});

		it("saves a named resource by name and args, not its script", { timeout: 30_000, skip }, async () => {
			const ctx = makeMinimalCtx(tempDir);
			const script = "return args.x;";
			const registration = registerWorkflowResource({ sessionId: ctx.sessionManager.getSessionId(), definition: { name: "test.launch", version: 1, resolve: () => ({ script }) } });
			try {
				const runId = await launchAndSettle(makeExecutor([makeAgent("echo")]), "launch-resource", { workflow: "test.launch", args: { x: 2 } }, ctx);
				assert.deepEqual(readLaunch(runId), {
					version: 2,
					sessionId: "session-123",
					source: "resource",
					params: { async: true, mission: false, workflow: "test.launch", args: { x: 2 }, cwd: tempDir },
					scriptDigest: sha256(script),
				});
			} finally { registration.dispose(); }
		});

		it("saves a launch made outside the tool (schedule ticks, delegation) as internal, without params", { timeout: 30_000, skip }, async () => {
			const started = await makeExecutor([makeAgent("echo")]).execute("launch-internal", { workflowScript: "return 1;", async: true, mission: false }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			const runId = started.details.asyncId!;
			await waitForAsyncState(runId, (status) => status.state === "complete", 15_000);
			assert.deepEqual(readLaunch(runId), { version: 2, sessionId: "session-123", source: "internal", scriptDigest: sha256("return 1;") });
		});

		it("fails the launch and frees its capacity slot when the launch cannot be saved", { timeout: 30_000, skip }, async (t) => {
			const ctx = makeMinimalCtx(tempDir);
			ctx.sessionManager.getSessionId = () => `launch-capacity-${Date.now().toString(36)}`;
			const executor = makeExecutor([makeAgent("echo")], { maxActiveAsyncRunsPerSession: 1 });
			const originalRenameSync = fsDefault.renameSync;
			t.mock.method(fsDefault, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
				if (path.basename(String(to)) === "launch.json") throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
				return originalRenameSync(from, to);
			}) as typeof fsDefault.renameSync);
			syncBuiltinESMExports();
			let failed: Awaited<ReturnType<typeof executor.executePublic>>;
			try {
				failed = await executor.executePublic("launch-unsaved", { workflowScript: "return 1;", async: true, mission: false }, new AbortController().signal, undefined, ctx);
			} finally {
				t.mock.restoreAll();
				syncBuiltinESMExports();
			}
			assert.equal(failed.isError, true);
			assert.match(failed.content[0]?.text ?? "", /^Failed to create async workflow storage: no space left/);
			// The only slot was released, so the next launch is admitted.
			await launchAndSettle(executor, "launch-after-unsaved", { workflowScript: "return 2;" }, ctx);
		});

		it("fails a relaunch and frees its capacity slot when its claim on the stopped run cannot be written", { timeout: 30_000, skip }, async (t) => {
			const script = "return 3;";
			const ctx = makeMinimalCtx(tempDir);
			ctx.sessionManager.getSessionId = () => `claim-capacity-${Date.now().toString(36)}`;
			const sourceId = `claim-source-${Date.now().toString(36)}`;
			fs.mkdirSync(path.join(DIRS.async, sourceId), { recursive: true });
			fs.writeFileSync(path.join(DIRS.async, sourceId, "status.json"), JSON.stringify({
				runId: sourceId, sessionId: "session-other", mode: "workflow", state: "failed", startedAt: 1, endedAt: 2, cwd: tempDir,
				workflow: { trace: [], emits: [], console: [], scriptDigest: sha256(script), stopCause: "runtime-replaced" },
			}));
			const executor = makeExecutor([makeAgent("echo")], { maxActiveAsyncRunsPerSession: 1 });
			const originalWriteFileSync = fsDefault.writeFileSync;
			t.mock.method(fsDefault, "writeFileSync", ((file: fs.PathOrFileDescriptor, ...rest: [string | NodeJS.ArrayBufferView, fs.WriteFileOptions?]) => {
				if (path.basename(String(file)).startsWith("resumed-by.")) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
				return originalWriteFileSync(file, ...rest);
			}) as typeof fsDefault.writeFileSync);
			syncBuiltinESMExports();
			let failed: Awaited<ReturnType<typeof executor.executePublic>>;
			try {
				failed = await executor.executePublic("claim-unwritten", { workflowScript: script, reuseFrom: sourceId, async: true, mission: false }, new AbortController().signal, undefined, ctx);
			} finally {
				t.mock.restoreAll();
				syncBuiltinESMExports();
			}
			assert.equal(failed.isError, true);
			assert.match(failed.content[0]?.text ?? "", /^Failed to create async workflow storage: no space left/);
			assert.deepEqual(fs.readdirSync(path.join(DIRS.async, sourceId)), ["status.json"], "no claim is left");
			// The only slot was released, so the next launch is admitted.
			await launchAndSettle(executor, "launch-after-unclaimed", { workflowScript: "return 4;" }, ctx);
		});
	});

	describe("a background launch that fails after taking its capacity slot", () => {
		const skip = !createSubagentExecutor ? "executor not importable" : undefined;
		const failures = [
			{ step: "its nested route cannot be created", method: "mkdirSync", fails: (target: string) => target.startsWith(NESTED_EVENTS_DIR) },
			// The slot exists, so this is the count right after the acquire.
			{ step: "the capacity count after it cannot be read", method: "readdirSync", fails: (target: string, poolDir: string) => target === poolDir && fs.existsSync(path.join(poolDir, "slot-0")) },
		] as const;
		for (const failure of failures) {
			it(`gives the slot back when ${failure.step}`, { skip }, async (t) => {
				const sessionId = `capacity-${failure.method}-${Date.now().toString(36)}`;
				const poolDir = path.join(ACTIVE_ASYNC_CAPACITY_DIR, activeAsyncCapacitySessionKey(sessionId));
				const ctx = makeMinimalCtx(tempDir);
				ctx.sessionManager.getSessionId = () => sessionId;
				const executor = makeExecutor([makeAgent("echo")], { maxActiveAsyncRunsPerSession: 1 });
				const original = fsDefault[failure.method] as (...args: unknown[]) => unknown;
				let failed = false;
				t.mock.method(fsDefault, failure.method, ((target: fs.PathLike, ...rest: unknown[]) => {
					if (!failed && failure.fails(String(target), poolDir)) {
						failed = true;
						throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
					}
					return original(target, ...rest);
				}) as never);
				syncBuiltinESMExports();
				const previousDepth = process.env.PI_SUBAGENT_DEPTH;
				process.env.PI_SUBAGENT_DEPTH = "0";
				let outcome: string;
				try {
					outcome = await executor.execute("capacity-failure", { agent: "echo", task: "Never starts", async: true }, new AbortController().signal, undefined, ctx)
						.then((result) => result.content[0]?.text ?? "", (error: Error) => error.message);
				} finally {
					t.mock.restoreAll();
					syncBuiltinESMExports();
					if (previousDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
					else process.env.PI_SUBAGENT_DEPTH = previousDepth;
				}
				try {
					assert.match(outcome, /too many open files/);
					assert.deepEqual(getActiveAsyncCapacitySnapshot(sessionId, 1), { used: 0, limit: 1 });
				} finally {
					fs.rmSync(poolDir, { recursive: true, force: true });
				}
			});
		}
	});

	describe("relaunching a runtime-replaced workflow", () => {
		const terminalStates = ["complete", "failed", "partial", "paused", "stopped", "rejected"];
		// SAFETY: the executor and runner write these status.json files from AsyncStatus values.
		const readStatusFile = (runId: string) => JSON.parse(fs.readFileSync(path.join(DIRS.async, runId, "status.json"), "utf-8")) as AsyncStatus;
		const setup = (config: Record<string, unknown> = {}) => {
			const workflowControllers = new Map<string, AbortController>();
			const executor = makeExecutor([makeAgent("echo"), makeAgent("bg", { defaultAsync: true })], config, false, undefined, true, new Map(), workflowControllers, undefined, undefined, undefined, undefined, () => {});
			const start = (params: Record<string, unknown>, sessionId?: string) => {
				const ctx = makeMinimalCtx(tempDir);
				if (sessionId) ctx.sessionManager.getSessionId = () => sessionId;
				return executor.execute(`workflow-reuse-${Date.now()}-${Math.random().toString(16).slice(2)}`, { async: true, mission: false, ...params }, new AbortController().signal, undefined, ctx);
			};
			const launch = async (params: Record<string, unknown>, sessionId?: string): Promise<string> => {
				const started = await start(params, sessionId);
				assert.equal(started.isError, undefined, started.content[0]?.text ?? "workflow launch failed");
				return started.details.asyncId!;
			};
			const waitFor = async (runId: string, predicate: (status: AsyncStatus) => boolean) => {
				await waitForAsyncState(runId, () => predicate(readStatusFile(runId)), 30_000);
				return readStatusFile(runId);
			};
			const settled = async (runId: string) => {
				const status = await waitFor(runId, (candidate) => terminalStates.includes(candidate.state));
				await waitForAsyncResultFile(runId, 30_000);
				return status;
			};
			const stopWhenStage2Starts = async (runId: string, reason: Error, ready = (status: AsyncStatus) => status.workflow?.trace.some((entry) => entry.key === "stage2" && entry.state === "started") ?? false) => {
				await waitFor(runId, ready);
				workflowControllers.get(runId)!.abort(reason);
				return await settled(runId);
			};
			const stopAction = (target: { id: string } | { dir: string }, sessionId?: string, extra: { drain?: boolean; childId?: string } = {}) => {
				const ctx = makeMinimalCtx(tempDir);
				if (sessionId) ctx.sessionManager.getSessionId = () => sessionId;
				return executor.execute(`workflow-stop-${Date.now()}`, { action: "stop", ...target, ...extra }, new AbortController().signal, undefined, ctx);
			};
			return { start, launch, waitFor, settled, stopWhenStage2Starts, stopAction };
		};
		const resultFileText = (runId: string) => fs.readFileSync(path.join(DIRS.results, `${runId}.json`), "utf-8");
		// What a killed Pi leaves behind for a live run: status still `running` under a pid that is gone,
		// the child journal as written so far, and the active-run marker. The copy belongs to `sessionId`.
		const crashedCopy = (sourceRunId: string, sessionId: string) => {
			const runId = `crashed-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
			const asyncDir = path.join(DIRS.async, runId);
			const { toolCallId: _toolCallId, ...status } = readStatusFile(sourceRunId);
			assert.equal(status.state, "running");
			const exitedPid = spawnSync(process.execPath, ["-e", ""]).pid;
			assert.ok(exitedPid);
			fs.mkdirSync(asyncDir, { recursive: true });
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ ...status, runId, sessionId, pid: exitedPid }));
			fs.copyFileSync(path.join(DIRS.async, sourceRunId, "workflow-children.jsonl"), path.join(asyncDir, "workflow-children.jsonl"));
			updateActiveRunIndex(asyncDir, "running");
			return runId;
		};
		// Session start for the reopened session reconciles its active runs (restoreActiveJobs → listAsyncRuns).
		const reopenSession = (sessionId: string) => listAsyncRuns(DIRS.async, { states: ["queued", "running"], sessionId, resultsDir: DIRS.results });
		const stage2Started = (status: AsyncStatus) => status.workflow?.trace.some((entry) => entry.key === "stage2" && entry.state === "started") ?? false;

		it("reuses a crashed workflow's finished stage through reuseFrom and after its session reopens, across two crashes", { timeout: 90_000, skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `owner-exited-twice-${Date.now()}`;
			const script = `const first = await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); const second = await runs.run("stage2", { agent: "echo", task: "Stage two ${nonce}" }); return { first: first.output, second: second.output, reused: first.reused === true };`;
			const args = { nonce };
			const donorSession = `session-donor-${nonce}`;
			const secondCrashSession = `session-second-crash-${nonce}`;
			const { launch, waitFor, settled, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, hangUntilAbort: true });
			const donorId = await launch({ workflowScript: script, args }, donorSession);
			await waitFor(donorId, stage2Started);
			const firstCrashId = crashedCopy(donorId, `session-first-crash-${nonce}`);
			await stopWhenStage2Starts(donorId, new Error("Stopped by user."));
			const callsAfterFirstCrash = mockPi.callCount();

			// From another session, and without reopening the crashed one: reuseFrom reconciles the run itself.
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, hangUntilAbort: true });
			const firstRelaunchId = await launch({ workflowScript: script, args, reuseFrom: firstCrashId }, donorSession);
			const firstRelaunch = await waitFor(firstRelaunchId, stage2Started);
			assert.equal(firstRelaunch.workflow?.reusedFrom, firstCrashId);
			assert.equal(readStatusFile(firstCrashId).workflow?.stopCause, "owner-exited");
			const secondCrashId = crashedCopy(firstRelaunchId, secondCrashSession);
			await stopWhenStage2Starts(firstRelaunchId, new Error("Stopped by user."));
			assert.equal(mockPi.callCount(), callsAfterFirstCrash + 1, "the first relaunch launched only stage2");

			reopenSession(secondCrashSession);
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, output: "stage two done" });
			const third = await settled(await launch({ workflowScript: script, args }, secondCrashSession));
			assert.equal(third.state, "complete", third.error);
			assert.equal(third.workflow?.reusedFrom, secondCrashId);
			assert.deepEqual(third.workflow?.value, { first: "stage one done", second: "stage two done", reused: true });
			assert.equal(mockPi.callCount(), callsAfterFirstCrash + 2, "stage1 never launches again");
		});

		it("keeps the stopped workflow resumable after the same script runs in another cwd", { timeout: 60_000, skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `relaunch-cwd-${Date.now()}`;
			const sessionId = `session-${nonce}`;
			const other = fs.mkdtempSync(path.join(tempDir, "other-"));
			const script = `const scan = await runs.run("scan", { agent: "echo", task: "Inspect ${nonce}" }); const review = await runs.run("review", { agent: "echo", task: "Review ${nonce} " + scan.output }); return [scan.output, review.output];`;
			const { launch, settled, stopWhenStage2Starts } = setup();
			const initialCalls = mockPi.callCount();
			mockPi.onCall({ matchArgIncludes: `Inspect ${nonce}`, output: "original" });
			mockPi.onCall({ matchArgIncludes: `Review ${nonce} original`, hangUntilAbort: true });
			const sourceId = await launch({ workflowScript: script }, sessionId);
			assert.equal((await stopWhenStage2Starts(sourceId, runtimeReplacedAbortReason(), () => mockPi.callCount() === initialCalls + 2)).workflow?.stopCause, "runtime-replaced");

			mockPi.onCall({ matchArgIncludes: `Inspect ${nonce}`, output: "other" });
			mockPi.onCall({ matchArgIncludes: `Review ${nonce} other`, output: "reviewed other" });
			const done = await settled(await launch({ workflowScript: script, cwd: other }, sessionId));
			assert.equal(done.state, "complete", done.error);
			assert.deepEqual(done.workflow?.value, ["other", "reviewed other"]);
			assert.equal(done.workflow?.reusedFrom, undefined);

			const before = mockPi.callCount();
			mockPi.onCall({ matchArgIncludes: `Review ${nonce} original`, output: "reviewed original" });
			const original = await settled(await launch({ workflowScript: script }, sessionId));
			assert.equal(original.workflow?.reusedFrom, sourceId);
			assert.deepEqual(original.workflow?.value, ["original", "reviewed original"]);
			assert.equal(mockPi.callCount(), before + 1, "only the original review needs to run");
		});

		it("records the stop cause and script digest, then reuses the finished stage on relaunch", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `reuse-${Date.now()}`;
			const script = `const first = await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); const second = await runs.run("stage2", { agent: "echo", task: "Stage two ${nonce}" }); return { first: first.output, second: second.output, reused: first.reused === true };`;
			const args = { nonce };
			const { launch, settled, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, hangUntilAbort: true });
			const firstId = await launch({ workflowScript: script, args });
			const stopped = await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason());
			assert.equal(stopped.state, "stopped");
			assert.equal(stopped.workflow?.stopCause, "runtime-replaced");
			assert.equal(stopped.workflow?.scriptDigest, createHash("sha256").update(script).digest("hex"));
			assert.equal(stopped.steps?.find((step) => step.workflowKey === "stage2")?.status, "stopped", "a foreground child cut by the replacement is stopped");
			const stopSummary = (JSON.parse(resultFileText(firstId)) as { summary?: string }).summary ?? "";
			assert.ok(stopSummary.endsWith("Async children that were still running keep running, and finished children are kept."), stopSummary);
			const stage1RunId = stopped.steps?.find((step) => step.workflowKey === "stage1")?.runId;
			assert.ok(stage1RunId);
			const callsAfterStop = mockPi.callCount();

			for (const variant of [{ workflowScript: script, args: { nonce, changed: true } }, { workflowScript: `${script}\n// changed`, args }]) {
				mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one again" });
				mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, output: "stage two done" });
				const status = await settled(await launch(variant));
				assert.equal(status.state, "complete");
				assert.equal(status.workflow?.reusedFrom, undefined);
			}
			assert.equal(mockPi.callCount(), callsAfterStop + 4, "different args or script must launch every child");

			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, output: "stage two done" });
			const relaunched = await settled(await launch({ workflowScript: script, args }));
			assert.equal(relaunched.state, "complete");
			assert.equal(mockPi.callCount(), callsAfterStop + 5, "only stage2 launches");
			assert.equal(relaunched.workflow?.reusedFrom, firstId);
			assert.deepEqual(relaunched.workflow?.value, { first: "stage one done", second: "stage two done", reused: true });
			assert.deepEqual(relaunched.steps?.map(({ workflowKey, runId, reused, async }) => ({ workflowKey, runId: workflowKey === "stage1" ? runId : undefined, reused, async })), [
				{ workflowKey: "stage1", runId: stage1RunId, reused: true, async: false },
				{ workflowKey: "stage2", runId: undefined, reused: undefined, async: false },
			]);
			assert.ok(relaunched.workflow?.trace.some((entry) => entry.key === "stage1" && entry.state === "completed" && entry.reused === true));
		});

		it("relaunches failed children, and a user stop records no stop cause and ends reuse", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `reuse-failed-${Date.now()}`;
			const script = `let first = null; try { first = await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); } catch {} const second = await runs.run("stage2", { agent: "echo", task: "Stage two ${nonce}" }); return { first: first?.output ?? null, second: second.output };`;
			const args = { nonce };
			const { launch, settled, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, exitCode: 1, stderr: "stage one broke" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, hangUntilAbort: true });
			const firstId = await launch({ workflowScript: script, args });
			assert.equal((await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason())).workflow?.stopCause, "runtime-replaced");
			const callsAfterStop = mockPi.callCount();

			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one fixed" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, hangUntilAbort: true });
			const secondId = await launch({ workflowScript: script, args });
			const userStopped = await stopWhenStage2Starts(secondId, new Error("Stopped by user."));
			assert.equal(mockPi.callCount(), callsAfterStop + 2, "the failed stage1 launches again");
			assert.equal(userStopped.workflow?.reusedFrom, firstId);
			assert.equal(userStopped.workflow?.stopCause, undefined);
			assert.doesNotMatch(resultFileText(secondId), /same workflow script with the same args/);

			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one fixed" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, output: "stage two done" });
			const third = await settled(await launch({ workflowScript: script, args }));
			assert.equal(third.state, "complete");
			assert.equal(third.workflow?.reusedFrom, undefined, "the newest same-script run was user-stopped");
			assert.equal(mockPi.callCount(), callsAfterStop + 4);
		});

		const awaitedStage2Ready = (status: AsyncStatus) => Boolean(status.steps?.find((step) => step.workflowKey === "stage2" && step.async === true)?.runId);

		it("keeps a running awaited async child alive and re-attaches to it on relaunch", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `reattach-${Date.now()}`;
			const release = path.join(tempDir, `${nonce}.release`);
			const script = `const first = await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); const second = await runs.run("stage2", { agent: "bg", task: "Stage two ${nonce}" }); const third = await runs.run("stage3", { agent: "echo", task: "Stage three ${nonce}" }); return { first: first.output, second: second.output, secondReused: second.reused === true, third: third.output };`;
			const args = { nonce };
			const { launch, waitFor, settled, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, waitForPath: release, output: "stage two done" });
			const callsBefore = mockPi.callCount();
			const firstId = await launch({ workflowScript: script, args });
			const stopped = await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason(), awaitedStage2Ready);
			assert.equal(stopped.workflow?.stopCause, "runtime-replaced");
			const stage2RunId = stopped.steps?.find((step) => step.workflowKey === "stage2")?.runId;
			assert.ok(stage2RunId);
			assert.equal(stopped.steps?.find((step) => step.workflowKey === "stage2")?.status, "running", "the stopped workflow keeps showing its still-running async child as running");
			assert.equal(stopped.workflowChildren?.children.find((row) => row.childId === "stage2")?.state, "running");
			assert.equal(stopped.workflowChildren?.children.find((row) => row.childId === "stage2")?.runId, stage2RunId);
			const receipt = JSON.parse(fs.readFileSync(stopped.workflowReceiptPath!, "utf-8")) as { workflowChildren?: AsyncStatus["workflowChildren"] };
			assert.equal(receipt.workflowChildren?.children.find((row) => row.childId === "stage2")?.state, "running");
			const workflowEvents = fs.readFileSync(path.join(DIRS.async, firstId, "events.jsonl"), "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type?: string; childId?: string; status?: string });
			assert.equal(workflowEvents.some((event) => event.type === "subagent.child-status" && event.childId === "stage2" && event.status === "stopped"), false, "no stopped event for a child that keeps running");
			for (const deadline = Date.now() + 15_000; mockPi.callCount() < callsBefore + 2 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(mockPi.callCount(), callsBefore + 2, "the awaited child's runner starts its prompt after the abort");
			assert.equal(readStatusFile(stage2RunId).state, "running", "a runtime-replaced abort must not stop the awaited child");

			mockPi.onCall({ matchArgIncludes: `Stage three ${nonce}`, output: "stage three done" });
			const relaunchId = await launch({ workflowScript: script, args });
			await waitFor(relaunchId, (status) => status.workflow?.trace.some((entry) => entry.key === "stage2" && entry.state === "started") ?? false);
			fs.writeFileSync(release, "go");
			const relaunched = await settled(relaunchId);
			assert.equal(relaunched.state, "complete", relaunched.error);
			assert.equal(mockPi.callCount(), callsBefore + 3, "only stage3 launches after the relaunch");
			assert.equal(relaunched.workflow?.reusedFrom, firstId);
			assert.deepEqual(relaunched.workflow?.value, { first: "stage one done", second: "stage two done", secondReused: true, third: "stage three done" });
			assert.deepEqual(relaunched.steps?.map(({ workflowKey, reused, async }) => ({ workflowKey, reused, async })), [
				{ workflowKey: "stage1", reused: true, async: false },
				{ workflowKey: "stage2", reused: true, async: true },
				{ workflowKey: "stage3", reused: undefined, async: false },
			]);
			assert.equal(relaunched.steps?.[1]?.runId, stage2RunId);
			assert.deepEqual(relaunched.steps?.map(({ workflowKey, tokens, turnCount }) => ({ workflowKey, total: tokens?.total, turnCount })), [
				{ workflowKey: "stage1", total: 150, turnCount: 1 },
				{ workflowKey: "stage2", total: 150, turnCount: 1 },
				{ workflowKey: "stage3", total: 150, turnCount: 1 },
			]);
			assert.equal(fs.existsSync(path.join(DIRS.async, stage2RunId, "workflow-result.json")), false, "the relaunch consumes the awaited result like the normal path");
		});

		it("holds a relaunch's capacity slot while its re-attached child runs and releases it once the child ends", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `reattach-capacity-${Date.now()}`;
			const sessionId = `session-${nonce}`;
			const release = path.join(tempDir, `${nonce}.release`);
			const script = `await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); await runs.run("stage2", { agent: "bg", task: "Stage two ${nonce}" });`;
			const args = { nonce };
			const { launch, stopWhenStage2Starts } = setup({ maxActiveAsyncRunsPerSession: 4 });
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, waitForPath: release, output: "stage two done" });
			const firstId = await launch({ workflowScript: script, args }, sessionId);
			const stage2RunId = (await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason(), awaitedStage2Ready)).steps?.find((step) => step.workflowKey === "stage2")?.runId;
			assert.ok(stage2RunId);

			const relaunchId = await launch({ workflowScript: script, args }, sessionId);
			const journalPath = path.join(DIRS.async, relaunchId, "workflow-children.jsonl");
			const relaunched = await stopWhenStage2Starts(relaunchId, runtimeReplacedAbortReason(), () => fs.existsSync(journalPath) && fs.readFileSync(journalPath, "utf-8").includes(`"runId":"${stage2RunId}"`));
			assert.deepEqual(relaunched.steps?.map(({ workflowKey, status, async }) => ({ workflowKey, status, async })), [
				{ workflowKey: "stage1", status: "completed", async: false },
				{ workflowKey: "stage2", status: "running", async: true },
			]);
			assert.equal(relaunched.steps?.[1]?.runId, stage2RunId);
			assert.equal(getActiveAsyncCapacitySnapshot(sessionId, 4).used, 2, "both stopped workflows wait for the still-running child");

			fs.writeFileSync(release, "go");
			await waitForAsyncState(stage2RunId, (status) => status.state === "complete", 30_000);
			for (const deadline = Date.now() + 10_000; getActiveAsyncCapacitySnapshot(sessionId, 4).used > 0 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));
			assert.deepEqual(getActiveAsyncCapacitySnapshot(sessionId, 4), { used: 0, limit: 4 });
		});

		it("lets only one relaunch continue a stopped run and refuses the others before taking capacity", { timeout: 60_000, skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `claim-refusal-${Date.now()}`;
			const sessionId = `session-${nonce}`;
			const release = path.join(tempDir, `${nonce}.release`);
			const script = `await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); await runs.run("stage2", { agent: "bg", task: "Stage two ${nonce}" });`;
			const args = { nonce };
			const { start, launch, settled, stopWhenStage2Starts } = setup({ maxActiveAsyncRunsPerSession: 4 });
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, waitForPath: release, output: "stage two done" });
			const firstId = await launch({ workflowScript: script, args }, sessionId);
			await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason(), awaitedStage2Ready);

			// The same-session relaunch re-attaches the running stage2 and holds the claim while it runs.
			const relaunchId = await launch({ workflowScript: script, args }, sessionId);
			const claim = JSON.parse(fs.readFileSync(path.join(DIRS.async, firstId, "resumed-by.1.json"), "utf-8")) as Record<string, unknown>;
			assert.deepEqual({ newRunId: claim.newRunId, trigger: claim.trigger, pid: claim.pid }, { newRunId: relaunchId, trigger: "reuse", pid: process.pid });
			const capacityBefore = getActiveAsyncCapacitySnapshot(sessionId, 4).used;

			const callsBefore = mockPi.callCount();
			for (const [params, expected] of [
				[{}, `Workflow run '${firstId}' was resumed as ${relaunchId}; wait on it or stop it.`],
				[{ reuseFrom: firstId }, `options.reuseFrom: workflow run '${firstId}' was resumed as ${relaunchId}; wait on it or stop it.`],
			] as const) {
				const refused = await start({ workflowScript: script, args, ...params }, sessionId);
				assert.equal(refused.isError, true, expected);
				assert.equal(refused.content[0]?.type === "text" ? refused.content[0].text : undefined, expected);
			}
			assert.equal(getActiveAsyncCapacitySnapshot(sessionId, 4).used, capacityBefore, "a refused relaunch takes no capacity slot");
			assert.equal(mockPi.callCount(), callsBefore, "a refused relaunch launches nothing");

			fs.writeFileSync(release, "go");
			assert.equal((await settled(relaunchId)).state, "complete");
		});

		it("marks a child stopped before it launched as not async", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `queued-stop-${Date.now()}`;
			const { launch, stopWhenStage2Starts } = setup({ globalConcurrencyLimit: 1 });
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, hangUntilAbort: true });
			const runId = await launch({ workflowScript: `await Promise.all([runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }), runs.run("stage2", { agent: "echo", task: "Stage two ${nonce}" })]);` });
			// IPC may deliver the parallel requests on separate turns. Stop only once stage2 is queued.
			const stopped = await stopWhenStage2Starts(runId, new Error("Stopped by user."), (status) => stage2Started(status) && status.steps?.find((step) => step.workflowKey === "stage1")?.async === false);
			assert.deepEqual(stopped.steps?.map(({ workflowKey, status, async }) => ({ workflowKey, status, async })), [
				{ workflowKey: "stage1", status: "stopped", async: false },
				{ workflowKey: "stage2", status: "stopped", async: false },
			]);
		});

		it("reuses another session's runtime-replaced run only when options.reuseFrom names it", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `reuse-from-${Date.now()}`;
			const script = `const first = await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce} " + (args.variant ?? "") }); const second = await runs.run("stage2", { agent: "echo", task: "Stage two ${nonce}" }); return { first: first.output, reused: first.reused === true };`;
			const successor = "session-successor";
			const { start, launch, settled, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, hangUntilAbort: true });
			const firstId = await launch({ workflowScript: script, args: { variant: "a" } });
			assert.equal((await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason())).workflow?.stopCause, "runtime-replaced");
			const callsAfterStop = mockPi.callCount();

			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one again" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, output: "stage two done" });
			const plainId = await launch({ workflowScript: script, args: { variant: "a" } }, successor);
			assert.equal((await settled(plainId)).workflow?.reusedFrom, undefined, "another session does not reuse it implicitly");
			assert.equal(mockPi.callCount(), callsAfterStop + 2);

			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, output: "stage two done" });
			const named = await settled(await launch({ workflowScript: script, args: { variant: "a", only: ["stage2"] }, reuseFrom: firstId }, successor));
			assert.equal(named.state, "complete", named.error);
			assert.equal(named.workflow?.reusedFrom, firstId);
			assert.deepEqual(named.workflow?.value, { first: "stage one done", reused: true });
			assert.equal(mockPi.callCount(), callsAfterStop + 3, "different args still reuse a child whose launch params match");

			// A stopped run is continued once, so the changed-params case needs a second stopped run.
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, hangUntilAbort: true });
			const secondSourceId = await launch({ workflowScript: script, args: { variant: "a" } }, "session-second-source");
			assert.equal((await stopWhenStage2Starts(secondSourceId, runtimeReplacedAbortReason())).workflow?.stopCause, "runtime-replaced");
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one b" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, output: "stage two done" });
			const changed = await settled(await launch({ workflowScript: script, args: { variant: "b" }, reuseFrom: secondSourceId }, successor));
			assert.deepEqual(changed.workflow?.value, { first: "stage one b", reused: false });
			assert.equal(mockPi.callCount(), callsAfterStop + 7, "a child whose launch params changed launches again");

			const otherCwd = path.join(tempDir, `${nonce}-other`);
			fs.mkdirSync(otherCwd);
			for (const [params, expected] of [
				[{ reuseFrom: "no-such-run" }, "options.reuseFrom: workflow run 'no-such-run' was not found."],
				[{ reuseFrom: `../${path.basename(DIRS.async)}/${firstId}` }, `options.reuseFrom: workflow run '../${path.basename(DIRS.async)}/${firstId}' was not found.`],
				[{ reuseFrom: plainId }, `options.reuseFrom: workflow run '${plainId}' did not stop because its session was replaced or its Pi process exited, so its children cannot be reused.`],
				[{ workflowScript: `${script}\n// changed`, reuseFrom: firstId }, `options.reuseFrom: workflow run '${firstId}' ran a different workflow script.`],
				[{ reuseFrom: firstId, cwd: otherCwd }, `options.reuseFrom: workflow run '${firstId}' ran in '${tempDir}', not '${otherCwd}'.`],
				[{ reuseFrom: firstId, async: false }, "options.reuseFrom requires an async top-level workflow."],
			] as const) {
				const result = await start({ workflowScript: script, args: { variant: "a" }, ...params }, successor);
				assert.equal(result.isError, true, expected);
				assert.equal(result.content[0]?.type === "text" ? result.content[0].text : undefined, expected);
			}
			assert.equal(mockPi.callCount(), callsAfterStop + 7, "a rejected reuseFrom launches nothing");
		});

		it("re-attaches another session's still-running child through options.reuseFrom", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `reuse-from-reattach-${Date.now()}`;
			const release = path.join(tempDir, `${nonce}.release`);
			const script = `const first = await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); const second = await runs.run("stage2", { agent: "bg", task: "Stage two ${nonce}" }); const third = await runs.run("stage3", { agent: "echo", task: "Stage three ${nonce}" }); return { second: second.output, secondReused: second.reused === true, third: third.output };`;
			const { launch, waitFor, settled, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, waitForPath: release, output: "stage two done" });
			const callsBefore = mockPi.callCount();
			const firstId = await launch({ workflowScript: script, args: { nonce } });
			const stage2RunId = (await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason(), awaitedStage2Ready)).steps?.find((step) => step.workflowKey === "stage2")?.runId;
			assert.ok(stage2RunId);
			for (const deadline = Date.now() + 15_000; mockPi.callCount() < callsBefore + 2 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));

			mockPi.onCall({ matchArgIncludes: `Stage three ${nonce}`, output: "stage three done" });
			const relaunchId = await launch({ workflowScript: script, args: { nonce }, reuseFrom: firstId }, "session-successor");
			await waitFor(relaunchId, (status) => status.workflow?.trace.some((entry) => entry.key === "stage2" && entry.state === "started") ?? false);
			fs.writeFileSync(release, "go");
			const relaunched = await settled(relaunchId);
			assert.equal(relaunched.state, "complete", relaunched.error);
			assert.equal(mockPi.callCount(), callsBefore + 3, "only stage3 launches; the running stage2 is re-attached");
			assert.equal(relaunched.workflow?.reusedFrom, firstId);
			assert.deepEqual(relaunched.workflow?.value, { second: "stage two done", secondReused: true, third: "stage three done" });
			assert.equal(relaunched.steps?.find((step) => step.workflowKey === "stage2")?.runId, stage2RunId);
		});

		it("reuses children from the whole relaunch chain, including keys the middle run never reached", { timeout: 90_000, skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `reuse-chain-${Date.now()}`;
			const release = path.join(tempDir, `${nonce}.release`);
			const longKeys = ["long1", "long2", "long3"];
			// "quick" queues behind long1 when there is one slot.
			const keys = ["long1", "quick", "long2", "long3"];
			const script = `const children = await Promise.all(${JSON.stringify(keys)}.map((key) => runs.run(key, key === "quick" ? { agent: "echo", task: "Quick ${nonce}" } : { agent: "bg", task: "Long " + key + " ${nonce}" }))); return children.map((child) => child.output);`;
			const args = { nonce };
			const { launch, waitFor, settled, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Quick ${nonce}`, output: "quick once" });
			for (const key of longKeys) mockPi.onCall({ matchArgIncludes: `Long ${key} ${nonce}`, waitForPath: release, output: `${key} finished` });
			const callsBefore = mockPi.callCount();

			// A: finishes quick, then is replaced while all three long children run.
			const firstId = await launch({ workflowScript: script, args });
			const firstReady = (status: AsyncStatus) => status.steps?.find((step) => step.workflowKey === "quick")?.status === "completed"
				&& longKeys.every((key) => Boolean(status.steps?.find((step) => step.workflowKey === key && step.async === true)?.runId));
			const first = await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason(), firstReady);
			const firstLongRunIds = longKeys.map((key) => first.steps?.find((step) => step.workflowKey === key)?.runId);
			assert.ok(firstLongRunIds.every(Boolean), JSON.stringify(first.steps));
			for (const deadline = Date.now() + 15_000; mockPi.callCount() < callsBefore + 4 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(mockPi.callCount(), callsBefore + 4);

			// B: one slot, so long1 re-attaches and holds it while quick, long2 and long3 stay queued.
			const secondId = await launch({ workflowScript: script, args, globalConcurrencyLimit: 1 });
			const secondJournal = path.join(DIRS.async, secondId, "workflow-children.jsonl");
			const journalLines = () => fs.existsSync(secondJournal) ? fs.readFileSync(secondJournal, "utf-8").split("\n").filter(Boolean) : [];
			const second = await stopWhenStage2Starts(secondId, runtimeReplacedAbortReason(), () => journalLines().length > 0);
			assert.equal(second.workflow?.stopCause, "runtime-replaced");
			assert.deepEqual(journalLines().map((line) => { const { type, key, runId } = JSON.parse(line) as { type: string; key: string; runId?: string }; return { type, key, runId }; }), [{ type: "start", key: "long1", runId: firstLongRunIds[0] }]);

			// C: relaunched from B, it finds every key through B and A and launches nothing.
			const thirdId = await launch({ workflowScript: script, args, reuseFrom: secondId }, "session-chain-successor");
			await waitFor(thirdId, (status) => longKeys.every((key) => status.steps?.some((step) => step.workflowKey === key && step.runId)));
			fs.writeFileSync(release, "go");
			const third = await settled(thirdId);
			assert.equal(third.state, "complete", third.error);
			assert.equal(mockPi.callCount(), callsBefore + 4, "C launched no child");
			assert.deepEqual(third.workflow?.value, ["long1 finished", "quick once", "long2 finished", "long3 finished"]);
			assert.deepEqual(longKeys.map((key) => third.steps?.find((step) => step.workflowKey === key)?.runId), firstLongRunIds);
			assert.equal(third.steps?.find((step) => step.workflowKey === "quick")?.reused, true);
		});

		it("stops another session's re-attached child when the user stops the options.reuseFrom relaunch", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `reuse-from-user-stop-${Date.now()}`;
			const script = `await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); await runs.run("stage2", { agent: "bg", task: "Stage two ${nonce}" });`;
			const args = { nonce };
			const { launch, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, waitForPath: path.join(tempDir, `${nonce}.never`), output: "never" });
			const firstId = await launch({ workflowScript: script, args });
			const stage2RunId = (await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason(), awaitedStage2Ready)).steps?.find((step) => step.workflowKey === "stage2")?.runId;
			assert.ok(stage2RunId);
			assert.equal(readStatusFile(stage2RunId).state, "running");

			const relaunchId = await launch({ workflowScript: script, args, reuseFrom: firstId }, "session-successor");
			const journalPath = path.join(DIRS.async, relaunchId, "workflow-children.jsonl");
			await stopWhenStage2Starts(relaunchId, new Error("Stopped by user."), () => fs.existsSync(journalPath) && fs.readFileSync(journalPath, "utf-8").includes(`"runId":"${stage2RunId}"`));
			const child = await waitForAsyncState(stage2RunId, (status) => terminalStates.includes(status.state ?? ""), 10_000);
			assert.equal(child.state, "stopped");
		});

		it("stops another session's child re-attached through the relaunch chain when the user stops a plain relaunch", { timeout: 60_000, skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `chain-user-stop-${Date.now()}`;
			const successor = `session-${nonce}`;
			const script = `await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); await runs.run("stage2", { agent: "bg", task: "Stage two ${nonce}" });`;
			const args = { nonce };
			const { launch, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, waitForPath: path.join(tempDir, `${nonce}.never`), output: "never" });
			// A runs in the default session; its stage2 child keeps running after A is replaced.
			const firstId = await launch({ workflowScript: script, args });
			const stage2RunId = (await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason(), awaitedStage2Ready)).steps?.find((step) => step.workflowKey === "stage2")?.runId;
			assert.ok(stage2RunId);
			const reattached = (runId: string) => () => {
				const journalPath = path.join(DIRS.async, runId, "workflow-children.jsonl");
				return fs.existsSync(journalPath) && fs.readFileSync(journalPath, "utf-8").includes(`"runId":"${stage2RunId}"`);
			};
			// B, in another session, re-attaches A's child through reuseFrom and is replaced too.
			const secondId = await launch({ workflowScript: script, args, reuseFrom: firstId }, successor);
			await stopWhenStage2Starts(secondId, runtimeReplacedAbortReason(), reattached(secondId));
			assert.equal(readStatusFile(stage2RunId).state, "running");

			// C relaunches in B's session without reuseFrom; the user stops it.
			const thirdId = await launch({ workflowScript: script, args }, successor);
			const third = await stopWhenStage2Starts(thirdId, new Error("Stopped by user."), reattached(thirdId));
			assert.equal(third.workflow?.reusedFrom, secondId);
			const child = await waitForAsyncState(stage2RunId, (status) => terminalStates.includes(status.state ?? ""), 10_000);
			assert.equal(child.state, "stopped");
		});

		it("launches fresh when a re-attached child fails after the reload", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `reattach-failed-${Date.now()}`;
			const release = path.join(tempDir, `${nonce}.release`);
			const script = `await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); let second = null; try { second = await runs.run("stage2", { agent: "bg", task: "Stage two ${nonce}" }); } catch {} return { second: second?.output ?? null, secondReused: second?.reused === true };`;
			const args = { nonce };
			const { launch, settled, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, waitForPath: release, exitCode: 1, stderr: "stage two broke" });
			const callsBefore = mockPi.callCount();
			const firstId = await launch({ workflowScript: script, args });
			const stage2RunId = (await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason(), awaitedStage2Ready)).steps?.find((step) => step.workflowKey === "stage2")?.runId;
			assert.ok(stage2RunId);
			for (const deadline = Date.now() + 15_000; mockPi.callCount() < callsBefore + 2 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));
			fs.writeFileSync(release, "go");
			assert.equal((await waitForAsyncState(stage2RunId, (status) => terminalStates.includes(status.state ?? ""), 30_000)).state, "failed");

			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, output: "stage two fresh" });
			const relaunched = await settled(await launch({ workflowScript: script, args }));
			assert.equal(relaunched.state, "complete", relaunched.error);
			assert.equal(mockPi.callCount(), callsBefore + 3, "the failed stage2 launches again");
			assert.deepEqual(relaunched.workflow?.value, { second: "stage two fresh", secondReused: false });
			assert.equal(relaunched.steps?.find((step) => step.workflowKey === "stage2")?.reused, undefined);
		});

		it("still stops a running awaited async child when the user stops the workflow", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `user-stop-awaited-${Date.now()}`;
			const { launch, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, waitForPath: path.join(tempDir, `${nonce}.never`), output: "never" });
			const runId = await launch({ workflowScript: `await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); await runs.run("stage2", { agent: "bg", task: "Stage two ${nonce}" });` });
			const stopped = await stopWhenStage2Starts(runId, new Error("Stopped by user."), awaitedStage2Ready);
			const stage2RunId = stopped.steps?.find((step) => step.workflowKey === "stage2")?.runId;
			assert.ok(stage2RunId);
			const child = await waitForAsyncState(stage2RunId, (status) => terminalStates.includes(status.state ?? ""), 30_000);
			assert.equal(child.state, "stopped");
		});

		it("stops the workflow and its async and foreground children when the stop action names it by id prefix or dir", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const { launch, waitFor, settled, stopAction } = setup();
			for (const form of ["prefix", "dir"] as const) {
				const nonce = `stop-action-${form}-${Date.now()}`;
				mockPi.onCall({ matchArgIncludes: `Async child ${nonce}`, waitForPath: path.join(tempDir, `${nonce}.never`), output: "never" });
				mockPi.onCall({ matchArgIncludes: `Foreground child ${nonce}`, hangUntilAbort: true });
				const runId = await launch({ workflowScript: `await Promise.all([runs.run("bg", { agent: "bg", task: "Async child ${nonce}" }), runs.run("fg", { agent: "echo", task: "Foreground child ${nonce}" })]);` });
				const running = await waitFor(runId, (status) => Boolean(status.steps?.find((step) => step.workflowKey === "bg" && step.async === true)?.runId)
					&& status.steps?.find((step) => step.workflowKey === "fg")?.status === "running");
				const bgRunId = running.steps?.find((step) => step.workflowKey === "bg")?.runId;
				assert.ok(bgRunId);

				const target = form === "prefix" ? { id: runId.slice(0, 8) } : { dir: path.join(DIRS.async, runId) };
				const foreign = await stopAction(target, "other-session");
				assert.equal(foreign.isError, true, `${form}: another session cannot stop the workflow`);
				assert.equal(readStatusFile(runId).state, "running", form);
				const result = await stopAction(target);
				assert.equal(result.isError, undefined, result.content[0]?.text);
				assert.equal(result.content[0]?.text, `Stop requested for async workflow ${runId}.`, form);
				const stopped = await settled(runId);
				assert.equal(stopped.state, "stopped", form);
				assert.equal(stopped.steps?.find((step) => step.workflowKey === "fg")?.status, "stopped", form);
				assert.doesNotMatch(resultFileText(runId), /same workflow script with the same args/, form);
				assert.equal((await waitForAsyncState(bgRunId, (status) => terminalStates.includes(status.state ?? ""), 30_000)).state, "stopped", form);
				const workflowStopRequests = path.join(DIRS.async, runId, "control", "stop-requests");
				assert.deepEqual(fs.existsSync(workflowStopRequests) ? fs.readdirSync(workflowStopRequests) : [], [], `${form}: no unread stop request is left for the in-process workflow`);
			}
		});

		it("drains a workflow: the started child finishes and the next one never launches", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `drain-${Date.now()}`;
			const release = path.join(tempDir, `${nonce}.release`);
			const { launch, waitFor, settled, stopAction } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, waitForPath: release, output: "stage one done" });
			const callsBefore = mockPi.callCount();
			const runId = await launch({ workflowScript: `await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); await runs.run("stage2", { agent: "echo", task: "Stage two ${nonce}" });` });
			await waitFor(runId, (status) => status.steps?.find((step) => step.workflowKey === "stage1")?.status === "running");
			assert.equal((await stopAction({ id: runId }, undefined, { drain: true, childId: "stage1" })).isError, true);
			const result = await stopAction({ id: runId }, undefined, { drain: true });
			assert.equal(result.content[0]?.text, `Drain requested for async workflow ${runId}: no new children will start; 1 started child(ren) will finish.`);
			assert.equal(typeof readStatusFile(runId).workflow?.drainRequestedAt, "number");
			fs.writeFileSync(release, "go");
			const drained = await settled(runId);
			assert.equal(drained.state, "stopped");
			assert.equal(drained.workflowChildren?.children.find((row) => row.childId === "stage1")?.state, "completed");
			assert.equal(mockPi.callCount(), callsBefore + 1, "stage2 never launches");
			assert.equal((await stopAction({ id: runId }, undefined, { drain: true })).isError, true, "a finished workflow cannot be drained");
		});

		it("ends with the stop reason when a full stop follows a drain", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `drain-then-stop-${Date.now()}`;
			const { launch, waitFor, settled, stopAction } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, waitForPath: path.join(tempDir, `${nonce}.never`), output: "never" });
			const runId = await launch({ workflowScript: `await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" });` });
			await waitFor(runId, (status) => status.steps?.find((step) => step.workflowKey === "stage1")?.status === "running");
			assert.equal((await stopAction({ id: runId }, undefined, { drain: true })).isError, undefined);
			assert.equal((await stopAction({ id: runId })).isError, undefined);
			const stopped = await settled(runId);
			assert.equal(stopped.state, "stopped");
			assert.match(stopped.error ?? "", /^Workflow stopped\./);
		});

		it("stops nothing when the drain request cannot be saved", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async (t) => {
			const nonce = `drain-unsaved-${Date.now()}`;
			const release = path.join(tempDir, `${nonce}.release`);
			const { launch, waitFor, settled, stopAction } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, waitForPath: release, output: "stage one done" });
			const runId = await launch({ workflowScript: `await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" });` });
			await waitFor(runId, (status) => status.steps?.find((step) => step.workflowKey === "stage1")?.status === "running");
			const statusPath = path.join(DIRS.async, runId, "status.json");
			const originalRenameSync = fsDefault.renameSync;
			t.mock.method(fsDefault, "renameSync", ((from: fs.PathLike, to: fs.PathLike) => {
				if (String(to) === statusPath) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
				return originalRenameSync(from, to);
			}) as typeof fsDefault.renameSync);
			syncBuiltinESMExports();
			let result: Awaited<ReturnType<typeof stopAction>>;
			try {
				result = await stopAction({ id: runId }, undefined, { drain: true });
			} finally {
				t.mock.restoreAll();
				syncBuiltinESMExports();
			}
			assert.equal(result.isError, true);
			assert.equal(result.content[0]?.text, `Could not save the drain request for '${runId}'; nothing was stopped. Retry, or use stop without drain.`);
			fs.writeFileSync(release, "go");
			const finished = await settled(runId);
			assert.equal(finished.state, "complete", finished.error);
			assert.equal(finished.workflow?.drainRequestedAt, undefined);
		});

		it("stops a re-attached child when the user stops the relaunched workflow", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `reattach-user-stop-${Date.now()}`;
			const script = `await runs.run("stage1", { agent: "echo", task: "Stage one ${nonce}" }); await runs.run("stage2", { agent: "bg", task: "Stage two ${nonce}" });`;
			const args = { nonce };
			const { launch, stopWhenStage2Starts } = setup();
			mockPi.onCall({ matchArgIncludes: `Stage one ${nonce}`, output: "stage one done" });
			mockPi.onCall({ matchArgIncludes: `Stage two ${nonce}`, waitForPath: path.join(tempDir, `${nonce}.never`), output: "never" });
			const firstId = await launch({ workflowScript: script, args });
			const stage2RunId = (await stopWhenStage2Starts(firstId, runtimeReplacedAbortReason(), awaitedStage2Ready)).steps?.find((step) => step.workflowKey === "stage2")?.runId;
			assert.ok(stage2RunId);
			assert.equal(readStatusFile(stage2RunId).state, "running");

			const relaunchId = await launch({ workflowScript: script, args });
			const journalPath = path.join(DIRS.async, relaunchId, "workflow-children.jsonl");
			await stopWhenStage2Starts(relaunchId, new Error("Stopped by user."), () => fs.existsSync(journalPath) && fs.readFileSync(journalPath, "utf-8").includes(`"runId":"${stage2RunId}"`));
			const child = await waitForAsyncState(stage2RunId, (status) => terminalStates.includes(status.state ?? ""), 30_000);
			assert.equal(child.state, "stopped");
		});

		it("ends the wait on a revived awaited child when the runtime is replaced, leaving its result for the relaunch", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `revived-${Date.now()}`;
			const release = path.join(tempDir, `${nonce}.release`);
			mockPi.onCall({ exitCode: 1, jsonl: [{ type: "message_end", message: { role: "assistant", content: [], model: "openai-codex/gpt-5.6-luna", stopReason: "error", errorMessage: "This operation was aborted", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } }] });
			mockPi.onCall({ waitForPath: release, output: "revived done" });
			const callsBefore = mockPi.callCount();
			const { launch, stopWhenStage2Starts } = setup();
			const runId = await launch({ workflowScript: `await runs.run("stage2", { agent: "echo", task: "Revive ${nonce}" });` });
			const stopped = await stopWhenStage2Starts(runId, runtimeReplacedAbortReason(), (status) => mockPi.callCount() >= callsBefore + 2 && Boolean(status.steps?.find((step) => step.workflowKey === "stage2")?.async));
			assert.equal(stopped.workflow?.stopCause, "runtime-replaced");
			const revivedId = stopped.steps?.find((step) => step.workflowKey === "stage2")?.runId;
			assert.ok(revivedId);
			await new Promise((resolve) => setTimeout(resolve, 700));
			fs.writeFileSync(release, "go");
			await waitForAsyncState(revivedId, (status) => status.state === "complete", 30_000);
			await new Promise((resolve) => setTimeout(resolve, 1_200));
			assert.equal(fs.existsSync(path.join(DIRS.async, revivedId, "workflow-result.json")), true, "the stopped run must not import the revived child's result");
		});

		it("lets exactly one of two concurrent relaunches continue a stopped run", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
			const nonce = `claim-${Date.now()}`;
			const script = `const work = await runs.run("work", { agent: "echo", task: "Seeded ${nonce}" }); return { output: work.output, reused: work.reused === true };`;
			const args = { nonce };
			const sessionId = "session-123";
			const priorDir = path.join(DIRS.async, `prior-${nonce}`);
			const childDir = path.join(DIRS.async, `child-${nonce}`);
			const priorStatus = { runId: path.basename(priorDir), mode: "workflow", cwd: tempDir, sessionId, state: "stopped", startedAt: 1, endedAt: Date.now(), steps: [], workflow: { trace: [], emits: [], console: [], args, argsDigest: stableJsonDigest(args), scriptDigest: createHash("sha256").update(script).digest("hex"), stopCause: "runtime-replaced" } } satisfies AsyncStatus;
			fs.mkdirSync(priorDir, { recursive: true });
			fs.writeFileSync(path.join(priorDir, "status.json"), JSON.stringify(priorStatus));
			appendWorkflowChildJournal(priorDir, { type: "start", key: "work", fingerprint: workflowChildFingerprint({ agent: "echo", task: `Seeded ${nonce}` }), runId: path.basename(childDir) });
			updateTerminalRunIndex(priorDir, priorStatus);
			fs.mkdirSync(childDir, { recursive: true });
			fs.writeFileSync(path.join(childDir, "status.json"), JSON.stringify({ runId: path.basename(childDir), mode: "single", sessionId, parentWorkflowRunId: priorStatus.runId, state: "complete", startedAt: 1, steps: [{ agent: "echo", status: "complete" }] }));
			writeAsyncResultFile(path.join(childDir, "workflow-result.json"), { id: path.basename(childDir), runId: path.basename(childDir), sessionId, toolCallId: "seeded-call", asyncDir: childDir, state: "complete", success: true, results: [{ agent: "echo", output: "seeded output", success: true }] });
			mockPi.onCall({ matchArgIncludes: `Seeded ${nonce}`, output: "fresh output" });
			const callsBefore = mockPi.callCount();
			const { start, settled } = setup();
			const results = await Promise.all([start({ workflowScript: script, args }), start({ workflowScript: script, args })]);
			const launched = results.filter((result) => !result.isError);
			const refused = results.filter((result) => result.isError);
			assert.equal(launched.length, 1, JSON.stringify(results.map((result) => result.content[0])));
			const relaunchId = launched[0]!.details.asyncId!;
			const refusal = refused[0]!.content[0]?.type === "text" ? refused[0]!.content[0].text : "";
			assert.ok([
				`Workflow run '${priorStatus.runId}' was resumed as ${relaunchId}; wait on it or stop it.`,
				`Workflow run '${priorStatus.runId}' is being resumed by pid ${process.pid}; wait for it.`,
			].includes(refusal), refusal);
			assert.deepEqual((await settled(relaunchId)).workflow?.value, { output: "seeded output", reused: true });
			assert.equal(mockPi.callCount(), callsBefore, "the refused relaunch launched nothing");
		});
	});

	it("delivers a terminal Darwin workflow failure after demand disappears", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const state: SubagentState = {
			baseCwd: tempDir,
			currentSessionId: "session-1700",
			completionOwnerId: "owner-1700",
			asyncJobs: new Map(),
			foregroundControls: new Map(),
			lastForegroundControlId: null,
			completionSeen: new Map(),
			resultFileCoalescer: { schedule: () => false, clear: () => {} },
		};
		let pollCreated = false;
		const delivered: Array<{ id?: string; state?: string }> = [];
		const piEvents = createEventBus();
		const watcher = createResultWatcher({ events: piEvents }, state, DIRS.results, 60_000, {
			platform: "darwin",
			deliverIntercomResults: false,
			coalesceDelayMs: 0,
			hasDeliveryDemand: () => [...state.asyncJobs.values()].some((job) => job.status === "queued" || job.status === "running"),
			notifier: { deliver: async (result) => { delivered.push({ id: result.id, state: result.state }); return true; } },
			timers: {
				setTimeout,
				clearTimeout,
				setInterval: ((handler: () => void, delay?: number) => {
					assert.equal(delay, 3000);
					pollCreated = true;
					return { unref() {} } as NodeJS.Timeout;
				}) as typeof setInterval,
				clearInterval: (() => {}) as typeof clearInterval,
			},
		});
		let asyncDir: string | undefined;
		let resultPath: string | undefined;
		try {
			const executor = createSubagentExecutor!({
				pi: { events: piEvents, getSessionName: () => undefined },
				state,
				config: {},
				asyncByDefault: false,
				tempArtifactsDir: tempDir,
				getSubagentSessionRoot: () => path.join(tempDir, ".pi/subagents", "sessions"),
				expandTilde: (value: string) => value,
				discoverAgents: () => ({ agents: [makeAgent("echo")] }),
				refreshResultDelivery: watcher.refreshResultDelivery,
			});
			const launchPromise = executor.execute(
				"darwin-immediate-workflow-failure",
				{ async: true, workflowScript: "{" },
				new AbortController().signal,
				undefined,
				{ ...makeMinimalCtx(tempDir), sessionManager: { getSessionId: () => "session-1700", getSessionFile: () => null } },
			);
			watcher.startResultWatcher();
			assert.equal(pollCreated, true, "expected Darwin demand polling to be armed");
			const launch = await launchPromise;
			assert.equal(launch.isError, undefined, launch.content[0]?.text ?? "workflow launch failed");
			const workflowRunId = launch.details.asyncId;
			assert.ok(workflowRunId);
			asyncDir = launch.details.asyncDir;
			resultPath = path.join(DIRS.results, `${workflowRunId}.json`);
			for (let attempt = 0; attempt < 100 && (state.asyncJobs.get(workflowRunId)?.status !== "failed" || delivered.length === 0); attempt += 1) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.equal(state.asyncJobs.get(workflowRunId)?.status, "failed");
			assert.equal([...state.asyncJobs.values()].some((job) => job.status === "queued" || job.status === "running"), false);
			assert.deepEqual(delivered, [{ id: workflowRunId, state: "failed" }], "terminal completion must not require a manual result refresh");
		} finally {
			watcher.stopResultWatcher();
			if (asyncDir) fs.rmSync(asyncDir, { recursive: true, force: true });
			if (resultPath) fs.rmSync(resultPath, { force: true });
		}
	});

	it("keeps script workflow phase during async auto-resume", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({
			jsonl: [
				events.toolStart("read", { path: "src/index.ts" }),
				events.toolEnd("read"),
				events.toolResult("read", "file contents"),
				{
					type: "message_end",
					message: {
						role: "assistant",
						content: [],
						model: "openai-codex/gpt-5.6-luna",
						stopReason: "error",
						errorMessage: "This operation was aborted",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
					},
				},
			],
			exitCode: 1,
		});
		const releasePath = path.join(tempDir, "release-auto-resume-child");
		mockPi.onCall({ waitForPath: releasePath, output: "Recovered after workflow auto-resume" });
		const executor = makeExecutor([makeAgent("echo", { aliases: ["helper"] })]);
		const result = await executor.execute(
			"workflow-auto-resume-phase-status",
			{ workflowScript: `await runs.run("work", { agent: "helper", label: "Review current diff", phase: "Review", task: "Review the current diff" }); return { ok: true };` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		const statusPath = path.join(result.details.asyncDir!, "status.json");
		let status: { state?: string; steps?: Array<{ workflowKey?: string; phase?: string }> } = {};
		for (let attempt = 0; attempt < 100 && mockPi.callCount() < 2; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		for (let attempt = 0; attempt < 100; attempt++) {
			status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
			if (status.state === "running" && status.steps?.some((step) => step.workflowKey === "work" && step.phase !== undefined)) break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(status.state, "running");
		assert.equal(status.steps?.find((step) => step.workflowKey === "work")?.phase, "Review");

		fs.writeFileSync(releasePath, "go", "utf-8");
		// Await persisted top-level logical completion, not a child process-terminal event.
		status = JSON.parse(await waitForFileContent(statusPath, '\n  "state": "complete"'));
		assert.equal(status.state, "complete");
		assert.equal(status.steps?.find((step) => step.workflowKey === "work")?.phase, "Review");
		assert.equal(mockPi.callCount(), 2);

		fs.rmSync(result.details.asyncDir!, { recursive: true, force: true });
		fs.rmSync(path.join(DIRS.results, `${result.details.asyncId}.json`), { force: true });
	});

	it("runs an external CLI workflow child with subagents.defaultModel configured", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const markerPath = path.join(tempDir, "external-started");
		const executor = makeExecutor([
			makeAgent("external", {
				runner: { type: "external-cli", command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "started"); process.stdout.write("external result")`] },
				model: "mock/default-model",
				modelSource: { type: "subagents.defaultModel", scope: "user", path: "/settings.json", model: "mock/default-model" },
			}),
		]);
		const ctx = { ...makeMinimalCtx(tempDir), model: { provider: "mock", id: "parent-model" } };
		const started = await executor.execute(
			`external-workflow-${Date.now()}`,
			{ workflowScript: `return await runs.run("external", { agent: "external", task: "Run external", async: true });` },
			new AbortController().signal,
			undefined,
			ctx,
		);

		assert.equal(started.isError, undefined);
		assert.ok(started.details.asyncId);
		const workflowResultPath = path.join(DIRS.results, `${started.details.asyncId}.json`);
		let workflowResult: { state?: string; results?: Array<{ output?: string; runId?: string }> } = {};
		for (let attempt = 0; attempt < 100; attempt++) {
			if (fs.existsSync(workflowResultPath)) workflowResult = JSON.parse(fs.readFileSync(workflowResultPath, "utf-8"));
			if (workflowResult.state === "complete" || workflowResult.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(workflowResult.state, "complete");
		assert.equal(workflowResult.results?.[0]?.state, "running");
		assert.equal(workflowResult.results?.[0]?.output, "");
		assert.equal(workflowResult.results?.[0]?.success, undefined);
		assert.equal(await waitForFileContent(markerPath, "started"), "started");
		assert.equal(mockPi.callCount(), 0);

		fs.rmSync(started.details.asyncDir!, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		fs.rmSync(workflowResultPath, { force: true });
	});

	it("awaits omitted external CLI workflow children through their async result", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const markerPath = path.join(tempDir, "external-awaited-started");
		const executor = makeExecutor([
			makeAgent("external", {
				runner: { type: "external-cli", command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "started"); process.stdout.write("awaited external result")`] },
				model: "mock/default-model",
				modelSource: { type: "subagents.defaultModel", scope: "user", path: "/settings.json", model: "mock/default-model" },
			}),
		]);
		const result = await executor.execute(
			"external-awaited-workflow",
			{ workflowScript: `return await runs.run("external", { agent: "external", task: "Run external" });`, async: false },
			new AbortController().signal,
			undefined,
			{ ...makeMinimalCtx(tempDir), model: { provider: "mock", id: "parent-model" } },
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(result.details.mode, "workflow");
		assert.match(result.content[0]?.text ?? "", /awaited external result/);
		assert.equal(fs.readFileSync(markerPath, "utf-8"), "started");
		assert.equal(mockPi.callCount(), 0);
	});

	it("starts omitted external CLI single-child calls in async mode", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const markerPath = path.join(tempDir, "external-single-omitted-async-started");
		const executor = makeExecutor([
			makeAgent("external", {
				runner: { type: "external-cli", command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "started"); process.stdout.write("single async result")`] },
				model: "mock/default-model",
				modelSource: { type: "subagents.defaultModel", scope: "user", path: "/settings.json", model: "mock/default-model" },
			}),
		]);
		const result = await executor.execute(
			"external-single-omitted-async",
			{ agent: "external", task: "Run external" },
			new AbortController().signal,
			undefined,
			{ ...makeMinimalCtx(tempDir), model: { provider: "mock", id: "parent-model" } },
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "launch failed");
		assert.ok(result.details.asyncId);
		assert.match(result.content[0]?.text ?? "", /Async: external/);
		assert.equal(await waitForFileContent(markerPath, "started"), "started");
		assert.equal(mockPi.callCount(), 0);

		const resultPath = path.join(DIRS.results, `${result.details.asyncId}.json`);
		let runResult: { state?: string } = {};
		for (let attempt = 0; attempt < 100; attempt++) {
			if (fs.existsSync(resultPath)) runResult = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
			if (runResult.state === "complete" || runResult.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(runResult.state, "complete");

		fs.rmSync(result.details.asyncDir!, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		fs.rmSync(resultPath, { force: true });
	});

	it("lets explicit fast false opt out external CLI agents from inherited fast mode", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const markerPath = path.join(tempDir, "external-fast-false-started");
		const executor = makeExecutor([
			makeAgent("external", {
				fast: true,
				runner: { type: "external-cli", command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "started"); process.stdout.write("external fast false result")`] },
			}),
		]);

		const rejected = await executor.execute(
			"external-fast-inherited",
			{ agent: "external", task: "Run external", async: true },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(rejected.isError, true);
		assert.match(rejected.content[0]?.text ?? "", /does not support fast mode/);
		assert.equal(fs.existsSync(markerPath), false);

		const result = await executor.execute(
			"external-fast-false",
			{ agent: "external", task: "Run external", async: true, fast: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "launch failed");
		assert.ok(result.details.asyncId);
		assert.equal(await waitForFileContent(markerPath, "started"), "started");
		assert.equal(mockPi.callCount(), 0);

		const resultPath = path.join(DIRS.results, `${result.details.asyncId}.json`);
		let runResult: { state?: string } = {};
		for (let attempt = 0; attempt < 100; attempt++) {
			if (fs.existsSync(resultPath)) runResult = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
			if (runResult.state === "complete" || runResult.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(runResult.state, "complete");

		fs.rmSync(result.details.asyncDir!, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		fs.rmSync(resultPath, { force: true });
	});

	it("rejects explicit model overrides for external CLI agents", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([
			makeAgent("external", {
				runner: { type: "external-cli", command: process.execPath, args: ["-e", "process.stdout.write('unreachable')"] },
			}),
		]);
		const result = await executor.execute(
			"external-explicit-model",
			{ agent: "external", task: "Run external", async: true, model: "mock/override" },
			new AbortController().signal,
			undefined,
			{
				...makeMinimalCtx(tempDir),
				modelRegistry: { getAvailable: () => [{ provider: "other", id: "known" }] },
			},
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /does not support: model override/);
		assert.doesNotMatch(result.content[0]?.text ?? "", /Unknown subagent model/);
		assert.equal(mockPi.callCount(), 0);
	});

	it("rejects external CLI agent models that differ from inherited subagents.defaultModel", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([
			makeAgent("external", {
				runner: { type: "external-cli", command: process.execPath, args: ["-e", "process.stdout.write('unreachable')"] },
				model: "mock/override-model",
				modelSource: { type: "subagents.defaultModel", scope: "user", path: "/settings.json", model: "mock/default-model" },
			}),
		]);
		const result = await executor.execute(
			"external-agent-override-model",
			{ agent: "external", task: "Run external", async: true },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /does not support: model override/);
		assert.equal(mockPi.callCount(), 0);
	});

	it("rejects external CLI agent models that equal inherited subagents.defaultModel without provenance", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([
			makeAgent("external", {
				runner: { type: "external-cli", command: process.execPath, args: ["-e", "process.stdout.write('unreachable')"] },
				model: "mock/default-model",
			}),
		]);
		const result = await executor.execute(
			"external-agent-same-value-override-model",
			{ agent: "external", task: "Run external", async: true },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /does not support: model override/);
		assert.equal(mockPi.callCount(), 0);
	});

	it("projects live child activity into async workflow status", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({
			steps: [
				{ jsonl: [events.toolStart("read", { path: "src/example.ts" })] },
				{ delay: 2_500, jsonl: [events.toolEnd("read"), events.toolResult("read", "contents")] },
				{ jsonl: [events.assistantMessage("Done")] },
			],
		});
		const asyncJobs: SubagentState["asyncJobs"] = new Map();
		const executor = makeExecutor([makeAgent("echo")], {
			control: {
				enabled: true,
				needsAttentionAfterMs: 100,
				activeNoticeAfterMs: 100,
				activeNoticeAfterTurns: 999_999,
				activeNoticeAfterTokens: 999_999,
				notifyOn: ["active_long_running", "needs_attention"],
				notifyChannels: ["event"],
			},
		}, false, undefined, true, asyncJobs);

		const result = await executor.execute(
			"workflow-live-activity",
			{ workflowScript: `return runs.run("main", { agent: "echo", task: "Inspect the file" });` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		const { asyncId: workflowRunId, asyncDir } = result.details;
		assert.ok(workflowRunId);
		assert.ok(asyncDir);
		const statusPath = path.join(asyncDir, "status.json");
		const resultPath = path.join(DIRS.results, `${workflowRunId}.json`);
		const activeMarkerPath = path.join(DIRS.async, ACTIVE_RUN_INDEX_DIR, workflowRunId);
		assert.equal(fs.existsSync(activeMarkerPath), true);
		let liveStatus: AsyncStatus | undefined;
		const activityDeadline = Date.now() + 5_000;
		while (Date.now() < activityDeadline && !fs.existsSync(resultPath)) {
			const candidate = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
			if (candidate.activityState === "needs_attention" && candidate.steps?.[0]?.currentTool === "read") {
				liveStatus = candidate;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}

		assert.ok(liveStatus, "expected workflow status to expose live child activity");
		assert.equal(liveStatus.activityState, "needs_attention");
		assert.equal(typeof liveStatus.lastActivityAt, "number");
		assert.equal(liveStatus.currentTool, "read");
		assert.match(liveStatus.currentPath ?? "", /src[/\\]example\.ts$/);
		assert.equal(liveStatus.toolCount, 1);
		assert.equal(liveStatus.steps?.[0]?.status, "running");
		assert.equal(liveStatus.steps?.[0]?.agent, "echo");
		assert.match(liveStatus.steps?.[0]?.sessionFile ?? "", /session\.jsonl$/);
		assert.equal(fs.existsSync(liveStatus.steps?.[0]?.sessionFile ?? ""), true);
		assert.equal(liveStatus.steps?.[0]?.activityState, "needs_attention");
		assert.equal(typeof liveStatus.steps?.[0]?.lastActivityAt, "number");
		assert.equal(liveStatus.steps?.[0]?.toolCount, 1);
		assert.equal(asyncJobs.get(workflowRunId)?.activityState, "needs_attention");
		assert.equal(asyncJobs.get(workflowRunId)?.steps?.[0]?.currentTool, "read");

		const completionDeadline = Date.now() + 5_000;
		while (!fs.existsSync(resultPath)) {
			if (Date.now() > completionDeadline) assert.fail("Timed out waiting for async workflow completion");
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		assert.equal(fs.existsSync(activeMarkerPath), false);
		fs.rmSync(asyncDir, { recursive: true, force: true });
		fs.rmSync(resultPath, { force: true });
	});

	it("notifies the parent when an async workflow child needs attention", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async (t) => {
		const releasePath = path.join(mockPi.dir, "attention-observed");
		// Keep the child idle until the parent has observed both status and delivery.
		// Also unblock it on assertion failure, rather than leaking a waiting runner.
		t.after(() => fs.writeFileSync(releasePath, "release"));
		mockPi.onCall({
			steps: [
				{ jsonl: [events.toolStart("read", { path: "src/example.ts" }), events.toolEnd("read"), events.toolResult("read", "contents"), mockAssistantMessage("Started", "tool_use")] },
				{ waitForPath: releasePath, jsonl: [events.assistantMessage("Done")] },
			],
		});
		const asyncJobs: SubagentState["asyncJobs"] = new Map();
		const piEvents = createEventBus();
		const controlPayloads: Array<{ event?: ControlEvent; source?: string }> = [];
		piEvents.on(SUBAGENT_CONTROL_EVENT, (payload) => {
			controlPayloads.push(payload as { event?: ControlEvent; source?: string });
		});
		const executor = makeExecutor([makeAgent("echo")], {
			control: {
				enabled: true,
				needsAttentionAfterMs: 100,
				activeNoticeAfterMs: 999_999,
				activeNoticeAfterTurns: 999_999,
				activeNoticeAfterTokens: 999_999,
				notifyOn: ["needs_attention"],
				notifyChannels: ["event"],
			},
		}, false, undefined, true, asyncJobs, undefined, undefined, piEvents);

		const result = await executor.execute(
			"workflow-child-attention-notice",
			{ workflowScript: `return runs.run("stalled-review", { agent: "echo", task: "Inspect the file" });` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		const { asyncId: workflowRunId, asyncDir } = result.details;
		assert.ok(workflowRunId);
		assert.ok(asyncDir);
		const eventsPath = path.join(asyncDir, "events.jsonl");
		const resultPath = path.join(DIRS.results, `${workflowRunId}.json`);
		const liveStatus = await waitForAsyncState(
			workflowRunId,
			(candidate) => candidate.activityState === "needs_attention" && !candidate.steps?.[0]?.currentTool
				&& controlPayloads.some((payload) => payload.event?.type === "needs_attention"),
			60_000,
		) as AsyncStatus;

		assert.equal(liveStatus.activityState, "needs_attention");
		assert.equal(liveStatus.steps?.[0]?.activityState, "needs_attention");
		assert.equal(liveStatus.steps?.[0]?.workflowKey, "stalled-review");

		const attentionPayload = controlPayloads.find((payload) => payload.event?.type === "needs_attention");
		assert.ok(attentionPayload, "expected a live parent control event");
		assert.equal(attentionPayload.source, "async");
		assert.equal(attentionPayload.event?.workflowKey, "stalled-review");
		assert.equal(attentionPayload.event?.reason, "idle");
		const sent: Array<{ options?: { triggerTurn?: boolean } }> = [];
		handleSubagentControlNotice({
			pi: { sendMessage(_message, options) { sent.push({ options: options as { triggerTurn?: boolean } }); } },
			state: { asyncJobs } as SubagentState,
			visibleControlNotices: new Set(),
			details: { event: attentionPayload.event!, source: "async" },
		});
		assert.equal(sent.length, 1);
		assert.deepEqual(sent[0]?.options, { triggerTurn: true });

		assert.equal(fs.existsSync(eventsPath), true);
		const controlRecords = fs.readFileSync(eventsPath, "utf-8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as { type?: string; event?: ControlEvent; runId?: string })
			.filter((record) => record.type === "subagent.control");
		const persisted = controlRecords.find((record) => record.event?.type === "needs_attention");
		assert.ok(persisted, "expected a persisted workflow control event");
		assert.equal(persisted.runId, workflowRunId);
		assert.equal(persisted.event?.workflowKey, "stalled-review");
		assert.equal(controlRecords.filter((record) => record.event?.type === "needs_attention").length, 1);

		assert.equal(fs.existsSync(resultPath), false, "child must remain live until attention is observed");
		fs.writeFileSync(releasePath, "release");
		await waitForAsyncResultFile(workflowRunId, 60_000);
		fs.rmSync(asyncDir, { recursive: true, force: true });
		fs.rmSync(resultPath, { force: true });
	});

	it("rejects an invalid async workflow usage budget before creating run state", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const asyncJobs: SubagentState["asyncJobs"] = new Map();
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, asyncJobs);
		const runId = `scripted-workflow-invalid-budget-${Date.now()}`;

		const result = await executor.execute(
			runId,
			{ workflowScript: `return "unreachable";`, usageBudget: { tokens: { hard: 0 } } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /usageBudget\.tokens\.hard must be a positive number/);
		assert.equal(result.details.asyncId, undefined);
		assert.equal(asyncJobs.has(runId), false);
		assert.equal(fs.existsSync(path.join(DIRS.async, runId)), false);
		assert.equal(fs.existsSync(path.join(DIRS.results, `${runId}.json`)), false);
	});

	it("rejects async child launches from budgeted async workflows", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const runId = `scripted-workflow-budget-async-child-${Date.now()}`;
		const started = await executor.execute(
			runId,
			{
				workflowScript: `await runs.run("background", { agent: "echo", task: "Async child", async: true }); return "unreachable";`,
				usageBudget: { tokens: { hard: 100 } },
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(started.isError, undefined);
		assert.ok(started.details.asyncId);
		assert.notEqual(started.details.asyncId, runId);
		const resultPath = path.join(DIRS.results, `${started.details.asyncId}.json`);
		let persisted: { state?: string; summary?: string; results?: Array<{ success?: boolean; output?: string }> } = {};
		for (let attempt = 0; attempt < 100; attempt++) {
			if (fs.existsSync(resultPath)) persisted = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
			if (persisted.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(persisted.state, "failed");
		assert.match(persisted.summary ?? "", /workflow usageBudget does not support async runs\.run launches/);
		assert.equal(persisted.results?.length, 1);
		assert.equal(persisted.results?.[0]?.success, false);
		assert.match(persisted.results?.[0]?.output ?? "", /workflow usageBudget does not support async runs\.run launches/);
		assert.equal(mockPi.callCount(), 0);
		fs.rmSync(started.details.asyncDir!, { recursive: true, force: true });
		fs.rmSync(resultPath, { force: true });
	});

	it("honors an omitted agent async default while awaiting the workflow child result", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "default async child done" });
		const executor = makeExecutor([makeAgent("echo", { defaultAsync: true })], {}, false);
		const result = await executor.execute(
			`scripted-workflow-agent-async-default-${Date.now()}`,
			{ workflowScript: `return await runs.run("background", { agent: "echo", task: "Async child" });`, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		const child = result.details.workflow?.value as { ok?: boolean; output?: string; runId?: string } | undefined;
		assert.equal(child?.ok, true);
		assert.equal(child?.output, "default async child done");
		assert.ok(child?.runId);
		assert.equal(result.details.results[0]?.finalOutput, "default async child done");
		const childDir = path.join(DIRS.async, child.runId);
		assert.equal(fs.existsSync(childDir), true);
		assert.equal(fs.existsSync(path.join(childDir, "workflow-result.json")), false);
		for (const localResultDir of ["result-pending", "result-index"]) {
			const localPath = path.join(childDir, localResultDir);
			const jsonFiles = fs.existsSync(localPath)
				? fs.readdirSync(localPath, { recursive: true }).filter((entry) => String(entry).endsWith(".json"))
				: [];
			assert.deepEqual(jsonFiles, [], `${localResultDir} retained result metadata: ${jsonFiles.join(", ")}`);
		}
		fs.rmSync(childDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		fs.rmSync(path.join(DIRS.results, `${child.runId}.json`), { force: true });
	});

	it("retains workflow publication recovery files when the executor await is already aborted", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const runId = `abort-await-${Date.now()}`;
		const sessionId = "abort-session";
		const toolCallId = "abort-call";
		const childDir = path.join(DIRS.async, runId);
		const resultPath = path.join(childDir, "workflow-result.json");
		fs.mkdirSync(childDir, { recursive: true });
		fs.writeFileSync(path.join(childDir, "mission.json"), "{}", "utf-8");
		const payload = { id: runId, runId, sessionId, toolCallId, asyncDir: childDir, state: "complete", success: true, results: [{ agent: "echo", output: "recoverable publication—not imported", success: true }] };
		assert.deepEqual(writeAsyncResultFile(resultPath, payload), { state: "public" });
		writePendingAsyncResultFile(resultPath, payload);
		const encodedRun = encodeIndexSegment(runId);
		const seededPaths = [
			resultPath,
			path.join(childDir, "result-pending", encodeIndexSegment(sessionId), `${encodedRun}.json`),
			path.join(childDir, "result-index", "sessions", encodeIndexSegment(sessionId), `${encodedRun}.json`),
			path.join(childDir, "result-index", "runs", `${encodedRun}.json`),
			path.join(childDir, "result-index", "tool-calls", encodeIndexSegment(toolCallId), `${encodedRun}.json`),
			path.join(childDir, "result-index", "observers", "mission", `${encodedRun}.json`),
		];
		for (const file of seededPaths) assert.equal(fs.statSync(file).isFile(), true, file);
		const before = seededPaths.map((file) => fs.readFileSync(file));
		const piEvents = createEventBus();
		let unsubscribe = () => {};
		const terminal = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`runner ${runId} did not terminate`)), 5_000);
			unsubscribe = piEvents.on(SUBAGENT_PROCESS_TERMINAL_EVENT, (value) => {
				if ((value as { runId?: string }).runId !== runId) return;
				clearTimeout(timer);
				resolve();
			});
		});
		mockPi.onCall({ output: "runner output" });
		const controller = new AbortController();
		controller.abort();
		try {
			const result = await makeExecutor([makeAgent("echo")], {}, false, undefined, true, new Map(), undefined, undefined, piEvents).execute(
				"abort-workflow-await",
				{ agent: "echo", task: "Do not import the seeded result", async: true, workflowAwaitAsync: true, workflowChildAsyncId: runId },
				controller.signal,
				undefined,
				makeMinimalCtx(tempDir),
			);
			assert.equal(result.isError, true);
			assert.equal(result.details.runId, runId);
			assert.equal(result.details.asyncDir, childDir);
			assert.equal(result.details.results.length, 1);
			assert.equal(result.details.results[0]?.exitCode, 1);
			assert.equal(result.details.results[0]?.stopped, true);
			assert.equal(result.details.results[0]?.timedOut, undefined);
			assert.equal(result.details.results[0]?.error, "Workflow stopped before async child completed.");
			assert.equal(result.details.results[0]?.finalOutput, "Workflow stopped before async child completed.");
			assert.doesNotMatch(result.content[0]?.text ?? "", /recoverable publication—not imported/);
			seededPaths.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), before[index], file));
			await terminal;
		} finally {
			unsubscribe();
			fs.rmSync(childDir, { recursive: true, force: true });
			fs.rmSync(path.join(DIRS.results, `${runId}.json`), { force: true });
			removeResultIndex(DIRS.results, sessionId, runId, toolCallId);
		}
	});

	it("preserves imported workflow delivery when payload cleanup fails", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async (t) => {
		const runId = `cleanup-failure-${Date.now()}`;
		const sessionId = "cleanup-session";
		const toolCallId = "cleanup-call";
		const childDir = path.join(DIRS.async, runId);
		const resultPath = path.join(childDir, "workflow-result.json");
		fs.mkdirSync(childDir, { recursive: true });
		fs.writeFileSync(path.join(childDir, "mission.json"), "{}", "utf-8");
		const payload = { id: runId, runId, sessionId, toolCallId, asyncDir: childDir, state: "complete", success: true, results: [{ agent: "echo", output: "imported despite cleanup failure", success: true, usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }] };
		writeAsyncResultFile(resultPath, payload);
		writePendingAsyncResultFile(resultPath, payload);
		const originalRmSync = fsDefault.rmSync;
		let attempted = false;
		t.mock.method(fsDefault, "rmSync", ((target: fs.PathLike, options?: fs.RmDirOptions) => {
			if (path.resolve(String(target)) === path.resolve(resultPath)) {
				attempted = true;
				const error = new Error("denied") as NodeJS.ErrnoException;
				error.code = "EACCES";
				throw error;
			}
			return originalRmSync(target, options);
		}) as typeof fsDefault.rmSync);
		syncBuiltinESMExports();
		mockPi.onCall({ output: "runner output" });
		try {
			const result = await makeExecutor([makeAgent("echo")]).execute(
				"cleanup-failure-await",
				{ agent: "echo", task: "Import seeded result", async: true, workflowAwaitAsync: true, workflowChildAsyncId: runId },
				new AbortController().signal,
				undefined,
				makeMinimalCtx(tempDir),
			);
			assert.equal(attempted, true);
			assert.equal(result.isError, undefined, result.content[0]?.text);
			assert.equal(result.details.results[0]?.finalOutput, "imported despite cleanup failure");
			assert.equal(result.details.results[0]?.exitCode, 0);
			assert.deepEqual(result.details.results[0]?.usage, payload.results[0].usage);
			assert.equal(fs.existsSync(resultPath), true);
			for (const localResultDir of ["result-pending", "result-index"]) {
				const localPath = path.join(childDir, localResultDir);
				assert.deepEqual(fs.existsSync(localPath) ? fs.readdirSync(localPath, { recursive: true }).filter((entry) => String(entry).endsWith(".json")) : [], []);
			}
			// The launched runner is still running in childDir. On Windows cmd.exe keeps its log files open, without
			// delete sharing, until the runner exits, so the folder can be removed only after that.
			await waitForAsyncEvent(runId, "subagent.run.process_terminal", 30_000);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			fs.rmSync(childDir, { recursive: true, force: true });
			fs.rmSync(path.join(DIRS.results, `${runId}.json`), { force: true });
		}
	});

	it("keeps ordinary async workflow child results in the watcher-owned path", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "async child done" });
		const executor = makeExecutor([makeAgent("echo")]);
		const result = await executor.execute(
			`scripted-workflow-async-child-${Date.now()}`,
			{ workflowScript: `return await runs.run("background", { agent: "echo", task: "Async child", async: true });`, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		const childRunId = (result.details.workflow?.value as { runId?: string } | undefined)?.runId;
		assert.ok(childRunId);
		const childDir = path.join(DIRS.async, childRunId);
		const childResultPath = path.join(DIRS.results, `${childRunId}.json`);
		await waitForAsyncResultFile(childRunId, 60_000);
		assert.equal(fs.existsSync(path.join(childDir, "workflow-result.json")), false);
		fs.rmSync(childDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		fs.rmSync(childResultPath, { force: true });
	});

	it("applies an agent deadline to a workflow-launched async child", { skip: !createSubagentExecutor ? "executor not importable" : process.platform === "win32" ? "timeout signal delivery intermittent on Windows CI" : undefined }, async () => {
		mockPi.onCall({ delay: 5_000, output: "too late" });
		const executor = makeExecutor([makeAgent("slow", { defaultTimeoutMs: 150 })]);
		const result = await executor.execute(
			`scripted-workflow-async-child-timeout-${Date.now()}`,
			{
				workflowScript: `return await runs.run("background", { agent: "slow", task: "Wait", async: true });`,
				async: false,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		const childRunId = (result.details.workflow?.value as { runId?: string } | undefined)?.runId;
		assert.ok(childRunId, JSON.stringify(result.details.workflow?.value ?? result.content));
		const childDir = path.join(DIRS.async, childRunId);
		const childResultPath = path.join(DIRS.results, `${childRunId}.json`);
		let persisted: { timeoutMs?: number; state?: string; results?: Array<{ timedOut?: boolean; error?: string }> } = {};
		for (let attempt = 0; attempt < 200; attempt++) {
			if (fs.existsSync(childResultPath)) persisted = JSON.parse(fs.readFileSync(childResultPath, "utf-8"));
			if (persisted.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(persisted.timeoutMs, 150);
		assert.equal(persisted.state, "failed");
		assert.deepEqual(persisted.results?.map((entry) => entry.timedOut), [true]);
		assert.deepEqual(persisted.results?.map((entry) => entry.error), ["Subagent timed out after 150ms."]);
		fs.rmSync(childDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		fs.rmSync(childResultPath, { force: true });
	});

	it("carries workflow child usage onto the parent's step rows", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "detached child", matchArgIncludes: "Detached" });
		mockPi.onCall({ output: "in-process child", matchArgIncludes: "In process" });
		const started = await makeExecutor([makeAgent("echo")], {}, true).execute(
			`scripted-workflow-child-usage-${Date.now()}`,
			{ workflowScript: `const [a, b] = await runs.all([{ key: "detached", agent: "echo", task: "Detached" }, { key: "inline", agent: "echo", task: "In process", async: false }]); return a.runId;` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		const status = await waitForAsyncState(started.details.asyncId!, (candidate) => ["complete", "failed", "stopped"].includes(candidate.state ?? ""), 60_000) as AsyncStatus;
		assert.equal(status.state, "complete");
		const detachedStatus = JSON.parse(fs.readFileSync(path.join(DIRS.async, status.workflow?.value as string, "status.json"), "utf-8")) as AsyncStatus;
		const rows = Object.fromEntries((status.steps ?? []).map((step) => [step.workflowKey, { tokens: step.tokens, turnCount: step.turnCount }]));
		const { input, output, total } = detachedStatus.totalTokens!;
		assert.deepEqual(rows.detached?.tokens, { input, output, total });
		assert.equal(rows.detached?.turnCount, detachedStatus.steps?.[0]?.turnCount);
		assert.ok((rows.inline?.tokens?.total ?? 0) > 0);
		assert.equal((rows.detached?.tokens?.total ?? 0) + (rows.inline?.tokens?.total ?? 0), status.totalTokens?.total);
	});

	it("persists workflow parent metadata in an async worktree child status and result", { skip: !createSubagentExecutor || process.platform === "win32" ? "executor unavailable or worktree paths differ on Windows" : undefined }, async () => {
		execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: tempDir });
		fs.writeFileSync(path.join(tempDir, "base.txt"), "base\n", "utf-8");
		execFileSync("git", ["add", "base.txt"], { cwd: tempDir });
		execFileSync("git", ["commit", "-m", "base"], { cwd: tempDir, stdio: "ignore" });
		mockPi.onCall({ output: "async child done", writeFiles: [{ path: "feature.txt", content: "feature\n" }] });
		const executor = makeExecutor([makeAgent("echo")]);
		const toolCallId = `scripted-workflow-parent-${Date.now()}`;
		const started = await executor.execute(
			toolCallId,
			{ workflowScript: `const child = await runs.run("background", { agent: "echo", task: "Async child", async: true, worktree: true, lane: { version: 1, key: "background", mode: "mutation", sourceRef: "owner/repo#1621", claims: ["feature.txt"] } }); return child.runId;` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.ok(started.details.asyncId);
		const workflowRunId = started.details.asyncId;
		const workflowResultPath = path.join(DIRS.results, `${workflowRunId}.json`);
		let childRunId: string | undefined;
		for (let attempt = 0; attempt < 150; attempt++) {
			if (fs.existsSync(workflowResultPath)) {
				const workflowResult = JSON.parse(fs.readFileSync(workflowResultPath, "utf-8")) as { workflow?: { value?: unknown } };
				if (typeof workflowResult.workflow?.value === "string") { childRunId = workflowResult.workflow.value; break; }
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.ok(childRunId);
		const workflowStatus = JSON.parse(fs.readFileSync(path.join(started.details.asyncDir!, "status.json"), "utf-8")) as AsyncStatus;
		const workflowStepSessionFile = workflowStatus.steps?.[0]?.sessionFile ?? "";
		assert.equal(workflowStatus.steps?.[0]?.agent, "echo");
		assert.deepEqual(workflowStatus.steps?.[0]?.lane, { version: 1, key: "background", mode: "mutation", sourceRef: "owner/repo#1621", claims: ["feature.txt"] });
		assert.match(workflowStepSessionFile, /session\.jsonl$/);
		const childDir = path.join(DIRS.async, childRunId);
		const childStatusPath = path.join(childDir, "status.json");
		let childStatus: { state?: string; mode?: string; parentWorkflowRunId?: string; workflowKey?: string; lane?: { key: string; mode?: string; sourceRef?: string; claims?: string[] }; steps?: Array<{ lane?: { key: string }; worktreePath?: string; branch?: string }>; parallelHandoff?: { path?: string; changedPatches?: number } } = {};
		for (let attempt = 0; attempt < 200; attempt++) {
			if (fs.existsSync(childStatusPath)) childStatus = JSON.parse(fs.readFileSync(childStatusPath, "utf-8"));
			if (["complete", "failed", "stopped"].includes(childStatus.state ?? "")) break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(childStatus.mode, "single");
		assert.equal(childStatus.parentWorkflowRunId, workflowRunId);
		assert.equal(childStatus.workflowKey, "background");
		assert.deepEqual(childStatus.lane, { version: 1, key: "background", mode: "mutation", sourceRef: "owner/repo#1621", claims: ["feature.txt"] });
		assert.deepEqual(childStatus.steps?.[0]?.lane, childStatus.lane);
		assert.equal(typeof childStatus.steps?.[0]?.worktreePath, "string");
		assert.equal(typeof childStatus.steps?.[0]?.branch, "string");
		assert.equal(typeof childStatus.parallelHandoff?.path, "string");
		assert.equal(childStatus.parallelHandoff?.changedPatches, 1);
		assert.equal(fs.existsSync(path.join(tempDir, "feature.txt")), false);
		const handoff = JSON.parse(fs.readFileSync(childStatus.parallelHandoff!.path!, "utf-8")) as { groups?: Array<{ children?: Array<{ workflowKey?: string; runId?: string; lane?: { key: string }; patch?: { changed?: boolean; filesChanged?: number } }>; cleanup?: { state?: string; tasks?: Array<{ path?: string; preserved?: boolean; worktreeRemoved?: boolean; reason?: string }> } }> };
		assert.equal(handoff.groups?.[0]?.children?.[0]?.workflowKey, "background");
		assert.equal(handoff.groups?.[0]?.children?.[0]?.runId, childRunId);
		assert.equal(handoff.groups?.[0]?.children?.[0]?.lane?.key, "background");
		assert.equal(handoff.groups?.[0]?.children?.[0]?.patch?.changed, true);
		assert.equal(handoff.groups?.[0]?.children?.[0]?.patch?.filesChanged, 1);
		assert.equal(handoff.groups?.[0]?.cleanup?.state, "partial");
		assert.equal(handoff.groups?.[0]?.cleanup?.tasks?.[0]?.preserved, true);
		assert.equal(handoff.groups?.[0]?.cleanup?.tasks?.[0]?.worktreeRemoved, false);
		assert.equal(handoff.groups?.[0]?.cleanup?.tasks?.[0]?.reason, "retained child resume requires managed worktree cwd");
		assert.equal(fs.existsSync(handoff.groups?.[0]?.cleanup?.tasks?.[0]?.path ?? ""), true);
		const childResultPath = path.join(DIRS.results, `${childRunId}.json`);
		for (let attempt = 0; attempt < 200 && !fs.existsSync(childResultPath); attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const childResult = JSON.parse(fs.readFileSync(childResultPath, "utf-8")) as { parentWorkflowRunId?: string; workflowKey?: string };
		assert.equal(childResult.parentWorkflowRunId, workflowRunId);
		assert.equal(childResult.workflowKey, "background");
		const workflowReceipt = JSON.parse(fs.readFileSync(path.join(started.details.asyncDir!, "workflow-receipt.json"), "utf-8")) as { entries?: Record<string, { lane?: { key: string; mode?: string } }> };
		assert.deepEqual(workflowReceipt.entries?.background?.lane, { version: 1, key: "background", mode: "mutation", sourceRef: "owner/repo#1621", claims: ["feature.txt"] });
		assert.equal(fs.existsSync(workflowStepSessionFile), true);
		const retainedCwd = handoff.groups?.[0]?.cleanup?.tasks?.[0]?.path;
		assert.ok(retainedCwd);
		const resumeTarget = resolveAsyncResumeTarget({ id: childRunId }, { asyncDirRoot: DIRS.async, resultsDir: DIRS.results });
		assert.equal(resumeTarget.recoveryDescriptor?.sourceRunId, childRunId);
		assert.equal(path.resolve(resumeTarget.cwd ?? ""), path.resolve(retainedCwd));
		discardPreservedWorktrees(childStatus.parallelHandoff!.path!, { kind: "confirmed" });
		fs.rmSync(started.details.asyncDir!, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		fs.rmSync(workflowResultPath, { force: true });
		fs.rmSync(childDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		fs.rmSync(path.join(DIRS.results, `${childRunId}.json`), { force: true });
	});

	it("stops a live async workflow through its controller", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const controller = new AbortController();
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, new Map(), new Map([["workflow-stop", controller]]));
		const result = await executor.execute(
			"stop-call",
			{ action: "stop", id: "workflow-stop" },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(result.isError, undefined);
		assert.equal(controller.signal.aborted, true);
		assert.equal(controller.signal.reason instanceof Error ? controller.signal.reason.message : String(controller.signal.reason), "Workflow stopped.");
		assert.match(result.content[0]?.text ?? "", /Stop requested for async workflow workflow-stop/);
	});

	it("persists parent-stopped workflow children as stopped instead of failed", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ delay: 5_000, output: "too late" });
		const workflowControllers = new Map<string, AbortController>();
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, new Map(), workflowControllers);
		const started = await executor.execute(
			`workflow-stop-child-${Date.now()}`,
			{ workflowScript: `return await runs.run("review", { agent: "echo", task: "Wait" });` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.ok(started.details.asyncId);
		const workflowRunId = started.details.asyncId;
		const statusPath = path.join(started.details.asyncDir!, "status.json");
		for (let attempt = 0; attempt < 100; attempt++) {
			const status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
			if (status.steps?.some((step) => step.workflowKey === "review" && step.status === "running")) break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		for (let attempt = 0; attempt < 100 && mockPi.sessions[0]?.task === undefined; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(mockPi.sessions.length, 1);

		const stopped = await executor.execute(
			"stop-workflow-child",
			{ action: "stop", id: workflowRunId },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(stopped.isError, undefined);

		let status: AsyncStatus = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
		for (let attempt = 0; attempt < 100 && status.state !== "stopped"; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
		}
		assert.equal(status.state, "stopped");
		assert.equal(status.error, "Workflow stopped.");
		assert.equal(status.steps?.[0]?.status, "stopped");
		assert.equal(status.steps?.[0]?.stopped, true);
		assert.equal(status.steps?.[0]?.error, "Workflow stopped.");
		assert.equal(status.workflow?.trace.some((entry) => entry.key === "review" && entry.state === "stopped"), true);
		assert.equal(status.workflow?.trace.some((entry) => entry.key === "review" && entry.state === "failed"), false);

		let childSettled = false;
		for (let attempt = 0; attempt < 100; attempt++) {
			if (mockPi.sessions[0]?.aborted && mockPi.sessions[0]?.disposed) {
				childSettled = true;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(childSettled, true, "child session must be aborted and disposed after the workflow stop");
		await new Promise((resolve) => setTimeout(resolve, 50));
		status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
		assert.equal(status.steps?.[0]?.status, "stopped");
		assert.equal(status.steps?.[0]?.stopped, true);
		assert.equal(status.steps?.[0]?.error, "Workflow stopped.");

		fs.rmSync(started.details.asyncDir!, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		fs.rmSync(path.join(DIRS.results, `${workflowRunId}.json`), { force: true });
	});

	it("stops one live async workflow child without stopping the parent or sibling", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ matchArgIncludes: "Slow child", delay: 5_000, output: "slow late" });
		mockPi.onCall({ matchArgIncludes: "Fast child", delay: 250, output: "fast done" });
		const asyncJobs: SubagentState["asyncJobs"] = new Map();
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, asyncJobs);
		const started = await executor.execute(
			`workflow-child-stop-${Date.now()}`,
			{
				workflowScript: `
					const results = await runs.all([
						{ key: "slow", agent: "echo", task: "Slow child" },
						{ key: "fast", agent: "echo", task: "Fast child" }
					]);
					return results.map((result) => result.key + ":" + (result.stopped ? "stopped" : result.ok ? "ok" : "failed")).join(",");
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(started.isError, undefined);
		assert.ok(started.details.asyncDir);
		const workflowRunId = started.details.asyncId!;
		const statusPath = path.join(started.details.asyncDir, "status.json");
		const resultPath = path.join(DIRS.results, `${workflowRunId}.json`);
		let status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
		for (let attempt = 0; attempt < 150 && !status.steps?.some((step) => step.workflowKey === "slow" && step.status === "running"); attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
		}
		const listed = listAsyncRuns(DIRS.async, { sessionId: "session-123", runId: workflowRunId, exactRunId: true })
			.find((run) => run.id === workflowRunId);
		assert.equal(listed?.steps?.find((step) => step.workflowKey === "slow")?.childId, "slow");

		const stop = await executor.execute(
			"stop-workflow-child-only",
			{ action: "stop", id: workflowRunId, childId: "slow" },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(stop.isError, undefined, stop.content[0]?.text ?? "");
		assert.match(stop.content[0]?.text ?? "", /Stop requested for child slow/);

		for (let attempt = 0; attempt < 150 && status.state !== "complete"; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
		}
		assert.equal(status.state, "complete", status.error);
		assert.equal(status.stopped, undefined);
		assert.equal(status.steps?.find((step) => step.workflowKey === "slow")?.status, "stopped");
		assert.equal(status.steps?.find((step) => step.workflowKey === "slow")?.stopped, true);
		assert.equal(status.steps?.find((step) => step.workflowKey === "slow")?.error, "Workflow child 'slow' stopped.");
		assert.equal(status.steps?.find((step) => step.workflowKey === "fast")?.status, "completed");
		assert.equal(status.steps?.find((step) => step.workflowKey === "fast")?.stopped, undefined);
		const payload = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { state?: string; stopped?: boolean; results?: Array<{ workflowKey?: string; success?: boolean; stopped?: boolean }> };
		assert.equal(payload.state, "complete");
		assert.equal(payload.stopped, undefined);
		assert.equal(payload.results?.find((entry) => entry.workflowKey === "slow")?.stopped, true);
		assert.equal(payload.results?.find((entry) => entry.workflowKey === "fast")?.success, true);
		const childStatusEvents = fs.readFileSync(path.join(started.details.asyncDir, "events.jsonl"), "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type?: string; childId?: string; status?: string; reason?: string });
		assert.ok(childStatusEvents.some((event) => event.type === "subagent.child-status" && event.childId === "slow" && event.status === "stopping"));
		const stoppedChildStatus = childStatusEvents.findLast((event) => event.type === "subagent.child-status" && event.childId === "slow" && event.status === "stopped");
		assert.equal(stoppedChildStatus?.reason, "subagent-action");
		fs.rmSync(started.details.asyncDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
		fs.rmSync(resultPath, { force: true });
	});

	it("reports completed async workflows as not running when stopped after completion", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const runId = `workflow-stop-complete-${Date.now()}`;
		const asyncDir = path.join(DIRS.async, runId);
		fs.mkdirSync(asyncDir, { recursive: true });
		fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
			runId,
			sessionId: "session-123",
			mode: "workflow",
			state: "complete",
			startedAt: Date.now(),
			lastUpdate: Date.now(),
			cwd: tempDir,
			pid: process.pid,
		}), "utf-8");
		const asyncJobs: SubagentState["asyncJobs"] = new Map([[runId, {
			asyncId: runId,
			asyncDir,
			cwd: tempDir,
			status: "complete",
			mode: "workflow",
			agents: [],
			steps: [],
			startedAt: Date.now(),
			updatedAt: Date.now(),
		}]]);
		const executor = makeExecutor([makeAgent("echo")], {}, false, undefined, true, asyncJobs);

		const result = await executor.execute(
			"stop-completed-workflow",
			{ action: "stop", id: runId },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /No running or queued async run was found/);
		assert.doesNotMatch(result.content[0]?.text ?? "", /reload recovery/);
		fs.rmSync(asyncDir, { recursive: true, force: true });
	});

	it("keeps a git worktree clean while routing workflow children through one automatic mission", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "scanned auth" });
		mockPi.onCall({ output: "reviewed auth" });
		const projectDir = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(projectDir);
		execFileSync("git", ["init"], { cwd: projectDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: projectDir });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: projectDir });
		fs.writeFileSync(path.join(projectDir, "base.txt"), "base\n", "utf-8");
		execFileSync("git", ["add", "base.txt"], { cwd: projectDir });
		execFileSync("git", ["commit", "-m", "base"], { cwd: projectDir, stdio: "ignore" });
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const executor = makeExecutor([makeAgent("echo")], { missions: { globalIndex: false } });
			const result = await executor.execute(
				"scripted-workflow",
				{
					async: false,
					workflowScript: `
						const stateType = typeof state;
						const scan = await runs.run("scan", { agent: "echo", task: "Scan auth" });
						const review = await runs.run("review", { agent: "echo", task: "Review: " + scan.output });
						return { output: review.output, stateType };
					`,
				},
				new AbortController().signal,
				undefined,
				makeMinimalCtx(projectDir),
			);

			assert.equal(result.isError, undefined);
			assert.match(result.content[0]?.text ?? "", /reviewed auth/);
			assert.equal(result.details.mode, "workflow");
			assert.equal(result.details.results.length, 2);
			assert.deepEqual(result.details.results.map((entry) => entry.workflowKey), ["scan", "review"]);
			assert.equal(result.details.workflow?.value && (result.details.workflow.value as { stateType?: unknown }).stateType, "object");
			assert.ok(result.details.missionId);
			const missionFiles = fs.readdirSync(path.join(agentDir, "missions", "projects"), { recursive: true })
				.filter((entry) => typeof entry === "string" && entry.endsWith(".json"));
			assert.equal(missionFiles.length, 1);
			const mission = JSON.parse(fs.readFileSync(path.join(agentDir, "missions", "projects", missionFiles[0]!), "utf-8")) as { objective?: string };
			assert.equal(mission.objective, utils.PROMPT_REDACTED);
			assert.deepEqual(result.details.workflow?.trace.filter((entry) => entry.state === "completed").map((entry) => entry.key), ["scan", "review"]);
			assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: projectDir, encoding: "utf-8" }), "");
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
	});

	it("keeps workflow children mission-detached when automatic mission persistence fails", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "scanned auth" });
		mockPi.onCall({ output: "reviewed auth" });
		const blockedIndex = path.join(tempDir, "blocked-mission-index");
		fs.writeFileSync(blockedIndex, "not a directory", "utf-8");
		const executor = makeExecutor([makeAgent("echo")], { missions: { directory: ".pi/subagents/missions", globalIndexDir: blockedIndex } });

		const result = await executor.execute(
			"scripted-workflow-mission-warning",
			{
				async: false,
				workflowScript: `
					const scan = await runs.run("scan", { agent: "echo", task: "Scan auth" });
					const review = await runs.run("review", { agent: "echo", task: "Review: " + scan.output });
					return review.output;
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined);
		assert.equal(result.details.missionId, undefined);
		assert.match(result.details.missionWarning ?? "", /Mission tracking unavailable/);
		assert.equal(result.details.results.length, 2);
		const missionDir = path.join(tempDir, ".pi/subagents", "missions");
		const missionFiles = fs.existsSync(missionDir) ? fs.readdirSync(missionDir).filter((entry) => entry.endsWith(".json")) : [];
		assert.equal(missionFiles.length, 1);
	});

	it("shares durable workflow state across a mission and omits it for mission:false", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		const projectDir = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(projectDir);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const executor = makeExecutor([makeAgent("echo")], { missions: { globalIndex: false } });
			const first = await executor.execute(
				"mission-state-first",
				{
					async: false,
					mission: { title: "Stateful workflow" },
					workflowScript: `await state.set("review.stage", { count: 1 }); return await state.get("review.stage");`,
				},
				new AbortController().signal,
				undefined,
				makeMinimalCtx(projectDir),
			);
			assert.equal(first.isError, undefined, first.content[0]?.text ?? "first workflow failed");
			assert.ok(first.details.missionId);
			assert.deepEqual(first.details.workflow?.value, { count: 1 });
			const location = resolveMissionStoreLocation({ projectRoot: projectDir, agentDir });
			const statePath = missionStatePath(location, first.details.missionId);
			assert.equal(fs.existsSync(statePath), true);
			assert.equal(path.relative(projectDir, statePath).startsWith(".."), true);

			const second = await executor.execute(
				"mission-state-second",
				{ async: false, missionId: first.details.missionId, workflowScript: `return await state.get("review.stage");` },
				new AbortController().signal,
				undefined,
				makeMinimalCtx(projectDir),
			);
			assert.equal(second.isError, undefined, second.content[0]?.text ?? "second workflow failed");
			assert.deepEqual(second.details.workflow?.value, { count: 1 });

			const ephemeral = await executor.execute(
				"mission-state-off",
				{ async: false, mission: false, workflowScript: `return typeof state;` },
				new AbortController().signal,
				undefined,
				makeMinimalCtx(projectDir),
			);
			assert.equal(ephemeral.isError, undefined, ephemeral.content[0]?.text ?? "ephemeral workflow failed");
			assert.equal(ephemeral.details.workflow?.value, "undefined");
			assert.equal(ephemeral.details.missionId, undefined);
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
	});

	it("runs a direct single child in a managed worktree", { skip: !createSubagentExecutor || process.platform === "win32" ? "executor unavailable or worktree paths differ on Windows" : undefined }, async () => {
		execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: tempDir });
		fs.writeFileSync(path.join(tempDir, "base.txt"), "base\n", "utf-8");
		execFileSync("git", ["add", "base.txt"], { cwd: tempDir });
		execFileSync("git", ["commit", "-m", "base"], { cwd: tempDir, stdio: "ignore" });
		mockPi.onCall({ output: "isolated feature", writeFiles: [{ path: "feature.txt", content: "feature\n" }] });
		const executor = makeExecutor([makeAgent("worker")]);

		const result = await executor.execute(
			"direct-worktree",
			{ async: false, agent: "worker", task: "Implement feature", worktree: true },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "managed worktree child failed");
		assert.equal(mockPi.callCount(), 1);
		assert.equal(fs.existsSync(path.join(tempDir, "feature.txt")), false);
		const handoffPath = (result.content[0]?.text ?? "").match(/([^\s]+\/handoffs\/[^\s]+\.json)/)?.[1];
		assert.ok(handoffPath, result.content[0]?.text);
		const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf-8")) as {
			groups: Array<{
				cleanup: { state: string; tasks: Array<{ worktreeRemoved: boolean }> };
			}>;
		};
		assert.equal(handoff.groups[0]?.cleanup.state, "complete");
		assert.equal(handoff.groups[0]?.cleanup.tasks[0]?.worktreeRemoved, true);

	});

	it("aligns a forked workflow child session with its managed worktree cwd", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: tempDir });
		fs.writeFileSync(path.join(tempDir, "base.txt"), "base\n", "utf-8");
		execFileSync("git", ["add", "base.txt"], { cwd: tempDir });
		execFileSync("git", ["commit", "-m", "base"], { cwd: tempDir, stdio: "ignore" });

		const parentSessionFile = path.join(mockPi.dir, "parent-session.jsonl");
		const childSessionFile = path.join(mockPi.dir, "forked-child-session.jsonl");
		fs.writeFileSync(parentSessionFile, `${JSON.stringify({ type: "session", version: 3, id: "parent", cwd: tempDir })}\n`, "utf-8");
		const ctx = makeMinimalCtx(tempDir);
		Object.assign(ctx.sessionManager, {
			getSessionFile: () => parentSessionFile,
			getLeafId: () => "parent-leaf",
			openSession: () => ({
				createBranchedSession: () => {
					fs.writeFileSync(childSessionFile, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: tempDir })}\n`, "utf-8");
					return childSessionFile;
				},
			}),
		});
		mockPi.onCall({ output: "isolated fork child" });
		const executor = makeExecutor([makeAgent("worker", { defaultContext: "fork" })]);

		const result = await executor.execute(
			"forked-worktree-workflow",
			{ async: false, workflowScript: `return runs.run("isolated", { agent: "worker", task: "Work in isolation", worktree: true });` },
			new AbortController().signal,
			undefined,
			ctx,
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		const workflowValue = result.details.workflow?.value as { artifactPaths?: string[] } | undefined;
		const handoffPath = workflowValue?.artifactPaths?.find((candidate) => candidate.endsWith(".json") && candidate.includes("handoffs"));
		assert.ok(handoffPath, JSON.stringify(workflowValue));
		const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf-8")) as {
			groups: Array<{ cleanup: { tasks: Array<{ path: string }> } }>;
		};
		const managedWorktreeCwd = handoff.groups[0]?.cleanup.tasks[0]?.path;
		assert.ok(managedWorktreeCwd);
		const callCwd = readCall().cwd;
		assert.ok(callCwd);
		assert.notEqual(path.resolve(callCwd), path.resolve(tempDir));
		assert.equal(path.basename(callCwd), path.basename(managedWorktreeCwd));
		const sessionHeader = JSON.parse(fs.readFileSync(childSessionFile, "utf-8").split("\n", 1)[0]!) as { cwd?: string };
		assert.ok(sessionHeader.cwd);
		assert.equal(path.basename(sessionHeader.cwd), path.basename(callCwd));
	});

	it("stringifies workflow child results without object placeholders", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "first report", matchArgIncludes: "Review" });
		mockPi.onCall({ output: "second report", matchArgIncludes: "Monitor" });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.execute(
			"scripted-workflow-stringified-child-results",
			{
				async: false,
				workflowScript: `
					const [review, monitor] = await runs.all([
						{ key: "review", agent: "echo", task: "Review" },
						{ key: "monitor", agent: "echo", task: "Monitor" }
					]);
					return "## Lane 1\\n" + review + "\\n\\n---\\n\\n## Lane 2\\n" + monitor;
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		const text = result.content[0]?.text ?? "";
		assert.equal(result.isError, undefined, text || "workflow failed");
		assert.doesNotMatch(text, /\[object Object\]/);
		assert.match(text, /## Lane 1\nfirst report/);
		assert.match(text, /## Lane 2\nsecond report/);
		assert.equal(result.details.workflow?.value, "## Lane 1\nfirst report\n\n---\n\n## Lane 2\nsecond report");
	});

	it("stringifies awaited workflow child results without object placeholders", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "single report", matchArgIncludes: "Review" });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.execute(
			"scripted-workflow-stringified-single-child-result",
			{
				async: false,
				workflowScript: `
					const review = await runs.run("review", { agent: "echo", task: "Review" });
					return "## Lane\\n" + review;
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		const text = result.content[0]?.text ?? "";
		assert.equal(result.isError, undefined, text || "workflow failed");
		assert.doesNotMatch(text, /\[object Object\]/);
		assert.match(text, /## Lane\nsingle report/);
		assert.equal(result.details.workflow?.value, "## Lane\nsingle report");
	});

	it("derives workflow child output paths from the workflow output", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "first report", matchArgIncludes: "Review" });
		mockPi.onCall({ output: "second report", matchArgIncludes: "Monitor" });
		const executor = makeExecutor([makeAgent("echo")]);
		const workflowOutput = path.join(tempDir, "workflow-report.md");

		const result = await executor.execute(
			"scripted-workflow-child-output-defaults",
			{
				async: false,
				output: workflowOutput,
				workflowScript: `
					const children = await runs.all([
						{ key: "review", agent: "echo", task: "Review" },
						{ key: "monitor", agent: "echo", task: "Monitor" }
					]);
					return children.map(({ key, artifactPaths }) => ({ key, artifactPaths }));
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.match(fs.readFileSync(workflowOutput, "utf-8"), /Workflow completed\./);
		const value = result.details.workflow?.value as Array<{ key: string; artifactPaths: string[] }>;
		const childOutputs = value.map((child) => child.artifactPaths.find((candidate) => candidate.endsWith(".md")) ?? "").sort();
		assert.deepEqual(childOutputs, [
			path.join(tempDir, "workflow-report.monitor.md"),
			path.join(tempDir, "workflow-report.review.md"),
		]);
		assert.equal(fs.readFileSync(path.join(tempDir, "workflow-report.review.md"), "utf-8"), "first report");
		assert.equal(fs.readFileSync(path.join(tempDir, "workflow-report.monitor.md"), "utf-8"), "second report");
	});

	it("keys concurrent workflow children under distinct run-id session roots for an explicit sessionDir", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "first child" });
		mockPi.onCall({ output: "second child" });
		const sessionDir = path.join(tempDir, "fanout-sessions");
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.execute(
			"workflow-session-dir-fanout",
			{
				async: false,
				sessionDir,
				workflowScript: `
					const children = await runs.all([
						{ key: "first", agent: "echo", task: "First" },
						{ key: "second", agent: "echo", task: "Second" }
					]);
					return children.map(({ key }) => key);
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		const sessionArgs = readAllCallArgs(true)
			.map((args) => {
				const index = args.indexOf("--session");
				return index >= 0 ? args[index + 1] : undefined;
			})
			.filter((value): value is string => value !== undefined);
		assert.equal(sessionArgs.length, 2, `expected two --session child args, got ${JSON.stringify(sessionArgs)}`);
		const [firstSession, secondSession] = sessionArgs;
		assert.notEqual(firstSession, secondSession);
		for (const sessionFile of sessionArgs) {
			const relative = path.relative(sessionDir, sessionFile);
			const segments = relative.split(path.sep);
			assert.match(segments[0]!, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
			assert.deepEqual(segments.slice(1), ["run-0", "session.jsonl"]);
		}
		const runIdDirs = fs.readdirSync(sessionDir).sort();
		assert.equal(runIdDirs.length, 2);
		for (const runIdDir of runIdDirs) {
			assert.deepEqual(fs.readdirSync(path.join(sessionDir, runIdDir)), ["run-0"]);
		}
	});

	it("maps a task-requested report path to the workflow-saved child output", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "review report" });
		const requestedReport = path.join(tempDir, "requested-review.md");
		const workflowOutput = path.join(tempDir, "workflow-report.md");
		const result = await makeExecutor([makeAgent("echo")]).execute(
			"scripted-workflow-requested-output-mapping",
			{
				async: false,
				output: workflowOutput,
				workflowScript: `return await runs.run("review", { agent: "echo", task: ${JSON.stringify(`Review the change.\n\nWrite your findings to exactly this path: ${requestedReport}`)} });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		const savedReport = path.join(tempDir, "workflow-report.review.md");
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(fs.existsSync(requestedReport), false);
		assert.equal(fs.readFileSync(savedReport, "utf-8"), "review report");
		assert.deepEqual((result.details.workflow?.value as { outputPathMapping?: unknown }).outputPathMapping, {
			requestedPath: requestedReport,
			savedPath: savedReport,
		});
		assert.match(result.content[0]?.text ?? "", new RegExp(`Output path mappings: 'review': requested ${escapeRegExp(requestedReport)} -> saved ${escapeRegExp(savedReport)}`));
		assert.match(fs.readFileSync(workflowOutput, "utf-8"), /Output path mappings:/);
	});

	it("preserves output path mappings when an async workflow fails after a completed child", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "review report", matchArgIncludes: "Review first" });
		mockPi.onCall({ exitCode: 1, stderr: "later child failure", matchArgIncludes: "Fail later" });
		const requestedReport = path.join(tempDir, "requested-review.md");
		const workflowOutput = path.join(tempDir, "failed-workflow.md");
		const started = await makeExecutor([makeAgent("echo")]).execute(
			"async-workflow-failed-output-mapping",
			{
				async: true,
				output: workflowOutput,
				workflowScript: `
					await runs.run("review", { agent: "echo", task: ${JSON.stringify(`Review first.\n\nWrite your findings to exactly this path: ${requestedReport}`)} });
					await runs.run("fails", { agent: "echo", task: "Fail later" });
					throw new Error("later workflow failure");
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(started.isError, undefined);
		assert.ok(started.details.asyncId);
		assert.ok(started.details.asyncDir);
		const resultPath = path.join(DIRS.results, `${started.details.asyncId}.json`);
		for (let attempt = 0; attempt < 150 && !fs.existsSync(resultPath); attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const persisted = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { state?: string; summary?: string; results?: Array<{ workflowKey?: string; outputReference?: string; output?: string }> };
		const savedReport = path.join(tempDir, "failed-workflow.review.md");
		const expectedMapping = `Output path mappings: 'review': requested ${requestedReport} -> saved ${savedReport}`;
		assert.equal(persisted.state, "failed");
		assert.equal(persisted.results?.[0]?.workflowKey, "review");
		assert.equal(persisted.results?.[0]?.outputReference, savedReport);
		assert.equal(persisted.results?.[0]?.output, "review report");
		assert.match(persisted.summary ?? "", new RegExp(escapeRegExp(expectedMapping)));
		assert.equal(fs.readFileSync(savedReport, "utf-8"), "review report");

		fs.rmSync(started.details.asyncDir, { recursive: true, force: true });
		fs.rmSync(resultPath, { force: true });
	});

	it("uses child-cwd agent output defaults for omitted workflow child output", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "app report" });
		const appDir = path.join(tempDir, "packages", "app");
		fs.mkdirSync(appDir, { recursive: true });
		const rootAgents = [makeAgent("echo", { output: "root-report.md" })];
		const appAgents = [makeAgent("echo", { output: "app-report.md" })];
		const executor = makeExecutor(rootAgents, {}, false, undefined, true, new Map(), undefined, undefined, createEventBus(), (cwd) => path.resolve(cwd) === path.resolve(appDir) ? appAgents : rootAgents);

		const result = await executor.execute(
			"scripted-workflow-child-cwd-omitted-output-default",
			{
				async: false,
				workflowScript: `return await runs.run("app", { agent: "echo", task: "Review app", cwd: "packages/app" });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(fs.existsSync(path.join(appDir, "app-report.md")), false);
		assert.ok(result.details.results[0]?.savedOutputPath && pathContainsSegments(result.details.results[0].savedOutputPath, "artifacts", "outputs", "scripted-workflow-child-cwd-omitted-output-default"));
		assert.equal(path.basename(result.details.results[0]?.savedOutputPath ?? ""), "app-report.md");
		assert.equal(fs.readFileSync(result.details.results[0]?.savedOutputPath ?? "", "utf-8"), "app report");
		assert.equal(fs.existsSync(path.join(tempDir, "root-report.md")), false);
	});

	it("uses child-cwd agent output defaults for workflow output true", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "app report" });
		const appDir = path.join(tempDir, "packages", "app");
		fs.mkdirSync(appDir, { recursive: true });
		const rootAgents = [makeAgent("echo", { output: "root-report.md" })];
		const appAgents = [makeAgent("echo", { output: "app-report.md" })];
		const executor = makeExecutor(rootAgents, {}, false, undefined, true, new Map(), undefined, undefined, createEventBus(), (cwd) => path.resolve(cwd) === path.resolve(appDir) ? appAgents : rootAgents);

		const result = await executor.execute(
			"scripted-workflow-child-cwd-output-default",
			{
				async: false,
				workflowScript: `return await runs.run("app", { agent: "echo", task: "Review app", cwd: "packages/app", output: true });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(fs.existsSync(path.join(appDir, "app-report.md")), false);
		assert.ok(result.details.results[0]?.savedOutputPath && pathContainsSegments(result.details.results[0].savedOutputPath, "artifacts", "outputs", "scripted-workflow-child-cwd-output-default"));
		assert.equal(path.basename(result.details.results[0]?.savedOutputPath ?? ""), "app-report.md");
		assert.equal(fs.readFileSync(result.details.results[0]?.savedOutputPath ?? "", "utf-8"), "app report");
		assert.equal(fs.existsSync(path.join(tempDir, "root-report.md")), false);
	});

	it("reports workflow aggregate output write failures without throwing", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const outputDir = path.join(tempDir, "aggregate-dir");
		fs.mkdirSync(outputDir);
		const result = await makeExecutor([makeAgent("echo")]).execute(
			"scripted-workflow-aggregate-output-write-error",
			{
				async: false,
				output: outputDir,
				workflowScript: `return "ok";`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.match(result.content[0]?.text ?? "", /Workflow completed\./);
		assert.match(result.content[0]?.text ?? "", /Output file error:/);
		assert.match(result.content[0]?.text ?? "", new RegExp(escapeRegExp(outputDir)));
	});

	it("routes workflow relative outputs to the run output artifact directory", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "child report" });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.execute(
			"scripted-workflow-relative-output-base",
			{
				async: false,
				output: "workflow-summary.md",
				workflowScript: `return await runs.run("review", { agent: "echo", task: "Review", output: "plans/review.md" });`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(fs.existsSync(path.join(tempDir, "workflow-summary.md")), false);
		assert.equal(fs.existsSync(path.join(tempDir, "plans", "review.md")), false);
		const workflowOutputPath = path.join(TEMP_ARTIFACTS_DIR, "outputs", "scripted-workflow-relative-output-base", "workflow-summary.md");
		assert.match(fs.readFileSync(workflowOutputPath, "utf-8"), /Workflow completed\./);
		assert.ok(result.details.results[0]?.savedOutputPath && pathContainsSegments(result.details.results[0].savedOutputPath, "artifacts", "outputs", "scripted-workflow-relative-output-base", "plans"));
		assert.equal(path.basename(result.details.results[0]?.savedOutputPath ?? ""), "review.md");
		assert.equal(fs.readFileSync(result.details.results[0]?.savedOutputPath ?? "", "utf-8"), "child report");
	});

	it("rejects workflow child output collisions before launch", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const sharedOutput = path.join(tempDir, "shared.md");

		const duplicate = await executor.execute(
			"scripted-workflow-duplicate-child-output",
			{
				async: false,
				workflowScript: `return await runs.all([
					{ key: "review", agent: "echo", task: "Review", output: ${JSON.stringify(sharedOutput)} },
					{ key: "monitor", agent: "echo", task: "Monitor", output: ${JSON.stringify(sharedOutput)} }
				]);`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(duplicate.isError, undefined, duplicate.content[0]?.text ?? "workflow failed");
		const duplicateChildren = duplicate.details.workflow?.value as Array<{ ok: boolean; error?: string }>;
		assert.deepEqual(duplicateChildren.map(({ ok }) => ok), [false, false]);
		for (const child of duplicateChildren) {
			assert.match(child.error ?? "", /Workflow children 'review' and 'monitor' resolve output to the same path/);
			assert.match(child.error ?? "", new RegExp(escapeRegExp(sharedOutput)));
		}
		assert.equal(mockPi.callCount(), 0);

		const relativeDuplicateOutput = "relative-shared.md";
		const relativeDuplicate = await executor.execute(
			"scripted-workflow-relative-duplicate-child-output",
			{
				async: false,
				workflowScript: `return await runs.all([
					{ key: "review", agent: "echo", task: "Review", output: ${JSON.stringify(relativeDuplicateOutput)} },
					{ key: "monitor", agent: "echo", task: "Monitor", output: ${JSON.stringify(relativeDuplicateOutput)} }
				]);`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(relativeDuplicate.isError, undefined, relativeDuplicate.content[0]?.text ?? "workflow failed");
		const relativeDuplicateChildren = relativeDuplicate.details.workflow?.value as Array<{ ok: boolean; error?: string }>;
		assert.deepEqual(relativeDuplicateChildren.map(({ ok }) => ok), [false, false]);
		for (const child of relativeDuplicateChildren) {
			assert.match(child.error ?? "", /Workflow children 'review' and 'monitor' resolve output to the same path/);
			assert.match(child.error ?? "", new RegExp(`${escapeRegExp(TEMP_ARTIFACTS_DIR)}.*outputs.*${escapeRegExp(relativeDuplicateOutput)}`));
		}
		assert.equal(mockPi.callCount(), 0);
	});

	it("isolates colliding inherited agent-default outputs for parallel workflow children", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "review report", matchArgIncludes: "Review" });
		mockPi.onCall({ output: "monitor report", matchArgIncludes: "Monitor" });
		const result = await makeExecutor([makeAgent("echo", { output: "context.md" })]).execute(
			"scripted-workflow-parallel-inherited-output-collision",
			{
				async: false,
				workflowScript: `return await runs.all([
					{ key: "review", agent: "echo", task: "Review" },
					{ key: "monitor", agent: "echo", task: "Monitor" }
				]);`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		const children = result.details.workflow?.value as Array<{ ok: boolean }>;
		assert.deepEqual(children.map(({ ok }) => ok), [true, true]);
		const outputPaths = result.details.results.map(({ savedOutputPath }) => savedOutputPath ?? "").sort();
		assert.equal(outputPaths.length, 2);
		assert.notEqual(outputPaths[0], outputPaths[1]);
		assert.ok(pathContainsSegments(outputPaths[0]!, "artifacts", "outputs"));
		assert.ok(pathContainsSegments(outputPaths[1]!, "artifacts", "outputs"));
		assert.match(path.basename(outputPaths[0]!), /^(monitor|review)\.md$/);
		assert.match(path.basename(outputPaths[1]!), /^(monitor|review)\.md$/);
		assert.deepEqual(outputPaths.map((outputPath) => fs.readFileSync(outputPath, "utf-8")).sort(), ["monitor report", "review report"]);
		assert.equal(fs.existsSync(path.join(tempDir, "context.md")), false);
	});

	it("reroutes a later inherited agent-default output collision", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "first report", matchArgIncludes: "First" });
		mockPi.onCall({ output: "second report", matchArgIncludes: "Second" });
		const result = await makeExecutor([makeAgent("echo", { output: "context.md" })]).execute(
			"scripted-workflow-sequential-inherited-output-collision",
			{
				async: false,
				workflowScript: `
					const first = await runs.run("first", { agent: "echo", task: "First" });
					const second = await runs.run("second", { agent: "echo", task: "Second" });
					return [first, second];
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		const children = result.details.workflow?.value as Array<{ ok: boolean }>;
		assert.deepEqual(children.map(({ ok }) => ok), [true, true]);
		assert.equal(fs.existsSync(path.join(tempDir, "context.md")), false);
		const outputPaths = result.details.results.map(({ savedOutputPath }) => savedOutputPath ?? "");
		assert.ok(pathContainsSegments(outputPaths[0]!, "artifacts", "outputs"));
		assert.equal(path.basename(outputPaths[0]!), "context.md");
		assert.equal(fs.readFileSync(outputPaths[0]!, "utf-8"), "first report");
		assert.ok(pathContainsSegments(outputPaths[1]!, "artifacts", "outputs"));
		assert.equal(path.basename(outputPaths[1]!), "second.md");
		assert.equal(fs.readFileSync(outputPaths[1]!, "utf-8"), "second report");
	});

	it("gives an output-less resume of an earlier workflow stage its own default output", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const applyPath = path.join(tempDir, "apply.md");
		mockPi.onCall({ output: "apply report" });
		mockPi.onCall({ output: "deslop report" });
		const result = await makeExecutor([makeAgent("echo")]).execute(
			"scripted-workflow-resume-without-output",
			{
				async: false,
				workflowScript: `
					const apply = await runs.run("apply", { agent: "echo", task: "Apply", acceptance: false, output: ${JSON.stringify(applyPath)} });
					const deslop = await runs.run("deslop", { resume: apply.runId, task: "Deslop" });
					return [apply, deslop];
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		const children = result.details.workflow?.value as Array<{ ok: boolean }>;
		assert.deepEqual(children.map(({ ok }) => ok), [true, true]);
		assert.equal(fs.readFileSync(applyPath, "utf-8"), "apply report");
		const deslopPath = result.details.results[1]?.savedOutputPath ?? "";
		assert.ok(pathContainsSegments(deslopPath, "artifacts", "outputs"));
		assert.equal(path.basename(deslopPath), "deslop.md");
		assert.equal(fs.readFileSync(deslopPath, "utf-8"), "deslop report");
	});

	it("gives an output-less resume of an outside run its own report path instead of overwriting that run's report", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const outsidePath = path.join(tempDir, "outside.md");
		const executor = makeExecutor([makeAgent("echo")]);
		const ctx = makeMinimalCtx(tempDir);
		mockPi.onCall({ output: "outside report" });
		const outside = await executor.execute(
			"outside-foreground-run",
			{ async: false, workflowScript: `return runs.run("outside", { agent: "echo", task: "Outside", acceptance: false, output: ${JSON.stringify(outsidePath)} });` },
			new AbortController().signal, undefined, ctx,
		);
		const outsideRunId = (outside.details.workflow?.value as { runId: string }).runId;
		mockPi.onCall({ output: "apply report" });
		mockPi.onCall({ output: "deslop report" });
		const result = await executor.execute(
			"scripted-workflow-chained-resume-without-output",
			{
				async: false,
				workflowScript: `
					const apply = await runs.run("apply", { resume: ${JSON.stringify(outsideRunId)}, task: "Apply" });
					const deslop = await runs.run("deslop", { resume: apply.runId, task: "Deslop" });
					return [apply, deslop];
				`,
			},
			new AbortController().signal, undefined, ctx,
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(fs.readFileSync(outsidePath, "utf-8"), "outside report");
		const applyPath = result.details.results[0]?.savedOutputPath ?? "";
		assert.equal(path.basename(applyPath), "apply.md");
		assert.equal(fs.readFileSync(applyPath, "utf-8"), "apply report");
		const deslopPath = result.details.results[1]?.savedOutputPath ?? "";
		assert.equal(path.basename(deslopPath), "deslop.md");
		assert.equal(fs.readFileSync(deslopPath, "utf-8"), "deslop report");
	});

	it("keeps an outside run's report when the resuming workflow's default output names the same file", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const outsidePath = path.join(tempDir, "report.apply.md");
		const executor = makeExecutor([makeAgent("echo")]);
		const ctx = makeMinimalCtx(tempDir);
		mockPi.onCall({ output: "outside report" });
		const outside = await executor.execute(
			"outside-same-default",
			{ async: false, workflowScript: `return runs.run("outside", { agent: "echo", task: "Outside", acceptance: false, output: ${JSON.stringify(outsidePath)} });` },
			new AbortController().signal, undefined, ctx,
		);
		const outsideRunId = (outside.details.workflow?.value as { runId: string }).runId;
		mockPi.onCall({ output: "apply report" });
		const result = await executor.execute(
			"scripted-workflow-resume-same-default",
			{ async: false, output: path.join(tempDir, "report.md"), workflowScript: `return runs.run("apply", { resume: ${JSON.stringify(outsideRunId)}, task: "Apply" });` },
			new AbortController().signal, undefined, ctx,
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(fs.readFileSync(outsidePath, "utf-8"), "outside report");
		const applyPath = result.details.results[0]?.savedOutputPath ?? "";
		assert.notEqual(applyPath, outsidePath);
		assert.equal(fs.readFileSync(applyPath, "utf-8"), "apply report");
	});

	it("gives an output-less retained resume its own default output when an earlier stage owns its report path", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const retainedRunId = `retained-claimed-output-${Date.now()}`;
		const applyPath = path.join(tempDir, "apply.md");
		const cleanupRetainedRun = writeRetainedEchoRun(retainedRunId, { outputPath: applyPath, state: "complete", steps: 1 });
		mockPi.onCall({ output: "apply report", matchArgIncludes: "Apply" });
		mockPi.onCall({ output: "deslop report", matchArgIncludes: "Deslop" });

		try {
			const result = await makeExecutor([makeAgent("echo")]).execute(
				"scripted-workflow-retained-resume-claimed-output",
				{
					async: false,
					workflowScript: `
						const apply = await runs.run("apply", { agent: "echo", task: "Apply", acceptance: false, output: ${JSON.stringify(applyPath)} });
						const deslop = await runs.run("deslop", { resume: ${JSON.stringify(retainedRunId)}, task: "Deslop" });
						return [apply, deslop];
					`,
				},
				new AbortController().signal,
				undefined,
				makeMinimalCtx(tempDir),
			);

			assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
			const children = result.details.workflow?.value as Array<{ ok: boolean }>;
			assert.deepEqual(children.map(({ ok }) => ok), [true, true]);
			assert.equal(fs.readFileSync(applyPath, "utf-8"), "apply report");
			const deslopPath = result.details.results[1]?.savedOutputPath ?? "";
			assert.equal(path.basename(deslopPath), "deslop.md");
			assert.equal(fs.readFileSync(deslopPath, "utf-8"), "deslop report");
		} finally {
			cleanupRetainedRun();
		}
	});

	it("preserves a rejected file-only child report when its path matches workflow output", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const usefulReport = "# Review findings\n\nThe implementation loses the final report.";
		const sharedOutput = path.join(tempDir, "review.md");
		mockPi.onCall({ stdoutRaw: `${JSON.stringify(events.assistantMessage(usefulReport))}\n` });
		const executor = makeExecutor([makeAgent("reviewer", { tools: ["read"] })]);

		const result = await executor.execute(
			"scripted-workflow-file-only-acceptance-collision",
			{
				async: false,
				output: sharedOutput,
				workflowScript: `
					const child = await runs.run("review", {
						agent: "reviewer",
						task: "Write a structured review report.",
						output: ${JSON.stringify(sharedOutput)},
						outputMode: "file-only",
						acceptance: { level: "checked", criteria: ["Return the structured review report"] }
					});
					if (!child.ok) throw new Error(child.error);
					return child;
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", new RegExp(escapeRegExp(sharedOutput)));
		assert.equal(result.details.results[0]?.acceptance?.status, "rejected");
		assert.match(result.details.results[0]?.acceptance?.runtimeChecks[0]?.message ?? "", /Structured acceptance report not found/);
		assert.equal(result.details.results[0]?.savedOutputPath, sharedOutput);
		assert.deepEqual(fs.readFileSync(sharedOutput), Buffer.from(usefulReport));
	});

	it("continues to a read-only review after malformed file-only acceptance metadata", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const sharedOutput = path.join(tempDir, "implementation-report.md");
		const malformed = `ACCEPTANCE_REPORT: ${JSON.stringify({ criteriaSatisfied: true, commandsRun: ["npm test"] })}`;
		mockPi.onCall({
			output: "Implementation report persisted.",
			matchArgIncludes: "Write implementation report",
			jsonl: [...events.completedWrite(sharedOutput, malformed), events.assistantMessage("Implementation report persisted.")],
			writeFiles: [{ path: sharedOutput, content: malformed }],
		});
		mockPi.onCall({ output: "Read-only review completed.", matchArgIncludes: "Review the persisted implementation report without editing it" });
		const executor = makeExecutor([
			makeAgent("worker", { tools: ["read", "write"] }),
			makeAgent("reviewer", { tools: ["read"] }),
		]);

		const result = await executor.execute(
			"scripted-workflow-malformed-acceptance-recovery",
			{
				async: false,
				workflowScript: `
					const writer = await runs.run("writer", {
						agent: "worker",
						task: "Write implementation report",
						output: ${JSON.stringify(sharedOutput)},
						outputMode: "file-only",
						acceptance: { level: "checked", criteria: ["Return the implementation report"] }
					});
					const review = await runs.run("review", {
						agent: "reviewer",
						task: "Review the persisted implementation report without editing it",
						acceptance: false
					});
					return { writerOk: writer.ok, writerRecovery: writer.recovery, reviewOk: review.ok };
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		const value = result.details.workflow?.value as { writerOk?: boolean; writerRecovery?: { status?: string; reason?: string; reportPath?: string; reportHash?: string }; reviewOk?: boolean };
		assert.equal(value.writerOk, false);
		assert.equal(value.writerRecovery?.status, "available-for-review");
		assert.equal(value.writerRecovery?.reason, "acceptance-metadata-rejected");
		assert.equal(value.writerRecovery?.reportPath, sharedOutput);
		assert.match(value.writerRecovery?.reportHash ?? "", /^[0-9a-f]{64}$/);
		assert.equal(value.reviewOk, true);
		assert.equal(result.details.results[0]?.acceptance?.status, "rejected");
		assert.equal(result.details.results[0]?.outputReference?.path, sharedOutput);
		assert.equal(result.details.results[0]?.savedOutputPath, sharedOutput);
		assert.equal(result.details.workflowChildren?.children.find((child) => child.childId === "writer")?.state, "rejected");
		assert.deepEqual(fs.readFileSync(sharedOutput, "utf-8"), malformed);
	});

	it("identifies validation failures before any workflow child launches", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("worker")]);
		const workflowId = "scripted-workflow-invalid-nested-async";
		const result = await executor.execute(
			workflowId,
			{
				async: false,
				workflowScript: `const lane = async () => runs.run("writer", { agent: "worker", task: "write" }); return lane();`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", new RegExp(`Workflow '${workflowId}' validation failed before child launch; no children launched`));
		assert.match(result.content[0]?.text ?? "", /Parallel plus sequential rewrite/);
		assert.deepEqual(result.details.results, []);
		assert.equal(result.details.workflow?.failureKind, "validation");
	});

	it("removes stale workflow output when a child claims its path but writes no report", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const sharedOutput = path.join(tempDir, "failed-review.md");
		fs.writeFileSync(sharedOutput, "stale workflow output", "utf-8");
		mockPi.onCall({ exitCode: 1, stderr: "review child failed before writing output" });
		const executor = makeExecutor([makeAgent("reviewer")]);

		const result = await executor.execute(
			"scripted-workflow-missing-child-output-collision",
			{
				async: false,
				output: sharedOutput,
				workflowScript: `
					const child = await runs.run("review", {
						agent: "reviewer",
						task: "Write a review report.",
						output: ${JSON.stringify(sharedOutput)},
						outputMode: "file-only"
					});
					if (!child.ok) throw new Error(child.error);
					return child;
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /review child failed before writing output/);
		assert.equal(fs.existsSync(sharedOutput), false);
	});

	it("keeps a report another writer puts at the output path while a workflow runs and then fails", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const sharedOutput = path.join(tempDir, "shared-report.md");
		mockPi.onCall({ exitCode: 1, stderr: "child failed", writeFiles: [{ path: sharedOutput, content: "newer run's report" }] });
		const result = await makeExecutor([makeAgent("echo")]).execute(
			"scripted-workflow-shared-output-race",
			{ async: false, output: sharedOutput, workflowScript: `const child = await runs.run("work", { agent: "echo", task: "Work" }); if (!child.ok) throw new Error(child.error); return child;` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(result.isError, true);
		assert.equal(fs.readFileSync(sharedOutput, "utf-8"), "newer run's report");
	});

	it("leaves a failed async workflow's declared output file unwritten", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const asyncOutput = path.join(tempDir, "async-review.md");
		const started = await makeExecutor([makeAgent("echo")]).execute("scripted-workflow-failed-async-output", { async: true, output: asyncOutput, workflowScript: `throw new Error("review step failed");` }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		const resultPath = await waitForAsyncResultFile(started.details.asyncId!, 6_000);
		const payload = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { success?: boolean; summary?: string };
		assert.equal(payload.success, false);
		assert.match(payload.summary ?? "", /review step failed/);
		assert.equal(fs.existsSync(asyncOutput), false);
		fs.rmSync(started.details.asyncDir!, { recursive: true, force: true });
		fs.rmSync(resultPath, { force: true });
	});

	it("rejects sequential workflow child output collisions before launch", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "first report" });
		const executor = makeExecutor([makeAgent("echo")]);
		const sharedOutput = path.join(tempDir, "sequential-shared.md");

		const result = await executor.execute(
			"scripted-workflow-sequential-output-collision",
			{
				async: false,
				workflowScript: `
					const first = await runs.run("review", { agent: "echo", task: "Review", output: ${JSON.stringify(sharedOutput)} });
					const second = await runs.run("monitor", { agent: "echo", task: "Monitor", output: ${JSON.stringify(sharedOutput)} })
						.catch((error) => ({ ok: false, error: error.message }));
					return [first, second];
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		const children = result.details.workflow?.value as Array<{ ok: boolean; error?: string }>;
		assert.deepEqual(children.map(({ ok }) => ok), [true, false]);
		assert.match(children[1]?.error ?? "", /Workflow children 'review' and 'monitor' resolve output to the same path/);
		assert.match(children[1]?.error ?? "", new RegExp(escapeRegExp(sharedOutput)));
		assert.equal(mockPi.callCount(), 1);
	});

	it("checks workflow child output collisions against configured output base", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const configuredBase = path.join(tempDir, "configured-outputs");
		const workflowOutput = "shared.md";

		const resolvedSharedOutput = path.join(configuredBase, workflowOutput);
		const agentDefaultResult = await makeExecutor([makeAgent("echo", { output: workflowOutput })], { singleRunOutputBaseDir: configuredBase }).execute(
			"scripted-workflow-configured-agent-default-output-collision",
			{
				async: false,
				workflowScript: `return await runs.all([
					{ key: "review", agent: "echo", task: "Review", output: true },
					{ key: "monitor", agent: "echo", task: "Monitor", output: true }
				]);`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(agentDefaultResult.isError, undefined, agentDefaultResult.content[0]?.text ?? "workflow failed");
		const agentDefaultChildren = agentDefaultResult.details.workflow?.value as Array<{ ok: boolean; error?: string }>;
		assert.deepEqual(agentDefaultChildren.map(({ ok }) => ok), [false, false]);
		for (const child of agentDefaultChildren) {
			assert.match(child.error ?? "", /Workflow children 'review' and 'monitor' resolve output to the same path/);
			assert.match(child.error ?? "", new RegExp(escapeRegExp(resolvedSharedOutput)));
		}
		assert.equal(mockPi.callCount(), 0);
	});

	it("lets runs.all siblings settle when one child fails", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ exitCode: 1, stderr: "first child failed" });
		mockPi.onCall({ output: "second child completed" });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.execute(
			"scripted-workflow-settlement",
			{
				async: false,
				workflowScript: `
					const children = await runs.all([
						{ key: "first", agent: "echo", task: "First task" },
						{ key: "second", agent: "echo", task: "Second task" }
					]);
					return children.map(({ key, ok, error }) => error === undefined ? { key, ok } : { key, ok, error });
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(mockPi.callCount(), 2);
		const value = result.details.workflow?.value as Array<{ key: string; ok: boolean; error?: string }>;
		assert.deepEqual(value.map(({ key }) => key), ["first", "second"]);
		assert.deepEqual(value.map(({ ok }) => ok).sort(), [false, true]);
		const failed = value.find(({ ok }) => !ok);
		const succeeded = value.find(({ ok }) => ok);
		assert.match(failed?.error ?? "", /first child failed/);
		assert.equal(failed?.error?.match(/first child failed/g)?.length, 1);
		assert.equal(succeeded?.error, undefined);
		assert.deepEqual(result.details.workflow?.trace.filter((entry) => entry.state !== "started").map(({ state }) => state).sort(), ["completed", "failed"]);
	});

	it("rejects keyed runs.all result access before launching children", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "first child completed", matchArgIncludes: "First task" });
		mockPi.onCall({ output: "second child completed", matchArgIncludes: "Second task" });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.executePublic(
			"scripted-workflow-runs-all-keyed-result-access",
			{
				async: false,
				workflowScript: `
					const children = await runs.all([
						{ key: "first", agent: "echo", task: "First task" },
						{ key: "second", agent: "echo", task: "Second task" }
					]);
					return children.first.output;
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.equal(mockPi.callCount(), 0);
		const payload = JSON.parse(result.content[0]?.text ?? "null") as { ok?: boolean; errors?: Array<{ message?: string }> };
		assert.equal(payload.ok, false);
		assert.match(payload.errors?.[0]?.message ?? "", /runs\.all returns an ordered array/);
		assert.match(payload.errors?.[0]?.message ?? "", /'children\.first' is keyed access/);
		assert.equal(result.details.workflow, undefined);
	});

	it("allows keyed access on a nested binding that shadows a runs.all result", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "first child completed", matchArgIncludes: "First task" });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.executePublic(
			"scripted-workflow-runs-all-shadowed-result-access",
			{
				async: false,
				workflowScript: `
					const children = await runs.all([
						{ key: "first", agent: "echo", task: "First task" }
					]);
					let local;
					{
						const children = { first: { output: "shadowed" } };
						local = children.first.output;
					}
					return { local, child: children[0].output };
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(mockPi.callCount(), 1);
		assert.deepEqual(result.details.workflow?.value, { local: "shadowed", child: "first child completed" });
	});

	it("keeps array access working when runs.all child keys collide with array properties", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "length child completed", matchArgIncludes: "Length task" });
		mockPi.onCall({ output: "map child completed", matchArgIncludes: "Map task" });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.executePublic(
			"scripted-workflow-runs-all-colliding-key-access",
			{
				async: false,
				workflowScript: `
					const children = await runs.all([
						{ key: "length", agent: "echo", task: "Length task" },
						{ key: "map", agent: "echo", task: "Map task" }
					]);
					const [, second] = children;
					return {
						length: children.length,
						first: children[0].output,
						second: second.output,
						outputs: children.map((child) => child.output),
						children
					};
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(mockPi.callCount(), 2);
		const value = result.details.workflow?.value as { length?: number; first?: string; second?: string; outputs?: string[]; children?: Array<{ key?: string; ok?: boolean; output?: string }> } | undefined;
		assert.equal(value?.length, 2);
		assert.equal(value?.first, "length child completed");
		assert.equal(value?.second, "map child completed");
		assert.deepEqual(value?.outputs, ["length child completed", "map child completed"]);
		assert.deepEqual(value?.children?.map(({ key, ok, output }) => ({ key, ok, output })), [
			{ key: "length", ok: true, output: "length child completed" },
			{ key: "map", ok: true, output: "map child completed" },
		]);
	});

	it("emits runs.all results as plain arrays", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "first child completed", matchArgIncludes: "First task" });
		mockPi.onCall({ output: "second child completed", matchArgIncludes: "Second task" });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.execute(
			"scripted-workflow-runs-all-emitted-array",
			{
				async: false,
				workflowScript: `
					const children = await runs.all([
						{ key: "first", agent: "echo", task: "First task" },
						{ key: "second", agent: "echo", task: "Second task" }
					]);
					emit(children);
					return children.map((child) => child.output);
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(mockPi.callCount(), 2);
		assert.deepEqual((result.details.workflow?.emits[0] as Array<{ key: string; output: string }>).map(({ key, output }) => ({ key, output })), [
			{ key: "first", output: "first child completed" },
			{ key: "second", output: "second child completed" },
		]);
		assert.deepEqual(result.details.workflow?.value, ["first child completed", "second child completed"]);
	});

	it("cuts an oversized foreground workflow return, keeps the call trace, and saves the full result", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "scan done" });
		const result = await makeExecutor([makeAgent("echo")]).execute(
			"scripted-workflow-large-return",
			{ async: false, workflowScript: `await runs.run("scan", { agent: "echo", task: "Scan" }); return "x".repeat(210000);` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		const text = result.content[0]?.text ?? "";
		assert.equal(result.isError, undefined, text);
		assert.ok(Buffer.byteLength(text, "utf-8") < 210_000);
		assert.match(text.slice(-500), /Call trace:\n- run scan: started\n- run scan: completed/);
		const savedPath = /\[TRUNCATED: .* - full output at (.+)\]/.exec(text)?.[1];
		assert.ok(savedPath, text.slice(0, 500));
		assert.ok(!savedPath.includes(`${path.sep}outputs${path.sep}`), `full result must not share the child outputs tree: ${savedPath}`);
		assert.ok(fs.readFileSync(savedPath, "utf-8").includes(`Return:\n${"x".repeat(210000)}`));
		// Age-based artifact retention must remove the saved full result like other run artifacts.
		const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
		fs.utimesSync(savedPath, old, old);
		fs.rmSync(path.join(TEMP_ARTIFACTS_DIR, ".last-cleanup"), { force: true });
		cleanupOldArtifacts(TEMP_ARTIFACTS_DIR, 1);
		assert.equal(fs.existsSync(savedPath), false);
	});

	it("marks cut async workflow return previews and points to the full value", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const result = await executor.execute("scripted-workflow-large-async-return", { async: true, workflowScript: `return "y".repeat(2000);` }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		const workflowRunId = result.details.asyncId!;
		const statusPath = path.join(result.details.asyncDir!, "status.json");
		let status: { state?: string } = {};
		for (let attempt = 0; attempt < 300; attempt++) {
			status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
			if (status.state === "complete" || status.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(status.state, "complete");
		const resultPath = path.join(DIRS.results, `${workflowRunId}.json`);
		const summary = (JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { summary?: string }).summary ?? "";
		assert.ok(summary.includes(`Return: ${"y".repeat(1000)}… (truncated; full return value and emits: ${statusPath} (workflow.value, workflow.emits))`), summary);
		const statusText = (await executor.execute("status-large-return", { action: "status", id: workflowRunId }, new AbortController().signal, undefined, makeMinimalCtx(tempDir))).content[0]?.text ?? "";
		assert.match(statusText, /Return: "y{239}…/);
		assert.ok(statusText.includes(`Full return value and emits: ${statusPath} (workflow.value, workflow.emits)`), statusText);
		fs.rmSync(result.details.asyncDir!, { recursive: true, force: true });
		fs.rmSync(resultPath, { force: true });
	});

	it("bounds a large child error in the workflow call trace", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ exitCode: 1, stderr: "c".repeat(300000) });
		const result = await makeExecutor([makeAgent("echo")]).execute(
			"scripted-workflow-large-child-error",
			{ async: false, workflowScript: `try { await runs.run("scan", { agent: "echo", task: "Scan" }); } catch {} return "done";` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		const text = result.content[0]?.text ?? "";
		assert.ok(Buffer.byteLength(text, "utf-8") < 50_000, `${Buffer.byteLength(text, "utf-8")} bytes`);
		assert.match(text, /- run scan: failed [\s\S]*c… \(\+\d+ chars\)/);
		const savedPath = /\[TRUNCATED: trace errors shortened - full output at (.+)\]/.exec(text)?.[1];
		assert.ok(savedPath && fs.readFileSync(savedPath, "utf-8").includes("c".repeat(300000)), text.slice(-400));
	});

	it("caps an oversized thrown workflow error in foreground text and async summaries", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const workflowScript = `throw new Error("e".repeat(300000));`;
		const foreground = await executor.execute("scripted-workflow-large-error", { async: false, workflowScript }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		const text = foreground.content[0]?.text ?? "";
		assert.equal(foreground.isError, true);
		assert.ok(Buffer.byteLength(text, "utf-8") < 300_000);
		const savedPath = /\[TRUNCATED: .* - full output at (.+)\]/.exec(text)?.[1];
		assert.ok(savedPath && fs.readFileSync(savedPath, "utf-8").includes("e".repeat(300000)), text.slice(0, 500));

		const started = await executor.execute("scripted-workflow-large-async-error", { async: true, workflowScript }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		const statusPath = path.join(started.details.asyncDir!, "status.json");
		let status: { state?: string; error?: string } = {};
		for (let attempt = 0; attempt < 300; attempt++) {
			status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
			if (status.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(status.state, "failed");
		assert.ok(status.error?.includes("e".repeat(300000)));
		const resultPath = path.join(DIRS.results, `${started.details.asyncId}.json`);
		const summary = (JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { summary?: string }).summary ?? "";
		assert.ok(summary.length < 2_000 && summary.includes(`… (truncated; full error: ${statusPath} (error))`), summary.slice(0, 300));
		fs.rmSync(started.details.asyncDir!, { recursive: true, force: true });
		fs.rmSync(resultPath, { force: true });
	});

	it("rejects an over-limit runs.all batch before launching any workflow child", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")], { maxSubagentSpawnsPerRun: 1 });

		const result = await executor.execute(
			"scripted-workflow-fanout-limit",
			{
				async: false,
				workflowScript: `return await runs.all([
					{ key: "first", agent: "echo", task: "First task" },
					{ key: "second", agent: "echo", task: "Second task" }
				]);`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.equal(mockPi.callCount(), 0);
		assert.match(result.content[0]?.text ?? "", /validation failed before child launch; no children launched/);
		assert.match(result.content[0]?.text ?? "", /'first', 'second'.*minimum required: 2; configured: 1/);
		assert.equal(result.details.workflow, undefined);
	});

	it("rejects an unknown literal agent before launching any workflow child", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("reviewer")]);
		const workflowScript = `const scan = await runs.run("scan", { agent: "reviewer", task: "Scan" });\nreturn runs.run("review", { agent: "reviwer", task: scan.output });`;

		const result = await executor.execute("scripted-workflow-unknown-agent", { async: false, workflowScript }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(result.isError, true);
		assert.equal(mockPi.callCount(), 0);
		assert.match(result.content[0]?.text ?? "", /no children launched\. runs\.run: Unknown agent 'reviwer'\. Did you mean 'reviewer'\?/);

		const validation = await executor.execute("scripted-workflow-unknown-agent-validate", { action: "validate", workflowScript }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
		assert.equal(validation.isError, true);
		assert.deepEqual(JSON.parse(validation.content[0]?.text ?? "").errors.map((error: { kind?: string; line?: number }) => ({ kind: error.kind, line: error.line })), [{ kind: "agent", line: 2 }]);
	});

	it("rejects an unknown literal agent in a child with its own cwd before launching any workflow child", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("reviewer")]);
		// The named parallel workflow writes each task's cwd onto its runs.all item; that must not hide the agent name from validation.
		const result = await executor.executePublic(
			"parallel-unknown-agent-own-cwd",
			{ workflow: "parallel", args: { tasks: [{ agent: "reviwer", cwd: tempDir, task: "Review src/api" }] } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.equal(mockPi.callCount(), 0);
		assert.deepEqual(result.details.results, []);
		const errors = JSON.parse(result.content[0]?.text ?? "").errors.map((error: { kind?: string; message?: string }) => ({ kind: error.kind, message: error.message }));
		assert.deepEqual(errors.map((error) => error.kind), ["agent"]);
		assert.match(errors[0]?.message ?? "", /runs\.all item: Unknown agent 'reviwer'\. Did you mean 'reviewer'\?/);
	});

	it("checks a child with its own cwd against the agents discovered there", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const childCwd = path.join(tempDir, "child-cwd");
		fs.mkdirSync(childCwd, { recursive: true });
		// 'reviewer' exists only at the child cwd; 'worker' exists only at the workflow cwd.
		const executor = makeExecutor([], {}, false, undefined, true, new Map(), undefined, undefined, createEventBus(), (cwd) => cwd === childCwd ? [makeAgent("reviewer")] : [makeAgent("worker")]);
		const launch = (id: string, tasks: Array<{ agent: string; task: string; cwd?: string }>) => executor.executePublic(id, { workflow: "parallel", args: { tasks }, async: false }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));

		mockPi.onCall({ output: "Child cwd agent completed" });
		mockPi.onCall({ output: "Workflow cwd agent completed" });
		const placed = await launch("parallel-agent-own-cwd", [{ agent: "reviewer", cwd: childCwd, task: "Review" }, { agent: "worker", task: "Write" }]);
		assert.equal(placed.isError, undefined, placed.content[0]?.text ?? "parallel workflow failed");
		assert.equal(mockPi.callCount(), 2);

		const misplaced = await launch("parallel-agent-own-cwd-misplaced", [{ agent: "worker", cwd: childCwd, task: "Write" }]);
		assert.equal(misplaced.isError, true);
		assert.equal(mockPi.callCount(), 2);
		const errors = JSON.parse(misplaced.content[0]?.text ?? "").errors.map((error: { kind?: string; message?: string }) => ({ kind: error.kind, message: error.message }));
		assert.deepEqual(errors.map((error) => error.kind), ["agent"]);
		assert.match(errors[0]?.message ?? "", /runs\.all item: Unknown agent 'worker'\./);
	});

	it("checks a child with its own absolute cwd when the workflow cwd differs from the parent cwd", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const childCwd = path.join(tempDir, "project", "child-cwd");
		fs.mkdirSync(childCwd, { recursive: true });
		// 'reviewer' exists only at the child cwd; nothing exists at the workflow cwd or the parent cwd.
		const executor = makeExecutor([], {}, false, undefined, true, new Map(), undefined, undefined, createEventBus(), (cwd) => cwd === childCwd ? [makeAgent("reviewer")] : []);
		mockPi.onCall({ output: "Child cwd agent completed" });
		const result = await executor.executePublic(
			"parallel-agent-own-cwd-under-workflow-cwd",
			{ workflow: "parallel", cwd: "project", args: { tasks: [{ agent: "reviewer", cwd: childCwd, task: "Review" }] }, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "parallel workflow failed");
		assert.equal(mockPi.callCount(), 1);

		// The same child with an agent that exists nowhere is rejected before launch, by name.
		const misplaced = await executor.executePublic(
			"parallel-unknown-agent-own-cwd-under-workflow-cwd",
			{ workflow: "parallel", cwd: "project", args: { tasks: [{ agent: "reviwer", cwd: childCwd, task: "Review" }] }, async: false },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(misplaced.isError, true);
		assert.equal(mockPi.callCount(), 1);
		const errors = JSON.parse(misplaced.content[0]?.text ?? "").errors.map((error: { kind?: string; message?: string }) => ({ kind: error.kind, message: error.message }));
		assert.deepEqual(errors.map((error) => error.kind), ["agent"]);
		assert.match(errors[0]?.message ?? "", /runs\.all item: Unknown agent 'reviwer'\./);
	});

	it("checks literal agents with the parent model's provider-specific discovery", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([], {}, false, undefined, true, new Map(), undefined, undefined, createEventBus(), (_cwd, provider) => provider === "openai-codex" ? [makeAgent("reviewer")] : []);
		const ctx = { ...makeMinimalCtx(tempDir), model: { provider: "openai-codex", id: "gpt-test" } };
		const validation = await executor.execute("provider-agent-validate", { action: "validate", workflowScript: `return runs.run("review", { agent: "reviewer", task: "Review" });` }, new AbortController().signal, undefined, ctx as ReturnType<typeof makeMinimalCtx>);
		assert.equal(validation.isError, undefined, validation.content[0]?.text);
	});

	it("lets an explicit workflow spawn override exceed config", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "first child completed" });
		mockPi.onCall({ output: "second child completed" });
		const result = await makeExecutor([makeAgent("echo")], { maxSubagentSpawnsPerRun: 1 }).execute(
			"scripted-workflow-fanout-override",
			{
				async: false,
				maxSubagentSpawnsPerRun: 2,
				workflowScript: `return await runs.all([
					{ key: "first", agent: "echo", task: "First task" },
					{ key: "second", agent: "echo", task: "Second task" }
				]);`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(mockPi.callCount(), 2);
	});

	it("runs a direct child gate as host-verified acceptance", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const markerFile = "direct-gate.txt";
		const markerPath = path.join(tempDir, markerFile);
		mockPi.onCall({ output: [
			"done",
			"```acceptance-report",
			JSON.stringify({
				criteriaSatisfied: [{ id: "criterion-1", status: "satisfied", evidence: "implemented" }],
				changedFiles: ["src/file.ts"],
				testsAddedOrUpdated: ["test/file.test.ts"],
				commandsRun: [{ command: "npm test", result: "passed", summary: "passed" }],
				validationOutput: ["tests passed"],
				residualRisks: [],
				noStagedFiles: true,
			}),
			"```",
		].join("\n") });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.execute(
			"direct-gate",
			{ async: false, agent: "echo", task: "Validate the result without edits", gate: `${process.execPath} -e "require('node:fs').writeFileSync('${markerFile}','verified')"` },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "direct gate failed");
		assert.equal(fs.readFileSync(markerPath, "utf-8"), "verified");
		assert.equal(result.details.results[0]?.acceptance?.status, "verified");
		assert.equal(result.details.results[0]?.acceptance?.verifyRuns[0]?.id, "gate");
	});

	it("bridges a typed gate's json stdout into the child's structuredOutput", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "Review complete. See report." });
		const executor = makeExecutor([makeAgent("echo")]);
		const gate = {
			command: `${process.execPath} -e "process.stdout.write(JSON.stringify({ verdict: 'blocked', action: 'writer-fix' }))"`,
			output: "json",
			schema: { type: "object", properties: { verdict: { type: "string", enum: ["ok", "blocked"] } }, required: ["verdict"] },
		};

		const result = await executor.execute(
			"typed-gate",
			{ async: false, agent: "echo", task: "Review the report without edits", gate },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "typed gate failed");
		const child = result.details.results[0];
		assert.equal(child?.acceptance?.status, "verified");
		assert.equal(child?.acceptance?.verifyRuns[0]?.status, "passed");
		assert.deepEqual(child?.structuredOutput, { verdict: "blocked", action: "writer-fix" });
	});

	it("fails the run when a typed gate prints something other than schema-valid json", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		mockPi.onCall({ output: "Review complete." });
		const executor = makeExecutor([makeAgent("echo")]);
		const result = await executor.execute(
			"typed-gate-invalid",
			{ async: false, agent: "echo", task: "Review the report without edits", gate: { command: `${process.execPath} -e "process.stdout.write('WRITER-FIX report=r.md')"`, output: "json" } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /verification 'gate' failed: output: "json" stdout is not valid JSON/);
		assert.equal(result.details.results[0]?.structuredOutput, undefined);
	});

	it("rejects a typed gate combined with outputSchema before launch, in both spellings", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const executor = makeExecutor([makeAgent("echo")]);
		const shorthand = await executor.execute(
			"typed-gate-conflict",
			{ async: false, agent: "echo", task: "Review", gate: { command: "true", output: "json" }, outputSchema: { type: "object" } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(shorthand.isError, true);
		assert.match(shorthand.content[0]?.text ?? "", /gate\.output: .*cannot be combined with outputSchema/);

		const explicit = await executor.execute(
			"typed-verify-conflict",
			{ async: false, agent: "echo", task: "Review", acceptance: { level: "verified", verify: [{ id: "v", command: "true", output: "json" }] }, outputSchema: { type: "object" } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(explicit.isError, true);
		assert.match(explicit.content[0]?.text ?? "", /acceptance\.verify: .*cannot be combined with outputSchema/);

		const declared = makeExecutor([makeAgent("typed", { outputSchema: { type: "object" } })]);
		const frontmatter = await declared.execute(
			"typed-gate-agent-schema",
			{ async: false, agent: "typed", task: "Review", gate: { command: "true", output: "json" } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(frontmatter.isError, true);
		assert.match(frontmatter.content[0]?.text ?? "", /gate\.output: .*cannot be combined with agent 'typed' outputSchema/);
		assert.equal(mockPi.callCount(), 0);
	});

	it("preserves an explicitly bound staged index through a foreground launch", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const cwd = fs.mkdtempSync(path.join(tempDir, "preserved-index-"));
		execFileSync("git", ["init", "-q"], { cwd });
		fs.writeFileSync(path.join(cwd, "owned.txt"), "parent staged\n", "utf-8");
		execFileSync("git", ["add", "owned.txt"], { cwd });
		const before = execFileSync("git", ["write-tree"], { cwd, encoding: "utf-8" }).trim();
		mockPi.onCall({ output: [
			"review complete",
			"```acceptance-report",
			JSON.stringify({
				criteriaSatisfied: [{ id: "criterion-1", status: "satisfied", evidence: "implemented" }],
				changedFiles: [],
				testsAddedOrUpdated: [],
				commandsRun: [{ command: "npm test", result: "passed", summary: "passed" }],
				validationOutput: ["tests passed"],
				residualRisks: [],
				noStagedFiles: false,
			}),
			"```",
		].join("\n") });
		const executor = makeExecutor([makeAgent("worker")]);

		const result = await executor.execute(
			"preserved-index",
			{ async: false, agent: "worker", task: "Review the fix without edits", cwd, acceptance: { level: "checked", preserveStagedIndex: true } },
			new AbortController().signal,
			undefined,
			makeMinimalCtx(cwd),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "preserved index run failed");
		assert.equal(result.details.results[0]?.acceptance?.status, "checked");
		assert.equal(execFileSync("git", ["write-tree"], { cwd, encoding: "utf-8" }).trim(), before);
	});

	it("lets runs.all siblings settle when one verified gate fails", { skip: !createSubagentExecutor ? "executor not importable" : undefined }, async () => {
		const acceptedReport = [
			"done",
			"```acceptance-report",
			JSON.stringify({
				criteriaSatisfied: [{ id: "criterion-1", status: "satisfied", evidence: "implemented" }],
				changedFiles: ["src/file.ts"],
				testsAddedOrUpdated: ["test/file.test.ts"],
				commandsRun: [{ command: "npm test", result: "passed", summary: "passed" }],
				validationOutput: ["tests passed"],
				residualRisks: [],
				noStagedFiles: true,
			}),
			"```",
		].join("\n");
		mockPi.onCall({ output: acceptedReport });
		mockPi.onCall({ output: acceptedReport });
		const executor = makeExecutor([makeAgent("echo")]);

		const result = await executor.execute(
			"scripted-workflow-gates",
			{
				async: false,
				workflowScript: `
					const children = await runs.all([
						{ key: "fails-gate", agent: "echo", task: "First task", gate: ${JSON.stringify(`${process.execPath} -e "process.exit(7)"`)} },
						{ key: "passes-gate", agent: "echo", task: "Second task", gate: ${JSON.stringify(`${process.execPath} -e "process.exit(0)"`)} }
					]);
					return children.map(({ key, ok }) => ({ key, ok }));
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.equal(mockPi.callCount(), 2);
		assert.deepEqual(result.details.workflow?.value, [
			{ key: "fails-gate", ok: false },
			{ key: "passes-gate", ok: true },
		]);
		const [failed, passed] = result.details.results;
		assert.equal(failed?.acceptance?.status, "rejected");
		assert.equal(failed?.acceptance?.verifyRuns[0]?.status, "failed");
		assert.equal(passed?.acceptance?.status, "verified");
		assert.equal(passed?.acceptance?.verifyRuns[0]?.status, "passed");
	});

	it("gives parallel workflow children separate managed worktrees and durable handoffs", { skip: !createSubagentExecutor || process.platform === "win32" ? "executor unavailable or worktree paths differ on Windows" : undefined }, async () => {
		execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: tempDir });
		fs.writeFileSync(path.join(tempDir, "base.txt"), "base\n", "utf-8");
		execFileSync("git", ["add", "base.txt"], { cwd: tempDir });
		execFileSync("git", ["commit", "-m", "base"], { cwd: tempDir, stdio: "ignore" });
		mockPi.onCall({ output: "feature a", writeFiles: [{ path: "feature-a.txt", content: "a\n" }] });
		mockPi.onCall({ output: "feature b", writeFiles: [{ path: "feature-b.txt", content: "b\n" }] });
		const executor = makeExecutor([makeAgent("worker")]);

		const result = await executor.execute(
			"scripted-workflow-worktrees",
			{
				async: false,
				workflowScript: `
					const children = await runs.all([
						{ key: "feature-a", agent: "worker", task: "Implement A", worktree: true, lane: { version: 1, key: "feature-a", mode: "mutation", sourceRef: "owner/repo#1621", claims: ["feature-a.txt"] } },
						{ key: "feature-b", agent: "worker", task: "Implement B", worktree: true, lane: { version: 1, key: "feature-b", mode: "mutation", sourceRef: "owner/repo#1621", claims: ["feature-b.txt"] } }
					]);
					return children.map(({ key, artifactPaths }) => ({ key, artifactPaths }));
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);

			assert.equal(result.isError, undefined);
			assert.equal(mockPi.callCount(), 2, result.content[0]?.text ?? "workflow produced no output");
			assert.deepEqual(result.details.workflow?.receipt?.entries["feature-a"]?.lane, { version: 1, key: "feature-a", mode: "mutation", sourceRef: "owner/repo#1621", claims: ["feature-a.txt"] });
			assert.deepEqual(result.details.workflow?.receipt?.entries["feature-b"]?.lane, { version: 1, key: "feature-b", mode: "mutation", sourceRef: "owner/repo#1621", claims: ["feature-b.txt"] });
		assert.equal(fs.existsSync(path.join(tempDir, "feature-a.txt")), false);
		assert.equal(fs.existsSync(path.join(tempDir, "feature-b.txt")), false);
		const output = result.content[0]?.text ?? "";
		const handoffPaths = [...output.matchAll(/"([^"\n]*\/handoffs\/[^"\n]+\.json)"/g)].map((match) => match[1]!);
		assert.equal(handoffPaths.length, 2, output);
		const worktreePaths = new Set<string>();
		for (const handoffPath of handoffPaths) {
			const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf-8")) as {
				groups: Array<{
				children: Array<{ workflowKey: string; runId: string; lane: { key: string; mode: string; sourceRef: string; claims: string[] }; patch: { changed: boolean; path: string } }>;
					cleanup: { state: string; tasks: Array<{ path: string; worktreeRemoved: boolean; branchRemoved: boolean }> };
				}>;
			};
			assert.equal(handoff.groups.length, 1);
			assert.equal(handoff.groups[0]?.children.length, 1);
			assert.equal(handoff.groups[0]?.children[0]?.workflowKey, handoff.groups[0]?.children[0]?.lane.key);
			assert.equal(handoff.groups[0]?.children[0]?.runId?.length > 0, true);
			assert.equal(handoff.groups[0]?.children[0]?.patch.changed, true);
			assert.equal(fs.existsSync(handoff.groups[0]!.children[0]!.patch.path), true);
			assert.equal(handoff.groups[0]?.cleanup.state, "complete");
			assert.equal(handoff.groups[0]?.cleanup.tasks[0]?.worktreeRemoved, true);
			assert.equal(handoff.groups[0]?.cleanup.tasks[0]?.branchRemoved, true);
			worktreePaths.add(handoff.groups[0]!.cleanup.tasks[0]!.path);
		}
		assert.equal(worktreePaths.size, 2);
		for (const worktreePath of worktreePaths) assert.equal(fs.existsSync(worktreePath), false);
		assert.match(result.content[0]?.text ?? "", /handoffs/);
	});

	it("finalizes a workflow worktree when its child detaches for supervisor coordination", { skip: !createSubagentExecutor ? "executor unavailable" : undefined }, async () => {
		execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: tempDir });
		fs.writeFileSync(path.join(tempDir, "base.txt"), "base\n", "utf-8");
		execFileSync("git", ["add", "base.txt"], { cwd: tempDir });
		execFileSync("git", ["commit", "-m", "base"], { cwd: tempDir, stdio: "ignore" });
		mockPi.onCall({
			writeFiles: [{ path: "feature.txt", content: "feature\n" }],
			steps: [
				{ jsonl: [events.toolStart("contact_supervisor", { reason: "need_decision", message: "Need a decision" })] },
				{ delay: 500, jsonl: [events.assistantMessage("done after coordination")] },
			],
		});
		const piEvents = createEventBus();
		const executor = makeExecutor(
			[makeAgent("worker", { systemPrompt: "Intercom orchestration channel:" })],
			{},
			false,
			undefined,
			true,
			new Map(),
			undefined,
			undefined,
			piEvents,
		);
		let detachAccepted = false;
		piEvents.on(INTERCOM_DETACH_RESPONSE_EVENT, (payload) => {
			if ((payload as { requestId?: unknown }).requestId === "workflow-worktree-detach") {
				detachAccepted ||= (payload as { accepted?: unknown }).accepted === true;
			}
		});
		const detachTimer = setInterval(() => {
			if (!detachAccepted) piEvents.emit(INTERCOM_DETACH_REQUEST_EVENT, { requestId: "workflow-worktree-detach" });
		}, 10);
		detachTimer.unref();

		const result = await executor.execute(
			"scripted-workflow-detached-worktree",
			{
				async: false,
				workflowScript: `
					const children = await runs.all([
						{ key: "detaches", agent: "worker", task: "Ask then continue", worktree: true }
					]);
					return children.map(({ key, ok, artifactPaths }) => ({ key, ok, artifactPaths }));
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		clearInterval(detachTimer);

		assert.equal(detachAccepted, true);
		assert.equal(result.isError, undefined, result.content[0]?.text ?? "workflow failed");
		assert.match(result.content[0]?.text ?? "", /run detaches: detached/);
		const workflowValue = result.details.workflow?.value as Array<{ ok: boolean; artifactPaths: string[] }>;
		assert.equal(workflowValue[0]?.ok, false);
		const handoffPath = workflowValue[0]?.artifactPaths.find((candidate) => candidate.endsWith(".json"));
		assert.ok(handoffPath, result.content[0]?.text ?? "missing pending handoff");
		let handoff = JSON.parse(fs.readFileSync(handoffPath, "utf-8")) as {
			groups: Array<{
				children: Array<{ status: string; patch: { changed: boolean; filesChanged: number } }>;
				cleanup: { state: string; tasks: Array<{ path: string; branch: string; preserved: boolean; worktreeRemoved: boolean; branchRemoved: boolean }> };
			}>;
		};
		const cleanup = handoff.groups[0]?.cleanup;
		assert.equal(cleanup?.state, "partial");
		assert.equal(cleanup?.tasks[0]?.preserved, true);
		assert.equal(cleanup?.tasks[0]?.worktreeRemoved, false);
		assert.equal(cleanup?.tasks[0]?.branchRemoved, false);
		const worktreePath = cleanup?.tasks[0]?.path;
		const branch = cleanup?.tasks[0]?.branch;
		assert.ok(worktreePath);
		assert.ok(branch);
		assert.equal(fs.existsSync(worktreePath), true, "live detached worktree must remain present");

		for (let attempt = 0; attempt < 150 && handoff.groups[0]?.cleanup.state !== "complete"; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			handoff = JSON.parse(fs.readFileSync(handoffPath, "utf-8")) as typeof handoff;
		}
		assert.equal(handoff.groups[0]?.children[0]?.status, "completed");
		assert.equal(handoff.groups[0]?.children[0]?.patch.changed, true);
		assert.equal(handoff.groups[0]?.children[0]?.patch.filesChanged, 1);
		assert.equal(handoff.groups[0]?.cleanup.state, "complete");
		assert.equal(handoff.groups[0]?.cleanup.tasks[0]?.preserved, undefined);
		assert.equal(handoff.groups[0]?.cleanup.tasks[0]?.worktreeRemoved, true);
		assert.equal(handoff.groups[0]?.cleanup.tasks[0]?.branchRemoved, true);
		assert.equal(fs.existsSync(worktreePath), false);
		assert.equal(fs.existsSync(path.join(tempDir, "feature.txt")), false);
	});

	it("continues an async sequential workflow after supervisor coordination settles", { skip: !createSubagentExecutor ? "executor unavailable" : undefined }, async () => {
		execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: tempDir });
		fs.writeFileSync(path.join(tempDir, "base.txt"), "base\n", "utf-8");
		execFileSync("git", ["add", "base.txt"], { cwd: tempDir });
		execFileSync("git", ["commit", "-m", "base"], { cwd: tempDir, stdio: "ignore" });
		mockPi.onCall({
			matchArgIncludes: "Ask then continue",
			steps: [
				{ jsonl: [events.toolStart("contact_supervisor", { reason: "need_decision", message: "Need a decision" })] },
				{ delay: 500, jsonl: [events.assistantMessage("done after coordination")] },
			],
		});
		mockPi.onCall({ matchArgIncludes: "Use coordinated output: done after coordination", output: "tail completed" });
		const piEvents = createEventBus();
		const asyncJobs: SubagentState["asyncJobs"] = new Map();
		const executor = makeExecutor(
			[makeAgent("worker", { systemPrompt: "Intercom orchestration channel:" })],
			{},
			false,
			undefined,
			true,
			asyncJobs,
			undefined,
			undefined,
			piEvents,
		);
		let detachAccepted = false;
		piEvents.on(INTERCOM_DETACH_RESPONSE_EVENT, (payload) => {
			if ((payload as { requestId?: unknown }).requestId === "async-workflow-detach") {
				detachAccepted ||= (payload as { accepted?: unknown }).accepted === true;
			}
		});
		const detachTimer = setInterval(() => {
			if (!detachAccepted) piEvents.emit(INTERCOM_DETACH_REQUEST_EVENT, { requestId: "async-workflow-detach" });
		}, 10);
		detachTimer.unref();

		const started = await executor.execute(
			"async-scripted-workflow-detached-worktree",
			{
				workflowScript: `
					const child = await runs.run("detaches", { agent: "worker", task: "Ask then continue", worktree: true });
					const tail = await runs.run("tail", { agent: "worker", task: "Use coordinated output: " + child.output });
					return tail.output;
				`,
			},
			new AbortController().signal,
			undefined,
			makeMinimalCtx(tempDir),
		);
		assert.equal(started.isError, undefined);
		assert.ok(started.details.asyncId);
		assert.ok(started.details.asyncDir);
		const workflowRunId = started.details.asyncId;
		const statusPath = path.join(started.details.asyncDir, "status.json");
		const resultPath = path.join(DIRS.results, `${workflowRunId}.json`);
		const activeMarkerPath = path.join(DIRS.async, ACTIVE_RUN_INDEX_DIR, workflowRunId);

		let status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
		for (let attempt = 0; attempt < 150 && status.steps?.[0]?.activityState !== "needs_attention"; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
		}
		clearInterval(detachTimer);

		assert.equal(detachAccepted, true);

		let reconciled: AsyncStatus | undefined;
		for (let attempt = 0; attempt < 150; attempt++) {
			reconciled = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as AsyncStatus;
			if (reconciled.state === "complete" || reconciled.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.equal(reconciled?.state, "complete", reconciled?.error);
		assert.equal(reconciled?.activityState, undefined);
		assert.equal(reconciled?.steps?.[0]?.status, "completed");
		assert.equal(reconciled?.steps?.[0]?.activityState, undefined);
		assert.equal(reconciled?.steps?.[1]?.workflowKey, "tail");
		assert.equal(reconciled?.steps?.[1]?.status, "completed");
		assert.equal(asyncJobs.get(workflowRunId)?.status, "complete");
		assert.equal(mockPi.callCount(), 2);

		const persistedResult = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as {
			state?: string;
			success?: boolean;
			activityState?: string;
			error?: string;
			results?: Array<{ workflowKey?: string; success?: boolean; output?: string; detached?: boolean; artifactPaths?: { outputPath?: string } }>;
		};
		assert.equal(persistedResult.state, "complete");
		assert.equal(persistedResult.success, true);
		assert.equal(persistedResult.activityState, undefined);
		assert.equal(persistedResult.error, undefined);
		assert.equal(persistedResult.results?.find((entry) => entry.workflowKey === "detaches")?.detached, undefined);
		assert.equal(persistedResult.results?.find((entry) => entry.workflowKey === "tail")?.output, "tail completed");
		const handoffPath = persistedResult.results?.find((entry) => entry.workflowKey === "detaches")?.artifactPaths?.outputPath;
		assert.ok(handoffPath, "missing finalized worktree handoff path");
		const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf-8")) as {
			groups: Array<{
				children: Array<{ status: string; patch: { changed: boolean; filesChanged: number } }>;
				cleanup: { state: string; tasks: Array<{ path: string; worktreeRemoved: boolean; branchRemoved: boolean }> };
			}>;
		};
		assert.equal(handoff.groups[0]?.children[0]?.status, "completed");
		assert.equal(handoff.groups[0]?.children[0]?.patch.changed, false);
		assert.equal(handoff.groups[0]?.children[0]?.patch.filesChanged, 0);
		assert.equal(handoff.groups[0]?.cleanup.state, "complete");
		assert.equal(handoff.groups[0]?.cleanup.tasks[0]?.worktreeRemoved, true);
		assert.equal(handoff.groups[0]?.cleanup.tasks[0]?.branchRemoved, true);
		assert.equal(fs.existsSync(handoff.groups[0]?.cleanup.tasks[0]?.path ?? ""), false);
		assert.equal(fs.existsSync(activeMarkerPath), false);
		fs.rmSync(started.details.asyncDir, { recursive: true, force: true });
		fs.rmSync(resultPath, { force: true });
	});

});
