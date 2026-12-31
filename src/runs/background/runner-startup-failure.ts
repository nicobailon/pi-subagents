import * as fs from "node:fs";
import * as path from "node:path";
import { writePrivateAtomicJson } from "../../shared/atomic-json.ts";
import type { AsyncStatus } from "../../shared/types.ts";
import { readProcessTerminalCandidate, type ProcessTerminalCandidate } from "./process-terminal-candidate.ts";
import { resultPayloadPathForSessionRun, withResultRunLease, writeAsyncResultFile } from "./result-files.ts";
import type { SubagentRunConfig } from "./subagent-runner.ts";

interface RunnerStartupFailureInput {
	asyncDir: string;
	runId: string;
	runnerProcessInstanceId: string;
	message: string;
	sessionId?: string;
	completionOwnerId?: string;
	/** When set, publish the parent completion result for a run that already started. */
	resultPath?: string;
	candidate?: Partial<Pick<ProcessTerminalCandidate, "sessionFile" | "revivalLeaseToken">>;
}

function publishStartupFailureResult(input: RunnerStartupFailureInput, status: Partial<AsyncStatus>, now: number): void {
	const resultPath = input.resultPath;
	const sessionId = input.sessionId ?? (typeof status.sessionId === "string" ? status.sessionId : undefined);
	if (!resultPath || !sessionId) return;
	const resultsDir = path.dirname(resultPath);
	withResultRunLease(resultsDir, input.runId, () => {
		if (fs.statSync(resultPath, { throwIfNoEntry: false })?.isFile() || resultPayloadPathForSessionRun(resultsDir, sessionId, input.runId)) return;
		const startedAt = typeof status.startedAt === "number" ? status.startedAt : now;
		const steps = status.steps?.length ? status.steps : [{ agent: "subagent" }];
		const agent = steps[status.currentStep ?? 0]?.agent ?? steps[0]?.agent ?? "subagent";
		const completionOwnerId = input.completionOwnerId ?? status.completionOwnerId;
		writeAsyncResultFile(resultPath, {
			id: input.runId,
			runId: input.runId,
			agent,
			mode: status.mode,
			...(completionOwnerId ? { completionOwnerId } : {}),
			...(status.completionOwnerProcess ? { completionOwnerProcess: status.completionOwnerProcess } : {}),
			...(status.parentWorkflowRunId ? { parentWorkflowRunId: status.parentWorkflowRunId } : {}),
			...(status.workflowKey ? { workflowKey: status.workflowKey } : {}),
			...(status.toolCallId ? { toolCallId: status.toolCallId } : {}),
			success: false,
			state: "failed",
			summary: input.message,
			results: steps.map((step) => ({ agent: step.agent, output: input.message, error: input.message, success: false })),
			exitCode: 1,
			timestamp: now,
			durationMs: Math.max(0, now - startedAt),
			asyncDir: input.asyncDir,
			sessionId,
			...(status.sessionFile ? { sessionFile: status.sessionFile } : {}),
		});
	});
}

/** Persist a runner failure that occurred before any child writer could start. */
export function persistRunnerStartupFailure(input: RunnerStartupFailureInput): void {
	const now = Date.now();
	const statusPath = path.join(input.asyncDir, "status.json");
	let status: Partial<AsyncStatus> = {};
	try {
		status = JSON.parse(fs.readFileSync(statusPath, "utf-8")) as Partial<AsyncStatus>;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const existingProcessTerminal = status.processTerminal?.state === "observed" || status.processTerminal?.state === "unknown"
		? status.processTerminal : undefined;
	writePrivateAtomicJson(statusPath, {
		...status,
		runId: input.runId,
		...(input.sessionId ? { sessionId: input.sessionId } : {}),
		...(input.completionOwnerId ? { completionOwnerId: input.completionOwnerId } : {}),
		state: "failed",
		lastUpdate: now,
		error: input.message,
		processTerminal: existingProcessTerminal ?? {
			version: 1,
			state: "not-started",
			runId: input.runId,
			runnerProcessInstanceId: input.runnerProcessInstanceId,
		},
	});
	const existingCandidate = readProcessTerminalCandidate(input.asyncDir);
	const stepCount = Math.max(1, status.steps?.length ?? 0);
	writePrivateAtomicJson(path.join(input.asyncDir, "process-terminal-candidate.json"), {
		...existingCandidate,
		version: 1,
		runId: input.runId,
		runnerProcessInstanceId: input.runnerProcessInstanceId,
		writers: {},
		expectedWriters: Object.fromEntries(Array.from({ length: stepCount }, (_, index) => [String(index), 0])),
		...(input.candidate?.sessionFile ? { sessionFile: input.candidate.sessionFile } : {}),
		...(input.candidate?.revivalLeaseToken ? { revivalLeaseToken: input.candidate.revivalLeaseToken } : {}),
	});
	publishStartupFailureResult(input, status, now);
}

/** The startup failure of a configured runner, from its bootstrap or from the loaded execution module. */
export function persistConfiguredRunnerStartupFailure(config: SubagentRunConfig, error: unknown): void {
	persistRunnerStartupFailure({
		asyncDir: config.asyncDir,
		runId: config.id,
		runnerProcessInstanceId: config.runnerProcessInstanceId ?? "unknown-runner-instance",
		message: `Subagent runner startup failed: ${error instanceof Error ? error.message : String(error)}`,
		resultPath: config.resultPath,
		...(config.sessionId ? { sessionId: config.sessionId } : {}),
		...(config.completionOwnerId ? { completionOwnerId: config.completionOwnerId } : {}),
		candidate: {
			...(config.revivalLease?.sessionFile ? { sessionFile: config.revivalLease.sessionFile } : {}),
			...(config.revivalLeaseToken ? { revivalLeaseToken: config.revivalLeaseToken } : {}),
		},
	});
}
