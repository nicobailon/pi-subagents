import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ExtensionAPI, MessageStartEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ChildSupervisorMetadata } from "../runs/shared/child-runtime-config.ts";
import type { ParentWake } from "../shared/parent-wake.ts";
import { ASYNC_DIR, INTERCOM_DETACH_REQUEST_EVENT, POLL_INTERVAL_MS, TEMP_ROOT_DIR, type ControlEvent, type IntercomEventBus, type SubagentState } from "../shared/types.ts";
import { readStatus } from "../shared/utils.ts";
import { toolCall } from "../shared/tool-call.ts";
import { inheritedSessionIds } from "../shared/session-succession.ts";
import { ownsRunStartedBeforeReplacement } from "../runs/shared/run-ownership.ts";
import { createJsonFileExclusive, writeAtomicJson, writePrivateAtomicJson } from "../shared/atomic-json.ts";
import { shouldUseNativeFsWatch } from "../shared/watch-strategy.ts";
import { MODEL_ONLY_TOOL } from "../shared/extension-context.ts";
import { reportSessionWarning } from "../shared/session-warnings.ts";
import {
	SUPERVISOR_REQUEST_MESSAGE_TYPE,
	SUPERVISOR_REPLY_ENTRY_TYPE,
	supervisorReplyHint,
	type SupervisorReason,
	type SupervisorReplyEntryData,
} from "./supervisor-ui.ts";

const SUPERVISOR_CHANNEL_ROOT = path.join(TEMP_ROOT_DIR, "supervisor-channels");
const REQUESTS_DIR = "requests";
const REPLIES_DIR = "replies";
const MAX_MESSAGE_BYTES = 64 * 1024;
const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;
const SUPERVISOR_ASK_TIMEOUT_ERROR = "Timed out waiting for supervisor reply.";
// How long past its deadline a child keeps retrying to save its timeout (a full disk) before it gives up without it.
const TIMEOUT_SAVE_RETRY_MS = 10_000;
const CHANNEL_POLL_MS = Math.min(POLL_INTERVAL_MS, 500);
const CHANNEL_SAFETY_POLL_MS = 5000;
const STALE_EMPTY_CHANNEL_AGE_MS = 60 * 1000;
const STALE_EMPTY_CHANNEL_CLEANUP_INTERVAL_MS = 60 * 1000;
const MAX_SUPERVISOR_REQUEST_CORRELATIONS = 256;
const SUPERVISOR_REQUEST_CORRELATION_RETENTION_MS = 10 * 60 * 1000;

export type SupervisorRequestState = "pending" | "resolved" | "unknown";

interface SupervisorRequest {
	type: "subagent.supervisor.request";
	id: string;
	createdAt: number;
	expiresAt?: number;
	reason: SupervisorReason;
	message: string;
	expectsReply: boolean;
	orchestratorTarget?: string;
	orchestratorSessionId?: string;
	runId: string;
	agent: string;
	childIndex: number;
	toolCallId?: string;
	childTarget?: string;
	interview?: unknown;
}

interface PendingSupervisorRequest extends SupervisorRequest {
	channelDir: string;
	requestFile: string;
}

interface SupervisorRequestCorrelation {
	request: PendingSupervisorRequest;
	state: Exclude<SupervisorRequestState, "unknown">;
	updatedAt: number;
}

interface EndedSupervisorRequest {
	request: PendingSupervisorRequest;
	// "deadline": the request file went missing after the ask deadline, so the ask expired or the run stopped then.
	lifecycle: Exclude<SupervisorRequestLifecycle, "pending" | "wrong-session"> | "deadline";
	/** When the parent noticed the ending; also the pruning clock. */
	endedAt: number;
	/** When the ending happened, when the parent knows it. */
	eventAt?: number;
}

interface SupervisorReply {
	type: "subagent.supervisor.reply";
	requestId: string;
	createdAt: number;
	message: string;
	/** Transport failure, never a supervisor decision or approval. */
	error?: string;
}

interface ContactSupervisorParams {
	reason: SupervisorReason;
	message?: string;
	interview?: unknown;
}

interface ParentActionInput {
	action: "pending" | "reply";
	to?: string;
	message?: string;
	replyTo?: string;
}

type SupervisorWatch = (filename: fs.PathLike, listener: fs.WatchListener<string>) => fs.FSWatcher;

interface NativeSupervisorChannelDeps {
	/** Owned live/final-drain mailboxes. Only a completed poll retires the snapshot, never a demand probe. */
	getChannelDirs?: () => { dirs: string[]; retire?: () => void };
	/** Retained scheduled states for the current runtime owner, never foreign owners. */
	getCurrentOwnerStates?: () => Iterable<SubagentState>;
	parentWake?: Pick<ParentWake, "sendMessage">;
	platform?: NodeJS.Platform;
	watch?: SupervisorWatch;
	timers?: Pick<typeof globalThis, "setInterval" | "clearInterval" | "setImmediate" | "clearImmediate">;
}

const ContactSupervisorParamsSchema = Type.Object({
	reason: Type.String({ enum: ["need_decision", "interview_request", "progress_update"] }),
	message: Type.Optional(Type.String()),
	interview: Type.Optional(Type.Unsafe({ type: "object", additionalProperties: true })),
}, { additionalProperties: false });

function safeSegment(value: string): string {
	return value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

export function resolveSupervisorChannelDir(runId: string, agent: string, childIndex: number): string {
	return path.join(SUPERVISOR_CHANNEL_ROOT, `${safeSegment(runId)}-${safeSegment(agent)}-${childIndex}`);
}

export function ensureSupervisorChannelDir(channelDir: string): void {
	fs.mkdirSync(path.join(channelDir, REQUESTS_DIR), { recursive: true, mode: 0o700 });
	fs.mkdirSync(path.join(channelDir, REPLIES_DIR), { recursive: true, mode: 0o700 });
}

function requestPath(channelDir: string, requestId: string): string {
	return path.join(channelDir, REQUESTS_DIR, `${safeSegment(requestId)}.json`);
}

function replyPath(channelDir: string, requestId: string): string {
	return path.join(channelDir, REPLIES_DIR, `${safeSegment(requestId)}.json`);
}

function reasonHeading(reason: SupervisorReason): string {
	if (reason === "interview_request") return "Subagent requests a structured supervisor interview.";
	if (reason === "progress_update") return "Subagent progress update.";
	return "Subagent needs a supervisor decision.";
}

function parseStructuredReply(message: string): { value?: unknown; error?: string } {
	const trimmed = message.trim();
	const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1]?.trim();
	try {
		return { value: JSON.parse(fenced ?? trimmed) };
	} catch (error) {
		return { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
	}
}

export function askTimeoutMs(): number {
	const parsed = Number(process.env.PI_INTERCOM_ASK_TIMEOUT_MS);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ASK_TIMEOUT_MS;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Supervisor request cancelled."));
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = () => {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			cleanup();
			reject(new Error("Supervisor request cancelled."));
		};
		timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** The owning parent moves `expiresAt` forward while Pi still holds the request's notice back from its model. */
function extendedDeadline(requestFile: string, deadline: number): number {
	try {
		const expiresAt = (JSON.parse(fs.readFileSync(requestFile, "utf-8")) as { expiresAt?: unknown }).expiresAt;
		return typeof expiresAt === "number" && Number.isFinite(expiresAt) ? Math.max(deadline, expiresAt) : deadline;
	} catch {
		return deadline;
	}
}

/** The reply, or undefined while there is none. Throws the error a reply carries, or why it can't be read. */
function readReply(file: string, requestId: string): SupervisorReply | undefined {
	let parsed: Partial<SupervisorReply>;
	try {
		parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<SupervisorReply>;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	if (parsed.type !== "subagent.supervisor.reply" || parsed.requestId !== requestId || typeof parsed.message !== "string") return undefined;
	if (typeof parsed.error === "string") throw new Error(parsed.error);
	return parsed as SupervisorReply;
}

/**
 * Ends a question with `record` unless it has ended already. The reply file decides: it is created complete in one
 * step (true), or it is there already (false). A failure leaves the question open, so the caller can try again.
 * Where hard links are unavailable, two callers in the same instant can both get true (see createJsonFileExclusive).
 */
function endQuestion(channelDir: string, requestId: string, record: SupervisorReply): boolean {
	return createJsonFileExclusive(replyPath(channelDir, requestId), record, { mode: 0o600, renameWithoutLinks: true });
}

function errorRecord(requestId: string, error: string): SupervisorReply {
	return { type: "subagent.supervisor.reply", requestId, createdAt: Date.now(), message: "", error };
}

async function waitForReply(channelDir: string, requestId: string, initialDeadline: number, signal?: AbortSignal): Promise<SupervisorReply> {
	const file = replyPath(channelDir, requestId);
	const request = requestPath(channelDir, requestId);
	let deadline = initialDeadline;
	for (;;) {
		if (signal?.aborted) throw new Error("Supervisor request cancelled.");
		const reply = readReply(file, requestId);
		if (reply) return reply;
		if (Date.now() > deadline) {
			let ended = false;
			try {
				ended = endQuestion(channelDir, requestId, errorRecord(requestId, SUPERVISOR_ASK_TIMEOUT_ERROR));
			} catch {
				// The timeout could not be saved (a full disk): the question stays open, so try again.
			}
			if (ended) throw new Error(SUPERVISOR_ASK_TIMEOUT_ERROR);
			// Not ended by this call: a reply is there to read, or saving keeps failing. Either way, give up in the end.
			if (Date.now() > deadline + TIMEOUT_SAVE_RETRY_MS) {
				removeRequestFile(request);
				const last = readReply(file, requestId);
				if (last) return last;
				throw new Error(SUPERVISOR_ASK_TIMEOUT_ERROR);
			}
		}
		await delay(250, signal);
		deadline = extendedDeadline(request, deadline);
	}
}

/**
 * Ends an ask a placed child relayed as a local child ends its own wait, on the parent's clock, since the pane may
 * run on another machine: once `deadline` and any later expiresAt in the request file have passed, the timeout error
 * becomes the ask's reply, which the relay delivers like any other. Returns the deadline still ahead, or undefined
 * once the ask has ended; throws when the timeout could not be saved, for the next tick to retry.
 */
export function timeOutRelayedSupervisorAsk(channelDir: string, requestId: string, deadline: number): number | undefined {
	const now = Date.now();
	const request = requestPath(channelDir, requestId);
	const current = now > deadline ? extendedDeadline(request, deadline) : deadline;
	if (now <= current) return current;
	endQuestion(channelDir, requestId, errorRecord(requestId, SUPERVISOR_ASK_TIMEOUT_ERROR));
	removeRequestFile(request);
	return undefined;
}

/**
 * After the relay handed a reply to its pane child: the request goes, and the reply becomes a record without a
 * message, which no reader delivers. The file stays, so the question stays ended and no later answer is accepted.
 */
export function markSupervisorReplyDelivered(channelDir: string, requestId: string): void {
	removeRequestFile(requestPath(channelDir, requestId));
	writePrivateAtomicJson(replyPath(channelDir, requestId), { type: "subagent.supervisor.reply", requestId, createdAt: Date.now(), delivered: true });
}

async function sendSupervisorRequest(params: ContactSupervisorParams, metadata: ChildSupervisorMetadata, signal?: AbortSignal, toolCallId?: string): Promise<AgentToolResult<Record<string, unknown>>> {
	if (!params.message?.trim() && params.reason !== "interview_request") {
		throw new Error("message is required for supervisor decisions and progress updates.");
	}
	ensureSupervisorChannelDir(metadata.channelDir);
	const requestId = randomUUID();
	const expectsReply = params.reason !== "progress_update";
	const createdAt = Date.now();
	const replyDeadline = createdAt + askTimeoutMs();
	const expiresAt = expectsReply ? replyDeadline : undefined;
	const message = params.message?.trim() ?? "";
	const requestToolCallId = typeof toolCallId === "string" && toolCallId.length > 0 ? toolCallId : undefined;
	const request: SupervisorRequest = {
		type: "subagent.supervisor.request",
		id: requestId,
		createdAt,
		...(expiresAt !== undefined ? { expiresAt } : {}),
		reason: params.reason,
		message,
		expectsReply,
		...(metadata.orchestratorTarget ? { orchestratorTarget: metadata.orchestratorTarget } : {}),
		...(metadata.orchestratorSessionId ? { orchestratorSessionId: metadata.orchestratorSessionId } : {}),
		runId: metadata.runId,
		agent: metadata.agent,
		childIndex: metadata.childIndex,
		...(requestToolCallId ? { toolCallId: requestToolCallId } : {}),
		...(metadata.childTarget ? { childTarget: metadata.childTarget } : {}),
		...(params.interview !== undefined ? { interview: params.interview } : {}),
	};
	const serialized = JSON.stringify(request, null, "\t");
	if (Buffer.byteLength(serialized, "utf-8") > MAX_MESSAGE_BYTES) throw new Error("Supervisor request is too large.");
	writeAtomicJson(requestPath(metadata.channelDir, requestId), request);

	if (!expectsReply) {
		return {
			content: [{ type: "text", text: "Supervisor progress update queued." }],
			details: { delivered: true, requestId, reason: params.reason },
		};
	}

	try {
		const reply = await waitForReply(metadata.channelDir, requestId, replyDeadline, signal);
		const details: Record<string, unknown> = { requestId, reason: params.reason };
		if (params.reason === "interview_request") {
			const structured = parseStructuredReply(reply.message);
			if (structured.error) details.structuredReplyParseError = structured.error;
			else details.structuredReply = structured.value;
		}
		return {
			content: [{ type: "text", text: `**Reply from supervisor:**\n${reply.message}` }],
			details,
		};
	} catch (error) {
		if (signal?.aborted) {
			// An answer being saved now is then refused instead of reported as sent.
			try { endQuestion(metadata.channelDir, requestId, errorRecord(requestId, "Supervisor request withdrawn: the child stopped waiting.")); } catch {}
		}
		removeRequestFile(requestPath(metadata.channelDir, requestId));
		throw error;
	}
}

function hasTool(pi: ExtensionAPI, name: string): boolean {
	try {
		return pi.getAllTools?.().some((tool: { name?: unknown }) => tool.name === name) === true;
	} catch {
		return false;
	}
}

/**
 * What the model sees of `contact_supervisor`, shared by a child's working tool and the
 * top-level session's refusing one: a forked child's tool list then equals its parent's, so its
 * first request can reuse the parent's prompt cache.
 */
export const CONTACT_SUPERVISOR_TOOL_NAME = "contact_supervisor";

const CONTACT_SUPERVISOR_DECLARATION = {
	name: CONTACT_SUPERVISOR_TOOL_NAME,
	...MODEL_ONLY_TOOL,
	label: "Contact Supervisor",
	description: "Contact the parent/supervisor session for a blocking decision, structured interview, or progress update.",
	parameters: ContactSupervisorParamsSchema,
};

export const TOP_LEVEL_SUPERVISOR_REFUSAL = "contact_supervisor works only inside a subagent; this session has no supervisor.";

/** `contact_supervisor` for a session that is not a subagent: every call is an error. */
export function topLevelSupervisorTool(): ToolDefinition<typeof ContactSupervisorParamsSchema, Record<string, unknown>> {
	return {
		...CONTACT_SUPERVISOR_DECLARATION,
		async execute() {
			return { isError: true, content: [{ type: "text", text: TOP_LEVEL_SUPERVISOR_REFUSAL }], details: {} };
		},
	};
}

/**
 * Register the child-side `contact_supervisor` tool. The host passes the
 * channel metadata in the child runtime config.
 */
export function registerNativeSupervisorClient(pi: ExtensionAPI, metadata: ChildSupervisorMetadata | undefined): void {
	if (!metadata || hasTool(pi, CONTACT_SUPERVISOR_TOOL_NAME)) return;
	const tool: ToolDefinition<typeof ContactSupervisorParamsSchema, Record<string, unknown>> = {
		...CONTACT_SUPERVISOR_DECLARATION,
		execute(id, params, signal) {
			return sendSupervisorRequest(params as ContactSupervisorParams, metadata, signal, id);
		},
	};
	pi.registerTool(tool);
}

function parseRequestFile(file: string, channelDir: string): PendingSupervisorRequest | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<SupervisorRequest>;
		if (parsed.type !== "subagent.supervisor.request") return undefined;
		if (typeof parsed.id !== "string" || !parsed.id) return undefined;
		if (parsed.reason !== "need_decision" && parsed.reason !== "interview_request" && parsed.reason !== "progress_update") return undefined;
		if (typeof parsed.message !== "string" || (!parsed.message.trim() && parsed.reason !== "interview_request")) return undefined;
		if (typeof parsed.runId !== "string" || typeof parsed.agent !== "string" || typeof parsed.childIndex !== "number") return undefined;
		return {
			...parsed as SupervisorRequest,
			...(typeof parsed.toolCallId === "string" && parsed.toolCallId.length > 0 ? { toolCallId: parsed.toolCallId } : { toolCallId: undefined }),
			channelDir,
			requestFile: file,
		};
	} catch {
		return undefined;
	}
}

function isMissingSupervisorDirectory(error: unknown, platform: NodeJS.Platform): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || (platform === "win32" && code === "UNKNOWN");
}

function listRequestFiles(channelDirs: string[] | undefined, platform: NodeJS.Platform): Array<{ channelDir: string; file: string }> {
	if (!channelDirs) {
		try {
			channelDirs = fs.readdirSync(SUPERVISOR_CHANNEL_ROOT, { withFileTypes: true })
				.filter(entry => entry.isDirectory()).map(entry => path.join(SUPERVISOR_CHANNEL_ROOT, entry.name));
		} catch (error) {
			if (isMissingSupervisorDirectory(error, platform)) return [];
			throw error;
		}
	}
	const files: Array<{ channelDir: string; file: string }> = [];
	for (const channelDir of channelDirs) {
		const requestsDir = path.join(channelDir, REQUESTS_DIR);
		let requestEntries: fs.Dirent[];
		try {
			requestEntries = fs.readdirSync(requestsDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const requestEntry of requestEntries) {
			if (requestEntry.isFile() && requestEntry.name.endsWith(".json")) files.push({ channelDir, file: path.join(requestsDir, requestEntry.name) });
		}
	}
	return files;
}

function readDirectoryEntries(dir: string, platform: NodeJS.Platform): fs.Dirent[] | undefined {
	try {
		return fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (isMissingSupervisorDirectory(error, platform)) return [];
		return undefined;
	}
}

function directoryMtimeMs(dir: string): number {
	try {
		return fs.statSync(dir).mtimeMs;
	} catch {
		return 0;
	}
}

function removeEmptyDirectory(dir: string): boolean {
	try {
		fs.rmdirSync(dir);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return true;
		if (code === "ENOTEMPTY" || code === "EEXIST" || code === "EPERM" || code === "EBUSY") return false;
		throw error;
	}
}

function removeStaleEmptySupervisorChannel(channelDir: string, nowMs: number, platform: NodeJS.Platform): boolean {
	const requestsDir = path.join(channelDir, REQUESTS_DIR);
	const repliesDir = path.join(channelDir, REPLIES_DIR);
	const newestKnownMtimeMs = Math.max(
		directoryMtimeMs(channelDir),
		directoryMtimeMs(requestsDir),
		directoryMtimeMs(repliesDir),
	);
	if (nowMs - newestKnownMtimeMs < STALE_EMPTY_CHANNEL_AGE_MS) return false;

	const requestEntries = readDirectoryEntries(requestsDir, platform);
	if (!requestEntries || requestEntries.length > 0) return false;
	const replyEntries = readDirectoryEntries(repliesDir, platform);
	if (!replyEntries || replyEntries.length > 0) return false;

	if (!removeEmptyDirectory(requestsDir)) return false;
	if (!removeEmptyDirectory(repliesDir)) return false;
	if (!removeEmptyDirectory(channelDir)) return false;
	return true;
}

function cleanupStaleEmptySupervisorChannels(nowMs = Date.now(), platform: NodeJS.Platform = process.platform): number {
	let channelEntries: fs.Dirent[];
	try {
		channelEntries = fs.readdirSync(SUPERVISOR_CHANNEL_ROOT, { withFileTypes: true });
	} catch (error) {
		if (isMissingSupervisorDirectory(error, platform)) return 0;
		throw error;
	}

	let removed = 0;
	for (const entry of channelEntries) {
		if (!entry.isDirectory()) continue;
		try {
			if (removeStaleEmptySupervisorChannel(path.join(SUPERVISOR_CHANNEL_ROOT, entry.name), nowMs, platform)) removed++;
		} catch {
			// Cleanup is opportunistic; active writers can race with us and will be picked up by a later pass.
		}
	}
	return removed;
}

function requestMatchesOwner(request: SupervisorRequest, state: Pick<SubagentState, "supervisorOwnerSessionId" | "currentSessionId">): boolean {
	const currentSessionId = state.supervisorOwnerSessionId;
	if (currentSessionId && request.orchestratorSessionId === currentSessionId) return true;
	// orchestratorSessionId is Pi's runtime session id, while inherited sessions are known by session file,
	// so an inherited run's ask is matched through the run's recorded owner. This runs inside the poll's
	// timers and watchers, where a throw exits Pi, so an unreadable status counts as not owned.
	// A run the replaced session started after the switch was launched where it is open again, which answers it.
	if (!state.currentSessionId || inheritedSessionIds(state.currentSessionId).length === 0) return false;
	if (!request.runId || request.runId.startsWith(".") || path.basename(request.runId) !== request.runId) return false;
	try {
		return ownsRunStartedBeforeReplacement(state.currentSessionId, readStatus(path.join(ASYNC_DIR, request.runId)));
	} catch {
		return false;
	}
}

function rememberedForegroundChild(request: SupervisorRequest, state: SubagentState) {
	const run = state.foregroundRuns?.get(request.runId);
	const child = run?.children.find((candidate) => candidate.index === request.childIndex && candidate.agent === request.agent)
		?? run?.children[request.childIndex];
	return run && child ? { run, child } : undefined;
}

function markForegroundSupervisorAttention(request: SupervisorRequest, state: SubagentState): void {
	const remembered = rememberedForegroundChild(request, state);
	if (!remembered || remembered.child.status !== "detached") return;
	const updatedAt = Date.now();
	remembered.run.updatedAt = updatedAt;
	remembered.child.activityState = "needs_attention";
	remembered.child.lastActivityAt = request.createdAt;
	remembered.child.currentTool = "contact_supervisor";
	remembered.child.currentToolStartedAt = request.createdAt;
	remembered.child.updatedAt = updatedAt;
}

function clearForegroundSupervisorAttention(request: SupervisorRequest, pending: Map<string, PendingSupervisorRequest>, state: SubagentState): void {
	if ([...pending.values()].some((candidate) =>
		candidate.expectsReply
		&& candidate.runId === request.runId
		&& candidate.agent === request.agent
		&& candidate.childIndex === request.childIndex
	)) return;
	const remembered = rememberedForegroundChild(request, state);
	if (!remembered || remembered.child.status !== "detached") return;
	const updatedAt = Date.now();
	remembered.run.updatedAt = updatedAt;
	remembered.child.activityState = undefined;
	remembered.child.lastActivityAt = updatedAt;
	remembered.child.currentTool = undefined;
	remembered.child.currentToolStartedAt = undefined;
	remembered.child.updatedAt = updatedAt;
}

function removeRequestFile(file: string): void {
	try {
		fs.rmSync(file, { force: true });
	} catch {
		// Request cleanup is best-effort; reply files and timeout errors remain authoritative.
	}
}

/**
 * Rewrites a file in place, false when it is gone. A child removes its request file when it stops waiting, and a
 * rename would bring that file back. Readers can catch the rewrite half done; they keep the deadline they had.
 */
function rewriteExistingFile(file: string, content: string): boolean {
	let fd: number;
	try {
		fd = fs.openSync(file, "r+");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	try {
		const bytes = Buffer.from(content, "utf-8");
		fs.writeSync(fd, bytes, 0, bytes.length, 0);
		fs.ftruncateSync(fd, bytes.length);
	} finally {
		fs.closeSync(fd);
	}
	return true;
}

type SupervisorRequestLifecycle = "pending" | "resolved" | "expired" | "inactive" | "missing" | "wrong-session";
type SupervisorRequestLifecycleObserver = (request: PendingSupervisorRequest, lifecycle: SupervisorRequestLifecycle, eventAt?: number) => void;

function requestExpiresAt(request: SupervisorRequest, now: number): number {
	const expiresAt = (request as { expiresAt?: unknown }).expiresAt;
	if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) return expiresAt;
	return Number.isFinite(request.createdAt) ? request.createdAt + askTimeoutMs() : now;
}

function requestRunInactive(request: SupervisorRequest, state: SubagentState): boolean {
	if (state.foregroundControls.has(request.runId)) return false;
	const foreground = rememberedForegroundChild(request, state);
	if (foreground) return foreground.child.status !== "detached";

	const asyncJob = state.asyncJobs.get(request.runId);
	if (!asyncJob) return false;
	if (asyncJob.status === "complete" || asyncJob.status === "failed" || asyncJob.status === "paused") return true;
	const stepStatus = asyncJob.steps?.[request.childIndex]?.status;
	return stepStatus === "complete" || stepStatus === "completed" || stepStatus === "failed" || stepStatus === "paused";
}

function requestLifecycle(request: PendingSupervisorRequest, state: SubagentState, now: number, runState: SubagentState): SupervisorRequestLifecycle {
	if (!requestMatchesOwner(request, state)) return "wrong-session";
	if (!fs.existsSync(request.requestFile)) return "missing";
	if (request.expectsReply && fs.existsSync(replyPath(request.channelDir, request.id))) return "resolved";
	if (request.expectsReply && now > requestExpiresAt(request, now)) return "expired";
	if (request.expectsReply && requestRunInactive(request, runState)) return "inactive";
	return "pending";
}

function cleanupRequestLifecycle(request: PendingSupervisorRequest, lifecycle: SupervisorRequestLifecycle): void {
	if (lifecycle === "resolved" || lifecycle === "expired" || lifecycle === "inactive") removeRequestFile(request.requestFile);
}

function refreshPendingRequests(pending: Map<string, PendingSupervisorRequest>, state: SubagentState, onLifecycle: SupervisorRequestLifecycleObserver, runState: (request: SupervisorRequest) => SubagentState): void {
	const now = Date.now();
	for (const request of pending.values()) {
		const lifecycle = requestLifecycle(request, state, now, runState(request));
		if (lifecycle === "pending") continue;
		pending.delete(request.id);
		onLifecycle(request, lifecycle);
		cleanupRequestLifecycle(request, lifecycle);
	}
}

function pendingHeader(request: PendingSupervisorRequest): string {
	return `- ${request.id}: ${request.agent} [${request.runId}#${request.childIndex}] ${request.reason}.`;
}

function formatPendingLine(request: PendingSupervisorRequest): string {
	const replyHint = request.expectsReply ? ` Reply: ${supervisorReplyHint(request.id)}` : "";
	const header = `${pendingHeader(request)}${replyHint}`;
	// The request notice can be missed; pending is the parent's only way to read the question again.
	return request.message ? `${header}\n  ${request.message.replace(/\n/g, "\n  ")}` : header;
}

function requestVisibleText(request: PendingSupervisorRequest): string {
	const lines = [
		reasonHeading(request.reason),
		`Run: ${request.runId}`,
		`Agent: ${request.agent}`,
		`Child index: ${request.childIndex}`,
	];
	lines.push("");
	if (request.message) lines.push(request.message);
	if (request.reason === "interview_request") {
		lines.push(
			"",
			"Structured response requested. Reply with JSON, optionally fenced in ```json, matching the requested interview shape.",
		);
		if (request.interview !== undefined) lines.push(JSON.stringify(request.interview, null, "\t"));
	}
	if (request.expectsReply) lines.push("", `Reply with: ${supervisorReplyHint(request.id)}`);
	lines.push("", `Live guidance: ${toolCall("subagent_steer", { id: request.runId, message: "...", index: request.childIndex })}${request.expectsReply ? " (Reply to the pending request first.)" : ""}`);
	return lines.join("\n").trimEnd();
}

function writeReply(request: PendingSupervisorRequest, message: string): SupervisorReply | undefined {
	if (!message.trim()) throw new Error("message is required for supervisor replies.");
	const reply: SupervisorReply = {
		type: "subagent.supervisor.reply",
		requestId: request.id,
		createdAt: Date.now(),
		message: message.trim(),
	};
	if (!endQuestion(request.channelDir, request.id, reply)) return undefined;
	removeRequestFile(request.requestFile);
	return reply;
}

function appendSupervisorReplyEntry(pi: ExtensionAPI, request: PendingSupervisorRequest, reply: SupervisorReply): void {
	const appendEntry = (pi as {
		appendEntry?: (customType: string, data?: SupervisorReplyEntryData) => void;
	}).appendEntry;
	if (typeof appendEntry !== "function") return;
	try {
		appendEntry.call(pi, SUPERVISOR_REPLY_ENTRY_TYPE, {
			requestId: request.id,
			reason: request.reason,
			runId: request.runId,
			agent: request.agent,
			childIndex: request.childIndex,
			...(request.childTarget ? { childTarget: request.childTarget } : {}),
			message: reply.message,
			createdAt: reply.createdAt,
		});
	} catch (error) {
		// The reply file is authoritative; a UI journal failure must not undo a delivered reply.
		console.error("Failed to journal native supervisor reply:", error);
	}
}

function endedRequestText(ended: EndedSupervisorRequest, runState: SubagentState): string {
	const { request } = ended;
	const iso = (time: number) => new Date(time).toISOString();
	const when = ended.eventAt !== undefined ? ` at ${iso(ended.eventAt)}` : ` (noticed at ${iso(ended.endedAt)})`;
	const subject = `Supervisor request '${request.id}' from ${request.agent} [${request.runId}#${request.childIndex}]`;
	const runStatus = runState.asyncJobs.get(request.runId)?.status;
	const runNow = runStatus && runStatus !== "queued" && runStatus !== "running" ? ` Run ${request.runId} is now ${runStatus}.` : "";
	switch (ended.lifecycle) {
		case "resolved": return `${subject} was already answered${when}.`;
		case "expired": return `${subject} expired${when}: no reply arrived before the child's ask timeout.`;
		case "deadline": return `${subject} ended around its ask deadline${when}: either no reply arrived before the child's ask timeout, or its run was stopped just before then.${runNow}`;
		case "inactive": return `${subject} was closed because its child run ended${when}.${runNow}`;
		case "missing": return `${subject} was withdrawn by the child before its ask deadline${when}. A child withdraws its request when its run is stopped, interrupted or times out, for example when a workflow aborts its other children after one fails.${runNow}`;
	}
}

function resolvePendingRequest(pending: Map<string, PendingSupervisorRequest>, params: ParentActionInput, ended: Map<string, EndedSupervisorRequest>, runState: (request: SupervisorRequest) => SubagentState): PendingSupervisorRequest {
	const requests = [...pending.values()].filter((request) => request.expectsReply);
	if (params.replyTo) {
		const request = pending.get(params.replyTo);
		if (!request) {
			// A child stops waiting after its ask timeout and may ask again under a new id. Its first
			// notice can reach a busy parent after that, so name what can still be answered.
			const current = requests.length ? `Pending now:\n${requests.map(pendingHeader).join("\n")}` : "No pending supervisor requests.";
			const endedRequest = ended.get(params.replyTo);
			if (endedRequest) throw new Error(`${endedRequestText(endedRequest, runState(endedRequest.request))} ${current}`);
			throw new Error(`No pending supervisor request found for replyTo '${params.replyTo}'. It was answered, expired or withdrawn. ${current}`);
		}
		return request;
	}
	if (params.to) {
		const normalizedTo = params.to.toLowerCase();
		const matches = requests.filter((request) =>
			request.id.toLowerCase().startsWith(normalizedTo)
			|| request.agent.toLowerCase() === normalizedTo
			|| request.childTarget?.toLowerCase() === normalizedTo,
		);
		if (matches.length === 1) return matches[0]!;
		if (matches.length > 1) throw new Error(`Multiple pending supervisor requests match '${params.to}'. Use replyTo.`);
		throw new Error(`No pending supervisor request matches '${params.to}'. Use replyTo.`);
	}
	if (requests.length === 1) return requests[0]!;
	if (requests.length === 0) throw new Error("No pending supervisor requests need a reply.");
	throw new Error("Multiple pending supervisor requests need replies. Use replyTo.");
}

function publicPendingRequests(pending: Map<string, PendingSupervisorRequest>) {
	return [...pending.values()].map((request) => ({
		id: request.id,
		runId: request.runId,
		agent: request.agent,
		childIndex: request.childIndex,
		reason: request.reason,
		expectsReply: request.expectsReply,
	}));
}

export type ParentAction = (input: ParentActionInput) => Promise<AgentToolResult<{ pending?: ReturnType<typeof publicPendingRequests>; replyTo?: string; runId?: string; agent?: string }>>;

export function createNativeSupervisorChannel(pi: ExtensionAPI, state: SubagentState, deps: NativeSupervisorChannelDeps = {}): {
	start: () => void;
	activateTransport: () => void;
	findPendingAsks: (target: { runId: string; agent: string; childIndex: number }) => string[];
	hasPendingRequests: () => boolean;
	dispose: () => void;
	pending: Map<string, PendingSupervisorRequest>;
	getSupervisorRequestState: (event: ControlEvent) => SupervisorRequestState;
	answeredSupervisorCall: NonNullable<SubagentState["answeredSupervisorCall"]>;
	runParentAction: ParentAction;
} {
	const watch = deps.watch ?? fs.watch;
	const timers = deps.timers ?? globalThis;
	const runState = (request: SupervisorRequest): SubagentState => {
		for (const ownerState of deps.getCurrentOwnerStates?.() ?? []) {
			if (ownerState.asyncJobs.has(request.runId)) return ownerState;
		}
		return state;
	};
	const pending = new Map<string, PendingSupervisorRequest>();
	// One continuation and one warning per request; never auto-answer or loop.
	const settleNotices = new Map<string, "reminded" | "warned" | "handled">();
	let unsubscribeSettle: (() => void) | undefined;
	// Asks whose notice Pi queued behind a busy parent run. The child's wait counts from its request,
	// so until the parent's model can see one, its expiresAt keeps moving forward.
	const queuedNotices = new Set<string>();
	let unsubscribeDelivery: Array<(() => void) | undefined> | undefined;
	const requestCorrelations = new Map<string, SupervisorRequestCorrelation>();
	const correlationKey = (request: { runId: string; agent: string; childIndex: number; toolCallId?: string }): string | undefined => {
		if (!request.toolCallId) return undefined;
		return JSON.stringify([request.runId, request.agent, request.childIndex, request.toolCallId]);
	};
	const pruneRequestCorrelations = (now = Date.now()): void => {
		for (const [key, correlation] of requestCorrelations) {
			if (correlation.state === "resolved" && now - correlation.updatedAt > SUPERVISOR_REQUEST_CORRELATION_RETENTION_MS) requestCorrelations.delete(key);
		}
		while (requestCorrelations.size > MAX_SUPERVISOR_REQUEST_CORRELATIONS) {
			const oldest = requestCorrelations.keys().next().value;
			if (oldest === undefined) break;
			requestCorrelations.delete(oldest);
		}
	};
	const rememberPendingRequest = (request: PendingSupervisorRequest): void => {
		const key = correlationKey(request);
		if (!key || !request.expectsReply) return;
		requestCorrelations.set(key, { request, state: "pending", updatedAt: Date.now() });
		pruneRequestCorrelations();
	};
	const rememberResolvedRequest = (request: PendingSupervisorRequest): void => {
		const key = correlationKey(request);
		if (!key || !request.expectsReply) return;
		requestCorrelations.set(key, { request, state: "resolved", updatedAt: Date.now() });
		pruneRequestCorrelations();
	};
	// How each request ended, so a late reply can say why it is gone instead of a generic miss.
	const endedRequests = new Map<string, EndedSupervisorRequest>();
	const rememberEndedRequest = (request: PendingSupervisorRequest, lifecycle: EndedSupervisorRequest["lifecycle"], eventAt: number | undefined): void => {
		if (!request.expectsReply) return;
		const now = Date.now();
		endedRequests.delete(request.id);
		endedRequests.set(request.id, { request, lifecycle, endedAt: now, ...(eventAt !== undefined ? { eventAt } : {}) });
		for (const [id, ended] of endedRequests) {
			if (now - ended.endedAt <= SUPERVISOR_REQUEST_CORRELATION_RETENTION_MS && endedRequests.size <= MAX_SUPERVISOR_REQUEST_CORRELATIONS) break;
			endedRequests.delete(id);
		}
	};
	const observeRequestLifecycle: SupervisorRequestLifecycleObserver = (request, lifecycle, eventAt) => {
		settleNotices.delete(request.id);
		if (queuedNotices.delete(request.id)) updateDeliverySubscription();
		if (lifecycle !== "wrong-session") rememberResolvedRequest(request);
		// A child that hits its ask deadline deletes its own request file, so a missing file past the deadline can be
		// that timeout or a stop just before it. The parent extends a queued ask's expiresAt in memory too, so a live
		// ask never reads as past it.
		if (lifecycle !== "wrong-session" && lifecycle !== "pending") {
			const now = Date.now();
			const expiresAt = requestExpiresAt(request, now);
			if (lifecycle === "missing" && now > expiresAt) rememberEndedRequest(request, "deadline", expiresAt);
			else rememberEndedRequest(request, lifecycle, lifecycle === "expired" ? expiresAt : eventAt);
		}
		updateSettleSubscription();
	};
	const getSupervisorRequestState = (event: ControlEvent): SupervisorRequestState => {
		if (event.currentTool === "intercom" || event.index === undefined) return "unknown";
		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : undefined;
		if (!toolCallId) return "unknown";
		pruneRequestCorrelations();
		const key = correlationKey({ runId: event.runId, agent: event.agent, childIndex: event.index, toolCallId });
		if (!key) return "unknown";
		const correlation = requestCorrelations.get(key);
		if (!correlation) return "unknown";
		if (correlation.state === "resolved") return "resolved";
		const now = Date.now();
		if (!fs.existsSync(correlation.request.requestFile)
			|| fs.existsSync(replyPath(correlation.request.channelDir, correlation.request.id))
			|| now > requestExpiresAt(correlation.request, now)
			|| requestRunInactive(correlation.request, runState(correlation.request))) {
			rememberResolvedRequest(correlation.request);
			return "resolved";
		}
		return "pending";
	};
	const seenFiles = new Set<string>();
	const requestWatchers = new Map<string, fs.FSWatcher>();
	let rootWatcher: fs.FSWatcher | undefined;
	let poller: ReturnType<typeof setInterval> | undefined;
	let safetyPoller: ReturnType<typeof setInterval> | undefined;
	let deferredWatcherRefresh: ReturnType<typeof setImmediate> | undefined;
	let started = false;
	let lastStaleCleanupAt = 0;
	const platform = deps.platform ?? process.platform;
	const useNativeWatcher = () => !deps.getChannelDirs && shouldUseNativeFsWatch("supervisor-channel", platform) && platform !== "win32";
	const hasTransportDemand = () => {
		if (pending.size > 0) return true;
		if (state.foregroundControls.size > 0) return true;
		if (deps.getChannelDirs?.().dirs.length) return true;
		if ([...state.asyncJobs.values()].some((job) => job.status === "queued" || job.status === "running")) return true;
		for (const ownerState of deps.getCurrentOwnerStates?.() ?? []) {
			for (const job of ownerState.asyncJobs.values()) {
				if (job.status === "queued" || job.status === "running") return true;
			}
		}
		return false;
	};

	const cleanupStaleChannelsIfDue = (): void => {
		if (deps.getChannelDirs) return; // The root owns global retention cleanup.
		const nowMs = Date.now();
		if (nowMs - lastStaleCleanupAt < STALE_EMPTY_CHANNEL_CLEANUP_INTERVAL_MS) return;
		lastStaleCleanupAt = nowMs;
		try {
			cleanupStaleEmptySupervisorChannels(nowMs, platform);
		} catch {
			// Supervisor delivery must not fail because best-effort temp cleanup failed.
		}
	};

	const pollOnce = (): void => {
		cleanupStaleChannelsIfDue();
		// Only display notifications require a live UI context, not request registration.
		refreshPendingRequests(pending, state, observeRequestLifecycle, runState);
		if (queuedNotices.size) extendQueuedNotices();
		const now = Date.now();
		const channels = deps.getChannelDirs?.();
		for (const { channelDir, file } of listRequestFiles(channels?.dirs, platform)) {
			if (seenFiles.has(file)) continue;
			const request = parseRequestFile(file, channelDir);
			if (!request || !requestMatchesOwner(request, state)) continue;
			const lifecycle = requestLifecycle(request, state, now, runState(request));
			if (lifecycle !== "pending") {
				seenFiles.add(file);
				observeRequestLifecycle(request, lifecycle);
				cleanupRequestLifecycle(request, lifecycle);
				continue;
			}
			if (request.expectsReply && runState(request).blockingWorkflowChildren?.has(request.runId)) {
				// Pi cannot deliver an ask behind the workflow tool call that awaits this child.
				// Return a tool error instead of renewing an unreachable ask until the run deadline.
				try {
					endQuestion(channelDir, request.id, errorRecord(request.id, "Supervisor unavailable: the parent is blocked in an async:false workflow and cannot answer this request. Report the blocker and any partial results, then stop. Relaunch the workflow with async:true to allow supervisor replies."));
				} catch (error) {
					console.error(`Failed to report unreachable supervisor request ${request.id}; will retry:`, error);
					continue;
				}
				seenFiles.add(file);
				observeRequestLifecycle(request, "resolved", now);
				cleanupRequestLifecycle(request, "resolved");
				continue;
			}
			seenFiles.add(file);
			if (!request.expectsReply) {
				// Progress is already visible through child activity; do not inject a
				// parent message or trigger a parent model turn.
				removeRequestFile(request.requestFile);
				continue;
			}
			rememberPendingRequest(request);
			pending.set(request.id, request);
			updateSettleSubscription();
			markForegroundSupervisorAttention(request, state);
			// The ask is already queued above. A sendMessage failure (no UI, stale context) must not
			// lose it, and must not abort the loop before the remaining asks register.
			try {
				const appended = (deps.parentWake ?? pi).sendMessage({
					customType: SUPERVISOR_REQUEST_MESSAGE_TYPE,
					content: requestVisibleText(request),
					display: true,
					details: {
						id: request.id,
						requestId: request.id,
						reason: request.reason,
						expectsReply: request.expectsReply,
						runId: request.runId,
						agent: request.agent,
						childIndex: request.childIndex,
						...(request.childTarget ? { childTarget: request.childTarget } : {}),
						...(request.interview !== undefined ? { interview: request.interview } : {}),
						requestBody: request.message,
						replyHint: supervisorReplyHint(request.id),
					},
				}, { triggerTurn: true });
				// false: Pi emits message_start for the notice (steered into a busy run, or starting an idle one); track it until then.
				if (appended === false && started && pending.has(request.id)) {
					queuedNotices.add(request.id);
					updateDeliverySubscription();
				}
			} catch (error) {
				console.error(`Failed to surface supervisor request ${request.id} as a user turn:`, error);
			}
			(pi as { events?: IntercomEventBus }).events?.emit(INTERCOM_DETACH_REQUEST_EVENT, {
				requestId: request.id,
				runId: request.runId,
				agent: request.agent,
				childIndex: request.childIndex,
			});
			if (pending.has(request.id)) markForegroundSupervisorAttention(request, state);
		}
		channels?.retire?.();
		updateSettleSubscription();
	};

	// Never throws: this runs from timers, watchers, setImmediate and event handlers, and Pi exits the process on an
	// uncaught exception, so one unreadable temp directory must not end the session. Callers whose answer a model or a
	// drain decision reads use pollOnce, so a failed scan is not mistaken for "no pending requests".
	const poll = (): void => {
		try {
			pollOnce();
		} catch (error) {
			reportSessionWarning(state, `Supervisor channel poll failed: ${error instanceof Error ? error.message : String(error)}`, "supervisor-channel-poll");
		}
	};

	const handleBeforeSettle = (event: AgentBeforeSettleEvent): AgentBeforeSettleEventResult | undefined => {
		if (!started || event.outcome !== "completed")
			return;
		refreshPendingRequests(pending, state, observeRequestLifecycle, runState);
		if (event.continue || event.context.pendingMessages.length)
			return;
		const messages = event.context.contextMessages;
		const requests = [...pending.values()].filter(request => {
			if (!request.expectsReply || settleNotices.get(request.id) === "warned" || settleNotices.get(request.id) === "handled") return false;
			const index = messages.findLastIndex(message => message.role === "custom"
				&& message.customType === SUPERVISOR_REQUEST_MESSAGE_TYPE
				&& (message.details as { requestId?: string } | undefined)?.requestId === request.id);
			const acted = index !== -1 && messages.slice(index + 1).some(message => message.role === "assistant"
				&& message.content.some(part => part.type === "toolCall" || (part.type === "text" && part.text.trim())));
			if (index === -1 || acted) {
				settleNotices.set(request.id, "handled");
				return false;
			}
			return true;
		});
		updateSettleSubscription();
		if (!requests.length) return;
		const unanswered = requests.filter(request => !settleNotices.has(request.id));
		if (unanswered.length) {
			for (const request of unanswered)
				settleNotices.set(request.id, "reminded");
			return {
				entries: [...event.entries, {
					type: "custom_message",
					customType: "subagent-supervisor-unanswered",
					content: "Silent supervisor wake. Pending request IDs: " + requests.map(request => request.id).join(", ") + `. Check ${toolCall("subagent_status")} and reply within existing authority, or explicitly ask the user for approval. Do not auto-approve.`,
					display: true,
					details: { requestIds: requests.map(request => request.id) },
				}],
				continue: true,
			};
		}
		const unflagged = requests.filter(request => settleNotices.get(request.id) !== "warned");
		if (!unflagged.length)
			return;
		for (const request of unflagged)
			settleNotices.set(request.id, "warned");
		updateSettleSubscription();
		return {
			entries: [...event.entries, {
				type: "custom_message",
				customType: "subagent-supervisor-blocked",
				content: "BLOCKED: unanswered supervisor request IDs: " + unflagged.map(request => request.id).join(", ") + `. Reminder budget exhausted; no reply or approval sent. Inspect ${toolCall("subagent_status")}.`,
				display: true,
				details: { blocked: true, requestIds: unflagged.map(request => request.id) },
			}],
		};
	};
	const updateSettleSubscription = (): void => {
		const needed = started && [...pending.values()].some(request => request.expectsReply
			&& settleNotices.get(request.id) !== "warned" && settleNotices.get(request.id) !== "handled");
		if (needed && !unsubscribeSettle) unsubscribeSettle = pi.on?.("agent_before_settle", handleBeforeSettle);
		if (!needed) {
			unsubscribeSettle?.();
			unsubscribeSettle = undefined;
		}
	};
	const noticeDelivered = (event: MessageStartEvent): void => {
		const message = event.message;
		if (message.role !== "custom" || message.customType !== SUPERVISOR_REQUEST_MESSAGE_TYPE) return;
		const requestId = (message.details as { requestId?: unknown } | undefined)?.requestId;
		if (typeof requestId === "string" && queuedNotices.delete(requestId)) updateDeliverySubscription();
	};
	const parentRunSettled = (): void => {
		// Pi delivers steered messages before a run settles; one still queued was dropped, so stop extending it.
		queuedNotices.clear();
		updateDeliverySubscription();
	};
	const updateDeliverySubscription = (): void => {
		const needed = started && queuedNotices.size > 0;
		if (needed && !unsubscribeDelivery) {
			unsubscribeDelivery = [pi.on?.("message_start", noticeDelivered), pi.on?.("agent_settled", parentRunSettled)];
		}
		if (!needed) {
			for (const unsubscribe of unsubscribeDelivery ?? []) unsubscribe?.();
			unsubscribeDelivery = undefined;
		}
	};
	const extendQueuedNotices = (): void => {
		const now = Date.now();
		const timeoutMs = askTimeoutMs();
		for (const id of queuedNotices) {
			const request = pending.get(id);
			// Renew at half time only: the rewrite fires this channel's request watcher, which polls again.
			if (!request || requestExpiresAt(request, now) - now > timeoutMs / 2) continue;
			const { channelDir: _channelDir, requestFile, ...stored } = request;
			try {
				if (!rewriteExistingFile(requestFile, JSON.stringify({ ...stored, expiresAt: now + timeoutMs }, null, 2))) continue;
				request.expiresAt = now + timeoutMs;
			} catch (error) {
				queuedNotices.delete(id);
				updateDeliverySubscription();
				console.error(`Failed to extend supervisor request ${id} while its notice is queued; it keeps its current deadline:`, error);
			}
		}
	};

	const startPolling = (): void => {
		if (poller) return;
		poller = timers.setInterval(() => {
			poll();
			if (!useNativeWatcher() && !hasTransportDemand()) {
				if (poller) timers.clearInterval(poller);
				poller = undefined;
			}
		}, CHANNEL_POLL_MS);
		poller.unref?.();
	};
	const startSafetyPolling = (): void => {
		if (safetyPoller) return;
		safetyPoller = timers.setInterval(() => {
			watchExistingRequestDirs();
			poll();
		}, CHANNEL_SAFETY_POLL_MS);
		safetyPoller.unref?.();
	};
	const watchRequestDir = (requestsDir: string): void => {
		if (requestWatchers.has(requestsDir)) return;
		try {
			const watcher = watch(requestsDir, () => poll());
			watcher.on("error", () => {
				try { watcher.close(); } catch {}
				requestWatchers.delete(requestsDir);
				startPolling();
			});
			watcher.unref?.();
			requestWatchers.set(requestsDir, watcher);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") startPolling();
		}
	};
	const watchExistingRequestDirs = (): void => {
		let channelEntries: fs.Dirent[];
		try {
			channelEntries = fs.readdirSync(SUPERVISOR_CHANNEL_ROOT, { withFileTypes: true });
		} catch (error) {
			if (isMissingSupervisorDirectory(error, platform)) return;
			startPolling();
			return;
		}
		for (const entry of channelEntries) {
			if (entry.isDirectory()) watchRequestDir(path.join(SUPERVISOR_CHANNEL_ROOT, entry.name, REQUESTS_DIR));
		}
	};
	const scheduleWatcherRefresh = (): void => {
		if (deferredWatcherRefresh) return;
		deferredWatcherRefresh = timers.setImmediate(() => {
			deferredWatcherRefresh = undefined;
			if (!started) return;
			watchExistingRequestDirs();
			poll();
		});
		deferredWatcherRefresh.unref?.();
	};

	return {
		runParentAction: async (input) => {
			pollOnce();
			refreshPendingRequests(pending, state, observeRequestLifecycle, runState);
			if (input.action === "pending") {
				const lines = [...pending.values()].filter((request) => request.expectsReply).map(formatPendingLine);
				return { content: [{ type: "text", text: lines.length ? lines.join("\n") : "No pending supervisor requests." }], details: { pending: publicPendingRequests(pending) } };
			}
			const request = resolvePendingRequest(pending, input, endedRequests, runState);
			const reply = writeReply(request, input.message ?? "");
			if (!reply) throw new Error(`Supervisor request '${request.id}' was withdrawn by the child, or timed out, while this reply was written; it was not delivered.`);
			appendSupervisorReplyEntry(pi, request, reply);
			pending.delete(request.id);
			observeRequestLifecycle(request, "resolved", reply.createdAt);
			clearForegroundSupervisorAttention(request, pending, state);
			return { content: [{ type: "text", text: `Replied to supervisor request ${request.id}.` }], details: { replyTo: request.id, runId: request.runId, agent: request.agent } };
		},
		activateTransport: () => {
			if (!started) return;
			poll();
			if (!useNativeWatcher() && hasTransportDemand()) startPolling();
		},
		findPendingAsks: (target) => {
			// Receipt-only discovery: no registration, notification, cleanup or reply writes.
			const channelDir = resolveSupervisorChannelDir(target.runId, target.agent, target.childIndex);
			let files: string[];
			try { files = fs.readdirSync(path.join(channelDir, REQUESTS_DIR)); }
			catch (error) {
				if (isMissingSupervisorDirectory(error, platform)) return [];
				throw error;
			}
			const now = Date.now();
			return files.filter(file => file.endsWith(".json")).flatMap(file => {
				const request = parseRequestFile(path.join(channelDir, REQUESTS_DIR, file), channelDir);
				return request?.expectsReply && request.runId === target.runId
					&& request.agent === target.agent && request.childIndex === target.childIndex
					&& requestLifecycle(request, state, now, runState(request)) === "pending" ? [request.id] : [];
			}).sort();
		},
		hasPendingRequests: () => {
			if (!started) return false;
			pollOnce();
			return pending.size > 0;
		},
		start: () => {
			if (started) return;
			started = true;
			poll();
			if (deps.getChannelDirs) return; // Child polling starts only after a descendant launch.
			try {
				fs.mkdirSync(SUPERVISOR_CHANNEL_ROOT, { recursive: true });
				if (!useNativeWatcher()) {
					if (platform === "win32") startPolling();
					return;
				}
				watchExistingRequestDirs();
				rootWatcher = watch(SUPERVISOR_CHANNEL_ROOT, () => {
					watchExistingRequestDirs();
					poll();
					scheduleWatcherRefresh();
				});
				rootWatcher.on("error", startPolling);
				startSafetyPolling();
				scheduleWatcherRefresh();
			} catch {
				startPolling();
			}
		},
		dispose: () => {
			started = false;
			updateSettleSubscription();
			queuedNotices.clear();
			updateDeliverySubscription();
			try {
				rootWatcher?.close();
			} catch {
				// Best effort during shutdown.
			}
			rootWatcher = undefined;
			for (const watcher of requestWatchers.values()) {
				try { watcher.close(); } catch {}
			}
			requestWatchers.clear();
			if (poller) timers.clearInterval(poller);
			poller = undefined;
			if (safetyPoller) timers.clearInterval(safetyPoller);
			safetyPoller = undefined;
			if (deferredWatcherRefresh) timers.clearImmediate(deferredWatcherRefresh);
			deferredWatcherRefresh = undefined;
			pending.clear();
			settleNotices.clear();
			requestCorrelations.clear();
			endedRequests.clear();
			seenFiles.clear();
		},
		pending,
		getSupervisorRequestState,
		answeredSupervisorCall: (runId, agent, index, toolStartedAt) => [...endedRequests.values()].some(({ request, lifecycle }) =>
			lifecycle === "resolved" && request.runId === runId && request.agent === agent
			&& request.childIndex === index && request.createdAt >= toolStartedAt),
	};
}
