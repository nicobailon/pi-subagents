import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import { resultFilePath, resultPayloadPathForSessionRun, writeAsyncResultFile } from "./result-files.ts";
import { isTerminalAsyncState, updateActiveRunIndex } from "./active-run-index.ts";
import { readProcessTerminal, unobservedRunnerExitPath } from "./process-terminal.ts";
import { OWNING_SESSION_COMPLETION_OWNER } from "../../shared/completion-owner.ts";
import { readStatus } from "../../shared/utils.ts";
import { DIRS, type AsyncParallelGroupStatus, type AsyncStatus, type NestedRunSummary, type ProcessTerminal, type SubagentRunMode } from "../../shared/types.ts";
import { resolveEffectiveThinking } from "../../shared/model-info.ts";
import { normalizeParallelGroups } from "./parallel-groups.ts";
import { nestedSummaryFromAsyncStatus, projectNestedEvents, resolveNestedAsyncDir, writeNestedEvent, type NestedRoute } from "../shared/nested-events.ts";
import { assertWorkflowGraphHostSteps } from "../shared/host-step-status.ts";
import type { RawDrainStatusObserver } from "../shared/readonly-drain-observation.ts";
import { currentPidNamespaceScope } from "./pid-namespace.ts";
import { currentBootId } from "./boot-id.ts";
import { WORKFLOW_STOP_CAUSE_OWNER_EXITED } from "../../workflows/workflow-stop-cause.ts";

export type PidLiveness = "alive" | "dead" | "unknown";

type KillFn = (pid: number, signal?: NodeJS.Signals | 0) => boolean;

interface StartedRunMetadata {
	runId: string;
	pid?: number;
	sessionId?: string;
	completionOwnerId?: string;
	mode?: SubagentRunMode;
	agents?: string[];
	chainStepCount?: number;
	parallelGroups?: AsyncParallelGroupStatus[];
	startedAt?: number;
	sessionFile?: string;
	sessionName?: string;
}

interface ReconcileAsyncRunOptions {
	resultsDir?: string;
	kill?: KillFn;
	now?: () => number;
	startedRun?: StartedRunMetadata;
	missingStatusGraceMs?: number;
	staleAlivePidMs?: number;
	pidNamespaceScope?: () => string | undefined;
	bootId?: () => string | undefined;
	/**
	 * This process's completion owner, for an owner-exited workflow repair to adopt so the session that
	 * reopened it delivers its notice. Only callers whose session owns the run pass it.
	 */
	adoptCompletionOwnerId?: string;
}

interface ReconcileAsyncRunResult {
	status: AsyncStatus | null;
	repaired: boolean;
	resultPath?: string;
	message?: string;
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function readRunnerStartupDiagnostics(asyncDir: string): string | undefined {
	const stderrPath = path.join(asyncDir, "runner.stderr.log");
	const maxBytes = 64 * 1024;
	let content: string;
	try {
		const stat = fs.statSync(stderrPath);
		if (stat.size <= 0) return undefined;
		const fd = fs.openSync(stderrPath, "r");
		try {
			const bytesToRead = Math.min(stat.size, maxBytes);
			const start = Math.max(0, stat.size - bytesToRead);
			const buffer = Buffer.alloc(bytesToRead);
			fs.readSync(fd, buffer, 0, bytesToRead, start);
			content = buffer.toString("utf-8").trim();
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return undefined;
	}
	if (!content) return undefined;
	const lines = content.split(/\r?\n/).slice(-30).join("\n");
	return lines.length > 4000 ? `${lines.slice(-4000)}\n[stderr tail truncated]` : lines;
}

function isNotFoundError(error: unknown): boolean {
	return typeof error === "object"
		&& error !== null
		&& "code" in error
		&& (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** How long a live runner has to write a stale status after a Pi first saw it; its 1 s timer does once it runs again. */
const STALE_CONFIRM_MS = 60_000;

/** When a Pi first saw this run's status stale at `lastUpdate`, recorded in the run folder for every Pi that looks. */
function firstSeenStaleAt(asyncDir: string, lastUpdate: number, now: number): number {
	const observationPath = path.join(asyncDir, "stale-observation.json");
	try {
		const observed = JSON.parse(fs.readFileSync(observationPath, "utf-8")) as { lastUpdate?: unknown; firstSeenAt?: unknown };
		if (observed.lastUpdate === lastUpdate && typeof observed.firstSeenAt === "number" && observed.firstSeenAt <= now) return observed.firstSeenAt;
	} catch {
		// Missing or unreadable: this is the first sighting.
	}
	writeAtomicJson(observationPath, { lastUpdate, firstSeenAt: now });
	return now;
}

function appendJsonlBestEffort(filePath: string, payload: object): void {
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.appendFileSync(filePath, `${JSON.stringify(payload)}\n`, "utf-8");
	} catch {
		// Repair status/result writes are the important path. A broken or full
		// diagnostic event log must not make stale-run reconciliation fail.
	}
}

interface ResultChildOutcome {
	agent?: string;
	sessionName?: string;
	success?: boolean;
	error?: string;
	sessionFile?: string;
	model?: string;
	thinking?: string;
	requestedModel?: string;
	contextOverflow?: boolean;
}

interface ResultRepairData {
	state: "complete" | "failed" | "partial" | "paused" | "stopped" | "rejected";
	error?: string;
	results?: ResultChildOutcome[];
}

function regularFileExists(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch (error) {
		if (isNotFoundError(error)) return false;
		throw error;
	}
}

/** A run's published result, if its runner wrote one. A runner publishes it before its final status. */
export function publishedResultPath(runId: string, sessionId: string | undefined, resultsDir: string = DIRS.results): string | undefined {
	const resultPath = resultFilePath(resultsDir, runId);
	return (sessionId ? resultPayloadPathForSessionRun(resultsDir, sessionId, runId) : undefined) ?? (regularFileExists(resultPath) ? resultPath : undefined);
}

function readResultRepairData(resultPath: string): ResultRepairData | undefined {
	try {
		const data = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { success?: boolean; state?: string; exitCode?: number; error?: unknown; results?: unknown };
		if (data.error !== undefined && typeof data.error !== "string") throw new Error(`Invalid async result file '${resultPath}': error must be a string.`);
		const state = data.success ? "complete" : data.state === "stopped" ? "stopped" : data.state === "rejected" ? "rejected" : data.state === "partial" ? "partial" : data.state === "paused" || data.exitCode === 0 ? "paused" : "failed";
		const results = Array.isArray(data.results)
			? data.results.map((entry, index) => {
				if (!entry || typeof entry !== "object" || Array.isArray(entry)) return {};
				const child = entry as ResultChildOutcome;
				if (child.model !== undefined && typeof child.model !== "string") throw new Error(`Invalid async result file '${resultPath}': results[${index}].model must be a string.`);
				if (child.thinking !== undefined && typeof child.thinking !== "string") throw new Error(`Invalid async result file '${resultPath}': results[${index}].thinking must be a string.`);
				return child;
			})
			: undefined;
		return { state, ...(data.error ? { error: data.error } : {}), ...(results ? { results } : {}) };
	} catch (error) {
		if (isNotFoundError(error)) return undefined;
		throw new Error(`Failed to read async result file '${resultPath}': ${getErrorMessage(error)}`, {
			cause: error instanceof Error ? error : undefined,
		});
	}
}

function childState(overallState: ResultRepairData["state"], child: ResultChildOutcome | undefined): ResultRepairData["state"] {
	if (child?.success === true) return "complete";
	if (child?.success === false) return "failed";
	return overallState;
}

function failureDiagnostic(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function terminalStatusFromResult(status: AsyncStatus, resultPath: string, now: number): AsyncStatus | undefined {
	const repair = readResultRepairData(resultPath);
	if (!repair) return undefined;
	const rootError = failureDiagnostic(status.error)
		?? failureDiagnostic(repair.error)
		?? repair.results?.map((child) => child.success === false ? failureDiagnostic(child.error) : undefined).find(Boolean);
	const steps = (status.steps ?? []).map((step, index) => {
		if (step.status !== "running" && step.status !== "pending") return step;
		const child = repair.results?.[index];
		const state = childState(repair.state, child);
		const model = child?.model ?? step.model;
		const thinking = resolveEffectiveThinking(model, child?.thinking ?? step.thinking);
		return {
			...step,
			status: state === "complete" ? "complete" as const : state,
			endedAt: step.endedAt ?? now,
			durationMs: step.startedAt !== undefined && step.durationMs === undefined ? Math.max(0, now - step.startedAt) : step.durationMs,
			exitCode: step.exitCode ?? (state === "complete" || state === "paused" ? 0 : 1),
			error: state === "failed" || state === "partial" || state === "stopped" ? step.error ?? child?.error : step.error,
			stopped: state === "stopped" ? true : step.stopped,
			sessionName: step.sessionName ?? child?.sessionName,
			sessionFile: step.sessionFile ?? child?.sessionFile,
			model,
			thinking,
			requestedModel: child?.requestedModel ?? step.requestedModel,
			contextOverflow: child?.contextOverflow ?? step.contextOverflow,
		};
	});
	const terminalStatus: AsyncStatus = {
		...status,
		state: repair.state,
		...(rootError && (repair.state === "failed" || repair.state === "partial") ? { error: rootError } : {}),
		...(status.lifecycleArtifactVersion === 3 && (!status.processTerminal || status.processTerminal.state === "pending") ? {
			processTerminal: { version: 1 as const, state: "unknown" as const, runId: status.runId, runnerProcessInstanceId: "observer-unavailable", reason: "observer-unavailable" as const },
		} : {}),
		...(repair.state === "stopped" ? { stopped: true } : {}),
		activityState: undefined,
		lastUpdate: now,
		endedAt: status.endedAt ?? now,
		steps,
	};
	delete terminalStatus.displayDismissedAt;
	return terminalStatus;
}

function buildStartedStatus(asyncDir: string, startedRun: StartedRunMetadata, now: number): AsyncStatus {
	const startedAt = startedRun.startedAt ?? now;
	const agents = startedRun.agents?.length ? startedRun.agents : ["subagent"];
	const chainStepCount = startedRun.chainStepCount;
	const parallelGroups = chainStepCount !== undefined
		? normalizeParallelGroups(startedRun.parallelGroups, agents.length, chainStepCount)
		: [];
	return {
		runId: startedRun.runId || path.basename(asyncDir),
		...(startedRun.sessionId ? { sessionId: startedRun.sessionId } : {}),
		...(startedRun.completionOwnerId ? { completionOwnerId: startedRun.completionOwnerId } : {}),
		mode: startedRun.mode ?? "single",
		state: "running",
		pid: startedRun.pid,
		pidNamespaceScope: currentPidNamespaceScope(),
		startedAt,
		lastUpdate: now,
		currentStep: 0,
		...(chainStepCount !== undefined ? { chainStepCount } : {}),
		...(parallelGroups.length ? { parallelGroups } : {}),
		steps: agents.map((agent) => ({
			agent,
			status: "running" as const,
			startedAt,
		})),
		...(startedRun.sessionFile ? { sessionFile: startedRun.sessionFile } : {}),
	};
}

/**
 * A dead workflow owner does not say how its detached children ended. A detached child this
 * workflow owns that already wrote its own terminal status keeps that outcome instead of
 * inheriting the owner failure.
 */
function settledWorkflowChildStatus(asyncDir: string, workflowRunId: string, step: NonNullable<AsyncStatus["steps"]>[number], now: number): NonNullable<AsyncStatus["steps"]>[number] | undefined {
	const childRunId = step.runId;
	if (step.async !== true || step.parentWorkflowRunId !== workflowRunId || !childRunId || childRunId === workflowRunId
		|| childRunId !== path.basename(childRunId) || childRunId === "." || childRunId === "..") return undefined;
	const child = readStatus(path.join(path.dirname(asyncDir), childRunId));
	if (!child || child.runId !== childRunId || child.parentWorkflowRunId !== workflowRunId || !isTerminalAsyncState(child.state)) return undefined;
	if (step.workflowKey !== undefined && child.workflowKey !== step.workflowKey) return undefined;
	const state = child.state;
	const childStep = child.steps?.[0];
	const endedAt = child.endedAt ?? step.endedAt ?? now;
	const settled: NonNullable<AsyncStatus["steps"]>[number] = {
		...step,
		status: state,
		activityState: undefined,
		endedAt,
		durationMs: step.startedAt !== undefined ? Math.max(0, endedAt - step.startedAt) : step.durationMs,
		exitCode: childStep?.exitCode ?? (state === "complete" ? 0 : 1),
		error: state === "complete" ? undefined : childStep?.error ?? child.error ?? step.error,
		stopped: state === "stopped" ? true : step.stopped,
	};
	if (settled.error === undefined) delete settled.error;
	if (settled.stopped === undefined) delete settled.stopped;
	return settled;
}

function buildFailedRepair(status: AsyncStatus, asyncDir: string, now: number, reason?: string, ownerExited = false, adoptCompletionOwnerId?: string): { status: AsyncStatus; result: Record<string, unknown>; message: string } {
	const runId = status.runId || path.basename(asyncDir);
	const pid = typeof status.pid === "number" ? status.pid : "unknown";
	// A dead workflow host is the Pi process itself; its journal keeps the finished children for a relaunch.
	const exitedWorkflow = ownerExited && status.mode === "workflow" ? status.workflow : undefined;
	// Its owner process is dead, so nothing else can deliver its notice: an owning session that repairs it
	// adopts it, and a repair elsewhere leaves it to whichever session owns the run.
	const completionOwnerId = exitedWorkflow ? adoptCompletionOwnerId || OWNING_SESSION_COMPLETION_OWNER : status.completionOwnerId;
	const terminal = readProcessTerminal(asyncDir, { runId }) ?? status.processTerminal;
	const runnerExit = terminal?.state === "observed" || terminal?.state === "unknown"
		? terminal.instances?.find((instance) => instance.kind === "runner" && instance.processInstanceId === terminal.runnerProcessInstanceId)
		: undefined;
	const exitText = runnerExit?.kind === "runner"
		? `exited with code ${runnerExit.exitCode ?? "none"}${runnerExit.signal ? ` (signal ${runnerExit.signal})` : ""}`
		: "exited or disappeared";
	const baseMessage = reason ?? (exitedWorkflow
		? `The Pi process (PID ${pid}) that ran workflow ${runId} exited before the workflow finished. Marked run failed by stale-run reconciliation. Its finished children are kept.`
		: `Async runner process ${pid} ${exitText} before writing a result. Marked run failed by stale-run reconciliation.`);
	const diagnostics = readRunnerStartupDiagnostics(asyncDir);
	const message = diagnostics ? `${baseMessage}\n\nRunner stderr tail:\n${diagnostics}` : baseMessage;
	const steps = status.steps?.length ? status.steps : [{ agent: "subagent", status: "running" as const }];
	const repairedSteps = steps.map((step) => {
		if (step.status !== "running" && step.status !== "pending") return step;
		let settled: ReturnType<typeof settledWorkflowChildStatus>;
		let childReadError: string | undefined;
		try {
			settled = settledWorkflowChildStatus(asyncDir, runId, step, now);
		} catch (error) {
			// An unreadable child status must not block repairing the dead owner.
			childReadError = error instanceof Error ? error.message : String(error);
		}
		if (settled) return settled;
		return {
			...step,
			status: "failed" as const,
			activityState: undefined,
			endedAt: step.endedAt ?? now,
			durationMs: step.startedAt !== undefined && step.durationMs === undefined ? Math.max(0, now - step.startedAt) : step.durationMs,
			exitCode: step.exitCode ?? 1,
			error: step.error ?? (childReadError ? `${message} (child status unreadable: ${childReadError})` : message),
		};
	});
	const repairedStatus: AsyncStatus = {
		...status,
		state: "failed",
		...(status.lifecycleArtifactVersion === 3 && (!status.processTerminal || status.processTerminal.state === "pending") ? {
			processTerminal: { version: 1 as const, state: "unknown" as const, runId, runnerProcessInstanceId: "observer-unavailable", reason: "stale-repair" as const },
		} : {}),
		activityState: undefined,
		lastUpdate: now,
		endedAt: now,
		steps: repairedSteps,
		// Read from the pre-repair status: the repair time would make an old crash look new.
		...(exitedWorkflow ? { workflow: { ...exitedWorkflow, stopCause: WORKFLOW_STOP_CAUSE_OWNER_EXITED, ownerExitedAt: status.lastUpdate ?? status.startedAt } } : {}),
		...(completionOwnerId ? { completionOwnerId } : {}),
	};
	const resultAgent = repairedSteps[status.currentStep ?? 0]?.agent ?? repairedSteps[0]?.agent ?? "subagent";
	return {
		status: repairedStatus,
		message,
		result: {
			id: runId,
			agent: resultAgent,
			mode: status.mode,
			...(exitedWorkflow ? { workflow: { stopCause: WORKFLOW_STOP_CAUSE_OWNER_EXITED } } : {}),
			...(completionOwnerId ? { completionOwnerId } : {}),
			...(status.completionOwnerProcess ? { completionOwnerProcess: status.completionOwnerProcess } : {}),
			...(status.parentWorkflowRunId ? { parentWorkflowRunId: status.parentWorkflowRunId } : {}),
			...(status.workflowKey ? { workflowKey: status.workflowKey } : {}),
			success: false,
			state: "failed",
			summary: message,
			results: repairedSteps.map((step) => ({
				agent: step.agent,
				...(step.sessionName ? { sessionName: step.sessionName } : {}),
				output: step.status === "complete" || step.status === "completed" ? "" : message,
				error: step.status === "complete" || step.status === "completed" ? undefined : step.error ?? message,
				success: step.status === "complete" || step.status === "completed",
				model: step.model,
				requestedModel: step.requestedModel,
				contextOverflow: step.contextOverflow,
				sessionFile: step.sessionFile,
			})),
			exitCode: 1,
			timestamp: now,
			durationMs: Math.max(0, now - status.startedAt),
			asyncDir,
			sessionId: status.sessionId,
			sessionFile: status.sessionFile,
		},
	};
}

function writeFailedRepair(asyncDir: string, status: AsyncStatus, resultPath: string, now: number, reason?: string, ownerExited = false, adoptCompletionOwnerId?: string): ReconcileAsyncRunResult {
	const repair = buildFailedRepair(status, asyncDir, now, reason, ownerExited, adoptCompletionOwnerId);
	if (repair.result.sessionId) writeAsyncResultFile(resultPath, repair.result);
	writeAtomicJson(path.join(asyncDir, "status.json"), repair.status);
	updateActiveRunIndex(asyncDir, repair.status.state, repair.status.toolCallId);
	appendJsonlBestEffort(path.join(asyncDir, "events.jsonl"), {
		type: "subagent.run.repaired_stale",
		ts: now,
		runId: repair.status.runId,
		pid: status.pid,
		...(repair.result.sessionId ? { resultPath } : {}),
		message: repair.message,
	});
	return { status: repair.status, repaired: true, ...(repair.result.sessionId ? { resultPath } : {}), message: repair.message };
}

function terminal(state: AsyncStatus["state"]): boolean {
	return state === "complete" || state === "failed" || state === "partial" || state === "paused" || state === "stopped" || state === "rejected";
}

function* nestedRuns(children: NestedRunSummary[] | undefined): Generator<NestedRunSummary> {
	for (const child of children ?? []) {
		yield child;
		yield* nestedRuns(child.children);
		yield* nestedRuns(child.steps?.flatMap((step) => step.children ?? []));
	}
}

export function reconcileNestedAsyncDescendants(route: NestedRoute, options: ReconcileAsyncRunOptions = {}): void {
	const registry = projectNestedEvents(route);
	for (const run of nestedRuns(registry.children)) {
		if (run.state !== "running" && run.state !== "queued") continue;
		const asyncDir = resolveNestedAsyncDir(route.rootRunId, run);
		if (!asyncDir) continue;
		const result = reconcileAsyncRun(asyncDir, {
			...options,
			resultsDir: path.join(options.resultsDir ?? DIRS.results, "nested", route.rootRunId),
		});
		const status = result.status;
		if (!status) continue;
		if (!result.repaired && !terminal(status.state)) continue;
		const ts = options.now?.() ?? Date.now();
		writeNestedEvent(route, {
			type: terminal(status.state) ? "subagent.nested.completed" : "subagent.nested.updated",
			ts,
			parentRunId: run.parentRunId,
			parentStepIndex: run.parentStepIndex,
			child: nestedSummaryFromAsyncStatus(status, asyncDir, {
				id: run.id,
				parentRunId: run.parentRunId,
				parentStepIndex: run.parentStepIndex,
				depth: run.depth,
				path: run.path,
				mode: run.mode,
				ts,
			}),
		});
	}
}

export function checkPidLiveness(pid: number, kill: KillFn = process.kill, probeZombie = false): PidLiveness {
	try {
		kill(pid, 0);
		if (probeZombie && process.platform === "linux") {
			try {
				const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
				const closeParen = stat.lastIndexOf(") ");
				if (closeParen >= 0 && stat[closeParen + 2] === "Z") return "dead";
			} catch {
				// Fall back to kill(pid, 0) when procfs is unavailable or unreadable.
			}
		}
		return "alive";
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error
			? (error as NodeJS.ErrnoException).code
			: undefined;
		if (code === "ESRCH") return "dead";
		if (code === "EPERM") return "unknown";
		return "unknown";
	}
}

export interface RecordedPid {
	pid: number;
	pidNamespaceScope?: string;
	bootId?: string;
}

export function isRecordedPid(value: unknown): value is RecordedPid {
	if (!value || typeof value !== "object") return false;
	const { pid, pidNamespaceScope, bootId } = value as Record<string, unknown>;
	return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0
		&& (pidNamespaceScope === undefined || typeof pidNamespaceScope === "string")
		&& (bootId === undefined || typeof bootId === "string");
}

export interface RecordedPidObservation {
	observedScope: string | undefined;
	observedBootId: string | undefined;
	kill?: KillFn;
	/** Replaces the default `checkPidLiveness` probe. */
	probe?: (pid: number) => PidLiveness;
}

/**
 * Liveness of a pid saved in a status file. A pid saved under another boot is dead without a
 * probe, but only when both sides are in the same pid namespace or neither records one: a
 * macOS host reading a Linux container's runs must not compare their boot ids.
 */
export function checkRecordedPidLiveness(recorded: RecordedPid, observation: RecordedPidObservation = { observedScope: currentPidNamespaceScope(), observedBootId: currentBootId() }): PidLiveness {
	const { observedScope, observedBootId } = observation;
	if (recorded.pidNamespaceScope === observedScope && recorded.bootId && observedBootId && recorded.bootId !== observedBootId) return "dead";
	// An observer without a scope (macOS/Windows host sharing a container's temp root) cannot match a recorded one.
	const scopeMismatch = recorded.pidNamespaceScope !== undefined && recorded.pidNamespaceScope !== observedScope;
	// A local zombie is evidence about this pid only when its namespace is known to match.
	const scopeVerified = recorded.pidNamespaceScope !== undefined && recorded.pidNamespaceScope === observedScope;
	const liveness = observation.probe
		? observation.probe(recorded.pid)
		: checkPidLiveness(recorded.pid, observation.kill, scopeVerified);
	return liveness === "dead" && scopeMismatch ? "unknown" : liveness;
}

/**
 * Only the Pi process that spawned a runner sees it close and writes its process-terminal proof. When that
 * process is gone, a finished run whose runner is confirmed dead would report a `pending` proof forever.
 * Record it as unknown, never observed: nobody saw the exit. A workflow's pid is its host Pi, not a runner.
 * The verdict goes to its own file, never process-terminal.json, so a close the launching Pi observes after the
 * pending read above still wins.
 */
export function settleUnobservedRunnerExit(asyncDir: string, status: AsyncStatus, observation: RecordedPidObservation = { observedScope: currentPidNamespaceScope(), observedBootId: currentBootId() }): void {
	const runnerProcessInstanceId = status.processTerminal?.runnerProcessInstanceId;
	if (!terminal(status.state) || status.mode === "workflow" || status.processTerminal?.state !== "pending" || !runnerProcessInstanceId) return;
	if (typeof status.pid !== "number" || status.pidNamespaceScope !== observation.observedScope) return;
	if (readProcessTerminal(asyncDir, { runId: status.runId, runnerProcessInstanceId })?.state !== "pending") return;
	if (checkRecordedPidLiveness({ pid: status.pid, pidNamespaceScope: status.pidNamespaceScope, bootId: status.bootId }, observation) !== "dead") return;
	try {
		const proof: ProcessTerminal = {
			version: 1,
			state: "unknown",
			runId: status.runId,
			runnerProcessInstanceId,
			reason: "observer-unavailable",
			diagnostic: `Runner PID ${status.pid} is gone and no Pi recorded its exit.`,
		};
		writeAtomicJson(unobservedRunnerExitPath(asyncDir), proof);
	} catch {
		// The proof stays pending; the next status read tries again.
	}
}

export function reconcileAsyncRun(asyncDir: string, options: ReconcileAsyncRunOptions = {}, observeStatus?: RawDrainStatusObserver): ReconcileAsyncRunResult {
	const now = options.now?.() ?? Date.now();
	const status = readStatus(asyncDir);
	observeStatus?.(status);
	const startedStatus = !status && options.startedRun ? buildStartedStatus(asyncDir, options.startedRun, now) : undefined;
	const effectiveStatus = status ?? startedStatus;
	if (!effectiveStatus) return { status: null, repaired: false };
	assertWorkflowGraphHostSteps(effectiveStatus.workflowGraph, path.join(asyncDir, "status.json"), effectiveStatus.runId);
	const statusPath = path.join(asyncDir, "status.json");
	for (const [index, step] of (effectiveStatus.steps ?? []).entries()) {
		const stepRecord = step as Record<string, unknown>;
		if (stepRecord.model !== undefined && typeof stepRecord.model !== "string") throw new Error(`Invalid async status file '${statusPath}': steps[${index}].model must be a string.`);
		if (stepRecord.thinking !== undefined && typeof stepRecord.thinking !== "string") throw new Error(`Invalid async status file '${statusPath}': steps[${index}].thinking must be a string.`);
	}
	const runId = effectiveStatus.runId || path.basename(asyncDir);
	const resultsDir = options.resultsDir ?? DIRS.results;
	const resultPath = resultFilePath(resultsDir, runId);
	const existingResultPath = publishedResultPath(runId, effectiveStatus.sessionId, resultsDir);
	const staleAfterMs = options.staleAlivePidMs ?? 24 * 60 * 60 * 1000;
	const lastUpdate = effectiveStatus.lastUpdate ?? effectiveStatus.startedAt;
	const observedScope = options.pidNamespaceScope ? options.pidNamespaceScope() : currentPidNamespaceScope();
	const observation: RecordedPidObservation = { kill: options.kill, observedScope, observedBootId: options.bootId ? options.bootId() : currentBootId() };
	const runnerLiveness = (pid: number): PidLiveness => checkRecordedPidLiveness({ pid, pidNamespaceScope: effectiveStatus.pidNamespaceScope, bootId: effectiveStatus.bootId }, observation);
	if (status) settleUnobservedRunnerExit(asyncDir, status, observation);
	if (existingResultPath) {
		// A live runner writes its result before its final status; repairing in that window would replace
		// its pending exit proof with a placeholder. Only a confirmed-alive pid defers: a result is better
		// evidence than an unprobeable pid, and a pid from another pid namespace can be alive here as an unrelated
		// process. A workflow's pid is its host Pi process, which outlives the workflow.
		const runnerStillFinishing = effectiveStatus.state === "running" && effectiveStatus.mode !== "workflow" && typeof effectiveStatus.pid === "number"
			&& effectiveStatus.pidNamespaceScope === observedScope
			&& now - lastUpdate <= staleAfterMs && runnerLiveness(effectiveStatus.pid) === "alive";
		const terminalStatus = (effectiveStatus.state === "running" || effectiveStatus.state === "queued") && !runnerStillFinishing
			? terminalStatusFromResult(effectiveStatus, existingResultPath, now)
			: undefined;
		if (terminalStatus) {
			const currentStatus = readStatus(asyncDir);
			const currentRootError = failureDiagnostic(currentStatus?.error);
			const currentTerminal = currentStatus?.processTerminal?.state === "observed" || currentStatus?.processTerminal?.state === "unknown"
				? currentStatus.processTerminal
				: undefined;
			const steps = terminalStatus.steps?.map((step, index) => {
				const currentStepTerminal = currentStatus?.steps?.[index]?.processTerminal;
				return currentStepTerminal?.state === "observed" || currentStepTerminal?.state === "unknown"
					? { ...step, processTerminal: currentStepTerminal }
					: step;
			});
			const statusToWrite: AsyncStatus = {
				...terminalStatus,
				...(currentRootError ? { error: currentRootError } : {}),
				...(currentTerminal ? { processTerminal: currentTerminal } : {}),
				...(steps ? { steps } : {}),
			};
			writeAtomicJson(statusPath, statusToWrite);
			updateActiveRunIndex(asyncDir, statusToWrite.state, statusToWrite.toolCallId);
			return { status: statusToWrite, repaired: true, resultPath: existingResultPath, message: "Existing async result file was used to repair stale running status." };
		}
		if (effectiveStatus.displayDismissedAt === undefined) return { status: effectiveStatus, repaired: false, resultPath: existingResultPath };
	}
	if (effectiveStatus.displayDismissedAt !== undefined) {
		return { status: null, repaired: false, resultPath };
	}

	if (effectiveStatus.state !== "running" || typeof effectiveStatus.pid !== "number") {
		return { status: status ?? null, repaired: false, resultPath };
	}

	if (!status) {
		const startedAt = options.startedRun?.startedAt ?? effectiveStatus.startedAt;
		if (now - startedAt < (options.missingStatusGraceMs ?? 1000)) {
			return { status: null, repaired: false, resultPath };
		}
	}

	const liveness = runnerLiveness(effectiveStatus.pid);
	if (liveness !== "dead") {
		if (now - lastUpdate <= staleAfterMs) return { status: status ?? null, repaired: false, resultPath };
		// After a long machine sleep the wall clock has jumped before the runner's timers ran again, so a live runner
		// gets time to write its status from the first time any Pi saw it stale.
		if (now - firstSeenStaleAt(asyncDir, lastUpdate, now) < STALE_CONFIRM_MS) return { status: status ?? null, repaired: false, resultPath };
		const probe = liveness === "alive" ? "is still live" : "cannot be probed from this process";
		const message = `Async runner PID ${effectiveStatus.pid} ${probe}; status has not updated for ${now - lastUpdate}ms, so stale-run reconciliation marked the run failed because PID ownership is unverified.`;
		return writeFailedRepair(asyncDir, effectiveStatus, resultPath, now, message);
	}

	return writeFailedRepair(asyncDir, effectiveStatus, resultPath, now, undefined, true, options.adoptCompletionOwnerId);
}
