// Forking a parent transcript into a child copies the parent's assistant messages verbatim, signed
// Anthropic thinking included. A signature covers its block's content, not a session, so a
// verbatim copy stays valid in the branch, and keeping it lets the child's first request start
// with its parent's prompt-cached bytes. pi-ai replays a signed block only to the model that
// signed it and turns it into text or drops it for any other model, and Pi >= 0.85.0 recovers
// from signed-thinking mismatches on the transport. Two kinds of block are still dropped: raw
// `redacted_thinking` blocks, which are not Pi's own transcript shape, and signed thinking in a
// `context_edit` replacement, whose content no longer has to match its signature. A pruned fork
// rewrites inherited content, thinking included, so it still drops every signed or redacted
// Anthropic thinking block. Dropping them never disables the child's thinking: it keeps the level
// it asked for.
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

type SubagentExecutionContext = "fresh" | "fork";

interface BranchSessionEntry {
	type: string;
	id?: string;
	cwd?: string;
	parentId?: string | null;
	timestamp?: string;
	targetId?: string;
	replacement?: { content?: unknown } | null;
	message?: {
		role?: string;
		content?: unknown;
		toolCallId?: string;
		provider?: string;
		api?: string;
		model?: string;
	};
}

interface BranchSessionManager {
	createBranchedSession(leafId: string): string | undefined;
	getHeader?: () => BranchSessionEntry | null;
	getEntries?: () => BranchSessionEntry[];
}

interface ForkableSessionManager {
	getSessionFile(): string | undefined;
	getLeafId(): string | null;
	getSessionDir?(): string;
	openSession?: (path: string, sessionDir?: string) => BranchSessionManager;
}

interface ForkContextResolverOptions {
	openSession?: (path: string, sessionDir?: string) => BranchSessionManager;
	/** Rewrite a created fork before its path can be used to spawn a child. */
	pruneSession?: (sessionFile: string) => Promise<void>;
	/** Run id that names this launch's fork directory, read when the first fork is created. */
	runDirName: () => string;
	/** Directory that holds the per-run fork directories, read when the first fork is created. Defaults to a `forks` directory derived from the parent session file. */
	forksDir?: () => string | undefined;
}

interface ForkContextResolver {
	prepareSessionForIndex(index?: number): Promise<void>;
	sessionFileForIndex(index?: number): string | undefined;
}

export function resolveSubagentContext(value: unknown): SubagentExecutionContext {
	return value === "fork" ? "fork" : "fresh";
}

export interface PreferredForkAvailability {
	getSessionFile(): string | undefined;
	getLeafId?: () => string | null;
}

export interface PreferredForkSnapshot {
	parentSessionFile?: string | null;
	leafId?: string | null;
}

export interface SubagentLaunchContextInput {
	explicitContext?: SubagentExecutionContext;
	agentDefaultContext?: SubagentExecutionContext;
	defaultSubagentContext?: SubagentExecutionContext;
	canUseImplicitFork: boolean;
}

/** Resolve the actual launch context from explicit, global, and agent preferences. */
export function resolveSubagentLaunchContext(input: SubagentLaunchContextInput): SubagentExecutionContext {
	if (input.explicitContext !== undefined) return input.explicitContext;
	const preferredContext = input.defaultSubagentContext ?? input.agentDefaultContext ?? "fresh";
	return preferredContext === "fork" && input.canUseImplicitFork ? "fork" : "fresh";
}

/** True when an implicit `defaultContext: fork` can create a real branch now.
 * Explicit `context: "fork"` stays strict and does not use this preference. */
export function canPreferFork(sessionManager: PreferredForkAvailability): boolean {
	return canPreferForkFromSnapshot({
		parentSessionFile: sessionManager.getSessionFile(),
		leafId: sessionManager.getLeafId?.() ?? null,
	});
}

export function canPreferForkFromSnapshot(input: PreferredForkSnapshot): boolean {
	if (!input.parentSessionFile || !input.leafId) return false;
	try {
		return fs.existsSync(input.parentSessionFile);
	} catch {
		return false;
	}
}

function isUnsafeAnthropicThinkingBlock(message: BranchSessionEntry["message"], block: unknown, verbatim: boolean): boolean {
	if (!message || !block || typeof block !== "object" || !("type" in block)) return false;
	if (verbatim) return block.type === "redacted_thinking";
	const provider = typeof message.provider === "string" ? message.provider.toLowerCase() : "";
	const api = typeof message.api === "string" ? message.api.toLowerCase() : "";
	const model = typeof message.model === "string" ? message.model.toLowerCase() : "";
	const isAnthropic = provider === "anthropic" || api === "anthropic-messages" || model.startsWith("anthropic/");
	if (block.type === "redacted_thinking") return true;
	if (block.type !== "thinking" || !isAnthropic) return false;
	const record = block as Record<string, unknown>;
	const signature = "thinkingSignature" in record ? record.thinkingSignature : "signature" in record ? record.signature : undefined;
	return record.redacted === true || (typeof signature === "string" && signature.length > 0);
}

function sanitizeUnsafeThinkingBlocks(entries: BranchSessionEntry[], rewritten: boolean): boolean {
	let sanitized = false;
	const entriesById = new Map(entries.flatMap((entry) => entry.id ? [[entry.id, entry] as const] : []));
	for (const entry of entries) {
		const targetMessage = entry.type === "context_edit" && entry.targetId
			? entriesById.get(entry.targetId)?.message
			: entry.message;
		const contentOwner = entry.type === "context_edit" ? entry.replacement : targetMessage;
		if (targetMessage?.role !== "assistant" || !contentOwner || !Array.isArray(contentOwner.content)) continue;
		const verbatim = !rewritten && entry.type !== "context_edit";
		const filtered = contentOwner.content.filter((block) => !isUnsafeAnthropicThinkingBlock(targetMessage, block, verbatim));
		if (filtered.length === contentOwner.content.length) continue;
		contentOwner.content = filtered;
		sanitized = true;
	}
	return sanitized;
}

// The parent's leaf is normally its in-flight `subagent` tool call, so a fork can inherit an
// assistant message whose tool calls have no results. Anthropic rejects that transcript, and no
// provider can answer a call the parent is still running, so the fork ends at the last fully
// answered assistant message. Notices, labels and usage entries can land between that message and
// its results; they chain from it, so they go with it. Parallel calls can leave a partial result
// there too, and that goes with the message because a result needs its assistant entry immediately
// before it.
function dropUnansweredTrailingToolCalls(entries: BranchSessionEntry[]): boolean {
	let dropped = false;
	while (entries.length > 0) {
		const answered = new Set<string>();
		let droppedHere = false;
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index]!;
			if (entry.type !== "message") continue;
			if (entry.message?.role === "toolResult") {
				if (entry.message.toolCallId) answered.add(entry.message.toolCallId);
				continue;
			}
			if (entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) return dropped;
			const callIds = entry.message.content.flatMap((block) => block !== null && typeof block === "object" && "type" in block && block.type === "toolCall" && "id" in block && typeof block.id === "string" ? [block.id] : []);
			if (callIds.every((id) => answered.has(id))) return dropped;
			entries.splice(index);
			dropped = true;
			droppedHere = true;
			break;
		}
		if (!droppedHere) return dropped;
	}
	return dropped;
}

function readSessionEntries(sessionFile: string): BranchSessionEntry[] {
	const lines = fs.readFileSync(sessionFile, "utf-8").split("\n").filter((line) => line.trim().length > 0);
	return lines.map((line, index) => {
		try {
			return JSON.parse(line) as BranchSessionEntry;
		} catch (error) {
			const cause = error instanceof Error ? error : new Error(String(error));
			throw new Error(`Unable to inspect forked session ${sessionFile}: invalid JSONL on line ${index + 1}: ${cause.message}`, { cause });
		}
	});
}

export function createForkContextResolver(
	sessionManager: ForkableSessionManager,
	requestedContext: unknown,
	options: ForkContextResolverOptions,
): ForkContextResolver {
	if (resolveSubagentContext(requestedContext) !== "fork") {
		return {
			prepareSessionForIndex: async () => {},
			sessionFileForIndex: () => undefined,
		};
	}

	const parentSessionFile = sessionManager.getSessionFile();
	if (!parentSessionFile) {
		throw new Error("Forked subagent context requires a persisted parent session.");
	}

	const leafId = sessionManager.getLeafId();
	if (!leafId) {
		throw new Error("Forked subagent context requires a current leaf to fork from.");
	}

	const openSession = options.openSession
		?? sessionManager.openSession
		?? ((file: string, dir?: string) => SessionManager.open(file, dir));
	// Fork files must not land in the parent's top-level session directory.
	// Pi's recent-session discovery (`pi -c` → findMostRecentSession) is
	// non-recursive and picks the largest-mtime *.jsonl in that directory, so
	// a still-running forked subagent — which keeps appending after the parent
	// went idle — would hijack the next `pi -c` away from the conversation the
	// user actually left. Nesting fork sessions in a per-parent directory keeps
	// them invisible to that discovery; the `parentSession` header still
	// records the tree relationship. The directory mirrors
	// getSubagentSessionRoot() plus a "forks" level so fork files never sit
	// loose next to run-N/ result directories. Derived from the file path
	// rather than getSessionDir() so it also works when the manager cannot
	// report its directory.
	const derivedForksDir = path.join(
		path.dirname(parentSessionFile),
		path.basename(parentSessionFile, ".jsonl"),
		"forks",
	);
	const cachedSessionFiles = new Map<number, string>();
	const preparedIndexes = new Set<number>();
	const preparationPromises = new Map<number, Promise<void>>();

	const resolveFork = (index = 0): string => {
		const cached = cachedSessionFiles.get(index);
		if (cached) return cached;
		try {
			if (!fs.existsSync(parentSessionFile)) {
				throw new Error(`Parent session file does not exist: ${parentSessionFile}. Pi has not persisted enough history to fork yet.`);
			}
			// Nested resume accepts a session file only under a directory named by the run's id.
			const sessionDir = path.join(options.forksDir?.() ?? derivedForksDir, options.runDirName());
			const sourceManager = openSession(parentSessionFile, sessionDir);
			const sessionFile = sourceManager.createBranchedSession(leafId);
			if (!sessionFile) {
				throw new Error("Session manager did not return a forked session file.");
			}
			if (!fs.existsSync(sessionFile)) {
				const header = sourceManager.getHeader?.();
				const entries = sourceManager.getEntries?.();
				if (!header || !entries) {
					throw new Error(`Session manager returned a forked session file that does not exist and cannot be persisted by fallback: ${sessionFile}`);
				}
				sanitizeUnsafeThinkingBlocks(entries, Boolean(options.pruneSession));
				dropUnansweredTrailingToolCalls(entries);
				fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
				fs.writeFileSync(sessionFile, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf-8");
			} else {
				const entries = readSessionEntries(sessionFile);
				const sanitizedThinking = sanitizeUnsafeThinkingBlocks(entries, Boolean(options.pruneSession));
				const droppedTail = dropUnansweredTrailingToolCalls(entries);
				if (sanitizedThinking || droppedTail) {
					fs.writeFileSync(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf-8");
				}
			}
			cachedSessionFiles.set(index, sessionFile);
			return sessionFile;
		} catch (error) {
			const cause = error instanceof Error ? error : new Error(String(error));
			throw new Error(`Failed to create forked subagent session: ${cause.message}`, { cause });
		}
	};

	return {
		async prepareSessionForIndex(index = 0): Promise<void> {
			const sessionFile = resolveFork(index);
			if (!options.pruneSession || preparedIndexes.has(index)) return;
			let preparation = preparationPromises.get(index);
			if (!preparation) {
				preparation = options.pruneSession(sessionFile).then(() => {
					preparedIndexes.add(index);
				});
				preparationPromises.set(index, preparation);
			}
			await preparation;
		},
		sessionFileForIndex(index = 0): string | undefined {
			if (options.pruneSession && !preparedIndexes.has(index)) {
				throw new Error(`Pruned fork session ${index} was used before pruning completed.`);
			}
			return resolveFork(index);
		},
	};
}
