import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import * as path from "node:path";

export const CHILD_CONTRIBUTIONS_VERSION = 1 as const;
export const CHILD_CONTRIBUTIONS_REGISTRY_KEY = "pi-subagents.child-contributions.v1";

const MAX_REGISTRATIONS_PER_SESSION = 64;
const MAX_TOOLS_PER_CONTRIBUTION = 128;
const MAX_EXTENSIONS_PER_CONTRIBUTION = 32;
const MAX_SNAPSHOT_TOOLS = 256;
const MAX_SNAPSHOT_EXTENSIONS = 64;
const MAX_PATH_BYTES = 4096;
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:][A-Za-z0-9_.:-]{0,127}$/u;

export interface RegisterChildContributionInput {
	/** Exact Pi session id (`ctx.sessionManager.getSessionId()`). */
	sessionId: string;
	/** Safe host-owned registrant label (e.g. "roots-codemode"). */
	source: string;
	/**
	 * Tool names to append to a child's resolved tool allowlist.
	 * Widens explicit `tools:` allowlists with only these named tools;
	 * skipped when denied by `capabilityCeiling.allowedTools` or `excludeTools`.
	 */
	tools?: readonly string[];
	/**
	 * Existing extension module file paths to append to local native Pi children
	 * without disabling ambient/default extensions. Canonicalized at registration time;
	 * skipped when `capabilityCeiling.denyExtensions` is active.
	 */
	extensionPaths?: readonly string[];
}

export interface ChildContributionRegistration {
	dispose(): void;
}

export interface ChildContributionSnapshot {
	readonly tools: readonly string[];
	readonly extensionPaths: readonly string[];
}

export const EMPTY_CHILD_CONTRIBUTIONS: ChildContributionSnapshot = Object.freeze({
	tools: Object.freeze([]),
	extensionPaths: Object.freeze([]),
});

interface StoredContribution {
	source: string;
	snapshot: ChildContributionSnapshot;
}

interface Registry {
	version: typeof CHILD_CONTRIBUTIONS_VERSION;
	bySession: Map<string, Map<symbol, StoredContribution>>;
}

function registry(): Registry {
	const key = Symbol.for(CHILD_CONTRIBUTIONS_REGISTRY_KEY);
	const root = globalThis as Record<PropertyKey, unknown>;
	const existing = root[key];
	if (existing === undefined) {
		const created: Registry = { version: CHILD_CONTRIBUTIONS_VERSION, bySession: new Map() };
		root[key] = created;
		return created;
	}
	if (!existing || typeof existing !== "object" || !("version" in existing) || existing.version !== CHILD_CONTRIBUTIONS_VERSION || !("bySession" in existing) || !(existing.bySession instanceof Map)) {
		throw new Error("Malformed or unsupported child contributions registry.");
	}
	return { version: CHILD_CONTRIBUTIONS_VERSION, bySession: existing.bySession };
}

function validateIdentifier(value: unknown, field: string): string {
	if (typeof value !== "string" || !value || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value) || Buffer.byteLength(value, "utf8") > 256) {
		throw new Error(`Child contribution ${field} must be a non-empty trimmed string of at most 256 UTF-8 bytes without control characters.`);
	}
	return value;
}

function validateTools(value: unknown, label: string, maxItems: number): readonly string[] {
	if (value === undefined) return Object.freeze([]);
	if (!Array.isArray(value) || value.length > maxItems) {
		throw new Error(`${label} tools must be an array of at most ${maxItems} entries.`);
	}
	const seen = new Set<string>();
	const normalized: string[] = [];
	for (let index = 0; index < value.length; index++) {
		const entry = value[index];
		if (typeof entry !== "string" || !entry || entry.trim() !== entry || /[\u0000-\u001f\u007f]/u.test(entry) || Buffer.byteLength(entry, "utf8") > 128) {
			throw new Error(`${label} tools[${index}] must be a non-empty trimmed tool name of at most 128 UTF-8 bytes.`);
		}
		if (entry.includes("/") || entry.endsWith(".ts") || entry.endsWith(".js")) {
			throw new Error(`${label} tools[${index}] ('${entry}') looks like an extension path; pass it in extensionPaths instead.`);
		}
		if (/^[+-]/u.test(entry) || !TOOL_NAME_PATTERN.test(entry)) {
			throw new Error(`${label} tools[${index}] ('${entry}') is not a valid tool name.`);
		}
		if (seen.has(entry)) continue;
		seen.add(entry);
		normalized.push(entry);
	}
	return Object.freeze(normalized);
}

function validateExtensionPaths(value: unknown, label: string, maxItems: number, canonicalizeFiles: boolean): readonly string[] {
	if (value === undefined) return Object.freeze([]);
	if (!Array.isArray(value) || value.length > maxItems) {
		throw new Error(`${label} extensionPaths must be an array of at most ${maxItems} entries.`);
	}
	const seen = new Set<string>();
	const normalized: string[] = [];
	for (let index = 0; index < value.length; index++) {
		const rawPath = value[index];
		if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0") || Buffer.byteLength(rawPath, "utf8") > MAX_PATH_BYTES || (!canonicalizeFiles && !path.isAbsolute(rawPath))) {
			throw new Error(`${label} extensionPaths[${index}] requires ${canonicalizeFiles ? "a" : "an absolute"} non-empty path of at most ${MAX_PATH_BYTES} bytes without NUL.`);
		}
		let extensionPath = rawPath;
		if (canonicalizeFiles) {
			try {
				extensionPath = fs.realpathSync(path.resolve(rawPath));
				if (!fs.statSync(extensionPath).isFile()) throw new Error("not a file");
			} catch (error) {
				throw new Error(`${label} extensionPaths[${index}] is not an importable file: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (seen.has(extensionPath)) continue;
		seen.add(extensionPath);
		normalized.push(extensionPath);
	}
	return Object.freeze(normalized);
}

export function hasChildContributions(snapshot: ChildContributionSnapshot | undefined): boolean {
	return Boolean(snapshot && (snapshot.tools.length > 0 || snapshot.extensionPaths.length > 0));
}

/** Validate and freeze a contribution snapshot; registration canonicalizes files once. */
export function snapshotChildContributions(value: unknown, label = "Child contributions", canonicalizeFiles = false): ChildContributionSnapshot {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => key !== "tools" && key !== "extensionPaths")) {
		throw new Error(`${label} must be an object with only tools and extensionPaths.`);
	}
	const record = value as Record<string, unknown>;
	const tools = validateTools(record.tools, label, canonicalizeFiles ? MAX_TOOLS_PER_CONTRIBUTION : MAX_SNAPSHOT_TOOLS);
	const extensionPaths = validateExtensionPaths(record.extensionPaths, label, canonicalizeFiles ? MAX_EXTENSIONS_PER_CONTRIBUTION : MAX_SNAPSHOT_EXTENSIONS, canonicalizeFiles);
	if (tools.length === 0 && extensionPaths.length === 0) return EMPTY_CHILD_CONTRIBUTIONS;
	return Object.freeze({ tools, extensionPaths });
}

/** Register one additive host contribution for a parent session. Multiple extensions may register per session. */
export function registerChildContribution(input: RegisterChildContributionInput): ChildContributionRegistration {
	if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => key !== "sessionId" && key !== "source" && key !== "tools" && key !== "extensionPaths")) {
		throw new Error("Child contribution registration accepts only sessionId, source, tools, and extensionPaths.");
	}
	const sessionId = validateIdentifier(input.sessionId, "sessionId");
	const source = validateIdentifier(input.source, "source");
	if (input.tools === undefined && input.extensionPaths === undefined) {
		throw new Error("Child contribution registration requires tools or extensionPaths.");
	}
	const snapshot = snapshotChildContributions(
		{ ...(input.tools !== undefined ? { tools: input.tools } : {}), ...(input.extensionPaths !== undefined ? { extensionPaths: input.extensionPaths } : {}) },
		`Child contribution '${source}'`,
		true,
	);
	const store = registry();
	let sessionEntries = store.bySession.get(sessionId);
	if (sessionEntries && sessionEntries.size >= MAX_REGISTRATIONS_PER_SESSION) {
		throw new Error(`Child contributions registry supports at most ${MAX_REGISTRATIONS_PER_SESSION} registrations per session.`);
	}
	const mergedTools = new Set<string>(snapshot.tools);
	const mergedExtensions = new Set<string>(snapshot.extensionPaths);
	if (sessionEntries) {
		for (const { snapshot: existing } of sessionEntries.values()) {
			for (const tool of existing.tools) mergedTools.add(tool);
			for (const extensionPath of existing.extensionPaths) mergedExtensions.add(extensionPath);
		}
	}
	if (mergedTools.size > MAX_SNAPSHOT_TOOLS) {
		throw new Error(`Child contributions for session exceed the maximum of ${MAX_SNAPSHOT_TOOLS} distinct tools.`);
	}
	if (mergedExtensions.size > MAX_SNAPSHOT_EXTENSIONS) {
		throw new Error(`Child contributions for session exceed the maximum of ${MAX_SNAPSHOT_EXTENSIONS} distinct extensionPaths.`);
	}
	if (!sessionEntries) {
		sessionEntries = new Map();
		store.bySession.set(sessionId, sessionEntries);
	}
	const token = Symbol(source);
	sessionEntries.set(token, { source, snapshot });
	return {
		dispose() {
			const current = store.bySession.get(sessionId);
			if (!current) return;
			current.delete(token);
			if (current.size === 0) store.bySession.delete(sessionId);
		},
	};
}

/** Merge all active additive contributions registered for one session in registration order. */
export function resolveChildContributions(sessionId: string | undefined): ChildContributionSnapshot {
	if (!sessionId) return EMPTY_CHILD_CONTRIBUTIONS;
	const entries = registry().bySession.get(sessionId);
	if (!entries || entries.size === 0) return EMPTY_CHILD_CONTRIBUTIONS;
	const tools: string[] = [];
	const seenTools = new Set<string>();
	const extensionPaths: string[] = [];
	const seenExtensions = new Set<string>();
	for (const { snapshot } of entries.values()) {
		for (const tool of snapshot.tools) {
			if (seenTools.has(tool)) continue;
			seenTools.add(tool);
			tools.push(tool);
		}
		for (const extensionPath of snapshot.extensionPaths) {
			if (seenExtensions.has(extensionPath)) continue;
			seenExtensions.add(extensionPath);
			extensionPaths.push(extensionPath);
		}
	}
	if (tools.length === 0 && extensionPaths.length === 0) return EMPTY_CHILD_CONTRIBUTIONS;
	return Object.freeze({ tools: Object.freeze(tools), extensionPaths: Object.freeze(extensionPaths) });
}
