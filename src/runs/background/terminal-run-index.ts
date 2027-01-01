import * as fs from "node:fs";
import * as path from "node:path";
import type { AsyncStatus } from "../../shared/types.ts";
import { readStatus } from "../../shared/utils.ts";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import { encodeIndexSegment } from "./index-segment.ts";
import { isSafeNestedPathId } from "../shared/nested-path.ts";

export const TERMINAL_RUN_INDEX_DIR = ".terminal-runs";

const TERMINAL_RUN_INDEX_VERSION = 1;
const TIMESTAMP_WIDTH = 16;
// Literal @ cannot occur in an encoded session key.
const TOOL_CALL_INDEX_DIR = "@tool-calls";
// Ends the marker name of a run that is not a top-level workflow, so a listing of those drops it before its limit
// without reading it. Literal @ cannot occur in an encoded run id; markers written before this tag have none.
const NOT_TOP_LEVEL_WORKFLOW_TAG = "@run";

interface TerminalRunIndexEntry {
	version: 1;
	runId: string;
	sessionId: string;
	endedAt: number;
}

function isTerminalState(state: AsyncStatus["state"]): boolean {
	return state === "complete" || state === "failed" || state === "partial" || state === "paused" || state === "stopped" || state === "rejected";
}

function isCorruptStatusError(error: unknown, statusPath: string): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return message.startsWith(`Failed to parse async status file '${statusPath}'`)
		|| message.startsWith(`Failed to validate async status file '${statusPath}'`);
}

// A corrupt indexed status is retried on every read. Emit a warning only when
// its observed file identity or parse outcome changes, like active-run diagnostics.
const reportedCorruptTerminalStatus = new Map<string, string>();

function warnCorruptTerminalStatus(runId: string, statusPath: string, error: unknown, onCorruptStatus?: (warning: string) => void): void {
	let fileSignature = "unavailable";
	try {
		const stat = fs.statSync(statusPath);
		fileSignature = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
	} catch (statError) {
		if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
	}
	const message = error instanceof Error ? error.message : String(error);
	const signature = `${fileSignature}\n${message}`;
	if (reportedCorruptTerminalStatus.get(statusPath) === signature) return;
	reportedCorruptTerminalStatus.set(statusPath, signature);
	const warning = `Skipping indexed terminal run '${runId}' with corrupt status at '${statusPath}': ${message}`;
	if (onCorruptStatus) onCorruptStatus(warning);
	else console.error(`[pi-subagents] ${warning}`);
}

function indexRoot(asyncDirRoot: string): string {
	return path.join(asyncDirRoot, TERMINAL_RUN_INDEX_DIR);
}

function sessionIndexDir(asyncDirRoot: string, sessionId: string): string {
	return path.join(indexRoot(asyncDirRoot), encodeIndexSegment(sessionId));
}

function toolCallIndexDir(asyncDirRoot: string, toolCallId: string): string {
	return path.join(indexRoot(asyncDirRoot), TOOL_CALL_INDEX_DIR, encodeIndexSegment(toolCallId));
}

function toolCallMarkerName(runId: string): string {
	return `${encodeIndexSegment(runId, 250)}.json`;
}

function isTopLevelWorkflow(status: AsyncStatus): boolean {
	return status.mode === "workflow" && status.parentWorkflowRunId === undefined;
}

function markerName(endedAt: number, runId: string, topLevelWorkflow: boolean): string {
	return `${Math.max(0, Math.floor(endedAt)).toString().padStart(TIMESTAMP_WIDTH, "0")}-${encodeIndexSegment(runId)}${topLevelWorkflow ? "" : NOT_TOP_LEVEL_WORKFLOW_TAG}.json`;
}

function markerPath(asyncDir: string, sessionId: string, endedAt: number, topLevelWorkflow: boolean): string {
	return path.join(sessionIndexDir(path.dirname(asyncDir), sessionId), markerName(endedAt, path.basename(asyncDir), topLevelWorkflow));
}

function parseEntry(value: unknown): TerminalRunIndexEntry | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entry = value as Partial<TerminalRunIndexEntry>;
	if (entry.version !== TERMINAL_RUN_INDEX_VERSION
		|| typeof entry.runId !== "string" || !entry.runId
		|| typeof entry.sessionId !== "string" || !entry.sessionId
		|| typeof entry.endedAt !== "number" || !Number.isFinite(entry.endedAt)) return undefined;
	return { version: TERMINAL_RUN_INDEX_VERSION, runId: entry.runId, sessionId: entry.sessionId, endedAt: entry.endedAt };
}

export function updateTerminalRunIndex(asyncDir: string, status: AsyncStatus): void {
	if (!isTerminalState(status.state) || typeof status.sessionId !== "string" || !status.sessionId) return;
	const endedAt = status.endedAt ?? status.lastUpdate ?? status.startedAt;
	const marker = markerPath(asyncDir, status.sessionId, endedAt, isTopLevelWorkflow(status));
	const entry: TerminalRunIndexEntry = {
		version: TERMINAL_RUN_INDEX_VERSION,
		runId: status.runId || path.basename(asyncDir),
		sessionId: status.sessionId,
		endedAt,
	};
	writeAtomicJson(marker, entry);
	if (status.toolCallId) {
		try {
			writeAtomicJson(path.join(toolCallIndexDir(path.dirname(asyncDir), status.toolCallId), toolCallMarkerName(entry.runId)), entry);
		} catch (error) {
			// Optional aliases must not block authoritative terminal indexing or capacity release.
			console.error(`Failed to write async terminal-run tool-call index for '${asyncDir}':`, error);
		}
	}
}

function removeInvalidMarker(marker: string): void {
	try {
		fs.rmSync(marker, { force: true });
	} catch {
		// An advisory marker can remain for a later read when cleanup is contended.
	}
}

interface MarkerFile {
	dir: string;
	name: string;
}

function markerFiles(dir: string): MarkerFile[] {
	try {
		return fs.readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
			.map((entry) => ({ dir, name: entry.name }));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw error;
	}
}

function sessionDirs(asyncDirRoot: string, sessionId: string | undefined): string[] {
	if (sessionId) return [sessionIndexDir(asyncDirRoot, sessionId)];
	try {
		return fs.readdirSync(indexRoot(asyncDirRoot), { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && entry.name !== TOOL_CALL_INDEX_DIR)
			.map((entry) => path.join(indexRoot(asyncDirRoot), entry.name));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw error;
	}
}

function recentMarkerFiles(dirs: string[], limit: number, endedAfter?: number, topLevelWorkflows?: boolean): string[] {
	return dirs.flatMap(markerFiles)
		// The name starts with the run's end time, so an old run is skipped without reading its marker.
		.filter((marker) => endedAfter === undefined || !(Number(marker.name.slice(0, TIMESTAMP_WIDTH)) < endedAfter))
		.filter((marker) => !topLevelWorkflows || !marker.name.endsWith(`${NOT_TOP_LEVEL_WORKFLOW_TAG}.json`))
		.sort((left, right) => right.name.localeCompare(left.name))
		.slice(0, limit)
		.map((marker) => path.join(marker.dir, marker.name));
}

export function readTerminalRunToolCallIndex(asyncDirRoot: string, toolCallId: string): string[] {
	const runIds: string[] = [];
	for (const file of markerFiles(toolCallIndexDir(asyncDirRoot, toolCallId))) {
		const marker = path.join(file.dir, file.name);
		let entry: TerminalRunIndexEntry | undefined;
		try {
			entry = parseEntry(JSON.parse(fs.readFileSync(marker, "utf-8")));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			if (!(error instanceof SyntaxError)) throw error;
		}
		if (!entry || !isSafeNestedPathId(entry.runId) || file.name !== toolCallMarkerName(entry.runId)) {
			removeInvalidMarker(marker);
			continue;
		}
		const status = readStatus(path.join(asyncDirRoot, entry.runId));
		if (!status || !isTerminalState(status.state) || status.runId !== entry.runId
			|| status.sessionId !== entry.sessionId || status.toolCallId !== toolCallId) {
			removeInvalidMarker(marker);
			continue;
		}
		runIds.push(entry.runId);
	}
	return runIds;
}

/** `topLevelWorkflows` lists only workflows without a parent workflow; `limit` then counts only those. */
export function readRecentTerminalRunIndex(asyncDirRoot: string, options: { sessionId?: string; limit?: number; endedAfter?: number; topLevelWorkflows?: boolean; onCorruptStatus?: (warning: string) => void } = {}): string[] {
	const limit = options.limit === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(options.limit));
	const candidates = recentMarkerFiles(sessionDirs(asyncDirRoot, options.sessionId), limit, options.endedAfter, options.topLevelWorkflows);
	const runIds: string[] = [];
	const seen = new Set<string>();
	for (const marker of candidates) {
		let entry: TerminalRunIndexEntry | undefined;
		try {
			entry = parseEntry(JSON.parse(fs.readFileSync(marker, "utf-8")));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
		}
		if (!entry || (options.sessionId !== undefined && entry.sessionId !== options.sessionId)) {
			removeInvalidMarker(marker);
			continue;
		}
		const asyncDir = path.join(asyncDirRoot, entry.runId);
		const statusPath = path.join(asyncDir, "status.json");
		let status: AsyncStatus | null;
		try {
			status = readStatus(asyncDir);
		} catch (error) {
			if (!isCorruptStatusError(error, statusPath)) throw error;
			warnCorruptTerminalStatus(entry.runId, statusPath, error, options.onCorruptStatus);
			continue;
		}
		if (!status || !isTerminalState(status.state) || status.sessionId !== entry.sessionId || (status.runId && status.runId !== entry.runId)) {
			removeInvalidMarker(marker);
			continue;
		}
		if (seen.has(entry.runId)) {
			removeInvalidMarker(marker);
			continue;
		}
		seen.add(entry.runId);
		// Only a candidate hint: callers still check the run's current status before acting on it.
		if (options.topLevelWorkflows && !isTopLevelWorkflow(status)) continue;
		runIds.push(entry.runId);
	}
	return runIds;
}
