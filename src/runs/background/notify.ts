/**
 * Async result files call this notifier directly and are deleted only after
 * `sendMessage()` accepts the notification. The event bus remains an
 * observation channel, not a delivery acknowledgement.
 */

import { statSync } from "node:fs";
import { debuglog } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildCompletionKey, markSeenWithTtl } from "./completion-dedupe.ts";
import {
	type CompletionBatchConfig,
	type CompletionBatcher,
	createCompletionBatcher,
	resolveCompletionBatchConfig,
} from "./completion-batcher.ts";
import { SUBAGENT_ASYNC_COMPLETE_EVENT, SUBAGENT_FOREGROUND_COMPLETE_EVENT, type ChildWatchdogProgress, type ChildWatchdogWarningSummary, type ParallelHandoffReference, type ScheduleOrigin, type SubagentState } from "../../shared/types.ts";
import { safeTerminalText } from "../../shared/display-text.ts";
import { COMPLETION_ACTION, type ParentWake } from "../../shared/parent-wake.ts";
import { resolveSubagentResultStatus } from "../../intercom/result-intercom.ts";
import { isUnexplainedProcessSignal } from "../shared/process-signal.ts";
import { capSummaryOutputs } from "../shared/single-output.ts";
import { formatParallelHandoffLines, parseParallelHandoffLines, readDeletedIgnoredFiles, readKeptBranches, type DeletedIgnoredFilesEntry, type KeptBranch } from "../shared/kept-branch-text.ts";
import type { ResultDeliveryOwnership } from "./result-delivery-ownership.ts";
import { describeWorkflowResume } from "../../workflows/workflow-resume-claim.ts";
import { isReusableWorkflowStopCause } from "../../workflows/workflow-stop-cause.ts";
import { isStaleExtensionContextError } from "../../shared/extension-context.ts";
import { currentRecordedPid } from "./boot-id.ts";
import { checkRecordedPidLiveness, isRecordedPid, type RecordedPid } from "./stale-run-reconciler.ts";

export interface SubagentNotifyChildOutput {
	workflowKey?: string;
	runId?: string;
	agent?: string;
	status: string;
	/** Latest detached revival of this failed child, e.g. `Revived → <run>: completed`. */
	revival?: string;
	savedOutputPath?: string;
	outputArtifactPath?: string;
	structuredOutputPath?: string;
	outputArtifactError?: RetainedPathError;
	structuredOutputError?: RetainedPathError;
	error?: string;
	preview: string;
	previewTruncated?: boolean;
	previewUnavailableReason?: string;
}

export type SubagentNotifyWatchdogBlocker = Pick<ChildWatchdogWarningSummary, "summary" | "addressed" | "stalemate"> & { agent: string };

export interface SubagentNotifyDetails {
	workflowReceiptPath?: string;
	asyncDir?: string;
	agent: string;
	status: "completed" | "failed" | "paused" | "stopped";
	source?: "async" | "foreground";
	taskInfo?: string;
	resultPreview: string;
	durationMs?: number;
	/** The finished run's id; for a workflow it equals workflowRunId. */
	runId?: string;
	workflowRunId?: string;
	/** What happens next to a workflow that Pi's exit or a runtime replacement stopped; decided once at delivery. */
	resumeNotice?: string;
	childRuns?: Array<{ runId: string; workflowKey?: string; agent?: string; status?: string }>;
	childOutputs?: SubagentNotifyChildOutput[];
	reconciledFromDetachedChild?: string;
	sessionLabel?: string;
	sessionValue?: string;
	handoffPath?: string;
	/** Branches worktree cleanup kept because their commits are on no other ref. */
	keptBranches?: KeptBranch[];
	/** Git-ignored files worktree cleanup deleted. */
	deletedIgnoredFiles?: DeletedIgnoredFilesEntry[];
	/** Present when a durable schedule launched the run. */
	scheduleOrigin?: ScheduleOrigin;
	watchdogBlockers?: SubagentNotifyWatchdogBlocker[];
}

export interface IncrementalChildCompletion {
	workflowRunId: string;
	childKey: string;
	childRunId?: string;
	outcome: "completed" | "failed" | "paused" | "stopped";
	outputReference?: string;
	error?: string;
	workflowRunning: boolean;
}

export interface CompletionNotification {
	[key: string]: unknown;
	id?: string | null;
	source?: "async" | "foreground";
	agent?: string | null;
	success?: boolean;
	summary?: string;
	exitCode?: number;
	state?: string;
	mode?: string;
	runId?: string | null;
	reconciledFromDetachedChild?: string;
	processSignal?: string | null;
	interrupted?: boolean;
	timedOut?: boolean;
	stopped?: boolean;
	turnBudgetExceeded?: boolean;
	results?: Array<{
		runId?: string;
		workflowKey?: string;
		agent?: string;
		status?: string;
		state?: string;
		revival?: string;
		success?: boolean;
		output?: string;
		error?: string;
		structuredOutput?: unknown;
		structuredOutputPath?: string;
		outputState?: "present" | "absent" | "unknown";
		outputReference?: string | { path?: string };
		savedOutputPath?: string;
		artifactPaths?: { outputPath?: string };
		outputSaveError?: string;
		artifactOutputSaveFailed?: true;
		detached?: boolean;
		exitCode?: number | null;
		processSignal?: string | null;
		interrupted?: boolean;
		timedOut?: boolean;
		stopped?: boolean;
		turnBudgetExceeded?: boolean;
		watchdog?: ChildWatchdogProgress;
	}>;
	watchdog?: ChildWatchdogProgress;
	timestamp?: number;
	durationMs?: number;
	cwd?: string;
	sessionFile?: string;
	shareUrl?: string;
	gistUrl?: string;
	shareError?: string;
	taskIndex?: number;
	totalTasks?: number;
	sessionId?: string | null;
	completionOwnerId?: string | null;
	triggerTurn?: boolean;
	/** True when an acknowledged grouped intercom relay already delivered this run. */
	intercomDelivered?: boolean;
	parallelHandoff?: ParallelHandoffReference;
	scheduleOrigin?: ScheduleOrigin;
	asyncDir?: string;
}

interface NotifyTimerApi {
	setTimeout(handler: () => void, delayMs: number): unknown;
	clearTimeout(handle: unknown): void;
}

export interface RegisterSubagentNotifyOptions {
	batchConfig?: CompletionBatchConfig;
	timers?: NotifyTimerApi;
	now?: () => number;
	ownership?: Pick<ResultDeliveryOwnership, "owns">;
	sendRegistry?: CompletionSendRegistry;
	/** What a waking notice and the silent-wake reminder tell the session to do. Defaults to the parent's wording. */
	actionText?: () => CompletionActionText;
}

export interface CompletionActionText {
	/** Starts the line that ends a waking notice, as in `Parent action: ...`. */
	label: string;
	completion: string;
	/** Used instead of `completion` while wakes are held after an abort. */
	held: string;
}

export interface CompletionNotifier {
	deliver(result: CompletionNotification): Promise<boolean>;
	/** True while a completion is batched, being sent, or accepted as a wake that Pi has not started yet. */
	hasPendingDelivery(): boolean;
	/** Releases a completion wake once Pi starts it (native message_start). */
	messageStarted(message: AgentMessage): void;
	/** After the user stopped the parent: appends, without a wake, the notices of wakes that have not started. Esc drops those with Pi's queue. */
	appendQueuedWakes(): void;
	/** At the end of a run that was not aborted: sends again the wakes Pi queued in the run and dropped with its queue, which it otherwise runs before the run ends. */
	resendDroppedWakes(): void;
	/** True while a wake Pi queued in a run has not started. A run that ends aborted leaves it in Pi's queue until a run starts. */
	hasWakesQueuedInRun(): boolean;
	/** Replaces a notice that Pi kept in its queue and delivers although appendQueuedWakes() has added it to the context, and gives one Pi delivers while wakes are held the held wording. */
	messageEnded(message: AgentMessage): { message: AgentMessage } | undefined;
	/** Adopts wakes a reloaded notifier left queued for the same session manager and session UUID. */
	bindSession(sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId"> & Partial<Pick<ExtensionContext["sessionManager"], "getBranch" | "getEntries" | "buildContextEntries">>): void;
	/** Unless the session is only reloading extensions, records the notices of wakes Pi never started in the session (resent on its next start) and drops the wakes. */
	sessionShutdown(reason: string | undefined): void;
	/** Send every batched completion now instead of waiting for its batch timer. */
	flush(): void;
	dispose(): void;
}

const CHILD_OUTPUT_PREVIEW_MAX_BYTES = 2_000;
// Up to eight previews ride on one workflow notice, and the parent reads the named file for the rest.
const FILED_CHILD_OUTPUT_PREVIEW_MAX_BYTES = 500;
const ERROR_LINE_MAX_BYTES = 300;
const CHILD_OUTPUT_PREVIEW_COUNT = 8;
const PREVIEW_TRUNCATION_MARKER = "...[preview truncated]";
const COMPLETION_SEND_TTL_MS = 10 * 60 * 1000;
const COMPLETION_SEND_REGISTRY_CAP = 4_096;
type CompletionChild = NonNullable<CompletionNotification["results"]>[number];
interface RetainedPathError { path: string; code?: string; message: string }
type RetainedPathProjection =
	| { status: "verified"; path: string }
	| { status: "unavailable" }
	| { status: "error"; error: RetainedPathError };

function truncateUtf8Head(value: string, maxBytes: number): { text: string; truncated: boolean } {
	const bytes = Buffer.from(value, "utf8");
	if (bytes.length <= maxBytes) return { text: value, truncated: false };
	const markerBytes = Buffer.byteLength(PREVIEW_TRUNCATION_MARKER, "utf8");
	const contentBytes = Math.max(0, maxBytes - markerBytes);
	let end = contentBytes;
	while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
	return {
		text: `${bytes.subarray(0, end).toString("utf8")}${PREVIEW_TRUNCATION_MARKER}`,
		truncated: true,
	};
}

function boundedSafeText(value: string, maxBytes = 1_024): string {
	return truncateUtf8Head(safeTerminalText(value).replace(/\n/g, "\\n"), maxBytes).text;
}

function outputPathFromReference(value: CompletionChild["outputReference"]): string | undefined {
	if (typeof value === "string" && value.trim()) return value.trim();
	if (value && typeof value === "object" && typeof value.path === "string" && value.path.trim()) return value.path.trim();
	return undefined;
}

function childSavedOutputPath(child: CompletionChild): string | undefined {
	return outputPathFromReference(child.outputReference);
}

function nonemptyPath(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function retainedChildPath(value: unknown, producerConfirmed = false): RetainedPathProjection {
	const path = nonemptyPath(value);
	if (!path) return { status: "unavailable" };
	if (producerConfirmed) return { status: "verified", path };
	try {
		return statSync(path).isFile() ? { status: "verified", path } : { status: "unavailable" };
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
		if (code === "ENOENT" || code === "ENOTDIR") return { status: "unavailable" };
		return { status: "error", error: { path, ...(code ? { code } : {}), message: error instanceof Error ? error.message : String(error) } };
	}
}

function formatRetainedPathError(label: string, error: RetainedPathError): string {
	return `  ${label} verification failed: stat ${error.code ? boundedSafeText(error.code, 32) : "unknown"}; path=${boundedSafeText(error.path, 384)}; ${boundedSafeText(error.message, 512)}`;
}

function childStatus(child: CompletionChild, workflowState?: string): string {
	const knownStatus = child.status === "complete"
		? "completed"
		: child.status === "running" || child.status === "completed" || child.status === "failed" || child.status === "paused" || child.status === "stopped" || child.status === "detached"
			? child.status
		: undefined;
	if (knownStatus) return knownStatus;
	return resolveSubagentResultStatus({
		success: child.success,
		state: child.state ?? (child.success === undefined ? workflowState : undefined),
		interrupted: child.interrupted,
		detached: child.detached,
		processSignal: child.processSignal,
		timedOut: child.timedOut,
		stopped: child.stopped,
		turnBudgetExceeded: child.turnBudgetExceeded,
		exitCode: typeof child.exitCode === "number" ? child.exitCode : undefined,
	});
}

function structuredOutputText(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	try {
		const serialized = JSON.stringify(value, null, 2);
		return typeof serialized === "string" ? serialized : undefined;
	} catch {
		return undefined;
	}
}

function isDegenerateOutput(text: string): boolean {
	return !text.trim() || text.trim() === "</think>";
}

function firstErrorLine(error: unknown): string | undefined {
	if (typeof error !== "string") return undefined;
	const line = error.split("\n").find((part) => part.trim())?.trim();
	return line ? boundedSafeText(line, ERROR_LINE_MAX_BYTES) : undefined;
}

function childInlinePreview(child: CompletionChild, textInFile = false): { preview?: string; truncated?: boolean; unavailableReason?: string } {
	const output = typeof child.output === "string" ? child.output : "";
	const outputReference = childSavedOutputPath(child);
	const referenceOnly = Boolean(outputReference && output.trim().startsWith("Output saved to:"));
	const textAbsent = child.outputState === "absent" || referenceOnly;
	const structuredText = textAbsent || isDegenerateOutput(output) ? structuredOutputText(child.structuredOutput) : undefined;
	const raw = structuredText ?? (textAbsent ? undefined : output);
	if (!raw?.trim()) {
		return { unavailableReason: referenceOnly ? "saved output is file-only" : "no safe inline output" };
	}
	const safe = safeTerminalText(raw);
	if (!safe.trim()) return { unavailableReason: "no safe inline output" };
	const bounded = truncateUtf8Head(safe, textInFile && structuredText === undefined ? FILED_CHILD_OUTPUT_PREVIEW_MAX_BYTES : CHILD_OUTPUT_PREVIEW_MAX_BYTES);
	return { preview: bounded.text, ...(bounded.truncated ? { truncated: true } : {}) };
}

function formatChildOutputBlock(children: SubagentNotifyChildOutput[] | undefined): string | undefined {
	if (!children?.length) return undefined;
	const lines = ["Child outputs:"];
	for (let index = 0; index < children.length; index++) {
		const child = children[index]!;
		const key = child.workflowKey ? boundedSafeText(child.workflowKey) : "unavailable";
		const runId = child.runId ? boundedSafeText(child.runId) : "unavailable";
		const status = boundedSafeText(child.status) || "unavailable";
		lines.push(`- key=${key} run=${runId} status=${status}`);
		if (child.revival) lines.push(`  ${boundedSafeText(child.revival)}`);
		lines.push(`  Saved output: ${child.savedOutputPath ? boundedSafeText(child.savedOutputPath) : "unavailable"}`);
		if (child.outputArtifactPath) lines.push(`  Output artifact (retention-managed): ${boundedSafeText(child.outputArtifactPath)}`);
		if (child.structuredOutputPath) lines.push(`  Structured output (retention-managed): ${boundedSafeText(child.structuredOutputPath)}`);
		if (child.outputArtifactError) lines.push(formatRetainedPathError("Output artifact", child.outputArtifactError));
		if (child.structuredOutputError) lines.push(formatRetainedPathError("Structured output", child.structuredOutputError));
		if (child.error) lines.push(`  Error: ${child.error}`);
		if (child.previewTruncated && !child.savedOutputPath && !child.outputArtifactPath) lines.push("  Full output unavailable");
		if (index >= CHILD_OUTPUT_PREVIEW_COUNT) {
			lines.push("  Preview: unavailable (notice preview budget exceeded)");
			continue;
		}
		if (!child.preview) {
			lines.push(`  Preview: unavailable (${child.previewUnavailableReason ?? "no safe inline output"})`);
			continue;
		}
		lines.push("  Preview:");
		for (const line of child.preview.split("\n")) lines.push(`    | ${line}`);
	}
	if (children.length > CHILD_OUTPUT_PREVIEW_COUNT) {
		lines.push(`- ${children.length - CHILD_OUTPUT_PREVIEW_COUNT} additional child preview(s) omitted by notice budget; child run metadata is retained below.`);
	}
	return lines.join("\n");
}

function formatResultPreview(details: SubagentNotifyDetails): string {
	const summary = details.resultPreview.trim() ? details.resultPreview : "(no output)";
	const childOutputs = formatChildOutputBlock(details.childOutputs);
	return childOutputs ? `${summary}\n\n${childOutputs}` : summary;
}

function formatSessionLine(details: SubagentNotifyDetails): string | undefined {
	if (!details.sessionValue) return undefined;
	return details.sessionLabel ? `${details.sessionLabel}: ${details.sessionValue}` : details.sessionValue;
}

function formatChildRun(child: { runId: string; workflowKey?: string; agent?: string; status?: string }): string {
	const label = child.workflowKey ?? child.agent;
	const status = child.status ? ` (${child.status})` : "";
	return `${label ? `${label}=` : ""}${child.runId}${status}`;
}

function formatCorrelationLines(details: SubagentNotifyDetails): string[] {
	return [
		details.asyncDir ? `Retention-managed async directory: ${boundedSafeText(details.asyncDir)}` : undefined,
		details.workflowRunId ? `Workflow run: ${details.workflowRunId}` : undefined,
		details.resumeNotice,
		details.childRuns?.length ? `Child runs: ${details.childRuns.map(formatChildRun).join(", ")}` : undefined,
		details.reconciledFromDetachedChild ? `Reconciled detached child: ${details.reconciledFromDetachedChild}` : undefined,
	].filter((line): line is string => line !== undefined);
}

// The forms of describeWorkflowResume, so a re-render keeps the line out of the result preview.
const RESUME_NOTICE_PREFIXES = ["Auto-resumed as ", "Resumed as ", "Relaunched as ", "Not auto-resumed: ", "Resume by hand: ", "Relaunch it by hand with "];
const WATCHDOG_BLOCKERS_HEADING = "Watchdog blockers:";

function formatWatchdogBlockerLines(details: SubagentNotifyDetails): string[] {
	if (!details.watchdogBlockers?.length) return [];
	return [WATCHDOG_BLOCKERS_HEADING, ...details.watchdogBlockers.map((blocker) => `- ${blocker.agent}: ${blocker.summary} (${blocker.stalemate ? "stalemate" : blocker.addressed ? "addressed" : "unaddressed"})`)];
}

// A stalemate blocker parses back as unaddressed; acceptance treats both as unresolved.
function parseWatchdogBlockerLines(lines: string[]): SubagentNotifyWatchdogBlocker[] {
	const blockers: SubagentNotifyWatchdogBlocker[] = [];
	for (const line of lines) {
		const match = line.match(/^- (.+?): (.+) \((addressed|unaddressed|stalemate)\)$/);
		if (!match) break;
		blockers.push({ agent: match[1]!, summary: match[2]!, addressed: match[3] === "addressed", stalemate: match[3] === "stalemate" });
	}
	return blockers;
}

export function formatSingleCompletion(details: SubagentNotifyDetails): string {
	const sessionLine = formatSessionLine(details);
	const correlationLines = formatCorrelationLines(details);
	const watchdogLines = formatWatchdogBlockerLines(details);
	const taskKind = details.source === "foreground" ? "Detached foreground task" : "Background task";
	const scheduleLine = details.scheduleOrigin
		? `Scheduled run from **${details.scheduleOrigin.name ?? details.scheduleOrigin.id}** (schedule ${details.scheduleOrigin.id}).`
		: undefined;
	return [
		`${taskKind} ${details.status}: **${details.agent}**${details.taskInfo ?? ""}`,
		details.workflowReceiptPath ? `Workflow receipt: ${details.workflowReceiptPath}` : undefined,
		"",
		scheduleLine,
		scheduleLine ? "" : undefined,
		formatResultPreview(details),
		...(watchdogLines.length ? ["", ...watchdogLines] : []),
		details.handoffPath ? "" : undefined,
		...(details.handoffPath ? formatParallelHandoffLines(details.handoffPath, details) : []),
		correlationLines.length && !details.handoffPath ? "" : undefined,
		...correlationLines,
		sessionLine ? "" : undefined,
		sessionLine,
	]
		.filter((line) => line !== undefined)
		.join("\n");
}

export function scheduledCompletionTriggersTurn(origin: ScheduleOrigin | undefined, outcome: string): boolean {
	return !(origin?.quiet === true && outcome === "completed");
}

export function formatIncrementalChildCompletion(child: IncrementalChildCompletion): string {
	const statusText = child.outcome === "completed" ? "completed"
		: child.outcome === "failed" ? "failed"
			: child.outcome === "paused" ? "paused (needs attention)"
				: "stopped";
	const workflowStatus = child.workflowRunning ? "workflow still running" : "workflow finished";
	return [
		`Workflow child ${statusText}: **${child.childKey}**`,
		`Workflow run: ${child.workflowRunId}`,
		...(child.childRunId ? [`Child run: ${child.childRunId}`] : []),
		...(child.outputReference ? [`Output: ${child.outputReference}`] : []),
		...(child.error ? [`Error: ${child.error}`] : []),
		`Status: ${workflowStatus}`,
	].join("\n");
}

export function parseSubagentNotifyContent(content: string): SubagentNotifyDetails | undefined {
	const lines = content.split("\n");
	const match = (lines[0] ?? "").match(/^(Background task|Detached foreground task) (completed|failed|paused|stopped): \*\*(.+?)\*\*(?:\s+(\([^)]*\)))?$/);
	if (!match) return undefined;
	// Only the header slot before the blank separator can carry a receipt.
	// Identical lines anywhere in model output remain preview text.
	const receiptHeader = lines[1]?.startsWith("Workflow receipt: ") && lines[2] === "";
	const workflowReceiptPath = receiptHeader ? lines[1]!.slice("Workflow receipt: ".length) : undefined;
	let body = lines.slice(receiptHeader ? 3 : 2);
	// Restore the schedule origin so a re-rendered notice keeps its attribution and
	// does not fold the line into the result preview.
	const scheduleMatch = (body[0] ?? "").match(/^Scheduled run from \*\*(.+?)\*\* \(schedule (.+?)\)\.$/);
	let parsedScheduleOrigin: ScheduleOrigin | undefined;
	if (scheduleMatch) {
		const label = scheduleMatch[1]!;
		const id = scheduleMatch[2]!;
		parsedScheduleOrigin = { id, ...(label === id ? {} : { name: label }) };
		body = body.slice(body[1]?.trim() === "" ? 2 : 1);
	}
	let sessionIndex = -1;
	for (let i = body.length - 1; i >= 1; i--) {
		if (body[i - 1]?.trim() === "" && /^(Session|Session file|Session share error):\s+/.test(body[i]!)) {
			sessionIndex = i;
			break;
		}
	}
	const sessionLine = sessionIndex >= 0 ? body[sessionIndex] : undefined;
	const handoffIndex = body.findIndex((line) => line.startsWith("Parallel handoff: "));
	const workflowRunIndex = body.findIndex((line) => line.startsWith("Workflow run: "));
	const childRunsIndex = body.findIndex((line) => line.startsWith("Child runs: "));
	const reconciledIndex = body.findIndex((line) => line.startsWith("Reconciled detached child: "));
	// Only the slot right after `Workflow run:` carries the resume line; the same text elsewhere is output.
	const resumeNoticeLine = workflowRunIndex >= 0 ? body[workflowRunIndex + 1] : undefined;
	const resumeNotice = resumeNoticeLine && RESUME_NOTICE_PREFIXES.some((prefix) => resumeNoticeLine.startsWith(prefix)) ? resumeNoticeLine : undefined;
	const watchdogIndex = body.findIndex((line) => line === WATCHDOG_BLOCKERS_HEADING);
	const watchdogBlockers = watchdogIndex >= 0 ? parseWatchdogBlockerLines(body.slice(watchdogIndex + 1)) : [];
	const metadataIndexes = [sessionIndex, handoffIndex, workflowRunIndex, childRunsIndex, reconciledIndex, watchdogIndex].filter((index) => index >= 0);
	const firstMetadataIndex = metadataIndexes.length ? Math.min(...metadataIndexes) : body.length;
	const resultEnd = firstMetadataIndex > 0 && body[firstMetadataIndex - 1]?.trim() === "" ? firstMetadataIndex - 1 : firstMetadataIndex;
	const resultPreview = body.slice(0, resultEnd).join("\n").trim() || "(no output)";
	const handoffPath = handoffIndex >= 0 ? body[handoffIndex]!.slice("Parallel handoff: ".length).trim() : undefined;
	const { keptBranches, deletedIgnoredFiles } = parseParallelHandoffLines(handoffIndex >= 0 ? body.slice(handoffIndex + 1) : []);
	const workflowRunId = workflowRunIndex >= 0 ? body[workflowRunIndex]!.slice("Workflow run: ".length).trim() : undefined;
	const childRuns = childRunsIndex >= 0
		? body[childRunsIndex]!.slice("Child runs: ".length).split(", ").map((part) => {
			const trimmed = part.trim();
			const statusMatch = trimmed.match(/^(.*?)(?: \(([^)]*)\))?$/);
			const raw = statusMatch?.[1] ?? trimmed;
			const separator = raw.indexOf("=");
			return separator >= 0
				? { workflowKey: raw.slice(0, separator), runId: raw.slice(separator + 1), ...(statusMatch?.[2] ? { status: statusMatch[2] } : {}) }
				: { runId: raw, ...(statusMatch?.[2] ? { status: statusMatch[2] } : {}) };
		}).filter((child) => child.runId)
		: undefined;
	const reconciledFromDetachedChild = reconciledIndex >= 0 ? body[reconciledIndex]!.slice("Reconciled detached child: ".length).trim() : undefined;
	let sessionLabel: string | undefined;
	let sessionValue: string | undefined;
	if (sessionLine) {
		const separator = sessionLine.indexOf(":");
		sessionLabel = sessionLine.slice(0, separator).toLowerCase();
		sessionValue = sessionLine.slice(separator + 1).trim();
	}
	return {
		agent: match[3]!,
		status: match[2] as SubagentNotifyDetails["status"],
		...(match[1] === "Detached foreground task" ? { source: "foreground" as const } : {}),
		...(match[4] ? { taskInfo: match[4] } : {}),
		...(parsedScheduleOrigin ? { scheduleOrigin: parsedScheduleOrigin } : {}),
		...(workflowReceiptPath ? { workflowReceiptPath } : {}),
		resultPreview,
		...(handoffPath ? { handoffPath } : {}),
		...(keptBranches.length ? { keptBranches } : {}),
		...(deletedIgnoredFiles.length ? { deletedIgnoredFiles } : {}),
		...(workflowRunId ? { workflowRunId } : {}),
		...(resumeNotice ? { resumeNotice } : {}),
		...(childRuns?.length ? { childRuns } : {}),
		...(reconciledFromDetachedChild ? { reconciledFromDetachedChild } : {}),
		...(watchdogBlockers.length ? { watchdogBlockers } : {}),
		...(sessionLabel && sessionValue ? { sessionLabel, sessionValue } : {}),
	};
}

export function formatGroupedCompletion(details: SubagentNotifyDetails[]): string {
	const header = `Background tasks completed (${details.length}): ${details.map((d) => `**${d.agent}**${d.taskInfo ?? ""}`).join(", ")}`;
	const blocks: string[] = [header, ""];
	for (let index = 0; index < details.length; index++) {
		const detail = details[index];
		if (!detail) continue;
		const sessionLine = formatSessionLine(detail);
		blocks.push(`${index + 1}. ${detail.agent}${detail.taskInfo ?? ""}${detail.scheduleOrigin ? ` — scheduled run from ${detail.scheduleOrigin.name ?? detail.scheduleOrigin.id} (schedule ${detail.scheduleOrigin.id})` : ""}`);
		if (detail.workflowReceiptPath) blocks.push(`Workflow receipt: ${detail.workflowReceiptPath}`);
		blocks.push(formatResultPreview(detail));
		blocks.push(...formatWatchdogBlockerLines(detail));
		if (detail.handoffPath) blocks.push(...formatParallelHandoffLines(detail.handoffPath, detail));
		blocks.push(...formatCorrelationLines(detail));
		if (sessionLine) blocks.push(sessionLine);
		blocks.push("");
	}
	return blocks.join("\n").trimEnd();
}

const notificationDebug = debuglog("pi-subagents-notify");
type TraceIdentity = Pick<CompletionNotification, "id" | "runId" | "source">;
type NotificationReason = "disposed" | "missing_session" | "foreground_session_mismatch" | "not_owned"
	| "intercom_delivered" | "deduped_ttl" | "deduped_pending" | "batch_deferred"
	| "emit_foreground_session_mismatch" | "emit_not_owned" | "send_joined" | "send_accepted" | "send_failed" | "dispose_pending"
	| "shutdown_persisted" | "shutdown_persist_failed" | "replayed";

// Slice before sanitizing: diagnostic work and each identity are bounded even for
// malformed result metadata. Never include task/output, paths, or error bodies.
function traceIdentity(result: TraceIdentity): TraceIdentity {
	const identity = (value: unknown) => typeof value === "string"
		? value.slice(0, 128).replace(/[^a-zA-Z0-9_.:-]/g, "_") : undefined;
	return { id: identity(result.id), runId: identity(result.runId), source: result.source === "foreground" ? "foreground" : "async" };
}

function traceNotification(reason: NotificationReason, result?: TraceIdentity): void {
	if (!notificationDebug.enabled) return;
	try {
		notificationDebug("%s", JSON.stringify({ reason, ...(result ? traceIdentity(result) : {}) }));
	} catch {
		// Diagnostics must never change delivery acknowledgement.
	}
}

interface PendingCompletion {
	trace?: TraceIdentity;
	key: string;
	details: SubagentNotifyDetails;
	sessionId: string;
	completionOwnerId: unknown;
	triggerTurn: boolean;
	resolve(accepted: boolean): void;
}

export interface CompletionSendClaim {
	owned: boolean;
	outcome: Promise<boolean>;
	settle?(accepted: boolean): void;
}

export interface CompletionSendRegistry {
	claim(key: string, now: number): CompletionSendClaim;
}

interface CompletionSendEntry {
	outcome: Promise<boolean>;
	resolve(accepted: boolean): void;
	deliveredAt?: number;
}

/** A fresh registry is injectable so tests and separately scoped runtimes stay isolated. */
export function createCompletionSendRegistry(
	ttlMs = COMPLETION_SEND_TTL_MS,
	cap = COMPLETION_SEND_REGISTRY_CAP,
): CompletionSendRegistry {
	const entries = new Map<string, CompletionSendEntry>();
	const prune = (now: number) => {
		for (const [key, entry] of entries) {
			if (entry.deliveredAt !== undefined && now - entry.deliveredAt > ttlMs) entries.delete(key);
		}
		if (entries.size <= cap) return;
		for (const [key, entry] of entries) {
			if (entries.size <= cap) break;
			if (entry.deliveredAt !== undefined) entries.delete(key);
		}
	};
	return {
		claim(key, now) {
			prune(now);
			const existing = entries.get(key);
			if (existing) return { owned: false, outcome: existing.outcome };
			let resolve!: (accepted: boolean) => void;
			const entry: CompletionSendEntry = {
				outcome: new Promise<boolean>((settle) => { resolve = settle; }),
				resolve: (accepted) => resolve(accepted),
			};
			entries.set(key, entry);
			return {
				owned: true,
				outcome: entry.outcome,
				settle(accepted) {
					if (entries.get(key) !== entry) return;
					if (accepted) {
						entry.deliveredAt = now;
						prune(now);
					} else {
						entries.delete(key);
					}
					entry.resolve(accepted);
				},
			};
		},
	};
}

const completionSendRegistrySymbol = Symbol.for("pi-subagents.completion-send-registry.v1");
const processGlobal = globalThis as typeof globalThis & { [completionSendRegistrySymbol]?: CompletionSendRegistry };
const processCompletionSendRegistry = processGlobal[completionSendRegistrySymbol]
	?? (processGlobal[completionSendRegistrySymbol] = createCompletionSendRegistry());

// Reload replaces extension instances, not Pi's session manager or queued wakes.
// A manager can change sessions; retain wakes only while its UUID is unchanged.
// `replay` holds the recorded notices a first bind owes until its deferred resend runs, so a reload before then still sends them.
type QueuedWakes = { sessionId: string; wakes: string[]; unansweredCompletions: Map<string, { reminded: boolean }>; notices?: Map<string, SubagentNotifyMessage>; replay?: SubagentNotifyMessage[] };
type SubagentNotifyMessage = { customType: "subagent-notify"; content: string; display: boolean; details: { runs: NotifyRunDetails[] } };
const queuedWakesSymbol = Symbol.for("pi-subagents.queued-completion-wakes.v2");
const wakeGlobal = globalThis as typeof globalThis & { [queuedWakesSymbol]?: WeakMap<object, QueuedWakes> };
const queuedWakes = wakeGlobal[queuedWakesSymbol] ?? (wakeGlobal[queuedWakesSymbol] = new WeakMap<object, QueuedWakes>());

type NotifyRunDetails = Omit<SubagentNotifyDetails, "resultPreview" | "childOutputs"> & {
	childOutputs?: Array<Omit<SubagentNotifyChildOutput, "preview" | "previewTruncated" | "previewUnavailableReason">>;
};

function notifyRunDetails({ resultPreview: _preview, childOutputs, ...run }: SubagentNotifyDetails): NotifyRunDetails {
	return {
		...run,
		...(childOutputs ? { childOutputs: childOutputs.map(({ preview: _childPreview, previewTruncated: _truncated, previewUnavailableReason: _reason, ...child }) => child) } : {}),
	};
}

/**
 * Session entry holding a notice whose wake Pi has not started. Recorded with its Pi process as soon as
 * Pi queues the wake, since a crash drops Pi's queue with no shutdown, and again without one at shutdown.
 */
export const PENDING_NOTICE_ENTRY = "subagent-notify-pending";
// A queue-time entry also names the session it was queued in: /fork or /tree can copy or keep it without the
// notice that started after it, so it counts only in that session and while no branch of it carries the notice.
type PendingNoticeEntry = { message: SubagentNotifyMessage; owner?: RecordedPid; sessionId?: string };
type NotifyEntry = { type: string; customType?: string; content?: unknown; data?: unknown; timestamp?: string };
type NotifySession = { getSessionId(): string; getBranch(): unknown[]; getEntries(): unknown[] };

// Another live Pi process still holds that wake in its queue; its own shutdown or crash hands the notice on.
function queuedElsewhere(owner: unknown): boolean {
	return isRecordedPid(owner) && owner.pid !== process.pid && checkRecordedPidLiveness(owner) !== "dead";
}

const isNotice = (entry: NotifyEntry): entry is NotifyEntry & { content: string } =>
	entry.type === "custom_message" && entry.customType === "subagent-notify" && typeof entry.content === "string";

/** Pending notices on the active branch that no Pi delivered and no other live Pi process still queues. */
export function unreplayedPendingNotices(session: NotifySession): SubagentNotifyMessage[] {
	const sessionId = session.getSessionId();
	const entries = session.getBranch() as NotifyEntry[];
	const started = new Set((session.getEntries() as NotifyEntry[]).filter(isNotice).map(recordedContent));
	const pending = new Map<string, PendingNoticeEntry>();
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === PENDING_NOTICE_ENTRY) {
			const data = entry.data as Partial<PendingNoticeEntry> | undefined;
			const message = data?.message;
			if (message?.customType !== "subagent-notify" || typeof message.content !== "string") continue;
			if (data?.owner !== undefined && (data.sessionId !== sessionId || started.has(message.content))) continue;
			pending.set(message.content, { message, owner: data?.owner });
		} else if (isNotice(entry)) {
			pending.delete(recordedContent(entry));
		}
	}
	return [...pending.values()].filter((entry) => !queuedElsewhere(entry.owner)).map((entry) => entry.message);
}

const HELD_COMPLETION_ACTION = "The user stopped the parent turn. Report these results at the user's next prompt and do not resume the stopped task unless asked.";
const PARENT_ACTION_TEXT: CompletionActionText = { label: "Parent action", completion: COMPLETION_ACTION, held: HELD_COMPLETION_ACTION };
const ALREADY_ADDED = "This background result was already added to the conversation when the user stopped the parent turn.";
const swapAction = (content: string, from: string, to: string): string => content.endsWith(from) ? content.slice(0, -from.length) + to : content;
// A notice appended after a stop ends with the held action, but was recorded with the usual one.
const recordedContent = (notice: { content: string }): string => swapAction(notice.content, HELD_COMPLETION_ACTION, COMPLETION_ACTION);

function sendCompletion(pi: Pick<ParentWake, "sendMessage" | "isHeld"> & Partial<Pick<ParentWake, "isIdle">>, items: PendingCompletion[], unstartedWakes: string[], unansweredCompletions: Map<string, { reminded: boolean }>, updateSettleSubscription: () => void, queuedNotices: Map<string, SubagentNotifyMessage>, recordQueuedNotice: (message: SubagentNotifyMessage, queuedInRun: boolean) => void, action: CompletionActionText): boolean {
	if (items.length === 0) return true;
	const details = items.map((item) => item.details);
	const triggerTurn = items.some((item) => item.triggerTurn);
	const formatted = details.length === 1 ? formatSingleCompletion(details[0]!) : formatGroupedCompletion(details);
	const held = pi.isHeld();
	const content = triggerTurn ? `${formatted}\n\n${action.label}: ${held ? action.held : action.completion}` : formatted;
	const display = details.some((detail) => detail.source === "foreground" || detail.status !== "completed" || detail.scheduleOrigin !== undefined);
	// A held notice starts no wake, so the silent-wake reminder must not later tell the model to resume the stopped task.
	const tracked = triggerTurn && !held;
	const message: SubagentNotifyMessage = {
		customType: "subagent-notify",
		content,
		display,
		// Pi does not send details to the model. Hosts match runs by id; the text previews stay in content only.
		details: { runs: details.map(notifyRunDetails) },
	};
	// Pi can queue an accepted wake behind the current turn or past agent_settled.
	// Recorded before sending in case Pi starts the message synchronously.
	if (tracked) {
		unstartedWakes.push(content);
		queuedNotices.set(content, message);
		unansweredCompletions.set(content, { reminded: false });
		updateSettleSubscription();
	}
	try {
		const queuedInRun = pi.isIdle?.() === false;
		const appended = pi.sendMessage(message, { triggerTurn });
		// A notice only appended (held, or joining another extension's starting wake) gets no message_start.
		if (appended && tracked) unstartedWakes.splice(unstartedWakes.lastIndexOf(content), 1);
		if (tracked && !unstartedWakes.includes(content)) queuedNotices.delete(content);
		else if (tracked) recordQueuedNotice(message, queuedInRun);
		return true;
	} catch {
		if (tracked) {
			unstartedWakes.splice(unstartedWakes.lastIndexOf(content), 1);
			if (!unstartedWakes.includes(content)) queuedNotices.delete(content);
			unansweredCompletions.delete(content);
			updateSettleSubscription();
		}
		return false;
	}
}

function completionBatchKey(result: CompletionNotification): string {
	const sessionId = typeof result.sessionId === "string" ? result.sessionId.trim() : "";
	if (sessionId) return `session:${sessionId}`;
	const cwd = typeof result.cwd === "string" ? result.cwd.trim() : "";
	return cwd ? `cwd:${cwd}` : "unknown";
}

export function buildCompletionDetails(result: CompletionNotification): SubagentNotifyDetails {
	const agent = result.agent ?? "unknown";
	const isWorkflow = result.mode === "workflow" || agent === "workflow";
	const summary = typeof result.summary === "string" ? result.summary : "";
	// A workflow that ends stops the children still running; their stops do not change the workflow's own outcome.
	const workflowEnded = isWorkflow && (result.state === "failed" || result.state === "complete");
	const stopped = result.stopped === true
		|| result.state === "stopped"
		|| (result.success !== true && result.exitCode !== 0 && isUnexplainedProcessSignal(result))
		|| !workflowEnded && result.results?.some((child) => child.stopped === true
			|| child.status === "stopped"
			|| (child.success !== true && child.exitCode !== 0 && isUnexplainedProcessSignal(child))) === true;
	const paused = !stopped && !result.success && (
		result.exitCode === 0
		|| result.state === "paused"
		|| result.interrupted === true
		|| summary.startsWith("Paused after interrupt.")
	);
	const status = stopped ? "stopped" : paused ? "paused" : result.success ? "completed" : "failed";
	const runningChildren = isWorkflow ? result.results?.filter((child) => childStatus(child) === "running").length ?? 0 : 0;
	const taskInfo = runningChildren > 0
		? ` (${status === "completed" ? "dispatch complete; " : ""}${runningChildren} ${runningChildren === 1 ? "child" : "children"} running or uncollected)`
		: result.taskIndex !== undefined && result.totalTasks !== undefined
			? ` (${result.taskIndex + 1}/${result.totalTasks})`
			: undefined;

	const parallelHandoff = result.parallelHandoff && typeof result.parallelHandoff === "object"
		? result.parallelHandoff as { path?: unknown; keptBranches?: unknown; deletedIgnoredFiles?: unknown }
		: undefined;
	const handoffPath = typeof parallelHandoff?.path === "string" ? parallelHandoff.path : undefined;
	const keptBranches = readKeptBranches(parallelHandoff?.keptBranches);
	const deletedIgnoredFiles = readDeletedIgnoredFiles(parallelHandoff?.deletedIgnoredFiles);
	const receipt = result.workflowReceipt;
	const receiptPath = receipt && typeof receipt === "object" && !Array.isArray(receipt)
		? (receipt as Record<string, unknown>).path : undefined;
	const workflowReceiptPath = typeof receiptPath === "string" && receiptPath ? receiptPath : undefined;
	const rawRunId = typeof result.runId === "string" ? result.runId : typeof result.id === "string" ? result.id : undefined;
	const workflowRunId = isWorkflow && rawRunId ? rawRunId : undefined;
	const directChild = !workflowRunId && result.results?.length === 1 ? result.results[0]! : undefined;
	const directStructuredPreview = directChild
		? childInlinePreview(directChild).preview
		: undefined;
	const directSummary = summary.trim();
	const directAgent = typeof directChild?.agent === "string" ? directChild.agent : agent;
	const directSummaryBody = directAgent && summary.trimStart().startsWith(`${directAgent}:\n`)
		? summary.trimStart().slice(directAgent.length + 2)
		: directSummary;
	const directDegenerateSummary = directChild
		&& isDegenerateOutput(typeof directChild.output === "string" ? directChild.output : "")
		&& isDegenerateOutput(directSummaryBody)
		&& structuredOutputText(directChild.structuredOutput) !== undefined;
	const directNoOutputSummary = directChild && (!directSummary
		|| directSummary === "(no output)"
		|| (directAgent && directSummary === `${directAgent}:\n(no output)`));
	const outputPreview = directStructuredPreview && (directNoOutputSummary || directDegenerateSummary)
		? `Structured output:\n${directStructuredPreview}`
		: capSummaryOutputs(summary, result.results);
	// A failed child that produced output reports that output as its summary, so its error needs its own line.
	const errorSources = status === "completed" ? [] : [
		{ agent: undefined, error: result.error },
		...(workflowRunId ? [] : result.results ?? []).filter((child) => child.success !== true).map((child) => ({ agent: child.agent, error: child.error })),
	];
	const errorLines = [...new Set(errorSources.flatMap(({ agent: errorAgent, error }) => {
		const line = firstErrorLine(error);
		return line && !outputPreview.includes(line) ? [`Error${errorAgent && (result.results?.length ?? 0) > 1 ? ` (${errorAgent})` : ""}: ${line}`] : [];
	}))];
	const resultPreview = errorLines.length ? `${errorLines.join("\n")}\n\n${outputPreview}` : outputPreview;
	const childRuns = result.results?.flatMap((child) => {
		const runId = typeof child.runId === "string" && child.runId.trim() ? child.runId.trim() : undefined;
		const workflowKey = typeof child.workflowKey === "string" && child.workflowKey.trim() ? child.workflowKey.trim() : undefined;
		if (!runId && (!workflowRunId || !workflowKey)) return [];
		return [{
			runId: runId ?? "unavailable",
			...(workflowKey ? { workflowKey } : {}),
			...(typeof child.agent === "string" ? { agent: child.agent } : {}),
			status: childStatus(child, workflowRunId ? result.state : undefined),
		}];
	}) ?? [];
	const childOutputs = workflowRunId && result.results?.length
		? result.results.map((child) => {
			const workflowKey = typeof child.workflowKey === "string" && child.workflowKey.trim() ? child.workflowKey.trim() : undefined;
			const runId = typeof child.runId === "string" && child.runId.trim() ? child.runId.trim() : undefined;
			const savedOutputPath = childSavedOutputPath(child);
			const outputArtifact = child.artifactOutputSaveFailed === true ? { status: "unavailable" as const } : retainedChildPath(child.artifactPaths?.outputPath);
			const structuredOutput = child.stopped === true || child.timedOut === true
				? { status: "unavailable" as const }
				: retainedChildPath(child.structuredOutputPath, child.structuredOutput !== undefined);
			const status = childStatus(child, result.state);
			const inline = childInlinePreview(child, status === "completed" && (savedOutputPath !== undefined || outputArtifact.status === "verified"));
			const error = status === "completed" || status === "running" ? undefined : firstErrorLine(child.error);
			return {
				...(workflowKey ? { workflowKey } : {}),
				...(runId ? { runId } : {}),
				...(typeof child.agent === "string" ? { agent: child.agent } : {}),
				status,
				...(typeof child.revival === "string" && child.revival ? { revival: child.revival } : {}),
				...(savedOutputPath ? { savedOutputPath } : {}),
				...(outputArtifact.status === "verified" ? { outputArtifactPath: outputArtifact.path } : {}),
				...(structuredOutput.status === "verified" ? { structuredOutputPath: structuredOutput.path } : {}),
				...(outputArtifact.status === "error" ? { outputArtifactError: outputArtifact.error } : {}),
				...(structuredOutput.status === "error" ? { structuredOutputError: structuredOutput.error } : {}),
				...(error ? { error } : {}),
				...(inline.preview ? { preview: inline.preview } : { preview: "" }),
				...(inline.truncated ? { previewTruncated: true } : {}),
				...(inline.unavailableReason ? { previewUnavailableReason: inline.unavailableReason } : {}),
			};
		})
		: undefined;
	const reconciledFromDetachedChild = typeof result.reconciledFromDetachedChild === "string" ? result.reconciledFromDetachedChild : undefined;
	const asyncDir = nonemptyPath(result.asyncDir);
	// Read here, once per delivery; a re-render parses the line back instead of reading the run again.
	const stopCause = (result.workflow as { stopCause?: unknown } | null | undefined)?.stopCause;
	const resumeNotice = workflowRunId && asyncDir && isReusableWorkflowStopCause(stopCause) ? describeWorkflowResume(asyncDir, workflowRunId) : undefined;
	const watchdogBlockers: SubagentNotifyWatchdogBlocker[] = [];
	const watchdogConcerns: string[] = [];
	const collectWatchdogFindings = (owner: string, progress: ChildWatchdogProgress | undefined) => {
		for (const warning of progress?.warnings ?? []) {
			if (warning.importance !== "high") continue;
			if (warning.severity === "blocker") watchdogBlockers.push({ agent: owner, summary: warning.summary, addressed: warning.addressed, stalemate: warning.stalemate });
			else watchdogConcerns.push(`${owner}: ${warning.summary}\nEvidence: ${warning.evidence}\nRecommended action: ${warning.recommendedAction}`);
		}
	};
	collectWatchdogFindings(agent, result.watchdog);
	for (const child of result.results ?? []) collectWatchdogFindings(typeof child.agent === "string" ? child.agent : agent, child.watchdog);
	const session =
		result.shareUrl
			? { label: "Session", value: result.shareUrl }
			: result.shareError
				? { label: "Session share error", value: result.shareError }
				: result.sessionFile
					? { label: "Session file", value: result.sessionFile }
					: undefined;
	const rawOrigin = result.scheduleOrigin;
	const scheduleOrigin = rawOrigin && typeof rawOrigin.id === "string"
		? { id: rawOrigin.id, ...(typeof rawOrigin.name === "string" ? { name: rawOrigin.name } : {}) }
		: undefined;
	return {
		agent,
		status,
		...(scheduleOrigin ? { scheduleOrigin } : {}),
		...(workflowReceiptPath ? { workflowReceiptPath } : {}),
		...(asyncDir ? { asyncDir } : {}),
		...(result.source ? { source: result.source } : {}),
		...(taskInfo ? { taskInfo } : {}),
		resultPreview: watchdogConcerns.length ? `${resultPreview}\n\nHigh-importance watchdog concerns:\n${watchdogConcerns.map((warning) => `- ${warning}`).join("\n")}` : resultPreview,
		...(typeof result.durationMs === "number" ? { durationMs: result.durationMs } : {}),
		...(handoffPath ? { handoffPath } : {}),
		...(handoffPath && keptBranches.length ? { keptBranches } : {}),
		...(handoffPath && deletedIgnoredFiles.length ? { deletedIgnoredFiles } : {}),
		...(rawRunId ? { runId: rawRunId } : {}),
		...(workflowRunId ? { workflowRunId } : {}),
		...(resumeNotice ? { resumeNotice } : {}),
		...(childRuns.length ? { childRuns } : {}),
		...(childOutputs?.length ? { childOutputs } : {}),
		...(reconciledFromDetachedChild ? { reconciledFromDetachedChild } : {}),
		...(watchdogBlockers.length ? { watchdogBlockers } : {}),
		...(session ? { sessionLabel: session.label, sessionValue: session.value } : {}),
	};
}

export default function registerSubagentNotify(
	pi: Pick<ExtensionAPI, "events"> & Partial<Pick<ExtensionAPI, "on" | "appendEntry">> & Pick<ParentWake, "sendMessage" | "isHeld"> & Partial<Pick<ParentWake, "isIdle">>,
	state: Pick<SubagentState, "currentSessionId" | "completionOwnerId">,
	options: RegisterSubagentNotifyOptions = {},
): CompletionNotifier {
	const seen = new Map<string, number>();
	const pending = new Map<string, Promise<boolean>>();
	const ttlMs = COMPLETION_SEND_TTL_MS;
	const now = options.now ?? Date.now;
	const sendRegistry = options.sendRegistry ?? processCompletionSendRegistry;
	const actionText = options.actionText ?? (() => PARENT_ACTION_TEXT);
	const batchConfig = resolveCompletionBatchConfig(options.batchConfig);
	const batchers = new Map<string, CompletionBatcher<PendingCompletion>>();
	let unstartedWakes: string[] = [];
	// The unstarted wakes Pi queued in a run rather than started a run with. Pi runs its queue before a run settles,
	// so at a run's end that was not aborted they were dropped with the queue (the dequeue key, or RPC clear_queue).
	let queuedInRunWakes: string[] = [];
	// The notice behind each unstarted wake, so shutdown can still put it in the session.
	let queuedNotices = new Map<string, SubagentNotifyMessage>();
	let unansweredCompletions = new Map<string, { reminded: boolean }>();
	const queuedNotice = (content: string): SubagentNotifyMessage =>
		queuedNotices.get(content) ?? { customType: "subagent-notify", content, display: true, details: { runs: [] } };
	let bound = false;
	let boundSessionId: string | undefined;
	let boundSession: Partial<Pick<ExtensionContext["sessionManager"], "buildContextEntries">> | undefined;
	let disposed = false;
	let unsubscribeSettle: (() => void) | undefined;
	const ownsResult = options.ownership?.owns
		?? ((sessionId: string, completionOwnerId: unknown) => sessionId === state.currentSessionId
			&& typeof completionOwnerId === "string"
			&& completionOwnerId === state.completionOwnerId);

	// The result file is retired once Pi accepts the notice, so a queued wake lives only in Pi's memory until it starts.
	// Pi appends the notice at message_end; that later subagent-notify message cancels this entry.
	const recordQueuedNotice = (message: SubagentNotifyMessage, queuedInRun: boolean) => {
		if (queuedInRun) queuedInRunWakes.push(message.content);
		if (boundSessionId === undefined) return;
		try {
			pi.appendEntry?.(PENDING_NOTICE_ENTRY, { message, owner: currentRecordedPid(), sessionId: boundSessionId } satisfies PendingNoticeEntry);
		} catch (error) {
			console.error("Failed to record a queued subagent completion notice in the session; a crash before Pi starts it would lose it:", error);
		}
	};
	const settle = (items: PendingCompletion[], accepted: boolean, reason?: NotificationReason) => {
		for (const item of items) {
			if (reason) traceNotification(reason, item.trace);
			pending.delete(item.key);
			if (accepted) markSeenWithTtl(seen, item.key, now(), ttlMs);
			item.resolve(accepted);
		}
	};
	const emit = (items: PendingCompletion[]) => {
		const accepted: PendingCompletion[] = [];
		const rejected: PendingCompletion[] = [];
		for (const item of items) {
			const owned = item.details.source === "foreground"
				? item.sessionId === state.currentSessionId
				: ownsResult(item.sessionId, item.completionOwnerId);
			if (!owned) traceNotification(item.details.source === "foreground" ? "emit_foreground_session_mismatch" : "emit_not_owned", item.trace);
			(owned ? accepted : rejected).push(item);
		}
		settle(rejected, false);
		const claimed: Array<{ item: PendingCompletion; claim: CompletionSendClaim }> = [];
		for (const item of accepted) {
			const claim = sendRegistry.claim(item.key, now());
			if (claim.owned) {
				claimed.push({ item, claim });
				continue;
			}
			traceNotification("send_joined", item.trace);
			void claim.outcome.then((outcome) => settle([item], outcome, outcome ? undefined : "send_failed"));
		}
		const claimedItems = claimed.map(({ item }) => item);
		const sent = sendCompletion(pi, claimedItems, unstartedWakes, unansweredCompletions, updateSettleSubscription, queuedNotices, recordQueuedNotice, actionText());
		for (const { claim } of claimed) claim.settle?.(sent);
		settle(claimedItems, sent, sent ? "send_accepted" : "send_failed");
	};
	const getBatcher = (result: CompletionNotification) => {
		const key = completionBatchKey(result);
		let batcher = batchers.get(key);
		if (!batcher) {
			batcher = createCompletionBatcher<PendingCompletion>({
				config: batchConfig,
				emit,
				...(options.timers ? { timers: options.timers } : {}),
				now,
			});
			batchers.set(key, batcher);
		}
		return batcher;
	};

	const deliver = (result: CompletionNotification): Promise<boolean> => {
		if (disposed || typeof result.sessionId !== "string") {
			traceNotification(disposed ? "disposed" : "missing_session", result);
			return Promise.resolve(false);
		}
		if (result.source === "foreground") {
			if (result.sessionId !== state.currentSessionId) {
				traceNotification("foreground_session_mismatch", result);
				return Promise.resolve(false);
			}
		} else if (!ownsResult(result.sessionId, result.completionOwnerId)) {
			traceNotification("not_owned", result);
			return Promise.resolve(false);
		}
		if (result.intercomDelivered === true) {
			traceNotification("intercom_delivered", result);
			return Promise.resolve(true);
		}
		const key = buildCompletionKey(result, "notify");
		const seenAt = seen.get(key);
		if (seenAt !== undefined && now() - seenAt <= ttlMs) {
			traceNotification("deduped_ttl", result);
			return Promise.resolve(true);
		}
		if (seenAt !== undefined) seen.delete(key);
		const inFlight = pending.get(key);
		if (inFlight) {
			traceNotification("deduped_pending", result);
			return inFlight;
		}
		const details = buildCompletionDetails(result);
		let resolve!: (accepted: boolean) => void;
		const completion = new Promise<boolean>((settleCompletion) => { resolve = settleCompletion; });
		pending.set(key, completion);
		const item: PendingCompletion = {
			key,
			details,
			sessionId: result.sessionId,
			completionOwnerId: result.completionOwnerId,
			triggerTurn: result.triggerTurn !== false && scheduledCompletionTriggersTurn(result.scheduleOrigin, details.status),
			resolve,
		};
		if (notificationDebug.enabled) item.trace = traceIdentity(result);
		if (details.source === "foreground") {
			emit([item]);
			return completion;
		}
		const batcher = getBatcher(result);
		if (details.status !== "completed") {
			batcher.flush();
			emit([item]);
			return completion;
		}
		if (batchConfig.enabled) traceNotification("batch_deferred", item.trace);
		batcher.push(item);
		return completion;
	};

	// Resend notices that no Pi delivered: recorded in the session (at shutdown, or when queued before a crash), or dropped from Pi's queue. The wake is tracked like any other.
	const replayNotices = (messages: SubagentNotifyMessage[]) => {
		for (const message of messages) {
			if (unstartedWakes.includes(message.content)) continue;
			const tracked = !pi.isHeld();
			if (tracked) {
				unstartedWakes.push(message.content);
				unansweredCompletions.set(message.content, { reminded: false });
				queuedNotices.set(message.content, message);
				updateSettleSubscription();
			}
			traceNotification("replayed");
			const release = () => {
				unstartedWakes.splice(unstartedWakes.lastIndexOf(message.content), 1);
				if (!unstartedWakes.includes(message.content)) queuedNotices.delete(message.content);
			};
			try {
				const queuedInRun = pi.isIdle?.() === false;
				if (pi.sendMessage(message, { triggerTurn: true }) && tracked) release();
				// Recorded again under this process, so another process opening the session leaves this wake to it.
				else if (tracked && unstartedWakes.includes(message.content)) recordQueuedNotice(message, queuedInRun);
			} catch (error) {
				console.error("Failed to resend an undelivered subagent completion notice recorded in the session; the next start retries it:", error);
				if (tracked) {
					release();
					unansweredCompletions.delete(message.content);
					updateSettleSubscription();
				}
			}
		}
	};
	const handleBeforeSettle = (event: AgentBeforeSettleEvent): AgentBeforeSettleEventResult | undefined => {
		if (disposed || event.outcome !== "completed" || event.continue || event.context.pendingMessages.length)
			return;
		const messages = event.context.contextMessages;
		const ignored: Array<[string, { reminded: boolean }]> = [];
		for (const [content, notice] of unansweredCompletions) {
			const index = messages.findLastIndex(message => message.role === "custom"
				&& message.customType === "subagent-notify" && message.content === content);
			if (index === -1) {
				// Removed by compaction or branch switch; never revive a stale notice.
				unansweredCompletions.delete(content);
				continue;
			}
			const acted = messages.slice(index + 1).some(message => message.role === "assistant"
				&& message.content.some(part => part.type === "toolCall"
					|| (part.type === "text" && part.text.trim())));
			if (acted) {
				unansweredCompletions.delete(content);
				continue;
			}
			ignored.push([content, notice]);
		}
		updateSettleSubscription();
		if (!ignored.length)
			return;
		const fresh = ignored.filter(([, notice]) => !notice.reminded);
		if (fresh.length) {
			for (const [, notice] of fresh)
				notice.reminded = true;
			return {
				entries: [...event.entries, {
					type: "custom_message", customType: "subagent-completion-unanswered", display: true,
					content: "Completion wake ended silently. See the subagent completion notices above. " + actionText().completion,
				}],
				continue: true,
			};
		}
		for (const [content] of ignored)
			unansweredCompletions.delete(content);
		updateSettleSubscription();
		return {
			entries: [...event.entries, {
				type: "custom_message", customType: "subagent-completion-unhandled", display: true,
				content: "UNHANDLED: no response to the subagent completion notices above. Reminder budget exhausted; results remain saved. No work was rerun or approval inferred.",
			}],
		};
	};
	const updateSettleSubscription = (): void => {
		if (!disposed && unansweredCompletions.size && !unsubscribeSettle) {
			try {
				unsubscribeSettle = pi.on?.("agent_before_settle", handleBeforeSettle);
			} catch (error) {
				if (!isStaleExtensionContextError(error)) throw error;
			}
		}
		if (disposed || !unansweredCompletions.size) {
			unsubscribeSettle?.();
			unsubscribeSettle = undefined;
		}
	};
	const unsubscribeAsync = pi.events.on(SUBAGENT_ASYNC_COMPLETE_EVENT, (data) => {
		if ((data as CompletionNotification).awaitedByWorkflow === true) return;
		void deliver(data as CompletionNotification);
	});
	const unsubscribeForeground = pi.events.on(SUBAGENT_FOREGROUND_COMPLETE_EVENT, (data) => {
		void deliver(data as CompletionNotification);
	});

	return {
		deliver,
		hasPendingDelivery: () => pending.size > 0 || unstartedWakes.length > 0,
		hasWakesQueuedInRun: () => queuedInRunWakes.length > 0,
		messageStarted(message) {
			if (message.role !== "custom" || message.customType !== "subagent-notify") return;
			const index = unstartedWakes.indexOf(message.content as string);
			if (index !== -1) unstartedWakes.splice(index, 1);
			const queuedIndex = queuedInRunWakes.indexOf(message.content as string);
			if (queuedIndex !== -1) queuedInRunWakes.splice(queuedIndex, 1);
			if (!unstartedWakes.includes(message.content as string)) queuedNotices.delete(message.content as string);
		},
		// Only the parent session calls this and messageEnded, so both use the parent's action text.
		appendQueuedWakes() {
			const wakes = unstartedWakes.splice(0);
			queuedInRunWakes = [];
			for (const content of wakes) {
				pi.sendMessage({ ...queuedNotice(content), content: swapAction(content, COMPLETION_ACTION, HELD_COMPLETION_ACTION) }, { triggerTurn: false });
				unansweredCompletions.delete(content);
			}
			for (const content of wakes) queuedNotices.delete(content);
			updateSettleSubscription();
		},
		resendDroppedWakes() {
			const dropped = queuedInRunWakes.splice(0);
			const messages = dropped.map(queuedNotice);
			for (const content of dropped) {
				unstartedWakes.splice(unstartedWakes.lastIndexOf(content), 1);
				if (!unstartedWakes.includes(content)) queuedNotices.delete(content);
			}
			replayNotices(messages);
		},
		messageEnded(message) {
			if (message.role !== "custom" || message.customType !== "subagent-notify" || typeof message.content !== "string") return;
			// Read from the session, not remembered: Pi's queue outlives a reload, and /tree or a compaction can take the appended notice out of the context.
			const held = swapAction(message.content, COMPLETION_ACTION, HELD_COMPLETION_ACTION);
			if (held === message.content) return;
			const context = (boundSession?.buildContextEntries?.() ?? []) as NotifyEntry[];
			// A run that finished after the stop can have the same text; its notice is newer than the appended one.
			if (context.some((entry) => isNotice(entry) && entry.content === held && !(message.timestamp > Date.parse(entry.timestamp ?? "")))) {
				return { message: { ...message, content: ALREADY_ADDED, display: false, details: { runs: [] } } };
			}
			// Pi can still deliver a wake it queued before the stop into the stopped run, for example one queued while the run was starting.
			if (!pi.isHeld()) return;
			unansweredCompletions.delete(message.content);
			updateSettleSubscription();
			return { message: { ...message, content: held } };
		},
		bindSession(sessionManager) {
			if (disposed) return;
			const sessionId = sessionManager.getSessionId(); // UUID, not state.currentSessionId's possible file path.
			const retained = queuedWakes.get(sessionManager);
			const wakes = retained?.sessionId === sessionId ? retained.wakes : [];
			const unanswered = retained?.sessionId === sessionId && retained.unansweredCompletions instanceof Map
				? retained.unansweredCompletions
				: new Map<string, { reminded: boolean }>(wakes.map(content => [content, { reminded: false }]));
			const notices = retained?.sessionId === sessionId && retained.notices instanceof Map
				? retained.notices
				: new Map<string, SubagentNotifyMessage>();
			// Before the first bind, local wakes belong to this session; after it, to the previous one.
			if (!bound) {
				wakes.push(...unstartedWakes);
				for (const [content, notice] of unansweredCompletions) unanswered.set(content, notice);
				for (const [content, notice] of queuedNotices) notices.set(content, notice);
			}
			bound = true;
			boundSessionId = sessionId;
			boundSession = sessionManager;
			unstartedWakes = wakes;
			// Pi reloads or switches sessions only between runs, so no adopted wake is queued in a run.
			queuedInRunWakes = [];
			unansweredCompletions = unanswered;
			queuedNotices = notices;
			const replay = retained?.sessionId !== sessionId
				// A new process on this session: resend the notices recorded in it that no Pi delivered. A reload keeps what the first bind still owes.
				? typeof sessionManager.getBranch === "function" ? unreplayedPendingNotices(sessionManager as NotifySession) : []
				: retained.replay ?? [];
			const retainedEntry: QueuedWakes = { sessionId, wakes, unansweredCompletions, notices, ...(replay.length ? { replay } : {}) };
			queuedWakes.set(sessionManager, retainedEntry);
			updateSettleSubscription();
			// Deferred past session_start so the resend starts its run after Pi has finished binding the session.
			if (replay.length) (options.timers?.setTimeout ?? setTimeout)(() => {
				if (disposed || boundSessionId !== sessionId) return;
				delete retainedEntry.replay;
				replayNotices(replay);
			}, 0);
		},
		sessionShutdown(reason) {
			if (reason !== "reload") {
				// The result file is already gone and Pi drops its queued steers with the session, so a wake
				// that never started would lose its notice. Record it in the session; the next start resends it.
				for (const content of new Set(unstartedWakes)) {
					const message = queuedNotice(content);
					try {
						pi.appendEntry?.(PENDING_NOTICE_ENTRY, { message } satisfies PendingNoticeEntry);
						traceNotification(pi.appendEntry ? "shutdown_persisted" : "shutdown_persist_failed");
					} catch (error) {
						traceNotification("shutdown_persist_failed");
						console.error("Failed to record an undelivered subagent completion notice in the session; it is lost:", error);
					}
				}
				queuedNotices.clear();
				unstartedWakes.length = 0;
				queuedInRunWakes = [];
				unansweredCompletions.clear();
			}
			unsubscribeSettle?.();
			unsubscribeSettle = undefined;
		},
		flush() {
			for (const batcher of batchers.values()) batcher.flush();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			updateSettleSubscription();
			for (const batcher of batchers.values()) settle(batcher.dispose(), false, "dispose_pending");
			batchers.clear();
			// Retained state belongs to the session manager; disposal must not erase it on reload.
			unansweredCompletions = new Map();
			for (const unsubscribe of [unsubscribeAsync, unsubscribeForeground]) {
				try {
					unsubscribe?.();
				} catch {
					// The runtime is already shutting down; pending records stay on disk.
				}
			}
		},
	};
}
