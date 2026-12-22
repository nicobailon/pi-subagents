import * as fs from "node:fs";
import * as path from "node:path";
import { buildCompletionKey, markSeenWithTtl } from "./completion-dedupe.ts";
import { createFileCoalescer } from "../../shared/file-coalescer.ts";
import { shouldUseNativeFsWatch } from "../../shared/watch-strategy.ts";
import {
	SUBAGENT_ASYNC_COMPLETE_EVENT,
	type IntercomEventBus,
	type NestedRunSummary,
	type ParallelHandoffReference,
	type SubagentResultIntercomChild,
	type SubagentOutputState,
	type SubagentState,
} from "../../shared/types.ts";
import {
	attachNestedChildrenToResultChildren,
	buildSubagentResultIntercomPayload,
	compactNestedResultChildren,
	deliverSubagentResultIntercomEvent,
	resolveSubagentResultStatus,
} from "../../intercom/result-intercom.ts";
import { projectNestedRegistryForRoot, sanitizeSummary } from "../shared/nested-events.ts";
import { resolveWatchPath } from "../../shared/utils.ts";
import { FileLeaseBusyError } from "../../shared/file-lease.ts";
import { recordWaitCompletion } from "./wait-completions.ts";
import { syncMissionFromAsyncCompletion } from "../../missions/lifecycle.ts";
import { acknowledgeMissionObserverSnapshot, missionObserverIndexPath, missionObserverResultCandidateFiles, promotePendingResultFile, readResultPayload, resultCandidateFilesForSession, resultPayloadPathForIndexedRun, resultPayloadPathForMissionObserverRun, resultPayloadPathForSessionRun, resultSnapshotPresent, resultSnapshotReplaced, retireResultSnapshot, withResultRunLease, writeAsyncResultFile, writeResultIndexForData, type ResultSnapshot } from "./result-files.ts";
import type { CompletionNotifier, CompletionNotification } from "./notify.ts";
import type { ResultDeliveryOwnership } from "./result-delivery-ownership.ts";
import { reportSessionWarning } from "../../shared/session-warnings.ts";
import { OWNING_SESSION_COMPLETION_OWNER } from "../../shared/completion-owner.ts";
import { currentRecordedPid } from "./boot-id.ts";

const WATCHER_RESTART_DELAY_MS = 3000;
const POLL_INTERVAL_MS = 3000;
const HEALTHY_SCAN_INTERVAL_MS = 60_000;
const RETRY_DELAY_MS = 100;
const SESSION_DELIVERY_TIMEOUT_MS = 3000;
// Acknowledging and retiring a delivered result are retried after RETRY_DELAY_MS, so they make one
// lease attempt instead of parking this event loop while a runner publishes the same run.
const CLEANUP_LEASE_WAIT_MS = 0;
const SLOW_RESULT_SCAN_MS = 500;

type ResultWatcherFs = Pick<typeof fs, "existsSync" | "readFileSync" | "unlinkSync" | "readdirSync" | "mkdirSync" | "realpathSync" | "statSync" | "watch">;

type ResultWatcherTimers = {
	setTimeout: typeof setTimeout;
	clearTimeout: typeof clearTimeout;
	setInterval: typeof setInterval;
	clearInterval: typeof clearInterval;
};

type ResultWatcherDeps = {
	fs?: ResultWatcherFs;
	timers?: ResultWatcherTimers;
	notifier?: Pick<CompletionNotifier, "deliver"> & Partial<Pick<CompletionNotifier, "flush">>;
	/** Receives persisted completions before active-session delivery filtering. */
	observeCompletion?: (result: CompletionNotification & { runId: string }) => void;
	/** Returns cross-session run ids that the completion observer currently owns. */
	observedCompletionRunIds?: () => Iterable<string>;
	/** Parses a relevant result payload after its lightweight identity check. */
	parseResult?: (raw: string) => ResultFileData;
	/** External grouped-result transport. Disable when native completion notifications own delivery. */
	deliverIntercomResults?: boolean;
	/** Coalesces result-file events. Tests can lower this without changing retry timing. */
	coalesceDelayMs?: number;
	/** Returns true while a durable completion source needs periodic delivery checks. */
	hasDeliveryDemand?: () => boolean;
	/** Control how slow result-index scans are logged. Defaults to \"activity\". */
	resultScanLogging?: "all" | "activity" | "off";
	platform?: NodeJS.Platform;
	/** Shared current/predecessor session ownership used by the notifier. */
	ownership?: Pick<ResultDeliveryOwnership, "owns" | "claimedSessionIds" | "deliveryOwnerId">;
	/** Called once the parent has this run's result: the notifier accepted it, or an earlier delivery already did. */
	onResultDelivered?: (runId: string) => void;
};

type ResultFileChild = {
	agent?: string;
	sessionName?: string;
	output?: string;
	structuredOutput?: unknown;
	structuredOutputPath?: string;
	outputState?: SubagentOutputState;
	outputPartial?: boolean;
	error?: string;
	success?: boolean;
	state?: string;
	interrupted?: boolean;
	timedOut?: boolean;
	stopped?: boolean;
	turnBudgetExceeded?: boolean;
	processSignal?: string | null;
	sessionFile?: string;
	artifactPaths?: { outputPath?: string };
	outputSaveError?: string;
	artifactOutputSaveFailed?: true;
	intercomTarget?: string;
	children?: unknown;
};

type ResultFileData = CompletionNotification & {
	runId?: string;
	mode?: string;
	results?: ResultFileChild[];
	nestedChildren?: unknown;
	asyncDir?: string;
	intercomTarget?: string;
	parallelHandoff?: ParallelHandoffReference;
	notificationDeliveredAt?: unknown;
	completionOwnerProcess?: unknown;
	parentWorkflowRunId?: unknown;
};

type ResultFileIdentity = {
	sessionId?: string;
	completionOwnerId?: string;
	completionOwnerProcess?: unknown;
	parentWorkflowRunId?: string;
	runId?: string;
};

interface ResultScanStats {
	files: number;
	scheduled: number;
	startedAt: number;
}

/** The last `"property": <value>` whose value matches `valuePattern`, parsed without reading the whole file; malformed reads as none. */
function jsonPropertyValue(raw: string, property: string, valuePattern: string): unknown {
	let encoded: string | undefined;
	for (const match of raw.matchAll(new RegExp(`"${property}"\\s*:\\s*(${valuePattern})`, "g"))) encoded = match[1];
	if (!encoded) return undefined;
	try {
		return JSON.parse(encoded) as unknown;
	} catch {
		return undefined;
	}
}

function jsonStringProperty(raw: string, property: string): string | undefined {
	const value = jsonPropertyValue(raw, property, `"(?:\\\\.|[^"\\\\])*"`);
	return typeof value === "string" && value ? value : undefined;
}

function resultFileIdentity(raw: string, file: string): ResultFileIdentity {
	return {
		sessionId: jsonStringProperty(raw, "sessionId"),
		completionOwnerId: jsonStringProperty(raw, "completionOwnerId"),
		// Recorded as a flat object, so a brace-free match is the whole value.
		completionOwnerProcess: jsonPropertyValue(raw, "completionOwnerProcess", `\\{[^{}]*\\}`),
		parentWorkflowRunId: jsonStringProperty(raw, "parentWorkflowRunId"),
		runId: file.replace(/\.json$/i, ""),
	};
}

function reportResultWatcherWarning(state: SubagentState, message: string, error?: unknown, key = message): void {
	const detail = error === undefined ? "" : `: ${error instanceof Error ? error.message : String(error)}`;
	reportSessionWarning(state, `${message}${detail}`, key);
}

function sanitizeNestedResultChildren(state: SubagentState, value: unknown, resultPath: string, label: string): NestedRunSummary[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		reportResultWatcherWarning(state, `Ignoring invalid nested children in subagent result file '${resultPath}' at ${label}: expected an array.`);
		return undefined;
	}
	const children = value.map((child) => sanitizeSummary(child)).filter((child): child is NestedRunSummary => Boolean(child));
	if (children.length !== value.length) {
		reportResultWatcherWarning(state, `Ignoring ${value.length - children.length} invalid nested child record(s) in subagent result file '${resultPath}' at ${label}.`, undefined, `result-nested-records-invalid:${resultPath}:${label}`);
	}
	return children.length ? children : undefined;
}

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
}

function isNotFound(error: unknown): boolean {
	return errorCode(error) === "ENOENT";
}

function isAbsentResultCandidate(error: unknown): boolean {
	return isNotFound(error) || errorCode(error) === "ENAMETOOLONG";
}

function isAccessDenied(error: unknown): boolean {
	const code = errorCode(error);
	return code === "EPERM" || code === "EACCES";
}

function shouldPoll(error: unknown): boolean {
	const code = errorCode(error);
	return code === "EMFILE" || code === "ENOSPC";
}

function hasDeliveredNotification(data: ResultFileData): boolean {
	return typeof data.notificationDeliveredAt === "number" && Number.isFinite(data.notificationDeliveredAt);
}

/**
 * Replaces the payload the consumer read with `next`, unless a newer payload replaced it or another consumer
 * already retired it (then returns undefined): writing over a retired payload would publish the result again.
 */
function rewriteResultSnapshot(resultPath: string, next: ResultFileData, read: ResultSnapshot, payloadPath: string): { data: ResultFileData; read: ResultSnapshot } | undefined {
	return withResultRunLease(path.dirname(resultPath), read.runId, () => {
		if (resultSnapshotReplaced(resultPath, read) || !resultSnapshotPresent(resultPath, read, payloadPath)) return undefined;
		const { state } = writeAsyncResultFile(resultPath, next);
		// writeAsyncResultFile writes JSON.stringify(payload, null, 2). A denied promotion leaves the
		// older public payload in place.
		const snapshot = JSON.stringify(next, null, 2);
		const stalePublic = state === "pending" ? readResultPayload(resultPath) : undefined;
		return { data: next, read: { ...read, snapshot, stalePublic } };
	});
}

/**
 * Watches persisted async results for the session currently owned by this
 * runtime. `stopResultWatcher()` revokes ownership before closing resources,
 * so old callbacks can never emit or delete after reload/session replacement.
 */
export function createResultWatcher(
	pi: { events: IntercomEventBus },
	state: SubagentState,
	resultsDir: string,
	completionTtlMs: number,
	deps: ResultWatcherDeps = {},
): {
	startResultWatcher: () => void;
	transitionResultDelivery: () => void;
	primeExistingResults: (options?: { triggerTurn?: boolean }) => void;
	deliverPendingResults: () => Promise<void>;
	deliverSessionResults: (shouldWake: (runId: string) => boolean) => Promise<void>;
	hasPendingResults: () => boolean;
	refreshResultDelivery: () => void;
	stopResultWatcher: () => void;
} {
	const fsApi = deps.fs ?? fs;
	const timers = deps.timers ?? { setTimeout, clearTimeout, setInterval, clearInterval };
	const notifier = deps.notifier ?? { deliver: async () => true };
	const parseResult = deps.parseResult ?? ((raw: string) => JSON.parse(raw) as ResultFileData);
	const deliverIntercomResults = deps.deliverIntercomResults !== false;
	const pendingTriggerTurn = new Map<string, boolean>();
	const processing = new Set<string>();
	const handling = new Set<Promise<void>>();
	// While deliverPendingResults runs, completions skip the batch delay.
	let deliveringPending = 0;
	const identityCache = new Map<string, { signature: string; identity: ResultFileIdentity }>();
	// Result file -> last logged mission-sync error. A failed sync is retried
	// every pass, so the same error is logged once per result file.
	const reportedMissionSyncFailures = new Map<string, string>();
	// reportedMissionSyncFailures decides when to report; each report gets its own key so the session warning dedupe never hides it.
	let missionSyncReports = 0;
	let deliveryActive = true;
	let deliveryEpoch = 0;
	let resultScanTimer: ReturnType<typeof setInterval> | null = null;
	// The sole in-memory ownership lease. It is acquired for one active session
	// and revoked before the watcher, queues, or callbacks are torn down.
	let activeSessionId: string | null = null;
	const ownsResult = deps.ownership?.owns
		?? ((sessionId: string, completionOwnerId: unknown) => sessionId === state.currentSessionId
			&& typeof completionOwnerId === "string"
			&& completionOwnerId === state.completionOwnerId);
	const claimedSessionIds = () => deps.ownership?.claimedSessionIds() ?? [];
	const deliveryOwnerId: ResultDeliveryOwnership["deliveryOwnerId"] = deps.ownership?.deliveryOwnerId ?? ((_sessionId, completionOwnerId) => completionOwnerId);

	const ownsCompletion = (sessionId: string, completionOwnerId: unknown, epoch: number) => {
		if (!deliveryActive || epoch !== deliveryEpoch) return false;
		if (!activeSessionId && state.currentSessionId) activeSessionId = state.currentSessionId;
		return activeSessionId === state.currentSessionId && ownsResult(sessionId, completionOwnerId);
	};

	const scheduleResult = (file: string, triggerTurn: boolean, delayMs = 0) => {
		const pendingMode = pendingTriggerTurn.get(file);
		pendingTriggerTurn.set(file, pendingMode === false || !triggerTurn ? false : true);
		state.resultFileCoalescer.schedule(file, delayMs);
	};

	const publicResultPath = (file: string): string => path.join(resultsDir, file);
	const publicResultFileExists = (file: string): boolean => {
		try {
			return fsApi.statSync(publicResultPath(file)).isFile();
		} catch (error) {
			if (!isAbsentResultCandidate(error)) reportResultWatcherWarning(state, `Failed to inspect subagent result file '${publicResultPath(file)}'`, error);
			return false;
		}
	};
	const resultPayloadPath = (file: string, observed?: ReadonlySet<string>): string | undefined => {
		if (file !== path.basename(file) || !file.endsWith(".json")) return undefined;
		const runId = file.replace(/\.json$/i, "");
		for (const sessionId of [state.currentSessionId, ...claimedSessionIds()]) {
			if (!sessionId) continue;
			const sessionResult = resultPayloadPathForSessionRun(resultsDir, sessionId, runId);
			if (sessionResult) return sessionResult;
		}
		const observerResult = resultPayloadPathForMissionObserverRun(resultsDir, runId);
		if (observerResult) return observerResult;
		if (observed?.has(runId)) {
			const indexedResult = resultPayloadPathForIndexedRun(resultsDir, runId);
			if (indexedResult) return indexedResult;
		}
		return publicResultFileExists(file) ? publicResultPath(file) : undefined;
	};
	const resultSignature = (file: string, observed?: ReadonlySet<string>): string | undefined => {
		const resultPath = resultPayloadPath(file, observed);
		if (!resultPath) {
			identityCache.delete(file);
			return undefined;
		}
		try {
			const stat = fsApi.statSync(resultPath);
			if (!stat.isFile()) return undefined;
			return `${resultPath}:${stat.size}:${stat.mtimeMs}`;
		} catch (error) {
			identityCache.delete(file);
			if (isAccessDenied(error)) throw error;
			if (!isAbsentResultCandidate(error)) reportResultWatcherWarning(state, `Failed to inspect subagent result file '${resultPath}'`, error);
			return undefined;
		}
	};
	const inspectResult = (file: string, knownSignature?: string, observed?: ReadonlySet<string>): { identity: ResultFileIdentity; signature: string } | undefined => {
		const resultPath = resultPayloadPath(file, observed);
		if (!resultPath) return undefined;
		try {
			const signature = knownSignature ?? resultSignature(file, observed);
			if (!signature) return undefined;
			const cached = identityCache.get(file);
			if (cached?.signature === signature) return { identity: cached.identity, signature };
			const identity = resultFileIdentity(fsApi.readFileSync(resultPath, "utf-8"), file);
			identityCache.set(file, { signature, identity });
			return { identity, signature };
		} catch (error) {
			identityCache.delete(file);
			if (isAccessDenied(error)) throw error;
			if (!isAbsentResultCandidate(error)) reportResultWatcherWarning(state, `Failed to inspect subagent result file '${resultPath}'`, error);
			return undefined;
		}
	};

	const observedRunIds = (): ReadonlySet<string> => {
		try {
			return new Set(deps.observedCompletionRunIds?.() ?? []);
		} catch (error) {
			reportResultWatcherWarning(state, "Failed to inspect observed subagent completion ids", error);
			return new Set();
		}
	};

	const shouldProcessResult = (file: string, observed?: ReadonlySet<string>, knownSignature?: string): boolean => {
		const inspected = inspectResult(file, knownSignature, observed);
		if (!inspected) return false;
		const { identity } = inspected;
		// Missing identity stays on the normal parser path so malformed or legacy
		// files keep their existing diagnostics and compatibility behavior.
		if (!identity.sessionId) return true;
		if (ownsResult(identity.sessionId, deliveryOwnerId(identity.sessionId, identity.completionOwnerId, identity.completionOwnerProcess, identity.parentWorkflowRunId))) return true;
		// Acknowledgment removes the observer index; gating on the mission binding instead
		// re-ran mission sync for an unowned result on every scan.
		if (identity.runId && fsApi.existsSync(missionObserverIndexPath(resultsDir, identity.runId))) return true;
		if (identity.runId && (observed ?? observedRunIds()).has(identity.runId)) return true;
		return Boolean(deps.observeCompletion && !deps.observedCompletionRunIds);
	};

	const removeDeliveredResult = (file: string, triggerTurn: boolean, read: ResultSnapshot): void => {
		identityCache.delete(file);
		try {
			if (retireResultSnapshot(publicResultPath(file), read, undefined, CLEANUP_LEASE_WAIT_MS) === "replaced") scheduleResult(file, triggerTurn);
		} catch (error) {
			if (isAbsentResultCandidate(error)) return;
			if (!(error instanceof FileLeaseBusyError)) reportResultWatcherWarning(state, `Failed to remove delivered subagent result '${publicResultPath(file)}'; will retry`, error);
			scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
		}
	};
	const handleResult = async (file: string, triggerTurn: boolean) => {
		if (processing.has(file)) return;
		let observed: ReadonlySet<string> | undefined;
		try {
			if (!shouldProcessResult(file)) {
				const runId = file === path.basename(file) && file.endsWith(".json") ? file.replace(/\.json$/i, "") : undefined;
				observed = observedRunIds();
				if (!runId || !observed.has(runId) || !shouldProcessResult(file, observed)) return;
			}
		} catch (error) {
			if (!isAccessDenied(error)) throw error;
			reportResultWatcherWarning(state, `Failed to inspect subagent result file '${publicResultPath(file)}'; will retry`, error);
			scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
			return;
		}
		processing.add(file);
		let rereadReplacedPayload = false;
		let resultPath = publicResultPath(file);
		// The public payload is read just before the payload itself, so anything published after the
		// read differs from both.
		let publicAtRead: string | undefined;
		const readPayload = (payloadPath: string): string => {
			publicAtRead = readResultPayload(publicResultPath(file));
			return fsApi.readFileSync(payloadPath, "utf-8");
		};
		try {
			const payloadPath = resultPayloadPath(file, observed);
			if (!payloadPath) return;
			resultPath = payloadPath;
			let raw = readPayload(resultPath);
			let identity = resultFileIdentity(raw, file);
			if (identity.sessionId && identity.runId) {
				const pendingState = promotePendingResultFile(resultsDir, identity.sessionId, identity.runId, file);
				if (pendingState === "promoted") {
					identityCache.delete(file);
					resultPath = publicResultPath(file);
					raw = readPayload(resultPath);
					identity = resultFileIdentity(raw, file);
				} else if (pendingState === "pending") {
					const pendingPath = resultPayloadPathForSessionRun(resultsDir, identity.sessionId, identity.runId);
					if (!pendingPath) {
						scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
						return;
					}
					resultPath = pendingPath;
					raw = readPayload(resultPath);
					identity = resultFileIdentity(raw, file);
				}
			}
			let data = parseResult(raw);
			if (typeof data.sessionId !== "string" || !data.sessionId) return;
			const sessionId = data.sessionId;
			const completionOwnerId = deliveryOwnerId(sessionId, data.completionOwnerId, data.completionOwnerProcess, data.parentWorkflowRunId);
			const runId = typeof data.runId === "string" && data.runId
				? data.runId
				: typeof data.id === "string" && data.id ? data.id : file.replace(/\.json$/i, "");
			const toolCallId = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
			let read: ResultSnapshot = { runId, sessionId, toolCallId, snapshot: raw, ...(publicAtRead !== undefined && publicAtRead !== raw ? { stalePublic: publicAtRead } : {}) };
			const markReplacedPayload = (): boolean => {
				try {
					if (!resultSnapshotReplaced(publicResultPath(file), read)) return false;
				} catch (error) {
					if (isAccessDenied(error)) throw error;
					reportResultWatcherWarning(state, `Failed to re-read subagent result file '${publicResultPath(file)}'`, error);
				}
				identityCache.delete(file);
				rereadReplacedPayload = true;
				return true;
			};
			let observerSucceeded = true;
			try {
				syncMissionFromAsyncCompletion({ ...data, runId });
				reportedMissionSyncFailures.delete(file);
			} catch (error) {
				observerSucceeded = false;
				const message = error instanceof Error ? error.message : String(error);
				if (reportedMissionSyncFailures.get(file) !== message) {
					reportedMissionSyncFailures.set(file, message);
					reportResultWatcherWarning(state, `Mission completion sync failed for '${resultPath}'`, error, `result-mission-sync-failed:${++missionSyncReports}`);
				}
			}
			try {
				deps.observeCompletion?.({ ...data, runId });
			} catch (error) {
				observerSucceeded = false;
				reportResultWatcherWarning(state, `Completion observer failed for '${resultPath}'`, error);
			}
			if (observerSucceeded) {
				try {
					if (acknowledgeMissionObserverSnapshot(publicResultPath(file), read, CLEANUP_LEASE_WAIT_MS) === "replaced") rereadReplacedPayload = true;
				} catch (error) {
					observerSucceeded = false;
					if (!(error instanceof FileLeaseBusyError)) reportResultWatcherWarning(state, `Failed to acknowledge the mission observer for '${resultPath}'; will retry`, error);
				}
			}
			const epoch = deliveryEpoch;
			if (!ownsCompletion(sessionId, completionOwnerId, epoch)) return;
			const completionPersisted = recordWaitCompletion(state, runId, data, Date.now(), completionTtlMs, {
				resultsDir,
				sessionId,
			});
			const hasExplicitNestedChildren = data.nestedChildren !== undefined;
			let nestedChildren = compactNestedResultChildren(sanitizeNestedResultChildren(state, data.nestedChildren, resultPath, "nestedChildren"));
			if (!nestedChildren?.length && !hasExplicitNestedChildren) {
				try {
					nestedChildren = compactNestedResultChildren(projectNestedRegistryForRoot(runId)?.children);
				} catch (error) {
					reportResultWatcherWarning(state, `Failed to enrich subagent result file '${resultPath}' with nested registry children; will retry later`, error);
					scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
					return;
				}
			}

			const completionKey = buildCompletionKey(data, `result:${file}`);
			const alreadyDelivered = hasDeliveredNotification(data);
			const lastSeenAt = state.completionSeen.get(completionKey);
			if (lastSeenAt !== undefined && Date.now() - lastSeenAt > completionTtlMs) {
				state.completionSeen.delete(completionKey);
			} else if (lastSeenAt !== undefined) {
				if (!observerSucceeded) {
					scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
					return;
				}
				if (!ownsCompletion(sessionId, completionOwnerId, epoch)) return;
				if (markReplacedPayload()) return;
				deps.onResultDelivered?.(runId);
				if (!completionPersisted) {
					scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
					return;
				}
				removeDeliveredResult(file, triggerTurn, read);
				return;
			}

			const hasResultChildren = Array.isArray(data.results) && data.results.length > 0;
			const resultChildren: ResultFileChild[] = hasResultChildren
				? data.results!
				: [{ agent: data.agent ?? undefined, output: data.summary, outputState: "unknown", success: data.success }];
			const normalizedChildren = attachNestedChildrenToResultChildren(runId, resultChildren.map((result = {}, index): SubagentResultIntercomChild => {
				const baseOutput = hasResultChildren ? result.output : result.output ?? data.summary;
				const hasRealOutput = typeof baseOutput === "string" && baseOutput.trim().length > 0;
				const structuredPreview = result.structuredOutput === undefined ? undefined : JSON.stringify(result.structuredOutput, null, 2).slice(0, 4_000);
				const output = hasRealOutput ? baseOutput : structuredPreview ? `Structured output:\n${structuredPreview}` : "(no output)";
				const summary = result.success === false && result.error
					? `${result.error}${hasRealOutput ? `\n\nOutput:\n${baseOutput}` : ""}`
					: output;
				const sessionPath = result.sessionFile ?? (resultChildren.length === 1 ? data.sessionFile : undefined);
				const childNestedChildren = sanitizeNestedResultChildren(state, result.children, resultPath, `results[${index}].children`);
				const childState = result.state === "running" || result.state === "queued" || result.state === "paused" || result.state === "stopped"
					? result.state
					: result.stopped === true
						? "stopped"
						: data.state === "paused" || (!hasResultChildren && (data.state === "stopped" || typeof result.success !== "boolean"))
							? data.state
							: undefined;
				return {
					agent: result.agent ?? data.agent ?? `step-${index + 1}`,
					...(result.sessionName ? { sessionName: result.sessionName } : {}),
					status: resolveSubagentResultStatus({
						success: result.success,
						state: childState,
						interrupted: result.interrupted,
						timedOut: result.timedOut,
						stopped: result.stopped,
						turnBudgetExceeded: result.turnBudgetExceeded,
						processSignal: result.processSignal,
					}),
					outputState: result.outputState === "present" || result.outputState === "absent" || result.outputState === "unknown"
						? result.outputState
						: "unknown",
					...(result.outputPartial === true ? { outputPartial: true } : {}),
					summary,
					index,
					artifactPath: result.artifactPaths?.outputPath,
					...(typeof sessionPath === "string" && fsApi.existsSync(sessionPath) ? { sessionPath } : {}),
					...(result.intercomTarget ? { intercomTarget: result.intercomTarget } : {}),
					...(childNestedChildren ? { children: childNestedChildren } : {}),
				};
			}), nestedChildren);

			if (alreadyDelivered) {
				markSeenWithTtl(state.completionSeen, completionKey, Date.now(), completionTtlMs);
				if (!observerSucceeded) {
					scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
					return;
				}
				if (!ownsCompletion(sessionId, completionOwnerId, epoch)) return;
				if (markReplacedPayload()) return;
				deps.onResultDelivered?.(runId);
				if (!completionPersisted) {
					scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
					return;
				}
				removeDeliveredResult(file, triggerTurn, read);
				return;
			}

			// Every Pi window open on the session owns a result whose own owner died. The first to adopt it
			// names itself the owner, so the others read a live owner and leave it, and they take it over
			// only if this process dies too.
			if (completionOwnerId === OWNING_SESSION_COMPLETION_OWNER && state.completionOwnerId) {
				try {
					const adopted = rewriteResultSnapshot(publicResultPath(file), { ...data, runId, completionOwnerId: state.completionOwnerId, completionOwnerProcess: currentRecordedPid() }, read, resultPath);
					identityCache.delete(file);
					if (!adopted) {
						rereadReplacedPayload = true;
						return;
					}
					({ data, read } = adopted);
				} catch (error) {
					if (!(error instanceof FileLeaseBusyError)) reportResultWatcherWarning(state, `Failed to claim subagent result '${resultPath}' for delivery; will retry`, error);
					scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
					return;
				}
			}
			const intercomTarget = data.intercomTarget?.trim();
			let intercomDelivered = false;
			if (deliverIntercomResults && intercomTarget && triggerTurn) {
				const mode = data.mode === "single" || data.mode === "parallel" || data.mode === "chain" || data.mode === "workflow"
					? data.mode
					: resultChildren.length > 1 ? "chain" : "single";
				intercomDelivered = await deliverSubagentResultIntercomEvent(pi.events, buildSubagentResultIntercomPayload({
					to: intercomTarget,
					runId,
					mode,
					source: "async",
					children: normalizedChildren,
					asyncId: data.id ?? undefined,
					asyncDir: data.asyncDir,
					...(data.parallelHandoff ? { parallelHandoff: data.parallelHandoff } : {}),
				}));
				if (!ownsCompletion(sessionId, completionOwnerId, epoch)) return;
				if (!intercomDelivered) reportResultWatcherWarning(state, `Subagent async grouped result intercom delivery was not acknowledged for '${resultPath}'.`);
			}

			const delivery = notifier.deliver({
				...data,
				id: data.id ?? runId,
				runId,
				completionOwnerId,
				triggerTurn,
				intercomDelivered,
				...(nestedChildren?.length ? { nestedChildren } : {}),
				...(Array.isArray(data.results) ? {
					results: hasResultChildren ? normalizedChildren.map((child, index) => ({
						...data.results![index],
						agent: child.agent,
						status: child.status,
						summary: child.summary,
						index: child.index,
						artifactPath: child.artifactPath,
						sessionPath: child.sessionPath,
						children: child.children,
					})) : [],
				} : {}),
			});
			if (deliveringPending > 0) notifier.flush?.();
			const accepted = await delivery;
			if (!ownsCompletion(sessionId, completionOwnerId, epoch)) return;
			if (!accepted) {
				scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
				return;
			}
			// A newer payload replaced this one; keep the hold until that one is delivered.
			if (markReplacedPayload()) return;
			deps.onResultDelivered?.(runId);
			try {
				const marked = rewriteResultSnapshot(publicResultPath(file), { ...data, runId: read.runId, notificationDeliveredAt: Date.now() }, read, resultPath);
				identityCache.delete(file);
				if (!marked) {
					rereadReplacedPayload = true;
					return;
				}
				({ data, read } = marked);
			} catch (error) {
				reportResultWatcherWarning(state, `Failed to mark subagent result notification delivered for '${resultPath}'; will retry`, error);
				scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
				return;
			}
			markSeenWithTtl(state.completionSeen, completionKey, Date.now(), completionTtlMs);
			try {
				pi.events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, {
					...data,
					runId,
					triggerTurn,
					intercomDelivered,
					...(nestedChildren?.length ? { nestedChildren } : {}),
					...(Array.isArray(data.results) ? {
						results: hasResultChildren ? normalizedChildren.map((child, index) => ({
							...data.results![index],
							agent: child.agent,
							status: child.status,
							summary: child.summary,
							index: child.index,
							artifactPath: child.artifactPath,
							sessionPath: child.sessionPath,
							children: child.children,
						})) : [],
					} : {}),
				});
			} catch (error) {
				reportResultWatcherWarning(state, `Completion observer failed for '${resultPath}'`, error);
			}
			if (!observerSucceeded) {
				scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
				return;
			}
			if (!ownsCompletion(sessionId, completionOwnerId, epoch)) return;
			if (!completionPersisted) {
				scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
				return;
			}
			removeDeliveredResult(file, triggerTurn, read);
		} catch (error) {
			if (isAccessDenied(error)) {
				reportResultWatcherWarning(state, `Failed to process subagent result file '${resultPath}'; will retry`, error);
				scheduleResult(file, triggerTurn, RETRY_DELAY_MS);
			} else if (!isNotFound(error)) reportResultWatcherWarning(state, `Failed to process subagent result file '${resultPath}'`, error);
		} finally {
			processing.delete(file);
			if (rereadReplacedPayload) scheduleResult(file, triggerTurn);
		}
	};

	const resultFileCoalescer = createFileCoalescer((file) => {
		const triggerTurn = pendingTriggerTurn.get(file) !== false;
		pendingTriggerTurn.delete(file);
		const run = handleResult(file, triggerTurn);
		handling.add(run);
		void run.finally(() => handling.delete(run));
	}, deps.coalesceDelayMs ?? 50);
	state.resultFileCoalescer = resultFileCoalescer;

	const logScanStats = (stats: ResultScanStats) => {
		const elapsed = Date.now() - stats.startedAt;
		if (elapsed < SLOW_RESULT_SCAN_MS) return;
		const resultScanLogging = deps.resultScanLogging ?? "activity";
		if (resultScanLogging === "off") return;
		// A scan that inspected and scheduled nothing is a quiet no-op (e.g. the
		// healthy periodic rescan while no async runs are pending). Under
		// "activity", skip it so empty scans do not burn context tokens in the
		// session transcript.
		if (resultScanLogging === "activity" && stats.files === 0 && stats.scheduled === 0) return;
		reportSessionWarning(state, `Subagent result scan inspected ${stats.files} indexed result file(s), scheduled ${stats.scheduled} in ${elapsed}ms (${resultsDir}).`, "slow-result-scan");
	};
	const sessionResultCandidates = (): Set<string> => {
		const files = new Set<string>();
		for (const sessionId of [state.currentSessionId, ...claimedSessionIds()]) {
			if (!sessionId) continue;
			for (const file of resultCandidateFilesForSession(resultsDir, sessionId)) files.add(file);
		}
		return files;
	};
	const indexedResultCandidates = (observed: ReadonlySet<string>): string[] => {
		const files = sessionResultCandidates();
		for (const runId of state.asyncJobs.keys()) files.add(`${runId}.json`);
		for (const file of missionObserverResultCandidateFiles(resultsDir)) files.add(file);
		for (const runId of observed) files.add(`${runId}.json`);
		return [...files];
	};
	const eligibleResultFiles = (): string[] => {
		const files: string[] = [];
		try {
			const stats: ResultScanStats = { files: 0, scheduled: 0, startedAt: Date.now() };
			const observed = observedRunIds();
			for (const file of indexedResultCandidates(observed)) {
				stats.files += 1;
				const signature = resultSignature(file, observed);
				if (!signature) continue;
				if (!shouldProcessResult(file, observed, signature)) continue;
				stats.scheduled += 1;
				files.push(file);
			}
			logScanStats(stats);
		} catch (error) {
			if (!isNotFound(error)) reportResultWatcherWarning(state, `Failed to scan subagent result index in '${resultsDir}'`, error);
		}
		return files;
	};
	const hasPendingResults = () => eligibleResultFiles().some((file) => {
		const payloadPath = resultPayloadPath(file);
		if (!payloadPath) return false;
		let raw: string;
		try {
			raw = fsApi.readFileSync(payloadPath, "utf-8");
		} catch (error) {
			// Removed since the scan means delivered; an unreadable file is still owed to someone, so the switch asks.
			return !isNotFound(error);
		}
		const identity = resultFileIdentity(raw, file);
		if (!identity.sessionId || !ownsResult(identity.sessionId, deliveryOwnerId(identity.sessionId, identity.completionOwnerId, identity.completionOwnerProcess, identity.parentWorkflowRunId))) return false;
		try {
			return !hasDeliveredNotification(parseResult(raw));
		} catch {
			// A partial write is retried by the watcher; until then it counts as undelivered.
			return true;
		}
	});
	const primeExistingResults = (options: { triggerTurn?: boolean } = {}) => {
		const triggerTurn = options.triggerTurn !== false;
		for (const file of eligibleResultFiles()) scheduleResult(file, triggerTurn);
	};
	const flushResults = async (files: Iterable<string>, shouldWake: (runId: string) => boolean): Promise<void> => {
		if (!deliveryActive) return;
		deliveringPending += 1;
		try {
			notifier.flush?.();
			for (const file of files) {
				scheduleResult(file, shouldWake(path.basename(file, ".json")));
				resultFileCoalescer.flush(file);
			}
			await Promise.allSettled(handling);
		} finally {
			deliveringPending -= 1;
		}
	};

	const deliverPendingResults = async () => {
		if (deliveryActive) await flushResults(eligibleResultFiles(), () => true);
	};
	// Headless coordinators have a final-drain barrier, not a process-wide filesystem watcher.
	// Read only their session index. A workflow consumes its own internal children separately.
	const directSessionResults = (undeliveredOnly: boolean) => Array.from(sessionResultCandidates()).filter(file => {
		const payload = resultPayloadPath(file);
		if (!payload) return false;
		try {
			const data = parseResult(fsApi.readFileSync(payload, "utf-8"));
			return data.sessionId && !data.parentWorkflowRunId && (!undeliveredOnly || !hasDeliveredNotification(data))
				&& ownsResult(data.sessionId, deliveryOwnerId(data.sessionId, data.completionOwnerId, data.completionOwnerProcess, undefined));
		} catch (error) {
			if (isNotFound(error)) return false;
			throw error;
		}
	});
	const deliverSessionResults = async (shouldWake: (runId: string) => boolean): Promise<void> => {
		if (!deliveryActive) return;
		const deadline = Date.now() + SESSION_DELIVERY_TIMEOUT_MS;
		let files = directSessionResults(false);
		while (deliveryActive && files.length) {
			await flushResults(files, shouldWake);
			if (!deliveryActive) return;
			files = directSessionResults(true);
			if (!files.length) return;
			if (Date.now() >= deadline) throw new Error(`Could not deliver pending subagent results for session ${state.currentSessionId} before settlement.`);
			await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
		}
	};

	const clearResultScan = () => {
		if (resultScanTimer) timers.clearInterval(resultScanTimer);
		resultScanTimer = null;
	};
	const useNativeWatcher = () => shouldUseNativeFsWatch("result-delivery", deps.platform);
	const hasDeliveryDemand = () => {
		try {
			return deps.hasDeliveryDemand?.() === true;
		} catch (error) {
			reportResultWatcherWarning(state, "Failed to inspect subagent result delivery demand", error);
			return false;
		}
	};
	const clearResultPoller = () => {
		if (!state.watcherRestartTimer) return;
		timers.clearTimeout(state.watcherRestartTimer);
		timers.clearInterval(state.watcherRestartTimer);
		state.watcherRestartTimer = null;
	};
	const startDemandPolling = () => {
		if (!deliveryActive || useNativeWatcher() || state.watcherRestartTimer) return;
		if (!hasDeliveryDemand()) return;
		state.watcherRestartTimer = timers.setInterval(() => {
			primeExistingResults();
			if (!hasDeliveryDemand()) clearResultPoller();
		}, POLL_INTERVAL_MS);
		state.watcherRestartTimer.unref?.();
	};

	const startPolling = (reason: unknown) => {
		state.watcher?.close();
		state.watcher = null;
		clearResultScan();
		if (state.watcherRestartTimer) return;
		reportResultWatcherWarning(state, `Subagent result watcher for '${resultsDir}' fell back to polling because native fs.watch is unavailable (${errorCode(reason) ?? "unknown error"}).`, undefined, `result-poll-fallback:${resultsDir}`);
		primeExistingResults();
		state.watcherRestartTimer = timers.setInterval(primeExistingResults, POLL_INTERVAL_MS);
		state.watcherRestartTimer.unref?.();
	};

	const scheduleRestart = () => {
		clearResultScan();
		if (state.watcherRestartTimer) return;
		state.watcherRestartTimer = timers.setTimeout(() => {
			state.watcherRestartTimer = null;
			try {
				fsApi.mkdirSync(resultsDir, { recursive: true });
				startResultWatcher();
			} catch (error) {
				if (shouldPoll(error)) return startPolling(error);
				reportResultWatcherWarning(state, `Failed to restart subagent result watcher for '${resultsDir}'`, error);
				scheduleRestart();
			}
		}, WATCHER_RESTART_DELAY_MS);
		state.watcherRestartTimer.unref?.();
	};

	const startResultWatcher = () => {
		if (state.watcher) return;
		activeSessionId = state.currentSessionId;
		deliveryActive = true;
		deliveryEpoch += 1;
		if (state.watcherRestartTimer) {
			timers.clearTimeout(state.watcherRestartTimer);
			timers.clearInterval(state.watcherRestartTimer);
			state.watcherRestartTimer = null;
		}
		if (!useNativeWatcher()) {
			startDemandPolling();
			return;
		}
		try {
			const watchDir = resolveWatchPath(resultsDir, fsApi.realpathSync.native);
			state.watcher = fsApi.watch(watchDir, (_event, file) => {
				if (!file) {
					primeExistingResults();
					return;
				}
				const fileName = file.toString();
				if (fileName.endsWith(".json")) {
					identityCache.delete(fileName);
					try {
						writeResultIndexForData(path.join(resultsDir, fileName), JSON.parse(fsApi.readFileSync(path.join(resultsDir, fileName), "utf-8")) as Record<string, unknown>);
					} catch {
						// The writer may still be renaming the file; handleResult will retry from the normal result path.
					}
					scheduleResult(fileName, true);
				}
			});
			state.watcher.on("error", (error) => {
				if (shouldPoll(error)) return startPolling(error);
				reportResultWatcherWarning(state, `Subagent result watcher failed for '${resultsDir}'`, error);
				state.watcher?.close();
				state.watcher = null;
				scheduleRestart();
			});
			state.watcher.unref?.();
			resultScanTimer = timers.setInterval(primeExistingResults, HEALTHY_SCAN_INTERVAL_MS);
			resultScanTimer.unref?.();
		} catch (error) {
			if (shouldPoll(error)) return startPolling(error);
			reportResultWatcherWarning(state, `Failed to start subagent result watcher for '${resultsDir}'`, error);
			state.watcher = null;
			scheduleRestart();
		}
	};

	const transitionResultDelivery = () => {
		deliveryActive = true;
		activeSessionId = state.currentSessionId;
		deliveryEpoch += 1;
		identityCache.clear();
	};

	const stopResultWatcher = () => {
		deliveryActive = false;
		activeSessionId = null;
		deliveryEpoch += 1;
		state.watcher?.close();
		state.watcher = null;
		clearResultPoller();
		clearResultScan();
		state.resultFileCoalescer.clear();
		pendingTriggerTurn.clear();
		processing.clear();
		identityCache.clear();
	};

	return { startResultWatcher, transitionResultDelivery, primeExistingResults, deliverPendingResults, deliverSessionResults, hasPendingResults, stopResultWatcher, refreshResultDelivery: () => { primeExistingResults(); startDemandPolling(); } };
}
