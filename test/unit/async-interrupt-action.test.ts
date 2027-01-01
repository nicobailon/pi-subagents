import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { acquireActiveAsyncCapacity, ActiveAsyncCapacityError, getActiveAsyncCapacitySnapshot } from "../../src/runs/background/active-async-capacity.ts";
import { ACTIVE_RUN_INDEX_DIR, updateActiveRunIndex } from "../../src/runs/background/active-run-index.ts";
import { resolveAsyncResumeTarget } from "../../src/runs/background/async-resume.ts";
import { consumeSteerRequests, consumeStopRequestPayload, interruptRequestPath } from "../../src/runs/background/control-channel.ts";
import { removeResultIndex, resultFilePath, withResultRunLease, writeAsyncResultFile } from "../../src/runs/background/result-files.ts";
import { createResultWatcher } from "../../src/runs/background/result-watcher.ts";
import { TERMINAL_RUN_INDEX_DIR } from "../../src/runs/background/terminal-run-index.ts";
import { listAsyncRuns } from "../../src/runs/background/async-status.ts";
import { readProcessTerminal } from "../../src/runs/background/process-terminal.ts";
import { reconcileAsyncRun } from "../../src/runs/background/stale-run-reconciler.ts";
import { inspectSubagentStatus } from "../../src/runs/background/run-status.ts";
import { createSubagentExecutor, steerWorkflowChildByKey } from "../../src/runs/foreground/subagent-executor.ts";
import { stopAsyncRun } from "../../src/runs/foreground/async-stop-action.ts";
import { resolveExternalCliRunnerStatus } from "../../src/runs/shared/external-cli-contract.ts";
import { steerWorkflowForegroundTarget } from "../../src/runs/foreground/workflow-foreground-steering.ts";
import { ASYNC_DIR, RESULTS_DIR, type ForegroundChildControl, type ForegroundSteerInput, type SubagentState } from "../../src/shared/types.ts";

function createState(): SubagentState {
	return {
		baseCwd: "",
		currentSessionId: null,
		asyncJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		pendingForegroundControlNotices: new Map(),
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

function writeJson(filePath: string, value: object): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function createRunningAsync(state: SubagentState, runId: string, options: { track?: boolean; sessionId?: string; state?: "queued" | "running"; pid?: number; mode?: "single" | "workflow" } = {}): string {
	const asyncDir = path.join(ASYNC_DIR, runId);
	const runState = options.state ?? "running";
	writeJson(path.join(asyncDir, "status.json"), {
		runId,
		mode: options.mode ?? "single",
		state: runState,
		sessionId: options.sessionId ?? "session",
		...(options.pid !== undefined ? { pid: options.pid } : runState === "running" ? { pid: 12345 } : {}),
		cwd: os.tmpdir(),
		startedAt: 100,
		lastUpdate: Date.now(),
		steps: [{ agent: "worker", status: "running", startedAt: 100 }],
	});
	if (options.track !== false) {
		state.asyncJobs.set(runId, {
			asyncId: runId,
			asyncDir,
			status: "running",
			pid: 12345,
			agents: ["worker"],
			updatedAt: 100,
		});
	}
	return asyncDir;
}

function observedProof(runId: string, runnerProcessInstanceId: string) {
	return {
		version: 1,
		state: "observed",
		runId,
		runnerProcessInstanceId,
		observedAt: 300,
		instances: [{ kind: "runner", processInstanceId: runnerProcessInstanceId, closeObservedAt: 300, exitCode: 0, signal: null }],
	};
}

function createPausedAsync(state: SubagentState, runId: string): string {
	const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session" });
	const statusPath = path.join(asyncDir, "status.json");
	writeJson(statusPath, {
		...JSON.parse(fs.readFileSync(statusPath, "utf-8")),
		state: "paused",
		processTerminal: { version: 1, state: "pending", runId, runnerProcessInstanceId: "runner-a", resumeDisposition: "resumable" },
		steps: [
			{ agent: "done", status: "completed", startedAt: 50, endedAt: 90, exitCode: 0 },
			{ agent: "paused", status: "paused", startedAt: 100, endedAt: 200, exitCode: 0, processTerminal: { version: 1, state: "not-started", runId, childIndex: 1, runnerProcessInstanceId: "runner-a", resumeDisposition: "resumable" } },
		],
	});
	writeAsyncResultFile(resultFilePath(RESULTS_DIR, runId), {
		id: runId,
		sessionId: "session",
		state: "paused",
		success: false,
		summary: "Paused after interrupt.",
		exitCode: 0,
		results: [
			{ agent: "done", output: "done", success: true, exitCode: 0 },
			{ agent: "paused", output: "paused", success: false, exitCode: 0, interrupted: true },
		],
	});
	return asyncDir;
}

function cleanup(runId: string, asyncDir: string): void {
	fs.rmSync(asyncDir, { recursive: true, force: true });
	fs.rmSync(path.join(RESULTS_DIR, `${runId}.json`), { force: true });
}

interface RecordedSteer {
	message: string;
	mode?: string;
}

function createWorkflowForegroundControl(
	state: SubagentState,
	workflowRunId: string,
	childRunId: string,
	options: { steer?: ForegroundChildControl["steer"] | null } = {},
): RecordedSteer[] {
	const steers: RecordedSteer[] = [];
	const steer = options.steer === null
		? undefined
		: options.steer ?? (async (input: ForegroundSteerInput) => {
			steers.push({ message: input.message, ...(input.mode ? { mode: input.mode } : {}) });
			return { state: input.mode === "follow_up" ? "queued" as const : "delivered" as const };
		});
	state.workflowControllers ??= new Map();
	state.workflowControllers.set(workflowRunId, new AbortController());
	state.foregroundControls.set(childRunId, {
		runId: childRunId,
		parentWorkflowRunId: workflowRunId,
		workflowKey: childRunId,
		sessionId: "session",
		mode: "single",
		startedAt: 100,
		updatedAt: 100,
		activeChildren: new Map([[0, { index: 0, agent: "worker", startedAt: 100, updatedAt: 100, ...(steer ? { steer } : {}) }]]),
		schedulingOwners: 1,
	});
	return steers;
}

async function waitUntil<T>(read: () => T | undefined, timeoutMs = 5_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() <= deadline) {
		const value = read();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("Timed out waiting for async control test condition.");
}

function executorWithKill(state: SubagentState, kill: (pid: number, signal?: NodeJS.Signals | 0) => boolean, options: { allowMutatingManagementActions?: boolean } = {}) {
	return createSubagentExecutor({
		pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName() { return "parent"; } } as any,
		state,
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as any,
		asyncByDefault: false,
		tempArtifactsDir: os.tmpdir(),
		getSubagentSessionRoot: (parentSessionFile) => parentSessionFile ? path.join(path.dirname(parentSessionFile), path.basename(parentSessionFile, ".jsonl")) : os.tmpdir(),
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [] }),
		kill,
		...options,
	});
}

function ctx() {
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		sessionManager: { getSessionId() { return "session"; }, getSessionFile() { return null; } },
		modelRegistry: { getAvailable() { return []; } },
	} as any;
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content[0]?.type === "text" ? result.content[0].text ?? "" : "";
}

describe("async interrupt action", () => {
	it("does not interrupt another running job when an explicit id cannot be resolved", async () => {
		const state = createState();
		const runId = `unrelated-coordinator-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId);
		try {
			for (const extra of [{}, { dir: asyncDir }]) {
				const result = await executorWithKill(state, () => true)
					.execute("interrupt", { action: "interrupt", id: "missing-exact-worker", ...extra }, new AbortController().signal, undefined, ctx());
				assert.equal(result.isError, true);
				assert.match(text(result), /'missing-exact-worker'/);
				assert.equal(fs.existsSync(interruptRequestPath(asyncDir)), false);
				assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8")).state, "running");
			}
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("refuses a bare interrupt instead of picking a running job", async () => {
		const state = createState();
		const runId = `bare-interrupt-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId);
		try {
			const result = await executorWithKill(state, () => true)
				.execute("interrupt", { action: "interrupt" }, new AbortController().signal, undefined, ctx());
			assert.equal(result.isError, true);
			assert.equal(text(result), "subagent_stop with interrupt requires a run id.");
			assert.equal(fs.existsSync(interruptRequestPath(asyncDir)), false);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("routes debug.run to async lifecycle debug, not live foreground status", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `debug-foreground-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session" });
		state.foregroundControls.set(runId, {
			runId,
			sessionId: "session",
			mode: "single",
			startedAt: 100,
			updatedAt: 100,
			cwd: os.tmpdir(),
			agent: "worker",
			status: "running",
			controller: new AbortController(),
		});
		try {
			const result = await executorWithKill(state, () => true)
				.execute("debug.run", { action: "debug.run", id: runId }, new AbortController().signal, undefined, ctx());
			const output = text(result);

			assert.equal(result.isError, undefined);
			assert.match(output, /Run lifecycle debug/);
			assert.doesNotMatch(output, /Live foreground/);
		} finally {
			state.foregroundControls.delete(runId);
			cleanup(runId, asyncDir);
		}
	});

	it("renders run lifecycle debug without transcript content", () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `debug-run-${Date.now().toString(36)}`;
		const activeCapacityRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-debug-capacity-"));
		const asyncDir = path.join(ASYNC_DIR, runId);
		try {
			const capacity = acquireActiveAsyncCapacity({ sessionId: "session", limit: 1, runId, kind: "workflow", asyncDir }, { rootDir: activeCapacityRoot });
			assert.ok(capacity);
			capacity.markWorkflowStarted();
			writeJson(path.join(asyncDir, "status.json"), {
				runId,
				sessionId: "session",
				mode: "workflow",
				state: "complete",
				startedAt: 100,
				processTerminal: { version: 1, state: "pending", runId, runnerProcessInstanceId: "workflow-runner" },
				steps: [{ agent: "worker", workflowKey: "review", status: "completed", async: false }],
			});
			fs.writeFileSync(path.join(asyncDir, "output-0.log"), "SECRET_TRANSCRIPT_TEXT", "utf-8");

			const result = inspectSubagentStatus({ action: "debug.run", id: runId }, { state, activeCapacityRoot });
			const output = text(result);

			assert.match(output, /Run lifecycle debug/);
			assert.match(output, new RegExp(`Run: ${runId}`));
			assert.match(output, /Status process terminal: pending · runner workflow-runner/);
			assert.match(output, /Sidecar process terminal: missing/);
			assert.match(output, /Active capacity: releasable/);
			assert.match(output, /Workflow children: 1/);
			assert.match(output, /key review · worker · completed · async no/);
			assert.doesNotMatch(output, /SECRET_TRANSCRIPT_TEXT/);
		} finally {
			fs.rmSync(asyncDir, { recursive: true, force: true });
			fs.rmSync(activeCapacityRoot, { recursive: true, force: true });
		}
	});

	it("steers a live workflow-owned foreground child by child id", async () => {
		const state = createState();
		const workflowRunId = `workflow-child-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-child`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		const steers = createWorkflowForegroundControl(state, workflowRunId, childRunId);
		try {
			const result = await executorWithKill(state, () => true)
				.execute("steer", { action: "steer", id: childRunId, message: "Focus on the failing test." }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.equal(result.details.steering?.state, "delivered");
			assert.equal(result.details.steering?.sourceRunId, childRunId);
			assert.deepEqual(steers, [{ message: "Focus on the failing test." }]);
			assert.match(text(result), /Message sent:\n```text\nFocus on the failing test\.\n```/);
		} finally {
			cleanup(workflowRunId, asyncDir);
		}
	});

	it("steers a foreground workflow child by stable key", async () => {
		const state = createState();
		const workflowRunId = `workflow-key-foreground-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-writer`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		const steers = createWorkflowForegroundControl(state, workflowRunId, childRunId);
		try {
			const action = await steerWorkflowChildByKey({ state, workflowRunId, key: childRunId, message: "Focus on the contract.", options: { ackTimeoutMs: 500 } });
			assert.equal(action.state, "delivered");
			assert.deepEqual(steers, [{ message: "Focus on the contract." }]);
		} finally {
			cleanup(workflowRunId, asyncDir);
		}
	});

	it("retries a foreground workflow-key steer until the child session is running", async () => {
		const state = createState();
		const workflowRunId = `workflow-key-early-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-writer`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		let attempts = 0;
		createWorkflowForegroundControl(state, workflowRunId, childRunId, { steer: async () => ++attempts < 3 ? { state: "failed" as const, reason: "Child session is not running yet." } : { state: "delivered" as const } });
		try {
			const action = await steerWorkflowChildByKey({ state, workflowRunId, key: childRunId, message: "Early.", options: { ackTimeoutMs: 500 } });
			assert.equal(action.state, "delivered");
			assert.equal(attempts, 3);
		} finally {
			cleanup(workflowRunId, asyncDir);
		}
	});

	it("routes a stable key to async steering without recovery", async () => {
		const state = createState();
		const workflowRunId = `workflow-key-async-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-child`;
		const workflowDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		const childDir = createRunningAsync(state, childRunId, { track: false });
		const childStatus = JSON.parse(fs.readFileSync(path.join(childDir, "status.json"), "utf-8"));
		childStatus.pid = process.pid;
		writeJson(path.join(childDir, "status.json"), childStatus);
		const workflowStatus = JSON.parse(fs.readFileSync(path.join(workflowDir, "status.json"), "utf-8"));
		workflowStatus.steps = [];
		writeJson(path.join(workflowDir, "status.json"), workflowStatus);
		const controller = new AbortController();
		try {
			const action = steerWorkflowChildByKey({ state, workflowRunId, key: "writer", message: "Use the new API.", options: { ackTimeoutMs: 500 }, signal: controller.signal, resolveRunId: () => childRunId });
			await waitUntil(() => consumeSteerRequests(childDir)[0] ? true : undefined);
			controller.abort();
			assert.equal((await action).state, "queued");
			assert.equal(fs.existsSync(path.join(childDir, "control", "steer-recovery")), false);
		} finally {
			cleanup(workflowRunId, workflowDir);
			cleanup(childRunId, childDir);
		}
	});

	it("rejects workflow-key steering for a one-shot external CLI child", async () => {
		const state = createState();
		const workflowRunId = `workflow-key-external-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-child`;
		const workflowDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		const childDir = createRunningAsync(state, childRunId, { track: false });
		const workflowStatus = JSON.parse(fs.readFileSync(path.join(workflowDir, "status.json"), "utf-8"));
		workflowStatus.steps = [{ agent: "external", status: "running", workflowKey: "external", runId: childRunId, async: true }];
		writeJson(path.join(workflowDir, "status.json"), workflowStatus);
		const childStatus = JSON.parse(fs.readFileSync(path.join(childDir, "status.json"), "utf-8"));
		childStatus.pid = process.pid;
		childStatus.steps[0].runner = resolveExternalCliRunnerStatus({ command: "review-cli" });
		writeJson(path.join(childDir, "status.json"), childStatus);
		try {
			const result = await steerWorkflowChildByKey({ state, workflowRunId, key: "external", message: "Do not deliver.", options: { ackTimeoutMs: 20 } });
			assert.equal(result.state, "failed");
			assert.match(result.error ?? "", /External adapter 'external-cli' does not support runs\.steer/);
			assert.equal(consumeSteerRequests(childDir).length, 0);
		} finally {
			cleanup(workflowRunId, workflowDir);
			cleanup(childRunId, childDir);
		}
	});

	it("returns missed when a terminal keyed child cannot accept a retained follow-up", async () => {
		const state = createState();
		const workflowRunId = `workflow-key-terminal-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-child`;
		const workflowDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		const childDir = createRunningAsync(state, childRunId, { track: false });
		const workflowStatus = JSON.parse(fs.readFileSync(path.join(workflowDir, "status.json"), "utf-8"));
		workflowStatus.steps = [{ agent: "worker", status: "completed", workflowKey: "writer", runId: childRunId, async: true }];
		writeJson(path.join(workflowDir, "status.json"), workflowStatus);
		const sessionFile = path.join(childDir, "child.jsonl");
		fs.writeFileSync(sessionFile, "", "utf-8");
		const childStatus = JSON.parse(fs.readFileSync(path.join(childDir, "status.json"), "utf-8"));
		childStatus.state = "complete";
		childStatus.parentWorkflowRunId = workflowRunId;
		childStatus.steps = [{ agent: "worker", status: "complete", sessionFile }];
		writeJson(path.join(childDir, "status.json"), childStatus);
		try {
			const result = await steerWorkflowChildByKey({ state, workflowRunId, key: "writer", message: "Too late.", options: { mode: "follow_up", index: 1, ackTimeoutMs: 20 } });
			assert.equal(result.state, "missed");
			assert.match(result.error ?? "", /is complete/);
			assert.doesNotMatch(JSON.stringify(result), new RegExp(childRunId));
			assert.equal(consumeSteerRequests(childDir).length, 0);
			assert.equal(fs.existsSync(path.join(childDir, "control", "revival-briefs")), false);
		} finally {
			cleanup(workflowRunId, workflowDir);
			cleanup(childRunId, childDir);
		}
	});

	it("returns missed when a keyed child's raw running status reconciles terminal", async () => {
		const state = createState();
		const workflowRunId = `workflow-key-reconciled-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-child`;
		const workflowDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		const childDir = createRunningAsync(state, childRunId, { track: false });
		// A runner that stopped updating a day ago is not finishing, so its result settles the status even if its pid is reused.
		const childStatusPath = path.join(childDir, "status.json");
		writeJson(childStatusPath, { ...JSON.parse(fs.readFileSync(childStatusPath, "utf-8")), lastUpdate: Date.now() - 2 * 24 * 60 * 60 * 1000 });
		const workflowStatus = JSON.parse(fs.readFileSync(path.join(workflowDir, "status.json"), "utf-8"));
		workflowStatus.steps = [{ agent: "worker", status: "completed", workflowKey: "writer", runId: childRunId, async: true }];
		writeJson(path.join(workflowDir, "status.json"), workflowStatus);
		writeJson(path.join(RESULTS_DIR, `${childRunId}.json`), { runId: childRunId, mode: "single", success: false, error: "terminal", results: [] });
		try {
			const result = await steerWorkflowChildByKey({ state, workflowRunId, key: "writer", message: "Too late.", options: { ackTimeoutMs: 20 } });
			assert.equal(result.state, "missed");
			assert.match(result.error ?? "", /is failed/);
			assert.doesNotMatch(JSON.stringify(result), new RegExp(childRunId));
			assert.equal(consumeSteerRequests(childDir).length, 0);
		} finally {
			cleanup(workflowRunId, workflowDir);
			cleanup(childRunId, childDir);
		}
	});

	it("reports a failed steer when the child session rejects it", async () => {
		const state = createState();
		const workflowRunId = `workflow-steer-failed-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-child`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		createWorkflowForegroundControl(state, workflowRunId, childRunId, { steer: async () => ({ state: "failed", reason: "session is settling" }) });
		try {
			const control = state.foregroundControls.get(childRunId)!;
			const result = await steerWorkflowForegroundTarget({
				target: { control, workflowRunId, sourceRunId: childRunId },
				message: "Focus on the failing test.",
			});

			assert.equal(result.isError, true);
			assert.match(text(result), /Steering failed .*session is settling/);
			assert.equal(result.details.steering?.state, "failed");
		} finally {
			cleanup(workflowRunId, asyncDir);
		}
	});

	it("rejects a steer request when the child session is not steerable", async () => {
		const state = createState();
		const workflowRunId = `workflow-no-steer-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-child`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		createWorkflowForegroundControl(state, workflowRunId, childRunId, { steer: null });
		try {
			const control = state.foregroundControls.get(childRunId)!;
			const result = await steerWorkflowForegroundTarget({
				target: { control, workflowRunId, sourceRunId: childRunId },
				message: "Focus on the failing test.",
			});

			assert.equal(result.isError, true);
			assert.match(text(result), /does not support steering/);
			assert.equal(result.details.steering, undefined);
		} finally {
			cleanup(workflowRunId, asyncDir);
		}
	});

	it("queues follow-up steering through the child session", async () => {
		const state = createState();
		const workflowRunId = `workflow-follow-up-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-child`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		const steers = createWorkflowForegroundControl(state, workflowRunId, childRunId);
		try {
			const control = state.foregroundControls.get(childRunId)!;
			const result = await steerWorkflowForegroundTarget({
				target: { control, workflowRunId, sourceRunId: childRunId },
				message: "After this, update the docs.",
				mode: "follow_up",
			});

			assert.equal(result.isError, undefined);
			assert.equal(result.details.steering?.deliveryStatus, "queued");
			assert.deepEqual(steers, [{ message: "After this, update the docs.", mode: "follow_up" }]);
		} finally {
			cleanup(workflowRunId, asyncDir);
		}
	});

	it("steers the unique live foreground child by workflow id and directory", async () => {
		for (const target of ["id", "dir"] as const) {
			const state = createState();
			const workflowRunId = `workflow-${target}-${Date.now().toString(36)}`;
			const childRunId = `${workflowRunId}-child`;
			const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
			const steers = createWorkflowForegroundControl(state, workflowRunId, childRunId);
			try {
				const params = target === "id"
					? { action: "steer", id: workflowRunId, message: "Review the contract." }
					: { action: "steer", dir: asyncDir, message: "Review the contract." };
				const result = await executorWithKill(state, () => true)
					.execute("steer", params, new AbortController().signal, undefined, ctx());

				assert.equal(result.isError, undefined);
				assert.equal(result.details.steering?.sourceRunId, workflowRunId);
				assert.deepEqual(steers, [{ message: "Review the contract." }]);
			} finally {
				cleanup(workflowRunId, asyncDir);
			}
		}
	});

	it("exposes exact async child targets when owned workflow steering has no foreground route", async () => {
		const state = createState();
		const workflowRunId = `workflow-async-target-${Date.now().toString(36)}`;
		const childRunId = `${workflowRunId}-child`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		const childDir = createRunningAsync(state, childRunId);
		state.currentSessionId = "session";
		state.workflowControllers = new Map([[workflowRunId, new AbortController()]]);
		const statusPath = path.join(asyncDir, "status.json");
		const status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
		status.steps = [{ agent: "worker", workflowKey: "writer", status: "running", async: true, runId: childRunId }];
		writeJson(statusPath, status);
		try {
			const executor = executorWithKill(state, () => true);
			const result = await executor.execute("steer", { action: "steer", id: workflowRunId, mode: "follow_up", message: "Continue carefully." }, new AbortController().signal, undefined, ctx());
			assert.equal(result.isError, true);
			assert.match(text(result), /no live foreground child/);
			assert.ok(text(result).includes(`id:"${childRunId}"`));
			assert.match(text(result), /recorded as running; direct steering rechecks/);
			assert.deepEqual(consumeSteerRequests(asyncDir), []);
			assert.deepEqual(consumeSteerRequests(childDir), []);
			const view = inspectSubagentStatus({ id: workflowRunId }, { state, kill: () => true });
			assert.ok(text(view).includes(`Child run: ${childRunId}`));
			assert.ok(text(view).includes(`subagent_steer({id:"${childRunId}"`));
			assert.doesNotMatch(text(view), new RegExp(`subagent_steer\\(\\{id:"${workflowRunId}"`));
			const direct = await executor.execute("steer-child", { action: "steer", id: childRunId, mode: "follow_up", message: "Continue carefully." }, new AbortController().signal, undefined, ctx());
			assert.equal(direct.isError, undefined);
			assert.equal(direct.details.steering?.deliveryStatus, "queued");
			assert.notEqual(direct.details.steering?.state, "delivered");
			assert.equal(consumeSteerRequests(childDir)[0]?.mode, "follow_up");
		} finally {
			cleanup(workflowRunId, asyncDir);
			cleanup(childRunId, childDir);
		}
	});

	it("keeps async workflow hints projection-only, selective, and scoped to the active owner", () => {
		const state = createState();
		const workflowRunId = `workflow-async-hints-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		state.currentSessionId = "session";
		state.workflowControllers = new Map([[workflowRunId, new AbortController()]]);
		const statusPath = path.join(asyncDir, "status.json");
		const status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
		const child = (runId: string, overrides = {}) => ({ agent: "worker", workflowKey: runId, status: "running", async: true, runId, ...overrides });
		status.steps = [child("async-one"), child("async-two"), child("async-one"),
			child("completed-child", { status: "complete" }), child("paused-child", { status: "paused" }),
			child("pending-child", { status: "pending" }), child("foreground-child", { async: false }),
			child("unknown-child", { async: undefined }), child("external-child", { runner: { type: "external-cli" } }),
			child("job-child", { runner: { type: "external-job", provider: "test" } }), child("../unsafe"), child(workflowRunId)];
		writeJson(statusPath, status);
		try {
			const read = () => text(inspectSubagentStatus({ id: workflowRunId }, { state, kill: () => true }));
			const view = read();
			const hints = view.split("\n").filter((line) => line.includes("subagent_steer("));
			assert.equal(hints.length, 2);
			assert.ok(hints[0].includes('id:"async-one"'));
			assert.ok(hints[1].includes('id:"async-two"'));
			assert.match(view, /queued does not mean consumed/);
			for (const sessionId of [null, "other-session"]) {
				state.currentSessionId = sessionId;
				assert.doesNotMatch(read(), /Async children recorded as running/);
			}
			state.currentSessionId = "session";
			state.workflowControllers.clear();
			assert.doesNotMatch(read(), /Async children recorded as running/);
			state.workflowControllers.set(workflowRunId, new AbortController());
			status.state = "complete";
			writeJson(statusPath, status);
			assert.doesNotMatch(read(), /Async children recorded as running/);
		} finally {
			cleanup(workflowRunId, asyncDir);
		}
	});

	it("rejects ambiguous workflow steering without choosing a foreground child", async () => {
		const state = createState();
		const workflowRunId = `workflow-ambiguous-${Date.now().toString(36)}`;
		const childOneId = `${workflowRunId}-one`;
		const childTwoId = `${workflowRunId}-two`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		const firstSteers = createWorkflowForegroundControl(state, workflowRunId, childOneId);
		const secondSteers = createWorkflowForegroundControl(state, workflowRunId, childTwoId);
		// None of these is a live child of this session's workflow, so the refusal must not count or list them.
		createWorkflowForegroundControl(state, workflowRunId, `${workflowRunId}-other-session`);
		state.foregroundControls.get(`${workflowRunId}-other-session`)!.sessionId = "other-session";
		createWorkflowForegroundControl(state, `${workflowRunId}-other`, `${workflowRunId}-other-child`);
		createWorkflowForegroundControl(state, workflowRunId, `${workflowRunId}-inactive`);
		state.foregroundControls.get(`${workflowRunId}-inactive`)!.activeChildren!.clear();
		try {
			const executor = executorWithKill(state, () => true);
			const result = await executor
				.execute("steer", { action: "steer", id: workflowRunId, message: "Do not guess." }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			assert.equal(text(result), `Workflow '${workflowRunId}' has 2 live foreground children; steer one child run ID instead: ${childOneId}, ${childTwoId}.`);
			assert.equal(firstSteers.length, 0);
			assert.equal(secondSteers.length, 0);

			const retry = await executor
				.execute("steer", { action: "steer", id: childTwoId, message: "Target only the second child." }, new AbortController().signal, undefined, ctx());
			assert.equal(retry.isError, undefined);
			assert.equal(firstSteers.length, 0);
			assert.deepEqual(secondSteers, [{ message: "Target only the second child." }]);
		} finally {
			cleanup(workflowRunId, asyncDir);
		}
	});

	it("bounds ambiguous workflow steering IDs and points to status for the rest", async () => {
		const state = createState();
		const workflowRunId = `workflow-bounded-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		const childIds = Array.from({ length: 8 }, (_, index) => `${workflowRunId}-child-${index + 1}`);
		const steers = childIds.map((childId) => createWorkflowForegroundControl(state, workflowRunId, childId));
		try {
			const result = await executorWithKill(state, () => true)
				.execute("steer", { action: "steer", id: workflowRunId, message: "Do not guess." }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			const shown = childIds.slice(0, 5);
			const omitted = childIds.slice(5);
			const message = text(result);
			assert.ok(message.includes(`has 8 live foreground children; steer one child run ID instead: ${shown.join(", ")}`));
			assert.ok(message.includes(`(+3 more; run subagent_status({id:"${workflowRunId}"})`));
			for (const childId of omitted) assert.equal(message.includes(childId), false, childId);
			assert.ok(steers.every((received) => received.length === 0));
			const statusView = text(inspectSubagentStatus({ id: workflowRunId }, { state, kill: () => true }));
			for (const childId of childIds) assert.ok(statusView.includes(`subagent_steer({id:"${childId}"`), childId);
		} finally {
			cleanup(workflowRunId, asyncDir);
		}
	});

	it("rejects a terminal workflow instead of queuing to its outer inbox", async () => {
		const state = createState();
		const workflowRunId = `workflow-terminal-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, workflowRunId, { track: false, mode: "workflow" });
		createWorkflowForegroundControl(state, workflowRunId, `${workflowRunId}-child`);
		const statusPath = path.join(asyncDir, "status.json");
		const status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
		status.state = "complete";
		status.endedAt = Date.now();
		fs.writeFileSync(statusPath, JSON.stringify(status), "utf-8");
		state.workflowControllers?.delete(workflowRunId);
		try {
			const result = await executorWithKill(state, () => true)
				.execute("steer", { action: "steer", dir: asyncDir, message: "Too late." }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			assert.match(text(result), /not running or queued/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "steer-requests")), false);
		} finally {
			cleanup(workflowRunId, asyncDir);
		}
	});

	it("queues steering for a running async child", async () => {
		const state = createState();
		const runId = `steer-disk-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false });
		try {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 10);
			const result = await executorWithKill(state, () => true)
				.execute("steer", { action: "steer", id: runId, message: "Focus on tests." }, controller.signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.match(text(result), new RegExp(`Steering pending for async run ${runId}`));
			const requests = consumeSteerRequests(asyncDir);
			assert.equal(requests.length, 1);
			assert.equal(requests[0]?.message, "Focus on tests.");
			assert.equal(requests[0]?.source, "steer-action");
			assert.equal(requests[0]?.targetIndex, undefined);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("queues steering for a running async child by directory", async () => {
		const state = createState();
		const runId = `steer-dir-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false });
		try {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 10);
			const result = await executorWithKill(state, () => true)
				.execute("steer", { action: "steer", dir: asyncDir, message: "Focus on validation." }, controller.signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.match(text(result), new RegExp(`Steering pending for async run ${runId}`));
			const requests = consumeSteerRequests(asyncDir);
			assert.equal(requests.length, 1);
			assert.equal(requests[0]?.message, "Focus on validation.");
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("queues steering for a pending indexed async child", async () => {
		const state = createState();
		const runId = `steer-pending-${Date.now().toString(36)}`;
		const asyncDir = path.join(ASYNC_DIR, runId);
		writeJson(path.join(asyncDir, "status.json"), {
			runId,
			sessionId: "session",
			mode: "chain",
			state: "running",
			pid: 12345,
			cwd: os.tmpdir(),
			startedAt: 100,
			lastUpdate: Date.now(),
			steps: [
				{ agent: "done", status: "complete", startedAt: 100 },
				{ agent: "later", status: "pending" },
			],
		});
		try {
			const result = await executorWithKill(state, () => true)
				.execute("steer", { action: "steer", id: runId, index: 1, message: "Use the new API." }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			const requests = consumeSteerRequests(asyncDir);
			assert.equal(requests.length, 1);
			assert.equal(requests[0]?.message, "Use the new API.");
			assert.equal(requests[0]?.targetIndex, 1);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects steering async runs outside the active session", async () => {
		const state = createState();
		const runId = `steer-other-session-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "other-session" });
		try {
			const result = await executorWithKill(state, () => true)
				.execute("steer", { action: "steer", id: runId, message: "do not deliver" }, new AbortController().signal, undefined, ctx());
			assert.equal(result.isError, true);
			assert.match(text(result), /active session/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "steer-requests")), false);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects runs.steer for the one-shot external CLI with its adapter reason", async () => {
		const state = createState();
		const runId = `steer-external-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false });
		const statusPath = path.join(asyncDir, "status.json");
		const status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as { steps: Array<Record<string, unknown>> };
		status.steps[0]!.runner = resolveExternalCliRunnerStatus({ command: "review-cli" });
		writeJson(statusPath, status);
		try {
			const result = await executorWithKill(state, () => true)
				.execute("steer", { action: "steer", id: runId, message: "Do not deliver" }, new AbortController().signal, undefined, ctx());
			assert.equal(result.isError, true);
			assert.match(text(result), /External adapter 'external-cli' does not support runs\.steer: The one-shot stdin adapter closes input/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "steer-requests")), false);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects runs.steer for an old persisted external CLI status shape", async () => {
		const state = createState();
		const runId = `steer-old-external-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false });
		const statusPath = path.join(asyncDir, "status.json");
		const status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as { steps: Array<Record<string, unknown>> };
		status.steps[0]!.runner = { type: "external-cli", command: "review-cli", args: [], promptDelivery: "stdin", capabilities: { stop: true, steer: false, resume: false, structuredOutput: false, toolEvents: false } };
		writeJson(statusPath, status);
		try {
			const result = await executorWithKill(state, () => true)
				.execute("steer", { action: "steer", id: runId, message: "Do not deliver" }, new AbortController().signal, undefined, ctx());
			assert.equal(result.isError, true);
			assert.match(text(result), /External adapter 'external-cli' does not support runs\.steer/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "steer-requests")), false);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("requests an interrupt without signaling a running async runner", async () => {
		const state = createState();
		const runId = `interrupt-disk-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false });
		try {
			const kills: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
			const result = await executorWithKill(state, (pid, signal) => {
				kills.push({ pid, signal });
				return true;
			}).execute("interrupt", { action: "interrupt", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.match(text(result), new RegExp(`Interrupt requested for async run ${runId}`));
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "interrupt.json")), true);
			assert.deepEqual(kills, [{ pid: 12345, signal: 0 }]);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects workflow interrupt instead of signaling a shared host pid", async () => {
		const state = createState();
		const runId = `interrupt-workflow-host-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, mode: "workflow", pid: process.pid });
		try {
			const kills: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
			const result = await executorWithKill(state, (pid, signal) => {
				kills.push({ pid, signal });
				return true;
			}).execute("interrupt", { action: "interrupt", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			assert.match(text(result), new RegExp(`Interrupt is unsupported for async workflow ${runId}; use stop instead\\.`));
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "interrupt.json")), false);
			assert.deepEqual(kills, [{ pid: process.pid, signal: 0 }]);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects interrupt for a running external runner without writing a pause request", async () => {
		for (const runner of [{ type: "external-cli" }, { type: "external-job", provider: "surf-oracle", options: {} }]) {
			const state = createState();
			const runId = `interrupt-external-${runner.type}-${Date.now().toString(36)}`;
			const asyncDir = createRunningAsync(state, runId, { track: false });
			const statusPath = path.join(asyncDir, "status.json");
			const status = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
			status.steps[0].runner = runner;
			fs.writeFileSync(statusPath, JSON.stringify(status), "utf-8");
			try {
				const result = await executorWithKill(state, () => {
					throw new Error("external interrupt should not signal the runner");
				}).execute("interrupt", { action: "interrupt", id: runId }, new AbortController().signal, undefined, ctx());

				assert.equal(result.isError, true);
				assert.match(text(result), new RegExp(`Interrupt is unsupported for external async run ${runId}; use stop instead\\.`));
				assert.equal(fs.existsSync(path.join(asyncDir, "control", "interrupt.json")), false);
				assert.equal(JSON.parse(fs.readFileSync(statusPath, "utf-8")).state, "running");
			} finally {
				cleanup(runId, asyncDir);
			}
		}
	});

	it("stops a running async run resolved from disk", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-disk-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session" });
		try {
			const kills: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
			const result = await executorWithKill(state, (pid, signal) => {
				kills.push({ pid, signal });
				return true;
			}).execute("stop", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.match(text(result), new RegExp(`Stop requested for async run ${runId}`));
			assert.equal(consumeStopRequestPayload(asyncDir)?.type, "stop");
			assert.deepEqual(kills, [{ pid: 12345, signal: 0 }]);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects a stop after a running run closes its stop inbox", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-closed-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session" });
		try {
			writeJson(path.join(asyncDir, "control", "stop-inbox-closed.json"), { version: 1, closedAt: Date.now() });
			const result = await executorWithKill(state, () => true)
				.execute("stop-closed", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			assert.match(text(result), /Failed to stop async run.*Retry stop after runner shutdown is observed/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "stop-requests")), false);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("seals a paused whole run only with exact observed runner proof", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-paused-${Date.now().toString(36)}`;
		const asyncDir = createPausedAsync(state, runId);
		try {
			writeJson(path.join(asyncDir, "process-terminal.json"), observedProof(runId, "runner-a"));
			const proofBefore = fs.readFileSync(path.join(asyncDir, "process-terminal.json"), "utf-8");
			const capacity = acquireActiveAsyncCapacity({ sessionId: "session", limit: 1, runId, kind: "runner", asyncDir });
			capacity.markStarted("runner-a");
			assert.throws(() => acquireActiveAsyncCapacity({ sessionId: "session", limit: 1, runId: `${runId}-blocked`, kind: "runner", asyncDir: `${asyncDir}-blocked` }), ActiveAsyncCapacityError);
			const childStop = await executorWithKill(state, () => true)
				.execute("stop-paused-child", { action: "stop", id: runId, childId: "paused" }, new AbortController().signal, undefined, ctx());
			assert.equal(childStop.isError, true);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "stop-requests")), false);
			writeJson(path.join(asyncDir, "control", "stop-inbox-closed.json"), { version: 1, closedAt: Date.now() });

			const result = await executorWithKill(state, () => true)
				.execute("stop-paused", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.match(text(result), /Stopped paused async run/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "stop-requests")), false);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			const payload = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, `${runId}.json`), "utf-8"));
			assert.equal(status.state, "stopped");
			assert.equal(status.steps[0].status, "completed");
			assert.equal(status.steps[1].status, "stopped");
			assert.equal(payload.state, "stopped");
			assert.equal(payload.results[0].output, "done");
			assert.equal(payload.results[1].stopped, true);
			assert.equal(payload.results[1].error, "Subagent stopped.");
			assert.equal(fs.readFileSync(path.join(asyncDir, "process-terminal.json"), "utf-8"), proofBefore);
			const repeated = await executorWithKill(state, () => true)
				.execute("stop-paused-again", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());
			assert.equal(repeated.isError, true);
			assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).steps[0].status, "completed");
			assert.equal(listAsyncRuns(ASYNC_DIR, { states: ["stopped"], sessionId: "session" }).some((run) => run.id === runId), true);
			assert.throws(() => resolveAsyncResumeTarget({ id: runId }, { asyncDirRoot: ASYNC_DIR, resultsDir: RESULTS_DIR }), /stopped and cannot be resumed/);
			const next = acquireActiveAsyncCapacity({ sessionId: "session", limit: 1, runId: `${runId}-next`, kind: "runner", asyncDir: `${asyncDir}-next` });
			assert.equal(next.owner.runId, `${runId}-next`);
			assert.equal(next.rollback(), true);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("sends the stopped notice for a paused run stopped before its delivered paused result was removed", async () => {
		const state = createState();
		state.currentSessionId = "session";
		state.completionOwnerId = "owner";
		const runId = `stop-paused-marked-${Date.now().toString(36)}`;
		const asyncDir = createPausedAsync(state, runId);
		const resultPath = resultFilePath(RESULTS_DIR, runId);
		const notices: unknown[] = [];
		const watcher = createResultWatcher({ events: { emit() {}, on() { return () => {}; } } }, state, RESULTS_DIR, 60_000, {
			notifier: { async deliver(notice) { notices.push(notice.state); return true; } },
		});
		try {
			writeJson(path.join(asyncDir, "process-terminal.json"), observedProof(runId, "runner-a"));
			writeJson(path.join(asyncDir, "control", "stop-inbox-closed.json"), { version: 1, closedAt: Date.now() });
			// The paused notice went out and its result was marked delivered, but its removal was put off.
			writeAsyncResultFile(resultPath, { ...JSON.parse(fs.readFileSync(resultPath, "utf-8")), completionOwnerId: "owner", notificationDeliveredAt: Date.now() });

			const result = await executorWithKill(state, () => true)
				.execute("stop-paused-marked", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());
			assert.match(text(result), /Stopped paused async run/);
			await watcher.deliverPendingResults();

			assert.deepEqual(notices, ["stopped"]);
		} finally {
			watcher.stopResultWatcher();
			cleanup(runId, asyncDir);
		}
	});

	it("keeps a delivered stopped result and sends no second notice when a paused run's status outlived its seal", async () => {
		const state = createState();
		state.currentSessionId = "session";
		state.completionOwnerId = "owner";
		const runId = `stop-paused-sealed-${Date.now().toString(36)}`;
		const asyncDir = createPausedAsync(state, runId);
		const resultPath = resultFilePath(RESULTS_DIR, runId);
		const notices: unknown[] = [];
		try {
			writeJson(path.join(asyncDir, "process-terminal.json"), observedProof(runId, "runner-a"));
			writeJson(path.join(asyncDir, "control", "stop-inbox-closed.json"), { version: 1, closedAt: Date.now() });
			// An earlier stop published its stopped result, whose notice went out, and crashed before writing status.
			const paused = JSON.parse(fs.readFileSync(resultPath, "utf-8"));
			writeAsyncResultFile(resultPath, {
				...paused,
				completionOwnerId: "owner",
				state: "stopped",
				stopped: true,
				summary: "Subagent stopped.",
				error: "Subagent stopped.",
				exitCode: 1,
				timestamp: 300,
				notificationDeliveredAt: 400,
			});
			const sealedResult = fs.readFileSync(resultPath, "utf-8");

			const result = await executorWithKill(state, () => true)
				.execute("stop-paused-sealed", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());
			assert.match(text(result), /Stopped paused async run/);
			assert.equal(fs.readFileSync(resultPath, "utf-8"), sealedResult);
			assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "stopped");

			const watcher = createResultWatcher({ events: { emit() {}, on() { return () => {}; } } }, state, RESULTS_DIR, 60_000, {
				notifier: { async deliver(notice) { notices.push(notice.state); return true; } },
			});
			try {
				await watcher.deliverPendingResults();
			} finally {
				watcher.stopResultWatcher();
			}
			assert.deepEqual(notices, []);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("refuses to stop a paused run while another process holds its result lease, then stops it once released", () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-paused-leased-${Date.now().toString(36)}`;
		const asyncDir = createPausedAsync(state, runId);
		const resultPath = resultFilePath(RESULTS_DIR, runId);
		const location = { asyncDir, resolvedId: runId };
		try {
			writeJson(path.join(asyncDir, "process-terminal.json"), observedProof(runId, "runner-a"));
			writeJson(path.join(asyncDir, "control", "stop-inbox-closed.json"), { version: 1, closedAt: Date.now() });
			const pausedResult = fs.readFileSync(resultPath, "utf-8");

			const blocked = withResultRunLease(RESULTS_DIR, runId, () => stopAsyncRun(state, runId, () => true, location));
			assert.equal(blocked?.isError, true);
			assert.match(text(blocked!), /Failed to stop async run/);
			assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "paused");
			assert.equal(fs.readFileSync(resultPath, "utf-8"), pausedResult);

			const stopped = stopAsyncRun(state, runId, () => true, location);
			assert.equal(stopped?.isError, undefined);
			assert.match(text(stopped!), /Stopped paused async run/);
			assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "stopped");
			assert.equal(JSON.parse(fs.readFileSync(resultPath, "utf-8")).state, "stopped");
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("seals a paused workflow child whose result was already delivered and frees the workflow slot", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-paused-delivered-${Date.now().toString(36)}`;
		const asyncDir = createPausedAsync(state, runId);
		const workflowDir = path.join(ASYNC_DIR, `${runId}-workflow`);
		const capacityRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-paused-delivered-capacity-"));
		try {
			writeJson(path.join(asyncDir, "process-terminal.json"), observedProof(runId, "runner-a"));
			writeJson(path.join(asyncDir, "control", "stop-inbox-closed.json"), { version: 1, closedAt: Date.now() });
			fs.rmSync(path.join(RESULTS_DIR, `${runId}.json`));
			removeResultIndex(RESULTS_DIR, "session", runId);
			const workflow = acquireActiveAsyncCapacity({ sessionId: "session", limit: 1, runId: `${runId}-workflow`, kind: "workflow", asyncDir: workflowDir }, { rootDir: capacityRoot });
			workflow.markWorkflowStarted();
			writeJson(path.join(workflowDir, "status.json"), { runId: `${runId}-workflow`, sessionId: "session", mode: "workflow", state: "failed", startedAt: 100, endedAt: 200, steps: [{ agent: "worker", workflowKey: "child", runId, async: true, status: "paused" }] });
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session", 1, { rootDir: capacityRoot }), { used: 1, limit: 1 });

			const result = await executorWithKill(state, () => true)
				.execute("stop-paused-delivered", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.match(text(result), /Stopped paused async run/);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			const payload = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, `${runId}.json`), "utf-8"));
			assert.equal(status.state, "stopped");
			assert.equal(status.steps[1].status, "stopped");
			assert.equal(payload.id, runId);
			assert.equal(payload.sessionId, "session");
			assert.equal(payload.state, "stopped");
			assert.deepEqual(payload.results.map((entry: { agent: string; success: boolean }) => [entry.agent, entry.success]), [["done", true], ["paused", false]]);
			assert.equal(payload.results[1].stopped, true);
			assert.deepEqual(getActiveAsyncCapacitySnapshot("session", 1, { rootDir: capacityRoot }), { used: 0, limit: 1 });
		} finally {
			cleanup(runId, asyncDir);
			fs.rmSync(workflowDir, { recursive: true, force: true });
			fs.rmSync(capacityRoot, { recursive: true, force: true });
		}
	});

	for (const payloadCase of ["malformed pending", "foreign pending", "malformed public"] as const) {
		it(`refuses to seal a paused run over an unindexed ${payloadCase} result`, async () => {
			const state = createState();
			state.currentSessionId = "session";
			const runId = `stop-paused-bad-${payloadCase.replace(" ", "-")}-${Date.now().toString(36)}`;
			const asyncDir = createPausedAsync(state, runId);
			const payloadPath = payloadCase === "malformed public" ? path.join(RESULTS_DIR, `${runId}.json`) : path.join(RESULTS_DIR, "result-pending", "session", `${runId}.json`);
			try {
				writeJson(path.join(asyncDir, "process-terminal.json"), observedProof(runId, "runner-a"));
				writeJson(path.join(asyncDir, "control", "stop-inbox-closed.json"), { version: 1, closedAt: Date.now() });
				fs.rmSync(path.join(RESULTS_DIR, `${runId}.json`));
				removeResultIndex(RESULTS_DIR, "session", runId);
				if (payloadCase === "foreign pending") writeJson(payloadPath, { id: "other-run", sessionId: "session", results: [] });
				else {
					fs.mkdirSync(path.dirname(payloadPath), { recursive: true });
					fs.writeFileSync(payloadPath, "{", "utf-8");
				}
				const payloadBefore = fs.readFileSync(payloadPath, "utf-8");

				const result = await executorWithKill(state, () => true)
					.execute("stop-paused-bad", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());

				assert.equal(result.isError, true);
				assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "paused");
				assert.equal(fs.readFileSync(payloadPath, "utf-8"), payloadBefore);
			} finally {
				fs.rmSync(payloadPath, { force: true });
				cleanup(runId, asyncDir);
			}
		});
	}

	it("seals stale-repaired paused status without losing current terminal authority", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-stale-repaired-paused-${Date.now().toString(36)}`;
		const asyncDir = createPausedAsync(state, runId);
		const statusPath = path.join(asyncDir, "status.json");
		const sidecarPath = path.join(asyncDir, "process-terminal.json");
		const currentRoot = observedProof(runId, "runner-current");
		const currentCompleteStep = { ...observedProof(runId, "runner-current"), childIndex: 0, resumeDisposition: "non-resumable" };
		const currentPausedStep = { version: 1, state: "unknown", runId, childIndex: 1, runnerProcessInstanceId: "runner-current", reason: "process-tree-unverified", resumeDisposition: "resumable" } as const;
		try {
			const pausedStatus = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
			const currentStatus = {
				...pausedStatus,
				processTerminal: currentRoot,
				steps: [
					{ ...pausedStatus.steps[0], processTerminal: currentCompleteStep },
					{ ...pausedStatus.steps[1], processTerminal: currentPausedStep },
				],
			};
			writeJson(statusPath, {
				...pausedStatus,
				state: "running",
				pid: 12345,
				lastUpdate: 100,
				processTerminal: { version: 1, state: "pending", runId, runnerProcessInstanceId: "runner-stale" },
				steps: [
					{ ...pausedStatus.steps[0], processTerminal: { version: 1, state: "pending", runId, childIndex: 0, runnerProcessInstanceId: "runner-stale" } },
					{ ...pausedStatus.steps[1], processTerminal: { version: 1, state: "not-started", runId, childIndex: 1, runnerProcessInstanceId: "runner-stale" } },
				],
			});
			const repaired = reconcileAsyncRun(asyncDir, { resultsDir: RESULTS_DIR, kill: () => { throw Object.assign(new Error("missing process"), { code: "ESRCH" }); }, now: () => 400 }, () => {
				writeJson(sidecarPath, currentRoot);
				writeJson(statusPath, currentStatus);
			});
			assert.equal(repaired.repaired, true);
			assert.equal(repaired.status?.state, "paused");
			assert.deepEqual(repaired.status?.processTerminal, currentRoot);
			assert.deepEqual(repaired.status?.steps?.[0]?.processTerminal, currentCompleteStep);
			assert.deepEqual(repaired.status?.steps?.[1]?.processTerminal, currentPausedStep);
			assert.deepEqual(readProcessTerminal(asyncDir, { runId, runnerProcessInstanceId: "runner-current" }), currentRoot);
			const pausedPublic = listAsyncRuns(ASYNC_DIR, { states: ["paused"], sessionId: "session" }).find((run) => run.id === runId);
			assert.deepEqual(pausedPublic?.processTerminal, currentRoot);
			assert.deepEqual(pausedPublic?.steps[0]?.processTerminal, currentCompleteStep);
			assert.deepEqual(pausedPublic?.steps[1]?.processTerminal, currentPausedStep);

			const sidecarBefore = fs.readFileSync(sidecarPath, "utf-8");
			const capacity = acquireActiveAsyncCapacity({ sessionId: "session", limit: 1, runId, kind: "runner", asyncDir });
			capacity.markStarted("runner-current");
			const result = await executorWithKill(state, () => true)
				.execute("stop-stale-repaired-paused", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());
			assert.equal(result.isError, undefined);
			assert.match(text(result), /Stopped paused async run/);
			const stoppedStatus = JSON.parse(fs.readFileSync(statusPath, "utf-8"));
			const stoppedResult = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, `${runId}.json`), "utf-8"));
			assert.equal(stoppedStatus.state, "stopped");
			assert.equal(stoppedStatus.steps[0].status, "completed");
			assert.equal(stoppedStatus.steps[1].status, "stopped");
			assert.equal(stoppedResult.state, "stopped");
			assert.equal(stoppedResult.results[0].output, "done");
			assert.equal(stoppedResult.results[1].stopped, true);
			assert.equal(fs.readFileSync(sidecarPath, "utf-8"), sidecarBefore);
			assert.deepEqual(stoppedStatus.processTerminal, currentRoot);
			assert.deepEqual(stoppedStatus.steps[0].processTerminal, currentCompleteStep);
			assert.deepEqual(stoppedStatus.steps[1].processTerminal, currentPausedStep);
			assert.deepEqual(readProcessTerminal(asyncDir, { runId, runnerProcessInstanceId: "runner-current" }), currentRoot);
			const stoppedPublic = listAsyncRuns(ASYNC_DIR, { states: ["stopped"], sessionId: "session" }).find((run) => run.id === runId);
			assert.deepEqual(stoppedPublic?.processTerminal, currentRoot);
			assert.deepEqual(stoppedPublic?.steps[0]?.processTerminal, currentCompleteStep);
			assert.deepEqual(stoppedPublic?.steps[1]?.processTerminal, currentPausedStep);
			const next = acquireActiveAsyncCapacity({ sessionId: "session", limit: 1, runId: `${runId}-next`, kind: "runner", asyncDir: `${asyncDir}-next` });
			assert.equal(next.rollback(), true);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("keeps stopped publication discoverable when terminal indexing runs out of space", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-paused-index-failure-${Date.now().toString(36)}`;
		const asyncDir = createPausedAsync(state, runId);
		const proofPath = path.join(asyncDir, "process-terminal.json");
		const markerPath = path.join(ASYNC_DIR, ACTIVE_RUN_INDEX_DIR, runId);
		const terminalIndexDir = path.join(ASYNC_DIR, TERMINAL_RUN_INDEX_DIR, "session");
		const originalRename = fs.renameSync;
		let storageFull = true;
		try {
			const pausedStatus = { ...JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")), endedAt: 200, lastUpdate: 200 };
			writeJson(path.join(asyncDir, "status.json"), { ...pausedStatus, state: "running", endedAt: undefined, lastUpdate: 100 });
			updateActiveRunIndex(asyncDir, "running");
			writeJson(path.join(asyncDir, "status.json"), pausedStatus);
			updateActiveRunIndex(asyncDir, "paused");
			const pausedMarkers = fs.readdirSync(terminalIndexDir).filter((name) => name.endsWith(`-${runId}@run.json`));
			assert.equal(fs.existsSync(markerPath), false);
			assert.equal(pausedMarkers.length, 1);
			assert.match(pausedMarkers[0]!, /^0+200-/);
			writeJson(proofPath, observedProof(runId, "runner-a"));
			const proofBefore = fs.readFileSync(proofPath, "utf-8");
			const capacity = acquireActiveAsyncCapacity({ sessionId: "session", limit: 1, runId, kind: "runner", asyncDir });
			capacity.markStarted("runner-a");
			fs.renameSync = ((from, to) => {
				if (storageFull && String(to).includes(`${path.sep}.terminal-runs${path.sep}`)) throw Object.assign(new Error("injected terminal index capacity failure"), { code: "ENOSPC" });
				return originalRename(from, to);
			}) as typeof fs.renameSync;
			syncBuiltinESMExports();

			const failed = await executorWithKill(state, () => true)
				.execute("stop-paused-index-failure", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());
			assert.equal(failed.isError, true);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			const payload = JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, `${runId}.json`), "utf-8"));
			assert.equal(status.state, "stopped");
			assert.equal(status.runId, runId);
			assert.equal(payload.state, "stopped");
			assert.equal(payload.id, runId);
			assert.equal(fs.readFileSync(proofPath, "utf-8"), proofBefore);
			assert.equal(fs.existsSync(markerPath), true);
			const next = acquireActiveAsyncCapacity({ sessionId: "session", limit: 1, runId: `${runId}-next`, kind: "runner", asyncDir: `${asyncDir}-next` });
			assert.equal(next.rollback(), true);

			const originalError = console.error;
			console.error = () => {};
			try {
				assert.equal(listAsyncRuns(ASYNC_DIR, { sessionId: "session" }).some((run) => run.id === runId), true);
			} finally {
				console.error = originalError;
			}
			assert.equal(fs.existsSync(markerPath), true);
			storageFull = false;
			assert.equal(listAsyncRuns(ASYNC_DIR, { sessionId: "session" }).some((run) => run.id === runId), true);
			assert.equal(fs.existsSync(markerPath), false);
			const recoveredMarkers = fs.readdirSync(terminalIndexDir).filter((name) => name.endsWith(`-${runId}@run.json`));
			assert.equal(recoveredMarkers.includes(pausedMarkers[0]!), true);
			assert.equal(recoveredMarkers.length, 2);
			assert.equal(listAsyncRuns(ASYNC_DIR, { states: ["stopped"], sessionId: "session", entryLimit: 1 }).some((run) => run.id === runId), true);
		} finally {
			fs.renameSync = originalRename;
			syncBuiltinESMExports();
			cleanup(runId, asyncDir);
		}
	});

	for (const proofCase of ["missing", "pending", "unknown", "not-started", "malformed", "wrong-run", "wrong-runner"] as const) {
		it(`keeps a paused run resumable when proof is ${proofCase}`, async () => {
			const state = createState();
			state.currentSessionId = "session";
			const runId = `stop-paused-${proofCase}-${Date.now().toString(36)}`;
			const asyncDir = createPausedAsync(state, runId);
			try {
				if (proofCase === "pending") writeJson(path.join(asyncDir, "process-terminal.json"), { version: 1, state: "pending", runId, runnerProcessInstanceId: "runner-a" });
				if (proofCase === "unknown") writeJson(path.join(asyncDir, "process-terminal.json"), { version: 1, state: "unknown", runId, runnerProcessInstanceId: "runner-a", reason: "process-tree-unverified" });
				if (proofCase === "not-started") writeJson(path.join(asyncDir, "process-terminal.json"), { version: 1, state: "not-started", runId, runnerProcessInstanceId: "runner-a" });
				if (proofCase === "malformed") fs.writeFileSync(path.join(asyncDir, "process-terminal.json"), "not json", "utf-8");
				if (proofCase === "wrong-run") writeJson(path.join(asyncDir, "process-terminal.json"), observedProof("other-run", "runner-a"));
				if (proofCase === "wrong-runner") writeJson(path.join(asyncDir, "process-terminal.json"), observedProof(runId, "runner-b"));

				const result = await executorWithKill(state, () => true)
					.execute(`stop-paused-${proofCase}`, { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());

				assert.equal(result.isError, true);
				assert.match(text(result), /Stop request persisted.*Retry stop/);
				assert.ok(fs.readdirSync(path.join(asyncDir, "control", "stop-requests")).length > 0);
				assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).state, "paused");
				assert.equal(JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, `${runId}.json`), "utf-8")).state, "paused");
			} finally {
				cleanup(runId, asyncDir);
			}
		});
	}

	it("stops a reload-recovered workflow through the durable control channel", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-recovered-workflow-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session", mode: "workflow" });
		try {
			const kills: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
			const result = await executorWithKill(state, (pid, signal) => {
				kills.push({ pid, signal });
				return true;
			}).execute("stop-recovered-workflow", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.match(text(result), new RegExp(`Stop requested for async run ${runId}`));
			assert.equal(consumeStopRequestPayload(asyncDir)?.type, "stop");
			assert.deepEqual(kills, [{ pid: 12345, signal: 0 }]);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("writes child-scoped stop requests for a running async run", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-child-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session" });
		try {
			const statusPath = path.join(asyncDir, "status.json");
			writeJson(statusPath, {
				...JSON.parse(fs.readFileSync(statusPath, "utf-8")),
				steps: [
					{ agent: "first", status: "running", runId: "child-a", startedAt: 100 },
					{ agent: "second", status: "running", workflowKey: "review", startedAt: 100 },
				],
			});

			const result = await executorWithKill(state, () => true)
				.execute("stop-child", { action: "stop", id: runId, childId: "review" }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.match(text(result), /Stop requested for child review/);
			const request = consumeStopRequestPayload(asyncDir);
			assert.equal(request?.type, "stop");
			assert.equal(request?.source, "stop-action");
			assert.equal(request?.targetIndex, 1);
			assert.equal(request?.childId, "review");
			assert.equal(typeof request?.ts, "number");
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("/subagents stop rejects a nested-only child without writing a parent target request", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-nested-${Date.now().toString(36)}`;
		const nestedChildId = `${runId}-nested`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session" });
		try {
			const statusPath = path.join(asyncDir, "status.json");
			writeJson(statusPath, {
				...JSON.parse(fs.readFileSync(statusPath, "utf-8")),
				steps: [{
					agent: "wrapper",
					status: "running",
					startedAt: 100,
					children: [{
						id: nestedChildId,
						parentRunId: runId,
						parentStepIndex: 0,
						depth: 1,
						path: [{ runId, stepIndex: 0 }],
						state: "running",
					}],
				}],
			});

			const result = await executorWithKill(state, () => {
				throw new Error("nested-only child stop must not signal the parent runner");
			}).execute("stop-nested", { action: "stop", id: runId, childId: nestedChildId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			assert.match(text(result), new RegExp(`Child '${nestedChildId}' was not found under async run '${runId}'`));
			assert.equal(consumeStopRequestPayload(asyncDir), undefined);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("dismisses only a reload-recovered running workflow without terminating work", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `dismiss-workflow-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session", mode: "workflow" });
		try {
			const result = await executorWithKill(state, () => {
				throw new Error("dismiss must not inspect or signal the workflow pid");
			}).execute("dismiss", { action: "dismiss", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.match(text(result), /Dismissed recovered workflow/);
			assert.match(text(result), /No running work was terminated/);
			const dismissed = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			assert.equal(dismissed.state, "running");
			assert.equal(typeof dismissed.displayDismissedAt, "number");
			assert.equal(listAsyncRuns(ASYNC_DIR, { states: ["running"], sessionId: "session", kill: () => {
				throw new Error("dismissed workflow listing must not inspect the pid");
			} }).some((run) => run.id === runId), false);
			const statusResult = inspectSubagentStatus({ action: "status", id: runId }, { state, kill: () => {
				throw new Error("dismissed workflow status must not inspect the pid");
			} });
			const statusText = text(statusResult);
			assert.match(statusText, /State: display-dismissed/);
			assert.match(statusText, /No running work was terminated/);
			assert.doesNotMatch(statusText, /Steer/);
			const debugResult = inspectSubagentStatus({ action: "debug.run", id: runId }, { state, kill: () => {
				throw new Error("dismissed workflow debug must not inspect the pid");
			} });
			const debugText = text(debugResult);
			assert.match(debugText, /Run lifecycle debug/);
			assert.match(debugText, /State: running/);
			assert.match(debugText, /Active capacity: not-owned/);
			const transcriptResult = inspectSubagentStatus({ action: "status", id: runId, view: "transcript" }, { state, kill: () => {
				throw new Error("dismissed workflow transcript must not inspect the pid");
			} });
			assert.doesNotMatch(text(transcriptResult), /Status file not found/);
			const stopResult = await executorWithKill(state, () => {
				throw new Error("dismissed workflow stop must not inspect or signal the pid");
			}).execute("stop-dismissed", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());
			assert.equal(stopResult.isError, true);
			assert.doesNotMatch(text(stopResult), /Stop requested/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "stop.json")), false);
			const stopDirResult = await executorWithKill(state, () => {
				throw new Error("dismissed workflow stop by dir must not inspect or signal the pid");
			}).execute("stop-dismissed-dir", { action: "stop", dir: asyncDir }, new AbortController().signal, undefined, ctx());
			assert.equal(stopDirResult.isError, true);
			assert.doesNotMatch(text(stopDirResult), /Stop requested/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "stop.json")), false);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects transcript view for display-dismissed workflows from another session", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `dismiss-other-session-transcript-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "other-session", mode: "workflow" });
		try {
			const statusPath = path.join(asyncDir, "status.json");
			writeJson(statusPath, { ...JSON.parse(fs.readFileSync(statusPath, "utf-8")), displayDismissedAt: Date.now() });
			fs.writeFileSync(path.join(asyncDir, "output-0.log"), "SECRET_OTHER_SESSION_OUTPUT", "utf-8");

			const result = inspectSubagentStatus({ action: "status", id: runId, view: "transcript", index: 0 }, { state, kill: () => true });

			assert.equal(result.isError, true);
			assert.match(text(result), /owned by the current session/);
			assert.doesNotMatch(text(result), /SECRET_OTHER_SESSION_OUTPUT/);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("shows terminal status when a result appears after display dismissal", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `dismiss-then-complete-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session", mode: "workflow" });
		try {
			const dismissResult = await executorWithKill(state, () => true).execute("dismiss", { action: "dismiss", id: runId }, new AbortController().signal, undefined, ctx());
			assert.equal(dismissResult.isError, undefined);
			writeJson(path.join(RESULTS_DIR, `${runId}.json`), { runId, mode: "workflow", success: true, results: [] });

			const statusResult = inspectSubagentStatus({ action: "status", id: runId }, { state, kill: () => true });
			const statusText = text(statusResult);
			assert.match(statusText, /State: complete/);
			assert.doesNotMatch(statusText, /State: display-dismissed/);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			assert.equal(status.state, "complete");
			assert.equal(status.displayDismissedAt, undefined);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects dismiss when a stale running workflow has a terminal result", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `dismiss-terminal-result-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session", mode: "workflow" });
		writeJson(path.join(RESULTS_DIR, `${runId}.json`), { runId, mode: "workflow", success: true, results: [] });
		try {
			const result = await executorWithKill(state, () => {
				throw new Error("terminal workflow dismiss must not inspect or signal the pid");
			}).execute("dismiss-terminal-result", { action: "dismiss", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			assert.match(text(result), /complete, not running/);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			assert.equal(status.state, "complete");
			assert.equal(status.displayDismissedAt, undefined);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects dismiss from child-safe fanout mode", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `dismiss-child-safe-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session", mode: "workflow" });
		try {
			const result = await executorWithKill(state, () => true, { allowMutatingManagementActions: false })
				.execute("dismiss-child-safe", { action: "dismiss", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			assert.match(text(result), /child-safe subagent fanout mode/);
			assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).displayDismissedAt, undefined);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects dismiss for live-controller, non-workflow, terminal, and other-session runs", async () => {
		const cases = [
			{ name: "live", mode: "workflow" as const, sessionId: "session", state: "running" as const, controller: true, pattern: /live controller/ },
			{ name: "non-workflow", mode: "single" as const, sessionId: "session", state: "running" as const, pattern: /not a recovered workflow/ },
			{ name: "terminal", mode: "workflow" as const, sessionId: "session", state: "running" as const, terminal: true, pattern: /complete, not running/ },
			{ name: "other-session", mode: "workflow" as const, sessionId: "other", state: "running" as const, pattern: /active session/ },
		];
		for (const candidate of cases) {
			const state = createState();
			state.currentSessionId = "session";
			const runId = `dismiss-${candidate.name}-${Date.now().toString(36)}`;
			const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: candidate.sessionId, mode: candidate.mode });
			if (candidate.controller) state.workflowControllers = new Map([[runId, new AbortController()]]);
			if (candidate.terminal) {
				const statusPath = path.join(asyncDir, "status.json");
				writeJson(statusPath, { ...JSON.parse(fs.readFileSync(statusPath, "utf-8")), state: "complete" });
			}
			try {
				const result = await executorWithKill(state, () => {
					throw new Error("dismiss rejection must not inspect or signal pids");
				}).execute("dismiss", { action: "dismiss", id: runId }, new AbortController().signal, undefined, ctx());
				assert.equal(result.isError, true, candidate.name);
				assert.match(text(result), candidate.pattern, candidate.name);
				assert.equal(JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8")).displayDismissedAt, undefined, candidate.name);
			} finally {
				cleanup(runId, asyncDir);
			}
		}
	});

	it("does not stop a different async run when the requested id is missing", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-existing-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { sessionId: "session" });
		try {
			const result = await executorWithKill(state, () => true)
				.execute("stop", { action: "stop", id: "missing-run" }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			assert.match(text(result), /No stoppable async run found for 'missing-run'/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "stop.json")), false);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("stops a queued async run by writing the portable request", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-queued-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "session", state: "queued" });
		try {
			const result = await executorWithKill(state, () => {
				throw new Error("queued stop should not signal a process");
			}).execute("stop", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, undefined);
			assert.match(text(result), new RegExp(`Stop requested for async run ${runId}`));
			assert.equal(consumeStopRequestPayload(asyncDir)?.type, "stop");
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("rejects stop for async runs outside the active session", async () => {
		const state = createState();
		state.currentSessionId = "session";
		const runId = `stop-other-session-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId, { track: false, sessionId: "other-session" });
		try {
			const result = await executorWithKill(state, () => true)
				.execute("stop", { action: "stop", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			assert.match(text(result), /active session/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "stop.json")), false);
		} finally {
			cleanup(runId, asyncDir);
		}
	});

	it("does not report success for stale running status with a dead pid", async () => {
		const state = createState();
		const runId = `interrupt-esrch-${Date.now().toString(36)}`;
		const asyncDir = createRunningAsync(state, runId);
		try {
			const result = await executorWithKill(state, () => {
				const error = new Error("missing process") as NodeJS.ErrnoException;
				error.code = "ESRCH";
				throw error;
			}).execute("interrupt", { action: "interrupt", id: runId }, new AbortController().signal, undefined, ctx());

			assert.equal(result.isError, true);
			assert.match(text(result), /No running async run with an interrupt-capable pid/);
			assert.equal(fs.existsSync(path.join(asyncDir, "control", "interrupt.json")), false);
			const status = JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf-8"));
			assert.equal(status.state, "failed");
		} finally {
			cleanup(runId, asyncDir);
		}
	});
});
