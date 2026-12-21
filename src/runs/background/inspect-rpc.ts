import * as fs from "node:fs";
import * as path from "node:path";
import { sanitizeDisplayText, truncateDisplayText } from "../../shared/display-text.ts";
import { decodeUtf8Tail } from "../../shared/utf8.ts";
import { DIRS, type AsyncStatus, type ForegroundChildControl, type ForegroundResumeChild, type ForegroundResumeRun, type ForegroundRunControl, type NestedRunSummary, type SubagentResultStatus, type SubagentState } from "../../shared/types.ts";
import { readStatus } from "../../shared/utils.ts";
import { readSessionMessagesTail, type SessionTranscriptMessage } from "./fleet-view.ts";
import { completionReplayPath, readCompletionArchive, readCompletionReplay } from "./completion-replay.ts";
import { resultPayloadPathForSessionRun } from "./result-files.ts";
import { resolveSubagentRunId } from "./run-id-resolver.ts";
import { reconcileAsyncRun, reconcileNestedAsyncDescendants } from "./stale-run-reconciler.ts";
import { findNestedRun, nestedRunSessionFile, projectNestedEvents, validateNestedSessionFile, type ResolveNestedSource } from "../shared/nested-events.ts";
import { stripAcceptanceReport } from "../shared/acceptance.ts";
import { ownsRun } from "../shared/run-ownership.ts";

/** On-demand inspection of current-session async, foreground, and nested children. Re-reads canonical artifacts after the same reconciliation as status; nothing is persisted or broadcast. */

export const INSPECT_REPLY_KIND = "pi-subagents.inspect-reply";
export const INSPECT_REPLY_VERSION = 1;
export const INSPECT_WIDGET_KEY = "subagent-inspect";
export const INSPECT_WIDGET_PREFIX = "PI_SUBAGENT_INSPECT_JSON:";

export type InspectErrorCode =
	| "invalid_request"
	| "not_found"
	| "foreign_session"
	| "stale"
	| "no_active_session"
	| "internal";

export interface InspectRequest {
	requestId: string;
	asyncId: string;
	childId?: string;
	lines?: number;
}

export interface InspectReplyMessage {
	role: string;
	kind: "text" | "toolCall" | "toolResult";
	text: string;
	name?: string;
	isError?: boolean;
}

export interface InspectReply {
	kind: typeof INSPECT_REPLY_KIND;
	version: typeof INSPECT_REPLY_VERSION;
	requestId: string;
	/** Canonical run id of the inspected node. Absent on error replies that
	 *  could not resolve a run. */
	asyncId?: string;
	childId?: string;
	status?: AsyncStatus["state"];
	label?: string;
	task?: string;
	messages?: InspectReplyMessage[];
	finalOutput?: string;
	/** Provider and model of the inspected child's latest own assistant reply, as Pi recorded them. */
	resolvedModel?: { provider: string; model: string };
	truncated?: { task: boolean; messages: number; finalOutput: boolean };
	error?: { code: InspectErrorCode; message: string };
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ID_LENGTH = 256;
const MAX_LABEL_LENGTH = 160;
const MAX_TASK_LENGTH = 2_000;
const MAX_FINAL_OUTPUT_LENGTH = 8_000;
const MAX_MESSAGE_TEXT_LENGTH = 1_000;
const DEFAULT_MESSAGE_LINES = 100;
const MAX_MESSAGE_LINES = 200;
const FAILED_OUTPUT_ARTIFACT_PREFIX = "Subagent run failed before producing output.\n\nError:\n";
export const MAX_SERIALIZED_BYTES = 64 * 1024;

export interface InspectDeps {
	state?: SubagentState;
	asyncDirRoot?: string;
	resultsDir?: string;
	kill?: (pid: number, signal?: NodeJS.Signals | 0) => boolean;
	now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function publicText(value: unknown, maxLength: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = sanitizeDisplayText(value.slice(0, maxLength * 4));
	return normalized ? truncateDisplayText(normalized, maxLength) : undefined;
}

/** Bound long-form content without flattening it: task/finalOutput/message text
 *  must keep newlines readable. Only the two unicode line separators are
 *  normalized, since JSON.stringify does not escape them and hosts split the
 *  widget payload on line boundaries. */
function boundContent(value: string, maxLength: number): string {
	const normalized = value.replace(/[\u2028\u2029]/g, "\n");
	return truncateDisplayText(normalized, maxLength);
}

function errorReply(request: Partial<InspectRequest>, code: InspectErrorCode, message: string): InspectReply {
	return {
		kind: INSPECT_REPLY_KIND,
		version: INSPECT_REPLY_VERSION,
		requestId: typeof request.requestId === "string" && REQUEST_ID_PATTERN.test(request.requestId) ? request.requestId : "invalid",
		...(typeof request.asyncId === "string" ? { asyncId: truncateDisplayText(request.asyncId, MAX_ID_LENGTH) } : {}),
		...(typeof request.childId === "string" ? { childId: truncateDisplayText(request.childId, MAX_ID_LENGTH) } : {}),
		error: { code, message },
	};
}

export function parseInspectRequest(args: string): { request?: InspectRequest; error?: string } {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const positional: string[] = [];
	let lines: number | undefined;
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (token === "--lines") {
			const value = tokens[++index];
			const parsed = value === undefined ? NaN : Number.parseInt(value, 10);
			if (!Number.isFinite(parsed)) return { error: "--lines requires an integer value." };
			lines = parsed;
			continue;
		}
		if (token.startsWith("--")) return { error: `Unknown flag: ${token}. Supported: --lines N.` };
		positional.push(token);
	}
	const [requestId, asyncId, childId, ...extra] = positional;
	if (!requestId || !REQUEST_ID_PATTERN.test(requestId)) {
		return { error: "requestId must match [A-Za-z0-9_-]{1,64}." };
	}
	if (!asyncId) return { error: "Usage: /subagents-inspect-rpc <requestId> <asyncId> [childId] [--lines N]." };
	if (asyncId.length > MAX_ID_LENGTH || (childId !== undefined && childId.length > MAX_ID_LENGTH)) {
		return { error: "asyncId/childId exceed the maximum length." };
	}
	if (extra.length > 0) return { error: "Too many positional arguments. Usage: /subagents-inspect-rpc <requestId> <asyncId> [childId] [--lines N]." };
	if (lines !== undefined && (lines < 1 || !Number.isSafeInteger(lines))) return { error: "--lines must be a positive integer." };
	return { request: { requestId, asyncId, childId, lines } };
}

type ResolvedNode =
	| {
		kind: "async";
		asyncDir: string;
		status: AsyncStatus;
		stepIndex?: number;
		label?: string;
	}
	| {
		kind: "nested-foreground";
		run: NestedRunSummary;
		label?: string;
	};

function findChildNode(status: AsyncStatus, asyncDir: string, childId: string): ResolvedNode | { error: string } {
	const steps = status.steps ?? [];
	for (let index = 0; index < steps.length; index++) {
		const step = steps[index]!;
		const ids = [step.workflowKey, step.runId, `step:${index}`];
		if (ids.includes(childId)) {
			return { kind: "async", asyncDir, status, stepIndex: index, label: step.label ?? step.agent };
		}
	}
	for (const step of steps) {
		const nested = findNestedRun(step.children, childId);
		if (nested) {
			if (!nested.asyncDir) return { kind: "nested-foreground", run: nested, label: nested.sessionName ?? nested.agent ?? nested.agents?.join(", ") };
			const childStatus = readStatus(nested.asyncDir);
			if (!childStatus) return { error: `Child '${childId}' status is unavailable.` };
			return { kind: "async", asyncDir: nested.asyncDir, status: childStatus, label: nested.agent ?? nested.agents?.join(", ") };
		}
	}
	return { error: `Child '${childId}' was not found under async run '${status.runId}'.` };
}

function resultOutput(data: unknown, stepIndex: number | undefined): { output?: string; errorText?: string } {
	if (!isRecord(data)) throw new Error("Async result payload must be an object.");
	if (data.results !== undefined && !Array.isArray(data.results)) throw new Error("Async result payload results must be an array.");
	if (data.summary !== undefined && typeof data.summary !== "string") throw new Error("Async result payload summary must be a string.");
	const results = data.results;
	if (stepIndex !== undefined && results) {
		const stepResult = results[stepIndex];
		if (stepResult === undefined) return {};
		if (!isRecord(stepResult)) throw new Error("Async result payload step result must be an object.");
		if (stepResult.output !== undefined && typeof stepResult.output !== "string") throw new Error("Async result payload step output must be a string.");
		if (stepResult.error !== undefined && typeof stepResult.error !== "string") throw new Error("Async result payload step error must be a string.");
		return {
			...(typeof stepResult.output === "string" ? { output: stepResult.output } : {}),
			...(typeof stepResult.error === "string" ? { errorText: stepResult.error } : {}),
		};
	}
	if (typeof data.summary === "string") return { output: data.summary };
	if (results?.length === 1) {
		const result = results[0];
		if (!isRecord(result)) throw new Error("Async result payload result must be an object.");
		if (result.output !== undefined && typeof result.output !== "string") throw new Error("Async result payload output must be a string.");
		if (typeof result.output === "string") return { output: result.output };
	}
	return {};
}

function readOutputArtifact(outputPath: string): { output?: string; errorText?: string } {
	const file = fs.openSync(outputPath, "r");
	try {
		const prefix = Buffer.allocUnsafe(Buffer.byteLength(FAILED_OUTPUT_ARTIFACT_PREFIX, "utf-8"));
		const prefixBytes = fs.readSync(file, prefix, 0, prefix.length, 0);
		const failedOutput = prefix.subarray(0, prefixBytes).toString("utf-8") === FAILED_OUTPUT_ARTIFACT_PREFIX;
		const size = fs.fstatSync(file).size;
		const length = Math.min(size, MAX_FINAL_OUTPUT_LENGTH * 4);
		const buffer = Buffer.allocUnsafe(length);
		const bytesRead = fs.readSync(file, buffer, 0, length, size - length);
		let text = decodeUtf8Tail(buffer.subarray(0, bytesRead));
		if (!failedOutput) return { output: text };
		const metadata = text.lastIndexOf("\nMetadata: ");
		if (metadata >= 0 && !text.slice(metadata + 1).includes("\n")) text = text.slice(0, metadata);
		const transcript = text.lastIndexOf("\n\nTranscript: ");
		if (transcript >= 0 && !text.slice(transcript + 2).includes("\n")) text = text.slice(0, transcript);
		return { errorText: text.startsWith(FAILED_OUTPUT_ARTIFACT_PREFIX) ? text.slice(FAILED_OUTPUT_ARTIFACT_PREFIX.length) : text };
	} finally {
		fs.closeSync(file);
	}
}

function terminalAssistantOutput(messages: readonly SessionTranscriptMessage[]): { output?: string; resolved?: boolean } {
	const last = messages.findLast((message) => message.role === "assistant" && message.kind === "text");
	if (!last) return {};
	const parts = messages
		.filter((message) => message.recordIndex === last.recordIndex && message.kind === "text")
		.map((part) => stripAcceptanceReport(part.text))
		.filter((text) => text.trim().length > 0);
	const output = stripAcceptanceReport(parts.join("\n"));
	return output.trim() ? { output, resolved: true } : { resolved: true };
}

function readSessionBackedOutput(sessionPath: string, trustedRoots: string[], trustedSessionFileRoot?: string): { output?: string; resolved?: boolean } {
	if (trustedRoots.length === 0 && !trustedSessionFileRoot) return {};
	// The archive retains the child's session file as its output record. The
	// final answer is the terminal assistant message's text — all text parts
	// of that one session record, not just the last part.
	const tail = readSessionMessagesTail(sessionPath, MAX_MESSAGE_LINES, trustedRoots, [sessionPath], trustedSessionFileRoot);
	return terminalAssistantOutput(tail.messages);
}

function readResultOutput(resultsDir: string, sessionId: string, runId: string, stepIndex: number | undefined, trustedRoots: string[], stepAgent: string | undefined, now: () => number, trustedSessionFileRoot?: string): { output?: string; errorText?: string; resolved?: boolean } {
	const resultPath = resultPayloadPathForSessionRun(resultsDir, sessionId, runId);
	if (resultPath) return resultOutput(JSON.parse(fs.readFileSync(resultPath, "utf-8")) as unknown, stepIndex);
	// Read the raw record first: readCompletionReplay best-effort deletes
	// invalid or expired records, so reading after it cannot distinguish
	// "never existed" from "failed validation".
	const replayPath = completionReplayPath(resultsDir, runId);
	let rawReplay: unknown;
	try {
		rawReplay = JSON.parse(fs.readFileSync(replayPath, "utf-8")) as unknown;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const nowMs = now();
	const replay = readCompletionReplay(resultsDir, runId, { sessionId, now: nowMs });
	if (!replay) {
		// readCompletionReplay also returns undefined for absent, expired, foreign,
		// and unknown-version records. A current-version, unexpired record for this
		// run and session that still failed validation is an inspection failure,
		// not a child without output — surface it instead of replying success with
		// no finalOutput.
		if (isRecord(rawReplay) && rawReplay.version === 1 && rawReplay.runId === runId
			&& rawReplay.sessionId === sessionId
			&& typeof rawReplay.expiresAt === "number" && rawReplay.expiresAt > nowMs) {
			throw new Error("Completion replay record failed validation.");
		}
		return {};
	}
	const archive = readCompletionArchive(replay.archivePath);
	// Run-level inspection must not attribute a child's output to the run in a
	// multi-child archive. Current child entries carry resultIndex and agent;
	// run-level entries carry neither. Legacy archives (written before
	// resultIndex existed) have child entries with agent but no resultIndex,
	// so child reads fall back to a unique agent name. Duplicate legacy agent
	// names fail closed. A single-child archive is the one exception: the run's
	// output IS that child's output, including a legacy agent-tagged entry.
	const childEntries = archive?.entries.filter((entry) => entry.resultIndex !== undefined || entry.agent !== undefined) ?? [];
	const singleChild = childEntries.length === 1;
	const uniqueLegacyAgent = (agent: string | undefined): boolean =>
		agent !== undefined
		&& archive?.entries.filter((entry) => entry.resultIndex === undefined && entry.agent === agent).length === 1;
	const matches = (entry: { resultIndex?: number; agent?: string }): boolean => {
		if (stepIndex !== undefined) {
			if (entry.resultIndex !== undefined) return entry.resultIndex === stepIndex;
			return uniqueLegacyAgent(stepAgent) && entry.agent === stepAgent;
		}
		if (singleChild) return entry.resultIndex !== undefined || entry.agent !== undefined;
		return entry.resultIndex === undefined && entry.agent === undefined;
	};
	const artifact = archive?.entries.find((entry) => entry.source === "output-artifact" && matches(entry));
	const artifactPath = artifact?.source === "output-artifact" ? artifact.path : undefined;
	if (artifactPath) return readOutputArtifact(artifactPath);
	const sessionEntry = archive?.entries.find((entry) => entry.source === "session" && matches(entry));
	const sessionPath = sessionEntry?.source === "session" ? sessionEntry.path : undefined;
	if (sessionPath) return readSessionBackedOutput(sessionPath, trustedRoots, trustedSessionFileRoot);
	const output = archive?.entries.find((entry) => entry.source === "result-tail" && matches(entry))?.text;
	return output ? { output } : {};
}

function workflowChildRunModel(runId: string, workflowRunId: string, currentSessionId: string, asyncDirRoot: string, resultsDir: string, state: SubagentState | undefined): { provider: string; model: string } | undefined {
	const resolved = resolveSubagentRunId(runId, { asyncDirRoot, resultsDir, state });
	if (resolved?.kind !== "async" || resolved.id !== runId || !resolved.location.asyncDir) return undefined;
	const child = readStatus(resolved.location.asyncDir);
	if (!child || child.runId !== runId || child.parentWorkflowRunId !== workflowRunId || child.mode !== "single" || !ownsRun(currentSessionId, child.sessionId)) return undefined;
	return child.steps?.[0]?.resolvedModel;
}

function toReplyMessage(message: SessionTranscriptMessage): InspectReplyMessage | undefined {
	const assistantText = message.role === "assistant" && message.kind === "text";
	const text = assistantText ? stripAcceptanceReport(message.text) : message.text;
	if (assistantText && !text.trim()) return undefined;
	return {
		role: truncateDisplayText(sanitizeDisplayText(message.role), 32),
		kind: message.kind,
		text: boundContent(text, MAX_MESSAGE_TEXT_LENGTH),
		...(message.name ? { name: truncateDisplayText(sanitizeDisplayText(message.name), 96) } : {}),
		...(message.isError === true ? { isError: true } : {}),
	};
}

/** Fit the reply under MAX_SERIALIZED_BYTES: drop oldest messages first, then
 *  shrink finalOutput, then task. The envelope always survives. */
function enforceByteBudget(reply: InspectReply): InspectReply {
	const truncated = reply.truncated ?? { task: false, messages: 0, finalOutput: false };
	const sized = (): number => Buffer.byteLength(JSON.stringify(reply), "utf-8");
	while (reply.messages && reply.messages.length > 0 && sized() > MAX_SERIALIZED_BYTES) {
		reply.messages.shift();
		truncated.messages += 1;
	}
	if (sized() > MAX_SERIALIZED_BYTES && reply.finalOutput) {
		reply.finalOutput = truncateDisplayText(reply.finalOutput, Math.max(0, reply.finalOutput.length - (sized() - MAX_SERIALIZED_BYTES) - 256));
		truncated.finalOutput = true;
	}
	if (sized() > MAX_SERIALIZED_BYTES && reply.task) {
		reply.task = truncateDisplayText(reply.task, Math.max(0, reply.task.length - (sized() - MAX_SERIALIZED_BYTES) - 256));
		truncated.task = true;
	}
	if (truncated.task || truncated.messages > 0 || truncated.finalOutput) reply.truncated = truncated;
	return reply;
}

const SAVED_OUTPUT_REFERENCE_PATTERN = /(?:^|\n\n)Output saved to: [^\n]+ \([^()\n]*\)\. Read this file if needed\.$/;
const OUTPUT_FILE_ERROR_PATTERN = /\n\nOutput file error: [\s\S]*$/;

function sanitizeForegroundFinalOutput(child: ForegroundResumeChild): string | undefined {
	if (child.outputMode === "file-only" || child.finalOutput === undefined) return undefined;
	let text = stripAcceptanceReport(child.finalOutput);
	if (child.savedOutputPath) text = text.replace(SAVED_OUTPUT_REFERENCE_PATTERN, "");
	if (child.outputSaveError) text = text.replace(OUTPUT_FILE_ERROR_PATTERN, "");
	text = text.trimEnd();
	return text.trim() ? text : undefined;
}

function readTranscriptWindow(
	sessionFile: string | undefined,
	lineLimit: number,
	trustedRoots: string[],
	trustedSessionFileRoot: string | undefined,
	allowTask: boolean,
): { messages?: InspectReplyMessage[]; task?: string } {
	if (!sessionFile || (trustedRoots.length === 0 && !trustedSessionFileRoot)) return {};
	const tail = readSessionMessagesTail(sessionFile, lineLimit, trustedRoots, [sessionFile], trustedSessionFileRoot);
	if (tail.messages.length === 0) return {};
	const messages = tail.messages.flatMap((message) => toReplyMessage(message) ?? []);
	// The delegated task is the child session's first user message, but
	// only when it is genuinely attributable: fresh-context children
	// (forked sessions begin with inherited parent history) whose
	// session file is fully inside the read window (a truncated tail
	// means the first visible user message may be a steering message).
	let task: string | undefined;
	if (!tail.truncated && allowTask) {
		const firstUser = tail.messages.find((message) => message.role === "user" && message.kind === "text");
		if (firstUser) task = firstUser.text;
	}
	return { messages, task };
}

function finalizeInspectReply(input: {
	request: InspectRequest;
	runId: string;
	status: AsyncStatus["state"];
	label?: string;
	task?: string;
	messages?: InspectReplyMessage[];
	finalOutputRaw?: string;
	recordedModel?: { provider: string; model: string };
}): InspectReply {
	const truncated = { task: false, messages: 0, finalOutput: false };
	const boundedTask = input.task !== undefined ? boundContent(input.task, MAX_TASK_LENGTH) : undefined;
	if (input.task !== undefined && boundedTask !== input.task) truncated.task = true;
	const boundedFinal = input.finalOutputRaw !== undefined ? boundContent(input.finalOutputRaw, MAX_FINAL_OUTPUT_LENGTH) : undefined;
	if (input.finalOutputRaw !== undefined && boundedFinal !== input.finalOutputRaw) truncated.finalOutput = true;
	const label = publicText(input.label, MAX_LABEL_LENGTH);
	const resolvedProvider = publicText(input.recordedModel?.provider, 64);
	const resolvedModelId = publicText(input.recordedModel?.model, 160);
	return enforceByteBudget({
		kind: INSPECT_REPLY_KIND,
		version: INSPECT_REPLY_VERSION,
		requestId: input.request.requestId,
		asyncId: input.runId,
		...(input.request.childId !== undefined ? { childId: input.request.childId } : {}),
		status: input.status,
		...(label ? { label } : {}),
		...(boundedTask !== undefined ? { task: boundedTask } : {}),
		...(input.messages && input.messages.length > 0 ? { messages: input.messages } : {}),
		...(boundedFinal !== undefined ? { finalOutput: boundedFinal } : {}),
		...(resolvedProvider && resolvedModelId ? { resolvedModel: { provider: resolvedProvider, model: resolvedModelId } } : {}),
		...(truncated.task || truncated.finalOutput || truncated.messages > 0 ? { truncated } : {}),
	});
}

function foregroundChildStatus(status: SubagentResultStatus): AsyncStatus["state"] {
	if (status === "completed") return "complete";
	if (status === "detached") return "running";
	return status;
}

function foregroundRunStatus(control: ForegroundRunControl | undefined, remembered: ForegroundResumeRun | undefined): AsyncStatus["state"] {
	if (control && !remembered) return "running";
	const children = remembered?.children ?? [];
	if (children.length === 0) return control ? "running" : "complete";
	if (children.some((child) => child.status === "running" || child.status === "detached")) return "running";
	if (children.every((child) => child.status === "completed")) return "complete";
	if (children.some((child) => child.status === "completed")) return "partial";
	if (children.some((child) => child.status === "stopped")) return "stopped";
	if (children.some((child) => child.status === "paused")) return "paused";
	return "failed";
}

function resolvePendingPath(candidate: string): string | undefined {
	let current = path.resolve(candidate);
	const suffix: string[] = [];
	while (!fs.existsSync(current)) {
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		suffix.unshift(path.basename(current));
		current = parent;
	}
	return path.join(fs.realpathSync(current), ...suffix);
}

function containedWithin(base: string, candidate: string): boolean {
	const resolvedBase = path.resolve(base);
	const resolvedCandidate = path.resolve(candidate);
	return resolvedCandidate === resolvedBase || resolvedCandidate.startsWith(`${resolvedBase}${path.sep}`);
}

function validateNestedSessionForInspect(run: NestedRunSummary, trustedRoots: string[], resolveSource: ResolveNestedSource): string | undefined {
	const rawSessionFile = nestedRunSessionFile(run);
	if (!rawSessionFile) return undefined;
	if ((run.state === "running" || run.state === "queued")
		&& path.isAbsolute(rawSessionFile)
		&& path.extname(rawSessionFile) === ".jsonl"
		&& !fs.existsSync(path.resolve(rawSessionFile))) {
		const pendingReal = resolvePendingPath(rawSessionFile);
		const realRoots = trustedRoots.filter((root) => fs.existsSync(root)).map((root) => fs.realpathSync(root));
		if (pendingReal && pendingReal.split(path.sep).includes(run.id) && realRoots.some((root) => containedWithin(root, pendingReal))) {
			return undefined;
		}
	}
	return validateNestedSessionFile(run, trustedRoots, resolveSource);
}

function ownsNestedRoot(state: SubagentState | undefined, rootRunId: string, currentSessionId: string, asyncDirRoot: string): boolean {
	const control = state?.foregroundControls.get(rootRunId);
	if (control) return ownsRun(currentSessionId, control.sessionId);
	const remembered = state?.foregroundRuns?.get(rootRunId);
	if (remembered) return ownsRun(currentSessionId, remembered.sessionId);
	const job = state?.asyncJobs.get(rootRunId);
	if (job?.sessionId !== undefined) return ownsRun(currentSessionId, job.sessionId);
	const rootStatus = readStatus(path.join(asyncDirRoot, rootRunId));
	if (rootStatus) return ownsRun(currentSessionId, rootStatus.sessionId);
	if (state?.retainedNestedLookupRoutes && ownsRun(currentSessionId, state.retainedNestedLookupRoutes.sessionId) && state.retainedNestedLookupRoutes.routes.has(rootRunId)) {
		return true;
	}
	return false;
}

function inspectNestedForegroundRun(
	request: InspectRequest,
	run: NestedRunSummary,
	lineLimit: number,
	trustedRoots: string[],
	resolveSource: ResolveNestedSource,
	trustedSessionFileRoot: string | undefined,
): InspectReply {
	const sessionFile = validateNestedSessionForInspect(run, trustedRoots, resolveSource);
	// Nested summaries do not record whether the child ran fresh or forked, so
	// omit task rather than risking attributing inherited parent history.
	const transcript = readTranscriptWindow(sessionFile, lineLimit, trustedRoots, trustedSessionFileRoot, false);
	let finalOutputRaw: string | undefined;
	if (sessionFile && run.state !== "running" && run.state !== "queued") {
		// Read finalOutput independently of the caller's --lines window so small
		// windows cannot silently drop earlier parts of a multi-part reply.
		finalOutputRaw = readSessionBackedOutput(sessionFile, trustedRoots, trustedSessionFileRoot).output;
	}
	const label = run.sessionName ?? run.agent ?? (run.steps?.length === 1 ? run.steps[0]?.sessionName ?? run.steps[0]?.agent : undefined) ?? run.agents?.join(", ") ?? run.id;
	return finalizeInspectReply({
		request,
		runId: run.id,
		status: run.state,
		label,
		task: transcript.task,
		messages: transcript.messages,
		finalOutputRaw,
	});
}

function inspectForegroundRun(
	request: InspectRequest,
	runId: string,
	currentSessionId: string,
	lineLimit: number,
	deps: InspectDeps,
	resolveSource: ResolveNestedSource,
): InspectReply | { redirectAsyncDir: string } {
	const control = deps.state?.foregroundControls.get(runId);
	const remembered = deps.state?.foregroundRuns?.get(runId);
	if (!control && !remembered) {
		return errorReply(request, "not_found", `Subagent run '${request.asyncId}' was not found.`);
	}
	if ((control && !ownsRun(currentSessionId, control.sessionId)) || (remembered && !ownsRun(currentSessionId, remembered.sessionId))) {
		return errorReply(request, "foreign_session", "Inspection is only available for runs owned by the current session.");
	}
	const trustedRoots = [...(deps.state?.trustedSessionRoots ?? [])];
	let rememberedChild: ForegroundResumeChild | undefined;
	let liveChild: ForegroundChildControl | undefined;
	if (request.childId !== undefined) {
		const route = control?.nestedRoute
			?? (deps.state?.retainedNestedLookupRoutes && ownsRun(currentSessionId, deps.state.retainedNestedLookupRoutes.sessionId)
				? deps.state.retainedNestedLookupRoutes.routes.get(runId)
				: undefined)
			?? deps.state?.retainedForegroundNestedRoutes?.get(runId);
		const projectedNested = route ? projectNestedEvents(route).children : undefined;
		const nested = findNestedRun(projectedNested, request.childId) ?? findNestedRun(control?.nestedChildren, request.childId);
		if (nested) {
			const nestedResolveSource: ResolveNestedSource = (id) => findNestedRun(projectedNested, id) ?? resolveSource(id);
			if (!nested.asyncDir) {
				return inspectNestedForegroundRun(request, nested, lineLimit, trustedRoots, nestedResolveSource, deps.state?.trustedSessionFileRoot);
			}
			return { redirectAsyncDir: nested.asyncDir };
		}
		const stepMatch = /^step:(\d+)$/.exec(request.childId);
		if (stepMatch) {
			const index = Number.parseInt(stepMatch[1]!, 10);
			rememberedChild = remembered?.children.find((child) => child.index === index);
			liveChild = control?.activeChildren?.get(index);
		}
		if (!rememberedChild && !liveChild) {
			return errorReply(request, "not_found", `Child '${request.childId}' was not found under run '${runId}'.`);
		}
	} else if (remembered) {
		if (remembered.mode === "single" || remembered.children.length === 1) rememberedChild = remembered.children[0];
	} else if (control && (control.mode === "single" || control.activeChildren?.size === 1)) {
		liveChild = control.activeChildren ? [...control.activeChildren.values()][0] : undefined;
	}

	const status = rememberedChild
		? foregroundChildStatus(rememberedChild.status)
		: liveChild
			? "running"
			: foregroundRunStatus(control, remembered);
	const sessionFile = rememberedChild?.sessionFile ?? liveChild?.sessionFile;
	const childContext = rememberedChild?.context ?? liveChild?.context;
	const transcript = readTranscriptWindow(sessionFile, lineLimit, trustedRoots, deps.state?.trustedSessionFileRoot, childContext === "fresh");
	let finalOutputRaw: string | undefined;
	if (status !== "running") {
		if (rememberedChild?.outputMode === "file-only") {
			finalOutputRaw = undefined;
		} else if (rememberedChild?.finalOutput !== undefined) {
			finalOutputRaw = sanitizeForegroundFinalOutput(rememberedChild);
		} else if (sessionFile) {
			finalOutputRaw = readSessionBackedOutput(sessionFile, trustedRoots, deps.state?.trustedSessionFileRoot).output;
		}
	}
	const label = rememberedChild?.sessionName ?? rememberedChild?.agent ?? liveChild?.sessionName ?? liveChild?.agent ?? control?.description ?? control?.currentAgent ?? runId;
	return finalizeInspectReply({
		request,
		runId,
		status,
		label,
		task: transcript.task,
		messages: transcript.messages,
		finalOutputRaw,
	});
}

export function buildInspectReply(request: InspectRequest, deps: InspectDeps = {}): InspectReply {
	const asyncDirRoot = deps.asyncDirRoot ?? DIRS.async;
	const resultsDir = deps.resultsDir ?? DIRS.results;
	const currentSessionId = deps.state?.currentSessionId ?? undefined;
	if (!currentSessionId) {
		return errorReply(request, "no_active_session", "Inspection requires an active session; the request could not be attributed to a session.");
	}
	const lineLimit = Math.max(1, Math.min(MAX_MESSAGE_LINES, Math.trunc(request.lines ?? DEFAULT_MESSAGE_LINES)));

	let resolved: ReturnType<typeof resolveSubagentRunId>;
	try {
		resolved = resolveSubagentRunId(request.asyncId, { asyncDirRoot, resultsDir, state: deps.state });
	} catch {
		return errorReply(request, "invalid_request", "The requested run could not be resolved.");
	}
	const resolveNestedSource: ResolveNestedSource = (id) => {
		try {
			const match = resolveSubagentRunId(id, { asyncDirRoot, resultsDir, state: deps.state });
			return match?.kind === "nested" && match.id === id ? match.match.run : undefined;
		} catch {
			return undefined;
		}
	};
	let redirectedAsyncDir: string | undefined;
	if (!resolved) {
		const remembered = deps.state?.foregroundRuns?.get(request.asyncId);
		if (!remembered) return errorReply(request, "not_found", `Subagent run '${request.asyncId}' was not found.`);
		try {
			const foregroundReply = inspectForegroundRun(request, remembered.runId, currentSessionId, lineLimit, deps, resolveNestedSource);
			if (!("redirectAsyncDir" in foregroundReply)) return foregroundReply;
			redirectedAsyncDir = foregroundReply.redirectAsyncDir;
		} catch {
			return errorReply(request, "internal", "Inspection could not read the run artifacts.");
		}
	} else if (resolved.kind === "foreground") {
		try {
			const foregroundReply = inspectForegroundRun(request, resolved.id, currentSessionId, lineLimit, deps, resolveNestedSource);
			if (!("redirectAsyncDir" in foregroundReply)) return foregroundReply;
			redirectedAsyncDir = foregroundReply.redirectAsyncDir;
		} catch {
			return errorReply(request, "internal", "Inspection could not read the run artifacts.");
		}
	}

	try {
		let asyncDir: string;
		let status: AsyncStatus | null;
		let childResolved = false;
		if (redirectedAsyncDir) {
			asyncDir = redirectedAsyncDir;
			status = reconcileAsyncRun(asyncDir, { resultsDir, kill: deps.kill, now: deps.now }).status ?? readStatus(asyncDir);
			childResolved = true;
		} else if (resolved?.kind === "nested") {
			reconcileNestedAsyncDescendants(resolved.match.route, { resultsDir, kill: deps.kill, now: deps.now });
			const registry = projectNestedEvents(resolved.match.route);
			const freshRun = findNestedRun(registry.children, resolved.match.run.id) ?? resolved.match.run;
			if (!freshRun.asyncDir) {
				if (!ownsNestedRoot(deps.state, resolved.match.rootRunId, currentSessionId, asyncDirRoot)) {
					return errorReply(request, "foreign_session", "Inspection is only available for runs owned by the current session.");
				}
				const rootStatus = readStatus(path.join(asyncDirRoot, resolved.match.rootRunId));
				const nestedTrustedRoots = [...new Set([
					...(deps.state?.trustedSessionRoots ?? []),
					...(rootStatus?.sessionRoot ? [rootStatus.sessionRoot] : []),
				])];
				const resolveSource: ResolveNestedSource = (id) => findNestedRun(registry.children, id) ?? resolveNestedSource(id);
				if (request.childId !== undefined) {
					const deeper = findNestedRun(freshRun.children, request.childId) ?? findNestedRun(freshRun.steps?.flatMap((step) => step.children ?? []), request.childId);
					if (!deeper) return errorReply(request, "not_found", `Child '${request.childId}' was not found under run '${freshRun.id}'.`);
					if (deeper.asyncDir) {
						asyncDir = deeper.asyncDir;
						status = readStatus(asyncDir);
						childResolved = true;
					} else {
						return inspectNestedForegroundRun(request, deeper, lineLimit, nestedTrustedRoots, resolveSource, deps.state?.trustedSessionFileRoot);
					}
				} else {
					return inspectNestedForegroundRun(request, freshRun, lineLimit, nestedTrustedRoots, resolveSource, deps.state?.trustedSessionFileRoot);
				}
			} else {
				asyncDir = freshRun.asyncDir;
				status = readStatus(asyncDir);
			}
		} else {
			if (!resolved || resolved.kind !== "async" || !resolved.location.asyncDir) return errorReply(request, "stale", `Async run '${request.asyncId}' has no remaining artifacts.`);
			asyncDir = resolved.location.asyncDir;
			status = reconcileAsyncRun(asyncDir, { resultsDir, kill: deps.kill, now: deps.now }).status ?? readStatus(asyncDir);
		}
		if (!status) return errorReply(request, "stale", `Async run '${request.asyncId}' artifacts are no longer available.`);
		if (!ownsRun(currentSessionId, status.sessionId)) {
			return errorReply(request, "foreign_session", "Inspection is only available for async runs owned by the current session.");
		}

		const node: ResolvedNode | { error: string } = request.childId === undefined || childResolved
			? { kind: "async", asyncDir, status }
			: findChildNode(status, asyncDir, request.childId);
		if ("error" in node) return errorReply(request, "not_found", node.error);
		if (node.kind === "nested-foreground") {
			const nestedTrustedRoots = [...new Set([
				...(deps.state?.trustedSessionRoots ?? []),
				...(status.sessionRoot ? [status.sessionRoot] : []),
			])];
			const stepChildren = status.steps?.flatMap((step) => step.children ?? []);
			const resolveSource: ResolveNestedSource = (id) => findNestedRun(stepChildren, id) ?? resolveNestedSource(id);
			return inspectNestedForegroundRun(request, node.run, lineLimit, nestedTrustedRoots, resolveSource, deps.state?.trustedSessionFileRoot);
		}
		if (node.asyncDir !== asyncDir) {
			if (!ownsRun(currentSessionId, node.status.sessionId)) {
				return errorReply(request, "foreign_session", "Inspection is only available for async runs owned by the current session.");
			}
			reconcileAsyncRun(node.asyncDir, { resultsDir, kill: deps.kill, now: deps.now });
			node.status = readStatus(node.asyncDir) ?? node.status;
		}

		const step = node.stepIndex !== undefined ? node.status.steps?.[node.stepIndex] : undefined;
		const sessionFile = step?.sessionFile ?? node.status.sessionFile;
		const trustedRoots = [...new Set([
			...(deps.state?.trustedSessionRoots ?? []),
			...(node.status.sessionRoot ? [node.status.sessionRoot] : []),
		])];
		const transcript = readTranscriptWindow(sessionFile, lineLimit, trustedRoots, deps.state?.trustedSessionFileRoot, node.status.context !== "fork" && step?.context !== "fork");

		const result = readResultOutput(resultsDir, node.status.sessionId ?? currentSessionId, node.status.runId, node.stepIndex, trustedRoots, step?.agent, deps.now ?? Date.now, deps.state?.trustedSessionFileRoot);
		const failedText = step?.error ?? node.status.error;
		if (!result.resolved && result.output === undefined && result.errorText === undefined && failedText !== undefined) {
			return errorReply(request, "internal", "Inspection could not read the async run artifacts.");
		}
		const finalOutputRaw = result.output ?? result.errorText;
		const label = node.label ?? step?.label ?? step?.agent ?? node.status.runId;
		// Only the inspected child's own record: a multi-step run-level node has no single child.
		// A background workflow child records its model in its own run's status, linked back by parentWorkflowRunId.
		const recordedModel = (step ?? (node.status.mode === "single" ? node.status.steps?.[0] : undefined))?.resolvedModel
			?? (step?.runId ? workflowChildRunModel(step.runId, node.status.runId, currentSessionId, asyncDirRoot, resultsDir, deps.state) : undefined);

		return finalizeInspectReply({
			request,
			runId: node.status.runId,
			status: node.status.state,
			label,
			task: transcript.task,
			messages: transcript.messages,
			finalOutputRaw,
			recordedModel,
		});
	} catch {
		return errorReply(request, "internal", "Inspection could not read the run artifacts.");
	}
}

export function encodeInspectReply(reply: InspectReply): string[] {
	return [`${INSPECT_WIDGET_PREFIX}${JSON.stringify(reply)}`];
}

/** Parse the slash-command args and always return a correlated inspect reply. */
export function handleInspectRpcArgs(args: string, deps: InspectDeps = {}): InspectReply {
	const parsed = parseInspectRequest(args);
	if (parsed.error || !parsed.request) {
		// Echo a well-formed requestId so the host can correlate the failure.
		const firstToken = args.trim().split(/\s+/)[0];
		const echo = firstToken !== undefined && REQUEST_ID_PATTERN.test(firstToken) ? { requestId: firstToken } : {};
		return errorReply(echo, "invalid_request", parsed.error ?? "Invalid inspect request.");
	}
	return buildInspectReply(parsed.request, deps);
}
