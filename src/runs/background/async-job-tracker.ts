import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { renderWidget, widgetRenderKey } from "../../tui/render.ts";
import { formatControlNoticeMessage } from "../shared/subagent-control.ts";
import {
	type AsyncJobState,
	type AsyncStartedEvent,
	type AsyncWidgetLayout,
	type ControlEvent,
	type SteeringNotice,
	type SubagentChildStatusEvent,
	type SubagentState,
	DIRS,
	SUBAGENT_CHILD_STATUS_EVENT,
	SUBAGENT_CONTROL_EVENT,
	SUBAGENT_CONTROL_INTERCOM_EVENT,
	SUBAGENT_JOBS_CHANGED_EVENT,
	SUBAGENT_STEERING_NOTICE_EVENT,
	WIDGET_ANIMATION_INTERVAL_MS,
} from "../../shared/types.ts";
import { isStatusAccessError, readStatus, resolveWatchPath } from "../../shared/utils.ts";
import { normalizeParallelGroups } from "./parallel-groups.ts";
import { reconcileAsyncRun, reconcileNestedAsyncDescendants } from "./stale-run-reconciler.ts";
import { findNestedRouteForRootId, hasLiveNestedDescendants, retainNestedLookupRoute, updateAsyncJobNestedProjection } from "../shared/nested-events.ts";
import { listAsyncRuns, summarizeAsyncStatus, type AsyncRunSummary } from "./async-status.ts";
import type { RawDrainStatusObserver } from "../shared/readonly-drain-observation.ts";
import { EXTERNAL_JOB_BRIDGE_REQUEST_DIR, externalJobBridgeEligibility, serviceExternalJobBridgeRequests } from "../shared/external-job-bridge.ts";
import { shouldUseNativeFsWatch } from "../../shared/watch-strategy.ts";
import { parseWorkflowChildSummary } from "../../workflows/workflow-child-summary.ts";
import { withWorkflowChildRunModel } from "./workflow-terminal-proof.ts";
import { validHostStepNodes } from "../shared/host-step-status.ts";
import { readProcessTerminal } from "./process-terminal.ts";
import { withCachedUiContext } from "../../shared/extension-context.ts";
import { OWNING_SESSION_COMPLETION_OWNER } from "../../shared/completion-owner.ts";
import type { ResultDeliveryOwnership } from "./result-delivery-ownership.ts";
import { ownerSessionIds } from "../shared/run-ownership.ts";

interface AsyncJobTrackerOptions {
	completionRetentionMs?: number;
	/** Slow safety sweep for liveness repair when filesystem events are missed. */
	pollIntervalMs?: number;
	resultsDir?: string;
	widgetEnabled?: boolean;
	widgetCollapsed?: boolean;
	widgetLayout?: AsyncWidgetLayout;
	/** `/subagents fleet` is registered, so the expanded widget's cut-off line may name it. */
	fleetCommand?: boolean;
	platform?: NodeJS.Platform;
	onJobTerminal?: (job: AsyncJobState) => void;
	onJobCleanup?: (asyncId: string) => void;
	/** Lets a run whose launching Pi exited hold its publication in the session that owns it. */
	deliveryOwnerId?: ResultDeliveryOwnership["deliveryOwnerId"];
	watch?: typeof fs.watch;
	kill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean;
	now?: () => number;
	/** Resolve native supervisor requests without scanning supervisor mailboxes. */
	supervisorRequestState?: (event: ControlEvent) => "pending" | "resolved" | "unknown";
	/** Called whenever the tracked jobs changed enough to re-render the widget. */
	onJobsChanged?: () => void;
}

const CONTROL_EVENT_READ_CHUNK_BYTES = 64 * 1024;
const MAX_CONTROL_EVENT_LINE_BYTES = 1024 * 1024;
const CONTROL_EVENT_SCAN_WINDOW_BYTES = 2 * 1024 * 1024;
const MAX_RECENT_FLEET_JOBS = 20;
const DEFAULT_LIVENESS_INTERVAL_MS = 5000;
const EVENT_REFRESH_DEBOUNCE_MS = 25;
const WATCH_ATTACHMENT_RETRY_MS = 100;
/** A native supervisor request is already its own parent turn; its attention notice only escalates an unanswered one. */
const SUPERVISOR_NOTICE_GRACE_MS = 60_000;

type ControlRecord = { event: ControlEvent; channels: string[]; childIntercomTarget?: string; noticeText?: string; intercom?: { to?: string; message?: string } };
type ControlPayload = { event: ControlEvent; source: "async"; asyncDir: string; childIntercomTarget?: string; noticeText: string };

const isTerminalJobStatus = (status: AsyncJobState["status"]): boolean =>
	status === "complete" || status === "failed" || status === "partial" || status === "paused" || status === "rejected" || status === "stopped";

function rememberFleetJob(state: SubagentState, job: AsyncJobState): void {
	state.fleetJobs ??= new Map();
	state.fleetJobs.set(job.asyncId, job);
	const terminal = [...state.fleetJobs.values()]
		.filter((candidate) => isTerminalJobStatus(candidate.status))
		.sort((left, right) => (right.updatedAt ?? right.startedAt ?? 0) - (left.updatedAt ?? left.startedAt ?? 0));
	for (const stale of terminal.slice(MAX_RECENT_FLEET_JOBS)) state.fleetJobs.delete(stale.asyncId);
}

export function createAsyncJobTracker(pi: Pick<ExtensionAPI, "events">, state: SubagentState, asyncDirRoot: string, options: AsyncJobTrackerOptions = {}): {
	ensurePoller: () => void;
	refreshWidget: (ctx: ExtensionContext) => void;
	handleStarted: (data: unknown) => void;
	handleComplete: (data: unknown) => void;
	resetJobs: (ctx?: ExtensionContext) => void;
	/** `observeStatus` also sees the statuses of other sessions' runs that the listing skips. */
	restoreActiveJobs: (ctx?: ExtensionContext, observeStatus?: RawDrainStatusObserver) => void;
	dispose: () => void;
} {
	const completionRetentionMs = options.completionRetentionMs ?? 10000;
	const livenessIntervalMs = options.pollIntervalMs ?? DEFAULT_LIVENESS_INTERVAL_MS;
	const resultsDir = options.resultsDir ?? DIRS.results;
	const steeringNoticeSeen = new Map<string, number>();
	const jobWatchers = new Map<string, { watchers: Map<string, fs.FSWatcher>; retryTimer?: ReturnType<typeof setTimeout> }>();
	const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
	let widgetRerenderTimer: ReturnType<typeof setTimeout> | undefined;
	const runningJobIds = new Set<string>();
	const externalJobBridgeRuns = new Set<string>();
	// Early native failure is visible before its publisher finishes. Retain only
	// that scoped observation, using the existing liveness sweep to renew delivery.
	const terminalPublications = new Map<string, { instanceId: string; pending: true } | { pending: false }>();
	// Runs whose status.json this process may not read. An unreadable file says nothing about the
	// runner, so the job keeps its last known state rather than reading as finished (#3295).
	const unreadableStatusRuns = new Set<string>();
	// Restored runs whose status.json was unreadable, so their owner is unknown. Each is counted as
	// this session's until a read shows otherwise; nothing writes to it before then.
	const unverifiedRuns = new Set<string>();
	const supervisorNoticeTimers = new Map<string, { asyncId: string; timer: ReturnType<typeof setTimeout> }>();
	let rootWatcher: fs.FSWatcher | undefined;
	let nextLivenessAt = Date.now() + livenessIntervalMs;
	let nextWidgetAnimationAt = Date.now() + WIDGET_ANIMATION_INTERVAL_MS;
	const watch = options.watch ?? fs.watch;
	const useNativeWatcher = () => shouldUseNativeFsWatch("async-job-tracker", options.platform);
	const withLastUiContext = <T>(run: (ctx: ExtensionContext) => T): T | undefined => {
		const cached = state.lastUiContext;
		return withCachedUiContext(cached, () => {
			if (state.lastUiContext === cached) state.lastUiContext = null;
		}, run);
	};
	const rerenderWidget = (ctx: ExtensionContext, jobs = Array.from(state.asyncJobs.values())) => {
		options.onJobsChanged?.();
		pi.events.emit(SUBAGENT_JOBS_CHANGED_EVENT, { version: 1 });
		if (state.widgetsSuspended) return;
		renderWidget(ctx, options.widgetEnabled === false ? [] : jobs, options.widgetCollapsed, options.widgetLayout, options.fleetCommand);
		(ctx.ui as { requestRender?: () => void }).requestRender?.();
	};
	const rerenderLastWidget = (jobs = Array.from(state.asyncJobs.values())) => {
		withLastUiContext((ctx) => rerenderWidget(ctx, jobs));
	};
	const scheduleLastWidgetRerender = () => {
		if (widgetRerenderTimer) return;
		widgetRerenderTimer = setTimeout(() => {
			widgetRerenderTimer = undefined;
			rerenderLastWidget();
		}, EVENT_REFRESH_DEBOUNCE_MS);
		widgetRerenderTimer.unref?.();
	};
	const requestLastWidgetRender = () => {
		if (options.widgetEnabled === false) return;
		withLastUiContext((ctx) => {
			if (state.widgetsSuspended) return;
			const requestRender = (ctx.ui as { requestRender?: () => void }).requestRender;
			if (requestRender) requestRender.call(ctx.ui);
			else renderWidget(ctx, Array.from(state.asyncJobs.values()), options.widgetCollapsed, options.widgetLayout, options.fleetCommand);
		});
	};
	const refreshWidget = (ctx: ExtensionContext) => rerenderWidget(ctx);
	const restoredControlEventCursor = (asyncDir: string) => {
		try {
			return fs.statSync(path.join(asyncDir, "events.jsonl")).size;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
			throw error;
		}
	};
	const findNestedRouteForJob = (runId: string) => {
		try {
			return findNestedRouteForRootId(runId);
		} catch (error) {
			console.error(`Failed to resolve nested event route for '${runId}':`, error);
			return undefined;
		}
	};
	const summaryToJob = (run: AsyncRunSummary): AsyncJobState => {
		const groups = normalizeParallelGroups(run.parallelGroups, run.steps.length, run.chainStepCount ?? run.steps.length);
		const activeGroup = run.currentStep !== undefined
			? groups.find((group) => run.currentStep! >= group.start && run.currentStep! < group.start + group.count)
			: undefined;
		const visibleSteps = activeGroup
			? run.steps.slice(activeGroup.start, activeGroup.start + activeGroup.count).map((step, index) => ({ ...step, index: activeGroup.start + index }))
			: run.steps.map((step, index) => ({ ...step, index }));
		return {
			asyncId: run.id,
			asyncDir: run.asyncDir,
			toolCallId: run.toolCallId,
			status: run.state,
			sessionId: run.sessionId,
			activityState: run.activityState,
			lastActivityAt: run.lastActivityAt,
			currentTool: run.currentTool,
			currentToolStartedAt: run.currentToolStartedAt,
			currentPath: run.currentPath,
			turnCount: run.turnCount,
			toolCount: run.toolCount,
			steering: run.steering,
			mode: run.mode,
			context: run.context,
			cwd: run.cwd,
			sessionRoot: run.sessionRoot,
			agents: visibleSteps.map((step) => step.agent),
			currentStep: run.currentStep,
			chainStepCount: run.chainStepCount,
			parallelGroups: groups,
			hostSteps: run.hostSteps,
			...(run.mode === "workflow" && run.workflowGraph ? { workflowGraph: run.workflowGraph } : {}),
			preflight: run.preflight,
			steps: visibleSteps,
			stepsTotal: visibleSteps.length,
			runningSteps: visibleSteps.filter((step) => step.status === "running").length,
			completedSteps: visibleSteps.filter((step) => step.status === "complete" || step.status === "completed").length,
			hasParallelGroups: groups.length > 0,
			activeParallelGroup: Boolean(activeGroup),
			startedAt: run.startedAt,
			updatedAt: run.lastUpdate ?? run.startedAt,
			timeoutMs: run.timeoutMs,
			deadlineAt: run.deadlineAt,
			timedOut: run.timedOut,
			stopped: run.stopped,
			turnBudget: run.turnBudget,
			turnBudgetExceeded: run.turnBudgetExceeded,
			wrapUpRequested: run.wrapUpRequested,
			sessionDir: run.sessionDir,
			outputFile: run.outputFile,
			totalTokens: run.totalTokens,
			sessionFile: run.sessionFile,
			controlEventCursor: restoredControlEventCursor(run.asyncDir),
			nestedRoute: findNestedRouteForJob(run.id),
			nestedChildren: run.nestedChildren,
			parentWorkflowRunId: run.parentWorkflowRunId,
			workflowKey: run.workflowKey,
			workflow: run.workflow,
			workflowChildren: parseWorkflowChildSummary(run.workflowChildren),
		};
	};
	const cancelCleanup = (asyncId: string) => {
		const existingTimer = state.cleanupTimers.get(asyncId);
		if (!existingTimer) return;
		clearTimeout(existingTimer);
		state.cleanupTimers.delete(asyncId);
	};
	const scheduleCleanup = (asyncId: string) => {
		cancelCleanup(asyncId);
		const timer = setTimeout(() => {
			state.cleanupTimers.delete(asyncId);
			closeJobWatcher(asyncId);
			const job = state.asyncJobs.get(asyncId);
			retainNestedLookupRoute(state, job?.nestedRoute, job?.sessionId);
			state.asyncJobs.delete(asyncId);
			options.onJobCleanup?.(asyncId);
			rerenderLastWidget();
		}, completionRetentionMs);
		state.cleanupTimers.set(asyncId, timer);
	};
	const deliverControlRecord = (record: ControlRecord, payload: ControlPayload) => {
		if (record.channels.includes("event")) {
			pi.events.emit(SUBAGENT_CONTROL_EVENT, payload);
		}
		if (record.event.type !== "active_long_running" && record.channels.includes("intercom") && record.intercom?.to && record.intercom.message) {
			pi.events.emit(SUBAGENT_CONTROL_INTERCOM_EVENT, {
				...payload,
				to: record.intercom.to,
				message: record.intercom.message,
			});
		}
	};
	// The cached job status lags the status file, so a notice queued while the child ran is checked against the file.
	const targetIsTerminal = (job: AsyncJobState, event: ControlEvent): boolean => {
		if (isTerminalJobStatus(job.status)) return true;
		try {
			const status = readStatus(job.asyncDir);
			if (!status) return false;
			if (isTerminalJobStatus(status.state)) return true;
			// A workflow child's event carries the child's own run id, so its index names no step here.
			const step = event.runId === status.runId && event.index !== undefined ? status.steps?.[event.index] : undefined;
			return step !== undefined && step.status !== "running" && step.status !== "pending";
		} catch (error) {
			console.error(`Failed to check async status for '${job.asyncDir}' before delivering a notice:`, error);
			return false;
		}
	};
	const readSupervisorRequestState = (event: ControlEvent, asyncDir: string): "pending" | "resolved" | "unknown" => {
		try {
			return options.supervisorRequestState?.(event) ?? "unknown";
		} catch (error) {
			console.error(`Failed to resolve supervisor request state for async control event in '${asyncDir}':`, error);
			return "unknown";
		}
	};
	const scheduleSupervisorNotice = (asyncId: string, record: ControlRecord, payload: ControlPayload) => {
		const key = `${asyncId}:${record.event.index}:${record.event.toolCallId}`;
		if (supervisorNoticeTimers.has(key)) return;
		const timer = setTimeout(() => {
			supervisorNoticeTimers.delete(key);
			const job = state.asyncJobs.get(asyncId);
			if (job?.status !== "running" && job?.status !== "queued") return;
			if (readSupervisorRequestState(record.event, payload.asyncDir) === "resolved") return;
			deliverControlRecord(record, payload);
		}, SUPERVISOR_NOTICE_GRACE_MS);
		timer.unref?.();
		supervisorNoticeTimers.set(key, { asyncId, timer });
	};
	const clearSupervisorNotices = (asyncId?: string) => {
		for (const [key, entry] of supervisorNoticeTimers) {
			if (asyncId !== undefined && entry.asyncId !== asyncId) continue;
			clearTimeout(entry.timer);
			supervisorNoticeTimers.delete(key);
		}
	};
	const emitNewControlEvents = (job: AsyncJobState) => {
		const eventsPath = path.join(job.asyncDir, "events.jsonl");
		let fd: number;
		try {
			fd = fs.openSync(eventsPath, "r");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			console.error(`Failed to open async control events for '${job.asyncDir}':`, error);
			return;
		}
		try {
			const stat = fs.fstatSync(fd);
			const savedCursor = job.controlEventCursor;
			let cursor = stat.size < (savedCursor ?? 0) ? 0 : (savedCursor ?? 0);
			const startedFromTail = savedCursor === undefined && stat.size > CONTROL_EVENT_SCAN_WINDOW_BYTES;
			if (startedFromTail) cursor = stat.size - CONTROL_EVENT_SCAN_WINDOW_BYTES;
			if (stat.size <= cursor) return;
			const previousByte = Buffer.alloc(1);
			const startsMidLine = cursor > 0
				&& fs.readSync(fd, previousByte, 0, 1, cursor - 1) === 1
				&& previousByte[0] !== 0x0a;
			const scanEnd = Math.min(stat.size, cursor + CONTROL_EVENT_SCAN_WINDOW_BYTES);
			const handleLine = (line: string) => {
				if (!line.trim()) return;
				let parsed: unknown;
				try {
					parsed = JSON.parse(line);
				} catch (error) {
					console.error(`Ignoring malformed async control event in '${eventsPath}':`, error);
					return;
				}
				if (!parsed || typeof parsed !== "object") return;
				if ((parsed as { type?: unknown }).type === "subagent.child-status") {
					const event = parsed as Partial<SubagentChildStatusEvent>;
					if (event.version !== 1 || typeof event.runId !== "string" || typeof event.childId !== "string" || (event.status !== "started" && event.status !== "stopping" && event.status !== "stopped") || typeof event.ts !== "number") return;
					try {
						pi.events.emit(SUBAGENT_CHILD_STATUS_EVENT, {
							type: "subagent.child-status",
							version: 1,
							runId: event.runId,
							childId: event.childId,
							status: event.status,
							ts: event.ts,
							...(typeof event.reason === "string" ? { reason: event.reason } : {}),
							source: event.source === "rpc" ? "rpc" : "async",
							asyncDir: job.asyncDir,
							...(typeof event.stepIndex === "number" ? { stepIndex: event.stepIndex } : {}),
							...(typeof event.agent === "string" ? { agent: event.agent } : {}),
							...(typeof event.childRunId === "string" ? { childRunId: event.childRunId } : {}),
							...(typeof event.workflowKey === "string" ? { workflowKey: event.workflowKey } : {}),
							...(typeof event.phase === "string" ? { phase: event.phase } : {}),
							...(typeof event.label === "string" ? { label: event.label } : {}),
						} satisfies SubagentChildStatusEvent);
					} catch (error) {
						console.error("Failed to emit async child status event:", error);
					}
					return;
				}
				if ((parsed as { type?: unknown }).type === "subagent.steering.notice") {
					const notice = parsed as Partial<SteeringNotice>;
					if (typeof notice.requestId !== "string" || typeof notice.runId !== "string" || (notice.state !== "failed" && notice.state !== "partial" && notice.state !== "recovered") || typeof notice.message !== "string") return;
					if (typeof state.currentSessionId === "string" && notice.currentSessionId !== state.currentSessionId) return;
					const key = `${notice.runId}:${notice.requestId}:${notice.state}`;
					if (steeringNoticeSeen.has(key)) return;
					const now = Date.now();
					steeringNoticeSeen.set(key, now);
					if (steeringNoticeSeen.size > 200) {
						for (const [seenKey, seenAt] of steeringNoticeSeen) {
							if (now - seenAt > 10 * 60 * 1000 || steeringNoticeSeen.size > 200) steeringNoticeSeen.delete(seenKey);
						}
					}
					pi.events.emit(SUBAGENT_STEERING_NOTICE_EVENT, { ...notice, source: "async", asyncDir: job.asyncDir, noticeText: notice.message });
					return;
				}
				if ((parsed as { type?: unknown }).type !== "subagent.control") return;
				const candidate = parsed as Partial<ControlRecord>;
				if (!candidate.event || !Array.isArray(candidate.channels)) return;
				// SAFETY: event is present and channels is an array; every other ControlRecord field is optional.
				const record = candidate as ControlRecord;
				const supervisorRequest = record.event.type === "needs_attention" && record.event.reason === "supervisor_request" && options.supervisorRequestState !== undefined;
				if (supervisorRequest && readSupervisorRequestState(record.event, job.asyncDir) === "resolved") return;
				const payload: ControlPayload = {
					event: record.event,
					source: "async",
					asyncDir: job.asyncDir,
					childIntercomTarget: record.childIntercomTarget,
					noticeText: record.noticeText ?? formatControlNoticeMessage(record.event, record.childIntercomTarget),
				};
				// External intercom asks have no native lifecycle to re-check, so they keep the immediate notice.
				if (supervisorRequest && record.event.currentTool !== "intercom") {
					// Status and waits still react now; the parent notice and intercom copy wait for the grace period.
					if (record.channels.includes("event")) pi.events.emit(SUBAGENT_CONTROL_EVENT, { ...payload, noticeDeferred: true });
					scheduleSupervisorNotice(job.asyncId, record, payload);
					return;
				}
				// A watchdog notice for a finished run or step would wake the parent with steer/resume advice for nothing.
				if (record.event.reason !== "supervisor_request" && targetIsTerminal(job, record.event)) return;
				deliverControlRecord(record, payload);
			};
			let readCursor = cursor;
			let lastCompleteCursor = cursor;
			let lineParts: Buffer[] = [];
			let lineBytes = 0;
			let skippingOversizedLine = startedFromTail || startsMidLine;
			const appendLineSegment = (segment: Buffer) => {
				if (segment.length === 0 || skippingOversizedLine) return;
				if (lineBytes + segment.length > MAX_CONTROL_EVENT_LINE_BYTES) {
					lineParts = [];
					lineBytes = 0;
					skippingOversizedLine = true;
					return;
				}
				lineParts.push(segment);
				lineBytes += segment.length;
			};
			while (readCursor < scanEnd) {
				const toRead = Math.min(CONTROL_EVENT_READ_CHUNK_BYTES, scanEnd - readCursor);
				const buffer = Buffer.alloc(toRead);
				const bytesRead = fs.readSync(fd, buffer, 0, toRead, readCursor);
				if (bytesRead <= 0) break;
				const chunk = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
				let lineStart = 0;
				for (let index = 0; index < chunk.length; index++) {
					if (chunk[index] !== 0x0a) continue;
					appendLineSegment(chunk.subarray(lineStart, index));
					if (!skippingOversizedLine && lineBytes > 0) {
						handleLine(Buffer.concat(lineParts, lineBytes).toString("utf-8"));
					}
					lineParts = [];
					lineBytes = 0;
					skippingOversizedLine = false;
					lastCompleteCursor = readCursor + index + 1;
					lineStart = index + 1;
				}
				appendLineSegment(chunk.subarray(lineStart));
				readCursor += bytesRead;
				if (skippingOversizedLine) job.controlEventCursor = readCursor;
			}
			if (lastCompleteCursor > cursor) job.controlEventCursor = lastCompleteCursor;
			else if (scanEnd < stat.size || startedFromTail) job.controlEventCursor = scanEnd;
		} catch (error) {
			console.error(`Failed to read async control events for '${job.asyncDir}':`, error);
		} finally {
			fs.closeSync(fd);
		}
	};

	const closeJobWatcher = (asyncId: string) => {
		const watched = jobWatchers.get(asyncId);
		if (watched?.retryTimer) clearTimeout(watched.retryTimer);
		for (const watcher of watched?.watchers.values() ?? []) watcher.close();
		jobWatchers.delete(asyncId);
		const timer = refreshTimers.get(asyncId);
		if (timer) clearTimeout(timer);
		refreshTimers.delete(asyncId);
		runningJobIds.delete(asyncId);
		externalJobBridgeRuns.delete(asyncId);
		terminalPublications.delete(asyncId);
		unreadableStatusRuns.delete(asyncId);
		unverifiedRuns.delete(asyncId);
		clearSupervisorNotices(asyncId);
	};
	const forgetJob = (asyncId: string) => {
		cancelCleanup(asyncId);
		closeJobWatcher(asyncId);
		state.asyncJobs.delete(asyncId);
		state.fleetJobs?.delete(asyncId);
		options.onJobCleanup?.(asyncId);
	};

	const refreshJob = (job: AsyncJobState): boolean => {
		if (unverifiedRuns.has(job.asyncId)) {
			let stored: ReturnType<typeof readStatus> = null;
			let summary: AsyncRunSummary | undefined;
			try {
				stored = readStatus(job.asyncDir);
				if (stored) summary = summarizeAsyncStatus(job.asyncDir, stored);
			} catch (error) {
				if (isStatusAccessError(error, job.asyncDir)) return false;
				console.error(`[pi-subagents] Dropping restored async run '${job.asyncId}' at '${path.join(job.asyncDir, "status.json")}': ${error instanceof Error ? error.message : String(error)}.`);
			}
			const owners = state.currentSessionId ? ownerSessionIds(state.currentSessionId) : undefined;
			if (!stored || !summary || (owners && !owners.has(stored.sessionId))) {
				forgetJob(job.asyncId);
				return true;
			}
			let restored: AsyncJobState;
			try {
				restored = summaryToJob(summary);
			} catch (error) {
				if (!unreadableStatusRuns.has(job.asyncId)) {
					unreadableStatusRuns.add(job.asyncId);
					console.error(`Cannot read async control events for '${job.asyncDir}'; keeping it as running until they are readable:`, error);
				}
				return false;
			}
			// Become the job a normal restore would have made, but keep the placeholder's state so the
			// refresh below sees any transition, and its cursor when restore could read events.jsonl.
			Object.assign(job, restored, { status: job.status, controlEventCursor: job.controlEventCursor ?? restored.controlEventCursor });
			rememberFleetJob(state, job);
			unverifiedRuns.delete(job.asyncId);
		}
		const widgetExpanded = withLastUiContext((ctx) => ctx.ui.getToolsExpanded?.() ?? false) ?? false;
		const widgetStateBefore = widgetRenderKey(job, widgetExpanded);
		let nestedRefreshFailed = false;
		const refreshNestedProjection = () => {
			try {
				updateAsyncJobNestedProjection(job);
			} catch (error) {
				nestedRefreshFailed = true;
				console.error(`Failed to refresh nested async descendants for '${job.asyncDir}':`, error);
			}
		};
		let bridgeSweepAttempted = false;
		try {
			emitNewControlEvents(job);
			const bridgeAlreadyRequired = externalJobBridgeRuns.has(job.asyncId) || externalJobBridgeEligibility(job.steps) === "required";
			if (bridgeAlreadyRequired) {
				externalJobBridgeRuns.add(job.asyncId);
				bridgeSweepAttempted = true;
				serviceExternalJobBridgeRequests(job.asyncDir);
			}
			try {
				if (job.nestedRoute) reconcileNestedAsyncDescendants(job.nestedRoute, { resultsDir, kill: options.kill, now: options.now });
			} catch (error) {
				nestedRefreshFailed = true;
				console.error(`Failed to refresh nested async descendants for '${job.asyncDir}':`, error);
			}
			refreshNestedProjection();
			const reconciliation = reconcileAsyncRun(job.asyncDir, {
				resultsDir,
				kill: options.kill,
				now: options.now,
				startedRun: {
					runId: job.asyncId,
					pid: job.pid,
					sessionId: job.sessionId,
					completionOwnerId: job.completionOwnerId,
					mode: job.mode,
					agents: job.agents,
					chainStepCount: job.chainStepCount,
					parallelGroups: job.parallelGroups,
					startedAt: job.startedAt,
					sessionFile: job.sessionFile,
				},
			});
			const status = reconciliation.status ?? readStatus(job.asyncDir);
			unreadableStatusRuns.delete(job.asyncId);
			if (!bridgeAlreadyRequired) {
				const bridgeEligibility = externalJobBridgeEligibility(status?.steps);
				if (bridgeEligibility === "required") externalJobBridgeRuns.add(job.asyncId);
				// Missing or ambiguous status retains the legacy sweep for recovery races.
				if (bridgeEligibility !== "not-required") {
					bridgeSweepAttempted = true;
					serviceExternalJobBridgeRequests(job.asyncDir);
				}
			}
			if (status) {
				const previousStatus = job.status;
				job.status = status.state;
				if (!isTerminalJobStatus(job.status)) terminalPublications.delete(job.asyncId);
				if (job.status === "running") runningJobIds.add(job.asyncId);
				else runningJobIds.delete(job.asyncId);
				if (!isTerminalJobStatus(job.status)) cancelCleanup(job.asyncId);
				job.sessionId = status.sessionId ?? job.sessionId;
				job.activityState = status.activityState;
				job.lastActivityAt = status.lastActivityAt ?? job.lastActivityAt;
				job.currentTool = status.currentTool;
				job.currentToolStartedAt = status.currentToolStartedAt;
				job.currentPath = status.currentPath;
				job.turnCount = status.turnCount ?? job.turnCount;
				job.toolCount = status.toolCount ?? job.toolCount;
				job.steering = status.steering ?? job.steering;
				job.mode = status.mode;
				job.parentWorkflowRunId = status.parentWorkflowRunId ?? job.parentWorkflowRunId;
				job.workflowKey = status.workflowKey ?? job.workflowKey;
				job.lane = status.lane ?? job.lane;
				job.workflow = status.workflow ?? job.workflow;
				if (status.mode === "workflow") job.workflowGraph = status.workflowGraph ?? job.workflowGraph;
				job.hostSteps = validHostStepNodes(status.workflowGraph);
				const workflowChildren = parseWorkflowChildSummary(status.workflowChildren);
				if (workflowChildren && status.mode === "workflow") workflowChildren.children = workflowChildren.children.map((child) => withWorkflowChildRunModel(job.asyncDir, child));
				if (workflowChildren && workflowChildren.workflowRunId !== status.runId) throw new Error("workflowChildren.workflowRunId does not match async status runId.");
				job.workflowChildren = workflowChildren ?? job.workflowChildren;
				job.currentStep = status.currentStep ?? job.currentStep;
				job.chainStepCount = status.chainStepCount ?? job.chainStepCount;
				job.startedAt = status.startedAt ?? job.startedAt;
				if (status.lastUpdate !== undefined) job.updatedAt = status.lastUpdate;
				if (status.steps?.length) {
					const groups = normalizeParallelGroups(status.parallelGroups, status.steps.length, status.chainStepCount ?? status.steps.length);
					job.parallelGroups = groups.length ? groups : job.parallelGroups;
					job.hasParallelGroups = groups.length > 0 || job.hasParallelGroups;
					const activeGroup = status.currentStep !== undefined
						? groups.find((group) => status.currentStep! >= group.start && status.currentStep! < group.start + group.count)
						: undefined;
					const visibleSteps = activeGroup
						? status.steps.slice(activeGroup.start, activeGroup.start + activeGroup.count).map((step, index) => ({ ...step, index: activeGroup.start + index }))
						: status.steps.map((step, index) => ({ ...step, index }));
					job.activeParallelGroup = Boolean(activeGroup);
					if (status.mode === "workflow") {
						for (const step of visibleSteps) if (step.async === true) Object.assign(step, withWorkflowChildRunModel(job.asyncDir, step));
					}
					job.agents = visibleSteps.map((step) => step.agent);
					job.steps = visibleSteps;
					refreshNestedProjection();
					job.stepsTotal = visibleSteps.length;
					job.runningSteps = visibleSteps.filter((step) => step.status === "running").length;
					job.completedSteps = visibleSteps.filter((step) => step.status === "complete" || step.status === "completed").length;
					if (status.state === "complete") job.completedSteps = visibleSteps.length;
				}
				job.sessionDir = status.sessionDir ?? job.sessionDir;
				job.outputFile = status.outputFile ?? job.outputFile;
				job.totalTokens = status.totalTokens ?? job.totalTokens;
				job.timeoutMs = status.timeoutMs ?? job.timeoutMs;
				job.deadlineAt = status.deadlineAt ?? job.deadlineAt;
				job.timedOut = status.timedOut ?? job.timedOut;
				job.stopped = status.stopped ?? job.stopped;
				job.turnBudget = status.turnBudget ?? job.turnBudget;
				job.turnBudgetExceeded = status.turnBudgetExceeded ?? job.turnBudgetExceeded;
				job.wrapUpRequested = status.wrapUpRequested ?? job.wrapUpRequested;
				job.sessionFile = status.sessionFile ?? job.sessionFile;
				if (isTerminalJobStatus(job.status)) {
					let publication = terminalPublications.get(job.asyncId);
					if (!publication && status.mode !== "workflow" && status.processTerminal?.state === "pending"
						&& status.runId === job.asyncId && status.completionOwnerId
						&& ((status.sessionId === state.currentSessionId && status.completionOwnerId === state.completionOwnerId)
							// Also covers a session inherited after /new or /resume: deliveryOwnerId checks run ownership.
							|| (typeof status.sessionId === "string"
								&& options.deliveryOwnerId?.(status.sessionId, status.completionOwnerId, status.completionOwnerProcess, status.parentWorkflowRunId) === OWNING_SESSION_COMPLETION_OWNER))) {
						publication = { instanceId: status.processTerminal.runnerProcessInstanceId, pending: true };
						terminalPublications.set(job.asyncId, publication);
					}
					const wasPending = publication?.pending;
					if (publication?.pending) {
						// Reconciliation resolves pending as well as public payloads. The
						// watcher already discovers exact tracked run IDs without promotion.
						const published = reconciliation.resultPath && fs.existsSync(reconciliation.resultPath);
						const closed = !published && readProcessTerminal(job.asyncDir, {
							runId: job.asyncId, runnerProcessInstanceId: publication.instanceId,
						})?.state === "observed";
						if (published || closed) {
							publication = { pending: false };
							terminalPublications.set(job.asyncId, publication);
						} else cancelCleanup(job.asyncId);
					}
					// Scan on close too: publication may have raced the payload check.
					if (!isTerminalJobStatus(previousStatus) || (wasPending && !publication?.pending)) options.onJobTerminal?.(job);
					rememberFleetJob(state, job);
					if (!publication?.pending && !nestedRefreshFailed && !hasLiveNestedDescendants(job.nestedChildren) && (previousStatus !== job.status || !state.cleanupTimers.has(job.asyncId))) {
						scheduleCleanup(job.asyncId);
					}
				}
				return widgetRenderKey(job, widgetExpanded) !== widgetStateBefore;
			}
			if (job.status === "queued") {
				job.status = "running";
				job.updatedAt = Date.now();
				runningJobIds.add(job.asyncId);
			}
		} catch (error) {
			if (!bridgeSweepAttempted) {
				try {
					bridgeSweepAttempted = true;
					serviceExternalJobBridgeRequests(job.asyncDir);
				} catch (bridgeError) {
					console.error(`Failed to service external job bridge for '${job.asyncDir}':`, bridgeError);
				}
			}
			if (isStatusAccessError(error, job.asyncDir)) {
				if (!unreadableStatusRuns.has(job.asyncId)) {
					unreadableStatusRuns.add(job.asyncId);
					console.error(`Cannot read async status for '${job.asyncDir}'; keeping its last known state until it is readable:`, error);
				}
				return widgetRenderKey(job, widgetExpanded) !== widgetStateBefore;
			}
			if (job.status !== "failed") {
				console.error(`Failed to read async status for '${job.asyncDir}':`, error);
				job.status = "failed";
				job.updatedAt = Date.now();
			}
			runningJobIds.delete(job.asyncId);
			rememberFleetJob(state, job);
			if (!terminalPublications.get(job.asyncId)?.pending && !hasLiveNestedDescendants(job.nestedChildren) && !state.cleanupTimers.has(job.asyncId)) scheduleCleanup(job.asyncId);
		}
		return widgetRenderKey(job, widgetExpanded) !== widgetStateBefore;
	};

	const scheduleJobRefresh = (asyncId: string, delayMs = EVENT_REFRESH_DEBOUNCE_MS) => {
		if (refreshTimers.has(asyncId)) return;
		const timer = setTimeout(() => {
			refreshTimers.delete(asyncId);
			const job = state.asyncJobs.get(asyncId);
			if (job && refreshJob(job)) scheduleLastWidgetRerender();
		}, delayMs);
		timer.unref?.();
		refreshTimers.set(asyncId, timer);
	};

	const watchJob = (job: AsyncJobState) => {
		if (!useNativeWatcher()) return;
		const watched = jobWatchers.get(job.asyncId) ?? { watchers: new Map<string, fs.FSWatcher>() };
		const active = job.status === "queued" || job.status === "running";
		const watchPath = (watchPath: string): boolean => {
			if (watched.watchers.has(watchPath)) return true;
			const nestedEventSink = job.nestedRoute?.eventSink === watchPath;
			let watcher: fs.FSWatcher;
			try {
				watcher = watch(resolveWatchPath(watchPath), (_event, file) => {
					const rawFileName = file?.toString();
					const fileName = rawFileName ?? path.basename(watchPath);
					const nestedEventFile = nestedEventSink && (!rawFileName || rawFileName.endsWith(".json") || rawFileName.endsWith(".jsonl"));
					if (fileName === "status.json" || fileName === "events.jsonl" || fileName === EXTERNAL_JOB_BRIDGE_REQUEST_DIR || fileName.endsWith(".json") || nestedEventFile) {
						scheduleJobRefresh(job.asyncId);
					}
					if (watchPath !== job.asyncDir && !nestedEventSink) {
						watcher.close();
						watched.watchers.delete(watchPath);
						watchJob(job);
					}
				});
			} catch {
				return false;
			}
			watcher.on("error", () => {
				watcher.close();
				watched.watchers.delete(watchPath);
				if (watchPath.endsWith("status.json") || nestedEventSink) watchJob(job);
			});
			watcher.unref?.();
			watched.watchers.set(watchPath, watcher);
			return true;
		};
		watchPath(job.asyncDir);
		const statusPath = path.join(job.asyncDir, "status.json");
		const hadStatusWatcher = watched.watchers.has(statusPath);
		const statusWatched = watchPath(statusPath);
		if (statusWatched && !hadStatusWatcher) scheduleJobRefresh(job.asyncId);
		watchPath(path.join(job.asyncDir, "events.jsonl"));
		watchPath(path.join(job.asyncDir, EXTERNAL_JOB_BRIDGE_REQUEST_DIR));
		if (job.nestedRoute) watchPath(job.nestedRoute.eventSink);
		if (!statusWatched && active && !watched.retryTimer) {
			watched.retryTimer = setTimeout(() => {
				watched.retryTimer = undefined;
				const current = state.asyncJobs.get(job.asyncId);
				if (current) watchJob(current);
			}, WATCH_ATTACHMENT_RETRY_MS);
			watched.retryTimer.unref?.();
		} else if (statusWatched && watched.retryTimer) {
			clearTimeout(watched.retryTimer);
			watched.retryTimer = undefined;
		}
		if (watched.watchers.size > 0 || watched.retryTimer) jobWatchers.set(job.asyncId, watched);
		else jobWatchers.delete(job.asyncId);
	};

	const watchAsyncRoot = () => {
		if (!useNativeWatcher()) return;
		if (rootWatcher) return;
		try {
			rootWatcher = watch(resolveWatchPath(asyncDirRoot), (_event, file) => {
				const runDirName = file?.toString();
				for (const job of state.asyncJobs.values()) {
					if (jobWatchers.has(job.asyncId) || (runDirName && path.basename(job.asyncDir) !== runDirName)) continue;
					watchJob(job);
					if (jobWatchers.has(job.asyncId)) scheduleJobRefresh(job.asyncId);
				}
			});
			rootWatcher.on("error", () => {
				rootWatcher?.close();
				rootWatcher = undefined;
			});
			rootWatcher.unref?.();
		} catch {
			// The liveness sweep retries if the async root is not available yet.
		}
	};

	const ensurePoller = () => {
		watchAsyncRoot();
		if (state.poller) return;
		nextLivenessAt = Date.now() + livenessIntervalMs;
		state.poller = setInterval(() => {
			if (state.asyncJobs.size === 0) {
				rerenderLastWidget([]);
				if (state.poller) clearInterval(state.poller);
				state.poller = null;
				rootWatcher?.close();
				rootWatcher = undefined;
				return;
			}
			const now = Date.now();
			if (now >= nextLivenessAt) {
				nextLivenessAt = now + livenessIntervalMs;
				let widgetChanged = false;
				// A session reopened in this process takes its runs back from the session that replaced it.
				const owners = state.currentSessionId ? ownerSessionIds(state.currentSessionId) : undefined;
				for (const job of state.asyncJobs.values()) {
					if (owners && job.sessionId !== undefined && !owners.has(job.sessionId)) {
						forgetJob(job.asyncId);
						widgetChanged = true;
						continue;
					}
					watchJob(job);
					if (refreshJob(job)) widgetChanged = true;
				}
				if (widgetChanged) rerenderLastWidget();
			}
			if (runningJobIds.size > 0 && now >= nextWidgetAnimationAt) {
				nextWidgetAnimationAt = now + WIDGET_ANIMATION_INTERVAL_MS;
				requestLastWidgetRender();
			}
		}, Math.min(WIDGET_ANIMATION_INTERVAL_MS, livenessIntervalMs));
		state.poller.unref?.();
	};

	const handleStarted = (data: unknown) => {
		const info = data as AsyncStartedEvent;
		if (!info.id) return;
		if (typeof state.currentSessionId === "string" && info.sessionId !== state.currentSessionId) return;
		const now = Date.now();
		const asyncDir = info.asyncDir ?? path.join(asyncDirRoot, info.id);
		const rawAgents = info.agents?.length ? info.agents : info.chain && info.chain.length > 0 ? info.chain : info.agent ? [info.agent] : undefined;
		const validParallelGroups = normalizeParallelGroups(info.parallelGroups, Number.MAX_SAFE_INTEGER, info.chainStepCount ?? Number.MAX_SAFE_INTEGER);
		const firstGroup = validParallelGroups.find((group) => group.start === 0);
		const firstGroupCount = firstGroup?.count;
		const agents = firstGroupCount && firstGroupCount > 0
			? rawAgents?.slice(0, firstGroupCount)
			: rawAgents;
		const existingJob = state.asyncJobs.get(info.id);
		const sessionRoot = state.liveAsyncSessionRoots?.get(info.id) ?? existingJob?.sessionRoot;
		state.liveAsyncSessionRoots?.delete(info.id);
		externalJobBridgeRuns.delete(info.id);
		terminalPublications.delete(info.id);
		state.asyncJobs.set(info.id, {
			asyncId: info.id,
			asyncDir,
			...(typeof info.cwd === "string" ? { cwd: path.resolve(info.cwd) } : {}),
			...(sessionRoot ? { sessionRoot } : {}),
			status: "queued",
			pid: typeof info.pid === "number" ? info.pid : undefined,
			...(typeof info.sessionId === "string" ? { sessionId: info.sessionId } : {}),
			...(typeof info.completionOwnerId === "string" ? { completionOwnerId: info.completionOwnerId } : {}),
			mode: info.mode ?? (info.chain ? "chain" : "single"),
			description: info.goal ?? info.task,
			agents,
			chainStepCount: info.chainStepCount,
			parallelGroups: validParallelGroups,
			nestedRoute: info.nestedRoute,
			stepsTotal: firstGroupCount ?? agents?.length,
			hasParallelGroups: validParallelGroups.length > 0,
			activeParallelGroup: Boolean(firstGroupCount && firstGroupCount > 0),
			startedAt: now,
			updatedAt: now,
			timeoutMs: info.timeoutMs,
			deadlineAt: info.deadlineAt,
			turnBudget: info.turnBudget,
			parentWorkflowRunId: info.parentWorkflowRunId,
			workflowKey: info.workflowKey,
			...(info.mode === "workflow" && info.workflowGraph ? { workflowGraph: info.workflowGraph } : {}),
			controlEventCursor: 0,
		});
		const job = state.asyncJobs.get(info.id)!;
		rememberFleetJob(state, job);
		watchJob(job);
		scheduleJobRefresh(info.id, 0);
		ensurePoller();
		rerenderLastWidget();
	};

	const handleComplete = (data: unknown) => {
		const result = data as { id?: string; success?: boolean; state?: AsyncJobState["status"]; asyncDir?: string; sessionId?: string; stopped?: boolean };
		if (typeof state.currentSessionId === "string" && result.sessionId !== state.currentSessionId) return;
		const asyncId = result.id;
		if (!asyncId) return;
		const job = state.asyncJobs.get(asyncId);
		let nestedRefreshFailed = false;
		if (job) {
			job.status = result.state ?? (result.success ? "complete" : "failed");
			runningJobIds.delete(asyncId);
			job.stopped = result.stopped ?? job.stopped;
			job.updatedAt = Date.now();
			if (result.asyncDir && result.asyncDir !== job.asyncDir) {
				closeJobWatcher(asyncId);
				job.asyncDir = result.asyncDir;
				watchJob(job);
			}
			// Delivery can precede the first terminal status refresh. Remember its
			// settlement even when no pending publication has been observed yet.
			terminalPublications.set(asyncId, { pending: false });
			try {
				updateAsyncJobNestedProjection(job);
			} catch (error) {
				nestedRefreshFailed = true;
				console.error(`Failed to refresh nested async descendants for '${job.asyncDir}':`, error);
			}
		}
		if (job) rememberFleetJob(state, job);
		rerenderLastWidget();
		if (!nestedRefreshFailed && !hasLiveNestedDescendants(job?.nestedChildren)) scheduleCleanup(asyncId);
	};

	const dispose = () => {
		if (state.poller) clearInterval(state.poller);
		state.poller = null;
		rootWatcher?.close();
		rootWatcher = undefined;
		for (const asyncId of jobWatchers.keys()) closeJobWatcher(asyncId);
		for (const timer of refreshTimers.values()) clearTimeout(timer);
		refreshTimers.clear();
		if (widgetRerenderTimer) clearTimeout(widgetRerenderTimer);
		widgetRerenderTimer = undefined;
		runningJobIds.clear();
		externalJobBridgeRuns.clear();
		terminalPublications.clear();
		unreadableStatusRuns.clear();
		unverifiedRuns.clear();
		clearSupervisorNotices();
	};

	const resetJobs = (ctx?: ExtensionContext) => {
		dispose();
		state.statusProjectionSessionId = null;
		for (const timer of state.cleanupTimers.values()) clearTimeout(timer);
		state.cleanupTimers.clear();
		state.asyncJobs.clear();
		state.fleetJobs?.clear();
		state.foregroundControls?.clear();
		state.liveAsyncSessionRoots?.clear();
		state.lastForegroundControlId = null;
		state.resultFileCoalescer.clear();
		if (ctx?.hasUI) {
			state.lastUiContext = ctx;
			rerenderWidget(ctx, []);
		}
	};

	const restoreActiveJobs = (ctx?: ExtensionContext, observeStatus?: RawDrainStatusObserver) => {
		if (ctx?.hasUI) state.lastUiContext = ctx;
		state.statusProjectionSessionId = null;
		if (!state.currentSessionId) return;
		let runs: AsyncRunSummary[];
		const unreadable: Array<{ runId: string; asyncDir: string }> = [];
		try {
			// A workflow whose Pi exited is repaired here, in the session that owns it, which then delivers its notice.
			runs = listAsyncRuns(asyncDirRoot, {
				states: ["queued", "running"], sessionId: state.currentSessionId, resultsDir, kill: options.kill, now: options.now, adoptCompletionOwnerId: state.completionOwnerId,
				onUnreadableActiveRun: (runId, asyncDir) => unreadable.push({ runId, asyncDir }),
			}, observeStatus);
		} catch (error) {
			console.error(`Failed to restore active async jobs from '${asyncDirRoot}':`, error);
			return;
		}
		for (const run of runs) {
			const job = summaryToJob(run);
			state.asyncJobs.set(run.id, job);
			if (job.status === "running") runningJobIds.add(job.asyncId);
			rememberFleetJob(state, job);
			watchJob(job);
		}
		// An unreadable run may still be working: idle must not be reported until a read settles it.
		for (const { runId, asyncDir } of unreadable) {
			if (state.asyncJobs.has(runId)) continue;
			const job: AsyncJobState = { asyncId: runId, asyncDir, status: "running", sessionId: state.currentSessionId, updatedAt: Date.now() };
			try {
				job.controlEventCursor = restoredControlEventCursor(asyncDir);
			} catch {
				// An unsearchable run directory: refreshJob reads the cursor once the run is verified.
			}
			state.asyncJobs.set(runId, job);
			runningJobIds.add(runId);
			unverifiedRuns.add(runId);
			watchJob(job);
		}
		state.statusProjectionSessionId = state.currentSessionId;
		if (runs.length === 0 && unreadable.length === 0) return;
		ensurePoller();
		rerenderLastWidget();
	};

	return { ensurePoller, refreshWidget, handleStarted, handleComplete, resetJobs, restoreActiveJobs, dispose };
}
