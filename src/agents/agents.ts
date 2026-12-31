import { execSync } from "node:child_process";
import * as fs from "node:fs";
import { parse as parseYaml } from "yaml";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createAtomicJsonWriter } from "../shared/atomic-json.ts";
import { resolveSettingsWriteTarget, withSettingsFileLease } from "../shared/settings-file-lease.ts";
import { assertJsonSchemaObject, RUNNER_LAUNCHER_NAME_PATTERN, RUNNER_LAUNCHER_NAME_RULE, type AcceptanceInput, type AcceptanceRole, type AgentRunnerConfig, type JsonSchemaObject, type OutputMode, type ToolBudgetConfig } from "../shared/types.ts";
import { CODE_OWNED_EXTERNAL_CLI_ADAPTER_LABEL, isCodeOwnedExternalCliAdapterId, parseExternalCliCapabilityNarrowing, validateCodeOwnedProfileRunner } from "../runs/shared/external-cli-contract.ts";
import { isClaudeCodeAdapterId } from "../runs/shared/claude-code-adapter.ts";
import { getAgentDir, getConfigDirName, getProjectConfigDir } from "../shared/utils.ts";
import { expandHomePath } from "../shared/settings.ts";
import { KNOWN_FIELDS } from "./agent-serializer.ts";
import { parseChain, parseJsonChain } from "./chain-serializer.ts";
import { mergeAgentsForScope } from "./agent-selection.ts";
import { projectScopeRequiresTrustMessage } from "./agent-scope.ts";
import { closestMatch } from "../shared/edit-distance.ts";
import { parseFrontmatter, parseFrontmatterList, parseUnquotedList } from "./frontmatter.ts";
import { buildRuntimeName, parsePackageName } from "./identity.ts";
import { parseModelScopeConfig, type ModelScopeConfig } from "../runs/shared/model-scope.ts";
export { BUILTIN_AGENT_NAMES } from "./builtin-names.ts";
export { buildRuntimeName, frontmatterNameForConfig, parsePackageName } from "./identity.ts";
import { parseMemoryFrontmatter } from "./agent-memory.ts";
import { validateAcceptanceInput } from "../runs/shared/acceptance.ts";
import { validatePermissionRules, type PermissionRules } from "../runs/shared/permissions.ts";
import { parseThinkingLevel, type ThinkingLevel } from "../shared/thinking-ceiling.ts";
import { INHERIT_THINKING, THINKING_SETTINGS } from "../shared/model-info.ts";
import { agentDefinitionDigest } from "../shared/launch-contract.ts";
import { normalizeCapabilityCeilingAllowedAgents } from "../runs/shared/capability-ceiling.ts";
import { toolCall } from "../shared/tool-call.ts";

export type AgentScope = "user" | "project" | "both";

export type AgentSource = "builtin" | "package" | "user" | "project" | "runtime";
type SystemPromptMode = "append" | "replace";
export type AgentDefaultContext = "fresh" | "fork";

export type AgentMemoryScope = "project" | "user";

export interface AgentMemoryConfig {
	scope: AgentMemoryScope;
	path: string;
}

export function defaultSystemPromptMode(name: string): SystemPromptMode {
	return name === "delegate" ? "append" : "replace";
}

export function defaultInheritProjectContext(name: string): boolean {
	return name === "delegate";
}

export function defaultInheritSkills(): boolean {
	return false;
}

export interface BuiltinAgentOverrideBase {
	description?: string;
	machine?: string;
	output?: string;
	outputMode?: OutputMode;
	defaultReads?: string[];
	model?: string;
	modelProvider?: string;
	fast?: boolean;
	thinking?: string | false;
	systemPromptMode: SystemPromptMode;
	inheritProjectContext: boolean;
	inheritGlobalContext: boolean;
	inheritSkills: boolean;
	defaultContext?: AgentDefaultContext;
	acceptanceRole?: AcceptanceRole;
	disabled?: boolean;
	systemPrompt: string;
	skills?: string[];
	skillPath?: string[];
	tools?: string[];
	excludeTools?: string[];
	allowNestedSubagents?: boolean;
	allowedAgents?: string[];
	mcpDirectTools?: string[];
	extensions?: string[];
	subagentOnlyExtensions?: string[];
	mutationTools?: string[];
	toolBudget?: ToolBudgetConfig;
}

interface BuiltinAgentOverrideConfig {
	description?: string;
	machine?: string | false;
	output?: string | false;
	outputMode?: OutputMode;
	defaultReads?: string[] | false;
	model?: string | false;
	defaultProvider?: string | false;
	fast?: boolean;
	thinking?: string | false;
	systemPromptMode?: SystemPromptMode;
	inheritProjectContext?: boolean;
	inheritGlobalContext?: boolean;
	inheritSkills?: boolean;
	defaultContext?: AgentDefaultContext | false;
	acceptanceRole?: AcceptanceRole | false;
	disabled?: boolean;
	systemPrompt?: string;
	skills?: string[] | false;
	tools?: string[] | false | "inherit";
	excludeTools?: string[] | false;
	allowNestedSubagents?: boolean;
	allowedAgents?: string[] | false;
	extensions?: string[] | false;
	subagentOnlyExtensions?: string[] | false;
	mutationTools?: string[] | false;
	toolBudget?: ToolBudgetConfig | false;
}

/** Every field an `agentOverrides` entry may set; the Record type keeps it equal to BuiltinAgentOverrideConfig. */
const BUILTIN_OVERRIDE_FIELDS: Record<keyof BuiltinAgentOverrideConfig, true> = {
	description: true, machine: true, output: true, outputMode: true, defaultReads: true, model: true,
	defaultProvider: true, fast: true, thinking: true, systemPromptMode: true, inheritProjectContext: true,
	inheritGlobalContext: true, inheritSkills: true, defaultContext: true, acceptanceRole: true, disabled: true,
	systemPrompt: true, skills: true, tools: true, excludeTools: true, allowNestedSubagents: true, allowedAgents: true,
	extensions: true, subagentOnlyExtensions: true, mutationTools: true, toolBudget: true,
};

interface BuiltinAgentOverrideInfo {
	scope: "user" | "project";
	path: string;
	base: BuiltinAgentOverrideBase;
	fields?: string[];
	fieldScopes?: Record<string, Array<"user" | "project">>;
	paths?: Partial<Record<"user" | "project", string>>;
}

export interface AgentModelSourceInfo {
	type: "subagents.defaultModel";
	scope: "user" | "project";
	path: string;
	model: string;
	defaultProvider?: string;
}

export interface AgentConfig {
	name: string;
	runner?: AgentRunnerConfig;
	localName?: string;
	packageName?: string;
	packageSourceName?: string;
	packageSourceVersion?: string;
	packageSourceRoot?: string;
	description: string;
	aliases?: string[];
	tools?: string[];
	excludeTools?: string[];
	allowNestedSubagents?: boolean;
	allowedAgents?: string[];
	mcpDirectTools?: string[];
	model?: string;
	modelProvider?: string;
	fast?: boolean;
	thinking?: string | false;
	systemPromptMode: SystemPromptMode;
	inheritProjectContext: boolean;
	inheritGlobalContext: boolean;
	inheritSkills: boolean;
	defaultContext?: AgentDefaultContext;
	defaultAsync?: boolean;
	defaultTimeoutMs?: number;
	defaultToolTimeoutMs?: number;
	defaultAcceptance?: AcceptanceInput;
	acceptanceRole?: AcceptanceRole;
	systemPrompt: string;
	source: AgentSource;
	filePath: string;
	discoveryPriority?: number;
	skills?: string[];
	skillPath?: string[];
	extensions?: string[];
	extensionsFromDefault?: boolean;
	subagentOnlyExtensions?: string[];
	mutationTools?: string[];
	output?: string;
	outputMode?: OutputMode;
	outputSchema?: JsonSchemaObject;
	defaultReads?: string[];
	defaultProgress?: boolean;
	interactive?: boolean;
	maxSubagentDepth?: number;
	toolBudget?: ToolBudgetConfig;
	permissions?: PermissionRules;
	memory?: AgentMemoryConfig;
	machine?: string;
	/** Name of a user-configured `runnerLaunchers` entry that wraps this agent's background runner. */
	launcher?: string;
	disabled?: boolean;
	extraFields?: Record<string, string>;
	override?: BuiltinAgentOverrideInfo;
	modelSource?: AgentModelSourceInfo;
	maxThinking?: ThinkingLevel;
	/**
	 * Digest of the parsed definition, set when a runtime overlay such as the
	 * Intercom bridge rewrites launch-affecting fields. Launch identity reads
	 * this instead of re-hashing the overlaid copy.
	 */
	definitionDigest?: string;
}

type ProjectRootResolution = "nearest" | "git-root";

interface SubagentSettings {
	overrides: Record<string, BuiltinAgentOverrideConfig>;
	providerOverrides: Record<string, Record<string, BuiltinAgentOverrideConfig>>;
	agentScanDirs?: string[];
	agentExcludeDirs?: string[];
	defaultModel?: string;
	defaultProvider?: string;
	defaultThinking?: string;
	maxThinking?: ThinkingLevel;
	defaultExtensions?: string[];
	defaultSubagentOnlyExtensions?: string[];
	defaultInheritGlobalContext?: boolean;
	disableBuiltins?: boolean;
	disableThinking?: boolean;
	modelScope?: ModelScopeConfig;
	worktreeSetupHook?: string;
	worktreeSetupHookTimeoutMs?: number;
}

const EMPTY_SUBAGENT_SETTINGS: SubagentSettings = { overrides: {}, providerOverrides: {} };
const agentFrontmatterFields = new WeakMap<AgentConfig, Set<string>>();

export interface ChainStepConfig {
	agent?: string;
	task?: string;
	phase?: string;
	label?: string;
	as?: string;
	outputSchema?: string | Record<string, unknown>;
	machine?: string;
	output?: string | false;
	outputMode?: OutputMode;
	reads?: string[] | false;
	model?: string;
	skills?: string[] | false;
	progress?: boolean;
	parallel?: unknown;
	expand?: unknown;
	collect?: unknown;
	concurrency?: number;
	failFast?: boolean;
	worktree?: boolean;
	acceptance?: AcceptanceInput;
	toolBudget?: ToolBudgetConfig;
}

export interface ChainConfig {
	name: string;
	localName?: string;
	packageName?: string;
	description: string;
	source: AgentSource;
	filePath: string;
	steps: ChainStepConfig[];
	extraFields?: Record<string, string>;
}

export interface ChainDiscoveryDiagnostic {
	source: AgentSource;
	filePath: string;
	error: string;
}

export interface AgentDiscoveryDiagnostic extends ChainDiscoveryDiagnostic {
	name?: string;
	runtimeName?: string;
	packageSpecified?: boolean;
	discoveryPriority?: number;
}

const AGENT_SOURCE_PRIORITY: Record<AgentSource, number> = {
	builtin: 0,
	package: 1,
	user: 2,
	project: 3,
	runtime: 4,
};

function agentDefinitionPriority(definition: Pick<AgentConfig | AgentDiscoveryDiagnostic, "source" | "discoveryPriority">): number {
	return AGENT_SOURCE_PRIORITY[definition.source] * 1_000_000
		+ (definition.discoveryPriority ?? 0);
}

export function findBlockingAgentDiagnostic(name: string, agent: AgentConfig | readonly AgentConfig[] | undefined, diagnostics: AgentDiscoveryDiagnostic[] | undefined): AgentDiscoveryDiagnostic | undefined {
	const normalizedName = name.trim();
	const agents = Array.isArray(agent) ? agent : agent ? [agent] : [];
	let match: AgentDiscoveryDiagnostic | undefined;
	for (const diagnostic of diagnostics ?? []) {
		const sameRuntimeName = diagnostic.runtimeName === normalizedName
			|| agents.some((agent) => agent.name === diagnostic.runtimeName);
		const sameLocalName = (diagnostic.name === normalizedName
			|| agents.some((agent) => agent.name === diagnostic.name))
			&& (!diagnostic.packageSpecified
				|| diagnostic.runtimeName === undefined
				|| agents.some((agent) => agent.name === diagnostic.runtimeName && agent.localName === diagnostic.name));
		if ((sameRuntimeName || sameLocalName)
			&& (!match || agentDefinitionPriority(diagnostic) > agentDefinitionPriority(match))) {
			match = diagnostic;
		}
	}
	const highestPriority = Math.max(...agents.map(agentDefinitionPriority), -Infinity);
	return !agents.length || (match && agentDefinitionPriority(match) > highestPriority) ? match : undefined;
}

export type AgentDefinitionDirectoryState = "absent" | "empty" | "candidates" | "unreadable" | "not-directory";

/** A definition directory actually inspected during one agent-discovery operation. */
export interface AgentDefinitionDirectoryReport {
	source: AgentSource;
	path: string;
	state: AgentDefinitionDirectoryState;
	candidateCount?: number;
}

/**
 * Filesystem provenance for a failed agent resolution. Context is created from
 * the discovery result that supplied the effective agents; callers must not
 * pair arbitrary agent arrays with these directory reports.
 */
export interface UnknownAgentDiagnosticContext {
	cwd: string;
	scope: AgentScope;
	directories: readonly AgentDefinitionDirectoryReport[];
	agents: readonly AgentConfig[];
	disabledAgents?: readonly string[];
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	/** Names that resolved to a disabled definition, which discovery leaves out of `agents`. */
	disabledAgents?: string[];
	agentDiagnostics?: AgentDiscoveryDiagnostic[];
	projectAgentsDir: string | null;
	cwd: string;
	scope: AgentScope;
	directories: readonly AgentDefinitionDirectoryReport[];
	modelScope?: ModelScopeConfig;
	maxThinking?: ThinkingLevel;
}

/** Create formatter input from the exact discovery operation used for resolution. */
export function unknownAgentDiagnosticContext(discovered: Pick<AgentDiscoveryResult, "cwd" | "scope" | "directories" | "agents" | "disabledAgents">): UnknownAgentDiagnosticContext {
	return {
		cwd: discovered.cwd,
		scope: discovered.scope,
		directories: discovered.directories,
		agents: discovered.agents,
		...(discovered.disabledAgents?.length ? { disabledAgents: discovered.disabledAgents } : {}),
	};
}

export const MAX_LISTED_AGENTS = 30;
const MAX_LISTED_DESCRIPTION_CHARS = 80;

/** One line per agent the caller can launch instead, so a wrong name needs no separate list call. */
export function formatAvailableAgentLines(agents: readonly AgentConfig[]): string[] {
	const sorted = [...agents].sort((left, right) => left.name.localeCompare(right.name) || left.source.localeCompare(right.source));
	const lines = sorted.slice(0, MAX_LISTED_AGENTS).map((agent) => {
		const description = agent.description.replace(/\s+/gu, " ").trim();
		const short = description.length > MAX_LISTED_DESCRIPTION_CHARS ? `${description.slice(0, MAX_LISTED_DESCRIPTION_CHARS - 1).trimEnd()}…` : description;
		return `- ${agent.name} (${agent.source})${short ? ` — ${short}` : ""}`;
	});
	if (sorted.length > MAX_LISTED_AGENTS) lines.push(`+${sorted.length - MAX_LISTED_AGENTS} more; ${toolCall("subagent_agents", { search: "<term>" })}`);
	return lines.length ? lines : ["- (none)"];
}

/** What a run is called in lifecycle events: its launch label, else the agent's description, else the agent name. */
export function agentRunDescription<Name extends string | undefined>(agentName: Name, agent: AgentConfig | undefined, label?: string): string | Name {
	return label ?? (agent?.description?.trim() || agentName);
}

/** The closest agent name or alias when `name` looks like a typo of one. */
export function suggestAgentName(name: string, agents: readonly AgentConfig[]): string | undefined {
	return closestMatch(name.trim(), new Set(agents.flatMap((agent) => [agent.name, ...(agent.localName ? [agent.localName] : []), ...(agent.aliases ?? [])])));
}

/** Render local discovery evidence without exposing filesystem error details. */
export function formatUnknownAgentError(name: string, context: UnknownAgentDiagnosticContext, prefix = "Unknown agent"): string {
	const directories = context.directories.map((directory) => {
		const state = directory.state === "candidates"
			? `${directory.candidateCount ?? 0} candidate${directory.candidateCount === 1 ? "" : "s"}`
			: directory.state === "empty" ? "present but empty"
				: directory.state === "not-directory" ? "not a directory"
					: directory.state;
		return `- ${directory.source}: ${directory.path} (${state})`;
	});
	const disabled = context.disabledAgents?.includes(name.trim()) === true;
	const suggestion = disabled ? undefined : suggestAgentName(name, context.agents);
	return [
		disabled ? `${prefix}: ${name} is disabled by a settings override.` : `${prefix}: ${name}${suggestion ? `. Did you mean '${suggestion}'?` : ""}`,
		`Effective cwd: ${path.resolve(context.cwd)}`,
		"Consulted agent-definition directories:",
		...(directories.length ? directories : ["- (none)"]),
		"Available agents:",
		...formatAvailableAgentLines(context.agents),
	].join("\n");
}

function getUserChainDir(): string {
	return path.join(getAgentDir(), "chains");
}

type PackageScope = "root" | "user" | "project";
type PackageSettingsScope = Exclude<PackageScope, "root">;

interface PackageSubagentPath {
	dir: string;
	// A package can be reachable from more than one settings scope. Keep the
	// actual memberships instead of promoting a mixed-scope path to root.
	scope: Set<PackageScope>;
	packageName?: string;
	packageVersion?: string;
	packageRoot: string;
}

interface PackageChainPath {
	dir: string;
	scope: Set<PackageScope>;
	packageRoot: string;
}

interface PackageSubagentPaths {
	agents: PackageSubagentPath[];
	chains: PackageChainPath[];
	watchPaths: string[];
	settingsErrors: Partial<Record<PackageSettingsScope, Error>>;
}

let cachedGlobalNpmRoot: string | null = null;

function readJsonFileBestEffort(filePath: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(filePath, "utf-8"));
	} catch {
		// Installed package scans are opportunistic; bad third-party manifests
		// should not break local agent discovery.
		return null;
	}
}

function isSafePackagePath(value: string): boolean {
	return value.length > 0
		&& !path.isAbsolute(value)
		&& value.split(/[\\/]/).every((part) => part.length > 0 && part !== "." && part !== "..");
}

function parseNpmPackageName(source: string): string | undefined {
	const spec = source.slice(4).trim();
	if (!spec) return undefined;
	const match = spec.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/);
	const packageName = match?.[1] ?? spec;
	return isSafePackagePath(packageName) ? packageName : undefined;
}

function stripGitRef(repoPath: string): string {
	const atIndex = repoPath.indexOf("@");
	const hashIndex = repoPath.indexOf("#");
	const refIndex = [atIndex, hashIndex].filter((index) => index >= 0).sort((a, b) => a - b)[0];
	return refIndex === undefined ? repoPath : repoPath.slice(0, refIndex);
}

function parseGitPackagePath(source: string): { host: string; repoPath: string } | undefined {
	const spec = source.slice(4).trim();
	if (!spec) return undefined;

	let host = "";
	let repoPath = "";
	const scpLike = spec.match(/^git@([^:]+):(.+)$/);
	if (scpLike) {
		host = scpLike[1] ?? "";
		repoPath = scpLike[2] ?? "";
	} else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(spec)) {
		try {
			const url = new URL(spec);
			host = url.hostname;
			repoPath = url.pathname.replace(/^\/+/, "");
		} catch {
			return undefined;
		}
	} else {
		const slashIndex = spec.indexOf("/");
		if (slashIndex < 0) return undefined;
		host = spec.slice(0, slashIndex);
		repoPath = spec.slice(slashIndex + 1);
	}

	const normalizedPath = stripGitRef(repoPath).replace(/\.git$/, "").replace(/^\/+/, "");
	if (!host || !isSafePackagePath(host) || !isSafePackagePath(normalizedPath) || normalizedPath.split(/[\\/]/).length < 2) {
		return undefined;
	}
	return { host, repoPath: normalizedPath };
}

function resolveSettingsPackageRoot(source: string, baseDir: string): string | undefined {
	const trimmed = source.trim();
	if (!trimmed) return undefined;
	if (trimmed.startsWith("git:")) {
		const parsed = parseGitPackagePath(trimmed);
		return parsed ? path.join(baseDir, "git", parsed.host, parsed.repoPath) : undefined;
	}
	if (trimmed.startsWith("npm:")) {
		const packageName = parseNpmPackageName(trimmed);
		return packageName ? path.join(baseDir, "npm", "node_modules", packageName) : undefined;
	}
	const normalized = trimmed.startsWith("file:") ? trimmed.slice(5) : trimmed;
	if (normalized === "~") return os.homedir();
	if (normalized.startsWith("~/")) return path.join(os.homedir(), normalized.slice(2));
	if (path.isAbsolute(normalized)) return normalized;
	if (normalized === "." || normalized === ".." || normalized.startsWith("./") || normalized.startsWith("../")) {
		return path.resolve(baseDir, normalized);
	}
	if (/^https?:\/\//i.test(trimmed)) {
		const parsed = parseGitPackagePath(`git:${trimmed}`);
		return parsed ? path.join(baseDir, "git", parsed.host, parsed.repoPath) : undefined;
	}
	return undefined;
}

function getGlobalNpmRoot(): string | null {
	const offline = process.env.PI_OFFLINE?.toLowerCase();
	if (offline === "1" || offline === "true" || offline === "yes") return null;
	if (cachedGlobalNpmRoot !== null) return cachedGlobalNpmRoot;

	const windowsGlobalRoot = process.platform === "win32" && process.env.APPDATA
		? path.join(process.env.APPDATA, "npm", "node_modules")
		: undefined;
	if (windowsGlobalRoot) {
		try {
			if (fs.statSync(windowsGlobalRoot).isDirectory()) {
				cachedGlobalNpmRoot = fs.realpathSync(windowsGlobalRoot);
				return cachedGlobalNpmRoot;
			}
		} catch {
			// Fall through if the directory disappears while resolving it.
		}
	}

	try {
		cachedGlobalNpmRoot = fs.realpathSync(execSync("npm root -g", { encoding: "utf-8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim());
		return cachedGlobalNpmRoot;
	} catch {
		cachedGlobalNpmRoot = "";
		return null;
	}
}

function stringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

function packageMetadata(pkg: Record<string, unknown>, packageRoot: string): Omit<PackageSubagentPath, "dir" | "scope"> {
	const name = typeof pkg.name === "string" && pkg.name.trim() ? pkg.name.trim() : undefined;
	const version = typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : undefined;
	return {
		packageRoot,
		...(name ? { packageName: name } : {}),
		...(version ? { packageVersion: version } : {}),
	};
}

function extractSubagentPathsFromPackageRoot(packageRoot: string, scope: Set<PackageScope>): PackageSubagentPaths {
	const packageJsonPath = path.join(packageRoot, "package.json");
	const pkg = readJsonFileBestEffort(packageJsonPath);
	if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return { agents: [], chains: [], watchPaths: [packageJsonPath], settingsErrors: {} };
	const pkgRecord = pkg as Record<string, unknown>;
	const metadata = packageMetadata(pkgRecord, packageRoot);

	const roots: Record<string, unknown>[] = [];
	const piSubagents = pkgRecord["pi-subagents"];
	if (piSubagents && typeof piSubagents === "object" && !Array.isArray(piSubagents)) {
		roots.push(piSubagents as Record<string, unknown>);
	}

	const pi = pkgRecord.pi;
	if (pi && typeof pi === "object" && !Array.isArray(pi)) {
		const subagents = (pi as { subagents?: unknown }).subagents;
		if (subagents && typeof subagents === "object" && !Array.isArray(subagents)) {
			roots.push(subagents as Record<string, unknown>);
		}
	}

	const agents: PackageSubagentPath[] = [];
	const chains: PackageChainPath[] = [];
	for (const root of roots) {
		for (const entry of stringArray(root.agents)) agents.push({ dir: path.resolve(packageRoot, entry), scope, ...metadata });
		for (const entry of stringArray(root.chains)) chains.push({ dir: path.resolve(packageRoot, entry), scope, packageRoot });
	}
	return { agents, chains, watchPaths: [packageJsonPath], settingsErrors: {} };
}

function collectPackageRootsFromNodeModules(nodeModulesDir: string, watchPaths?: string[]): string[] {
	const roots: string[] = [];
	watchPaths?.push(nodeModulesDir);
	if (!fs.existsSync(nodeModulesDir)) return roots;

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(nodeModulesDir, { withFileTypes: true });
	} catch {
		return roots;
	}

	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

		if (entry.name.startsWith("@")) {
			const scopeDir = path.join(nodeModulesDir, entry.name);
			watchPaths?.push(scopeDir);
			let scopeEntries: fs.Dirent[];
			try {
				scopeEntries = fs.readdirSync(scopeDir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const scopeEntry of scopeEntries) {
				if (scopeEntry.name.startsWith(".")) continue;
				if (!scopeEntry.isDirectory() && !scopeEntry.isSymbolicLink()) continue;
				roots.push(path.join(scopeDir, scopeEntry.name));
			}
			continue;
		}

		roots.push(path.join(nodeModulesDir, entry.name));
	}
	return roots;
}

function collectSettingsPackageRoots(settingsFile: string, baseDir: string): string[] {
	const settings = readSettingsFileStrict(settingsFile);
	const packages = (settings as { packages?: unknown }).packages;
	if (!Array.isArray(packages)) return [];

	const roots: string[] = [];
	for (const entry of packages) {
		const packageSource = typeof entry === "string"
			? entry
			: typeof entry === "object" && entry !== null && "source" in entry && typeof entry.source === "string"
				? entry.source
				: undefined;
		if (!packageSource) continue;
		const packageRoot = resolveSettingsPackageRoot(packageSource, baseDir);
		if (packageRoot) roots.push(packageRoot);
	}
	return roots;
}

function collectPackageSubagentPaths(cwd: string, options: { includeUser: boolean; includeProject: boolean; globalNpmRoot?: string | null; projectTrusted?: boolean }): PackageSubagentPaths {
	const agentDir = getAgentDir();
	const packageRoots: Array<{ root: string; scope: PackageScope }> = [];
	const watchPaths: string[] = [];
	const settingsErrors: Partial<Record<PackageSettingsScope, Error>> = {};
	const collectScopedSettingsRoots = (scope: PackageSettingsScope, settingsFile: string, baseDir: string): string[] => {
		try {
			return collectSettingsPackageRoots(settingsFile, baseDir);
		} catch (error) {
			// The raw source snapshot includes both settings scopes. Defer a
			// strict failure until a projection actually selects this scope so an
			// unrelated malformed settings file stays out of scoped discovery.
			settingsErrors[scope] = error instanceof Error
				? error
				: new Error(`Failed to read settings file '${settingsFile}': ${String(error)}`, { cause: error });
			return [];
		}
	};
	// Resolving the project root reads project settings, which an untrusted project does not supply.
	if (options.projectTrusted !== false) {
		const projectRoot = findConfiguredProjectRoot(cwd) ?? cwd;
		packageRoots.push({ root: projectRoot, scope: "root" });
		watchPaths.push(path.join(projectRoot, "package.json"));
		if (options.includeProject) {
			const projectConfigDir = getProjectConfigDir(projectRoot);
			const nodeModulesDir = path.join(projectConfigDir, "npm", "node_modules");
			packageRoots.push(...collectPackageRootsFromNodeModules(nodeModulesDir, watchPaths).map((root) => ({ root, scope: "project" as const })));
			packageRoots.push(...collectScopedSettingsRoots("project", path.join(projectConfigDir, "settings.json"), projectConfigDir).map((root) => ({ root, scope: "project" as const })));
		}
	}

	if (options.includeUser) {
		const nodeModulesDir = path.join(agentDir, "npm", "node_modules");
		packageRoots.push(...collectPackageRootsFromNodeModules(nodeModulesDir, watchPaths).map((root) => ({ root, scope: "user" as const })));
		packageRoots.push(...collectScopedSettingsRoots("user", path.join(agentDir, "settings.json"), agentDir).map((root) => ({ root, scope: "user" as const })));
	}

	if (options.includeUser) {
		const globalRoot = options.globalNpmRoot === undefined ? getGlobalNpmRoot() : options.globalNpmRoot;
		if (globalRoot) {
			packageRoots.push(...collectPackageRootsFromNodeModules(globalRoot, watchPaths).map((root) => ({ root, scope: "user" as const })));
		}
	}

	const seenRoots = new Map<string, Set<PackageScope>>();
	const seenAgents = new Map<string, PackageSubagentPath>();
	const seenChains = new Map<string, PackageChainPath>();
	const agents: PackageSubagentPath[] = [];
	const chains: PackageChainPath[] = [];
	for (const { root: packageRoot, scope } of packageRoots) {
		const resolvedRoot = path.resolve(packageRoot);
		const scopes = seenRoots.get(resolvedRoot);
		if (scopes !== undefined) {
			scopes.add(scope);
			continue;
		}
		const packageScopes = new Set<PackageScope>([scope]);
		seenRoots.set(resolvedRoot, packageScopes);
		const paths = extractSubagentPathsFromPackageRoot(resolvedRoot, packageScopes);
		watchPaths.push(...paths.watchPaths);
		for (const agentPath of paths.agents) {
			const agentKey = `${agentPath.dir}\u0000${agentPath.packageRoot}`;
			const existing = seenAgents.get(agentKey);
			if (existing) {
				for (const packageScope of agentPath.scope) existing.scope.add(packageScope);
				continue;
			}
			seenAgents.set(agentKey, agentPath);
			agents.push(agentPath);
		}
		for (const chainDir of paths.chains) {
			const chainKey = `${chainDir.dir}\u0000${chainDir.packageRoot}`;
			const existing = seenChains.get(chainKey);
			if (existing) {
				for (const packageScope of chainDir.scope) existing.scope.add(packageScope);
				continue;
			}
			seenChains.set(chainKey, chainDir);
			chains.push(chainDir);
		}
	}
	return { agents, chains, watchPaths, settingsErrors };
}

function normalizeAgentAliases(rawAliases: string[] | undefined, agentName: string): string[] | undefined {
	const aliases = [...new Set((rawAliases ?? []).map((alias) => alias.trim()).filter(Boolean))]
		.filter((alias) => alias !== agentName);
	return aliases.length > 0 ? aliases : undefined;
}

function effectiveAgentMatch(matches: AgentConfig[]): { agent?: AgentConfig; error?: string } {
	const distinctNames = [...new Set(matches.map((agent) => agent.name))];
	if (distinctNames.length === 1) {
		const sourceRank = new Map<AgentConfig["source"], number>([["builtin", 0], ["package", 1], ["user", 2], ["project", 3], ["runtime", 4]]);
		const agent = [...matches].sort((a, b) => (sourceRank.get(b.source) ?? 0) - (sourceRank.get(a.source) ?? 0))[0];
		return agent ? { agent } : {};
	}
	return {};
}

export function resolveAgentName(name: string, agents: AgentConfig[]): { agent?: AgentConfig; error?: string } {
	const raw = name.trim();
	const canonical = agents.filter((agent) => agent.name === raw);
	if (canonical.length === 1) return canonical[0] ? { agent: canonical[0] } : {};
	if (canonical.length > 1) {
		const effective = effectiveAgentMatch(canonical);
		if (effective.agent) return effective;
		return { error: `Ambiguous agent name '${name}': ${canonical.map((agent) => agent.name).join(", ")}` };
	}

	const local = agents.filter((agent) => agent.localName === raw);
	if (local.length === 1) return local[0] ? { agent: local[0] } : {};
	if (local.length > 1) {
		const effective = effectiveAgentMatch(local);
		if (effective.agent) return effective;
		return { error: `Ambiguous local agent name '${name}': ${local.map((agent) => agent.name).join(", ")}` };
	}

	const aliases = agents.filter((agent) => agent.aliases?.includes(raw));
	if (aliases.length === 1) return aliases[0] ? { agent: aliases[0] } : {};
	if (aliases.length > 1) {
		const effective = effectiveAgentMatch(aliases);
		if (effective.agent) return effective;
		return { error: `Ambiguous agent alias '${name}': ${aliases.map((agent) => agent.name).join(", ")}` };
	}
	return {};
}

/**
 * Resolve a name against one discovery result. A blocking higher-priority
 * definition diagnostic prevents selecting a lower-priority fallback or
 * reporting ambiguity.
 */
export function resolveDiscoveredAgent(name: string, discovered: Pick<AgentDiscoveryResult, "agents" | "agentDiagnostics">): { agent?: AgentConfig; error?: string; diagnostic?: AgentDiscoveryDiagnostic } {
	const resolved = resolveAgentName(name, discovered.agents);
	const candidates = resolved.error
		? discovered.agents.filter((agent) => resolveAgentName(name, [agent]).agent)
		: resolved.agent;
	const diagnostic = findBlockingAgentDiagnostic(name, candidates, discovered.agentDiagnostics);
	return diagnostic ? { diagnostic } : resolved;
}

function splitToolList(rawTools: string[] | undefined): { tools?: string[]; mcpDirectTools?: string[] } {
	const mcpDirectTools: string[] = [];
	const tools: string[] = [];
	for (const tool of rawTools ?? []) {
		if (tool.startsWith("mcp:")) {
			mcpDirectTools.push(tool.slice(4));
		} else {
			tools.push(tool);
		}
	}
	return {
		...(rawTools !== undefined ? { tools } : {}),
		...(mcpDirectTools.length > 0 ? { mcpDirectTools } : {}),
	};
}

function joinToolList(config: Pick<AgentConfig, "tools" | "mcpDirectTools">): string[] | undefined {
	const joined = [
		...(config.tools ?? []),
		...(config.mcpDirectTools ?? []).map((tool) => `mcp:${tool}`),
	];
	return joined.length > 0 ? joined : undefined;
}

function arraysEqual(a: string[] | undefined, b: string[] | undefined): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function cloneOverrideBase(agent: AgentConfig): BuiltinAgentOverrideBase {
	return {
		description: agent.description,
		...(agent.machine !== undefined ? { machine: agent.machine } : {}),
		...(agent.output !== undefined ? { output: agent.output } : {}),
		...(agent.outputMode !== undefined ? { outputMode: agent.outputMode } : {}),
		...(agent.defaultReads !== undefined ? { defaultReads: [...agent.defaultReads] } : {}),
		...(agent.model !== undefined ? { model: agent.model } : {}),
		...(agent.modelProvider !== undefined ? { modelProvider: agent.modelProvider } : {}),
		...(agent.fast !== undefined ? { fast: agent.fast } : {}),
		...(agent.thinking !== undefined ? { thinking: agent.thinking } : {}),
		systemPromptMode: agent.systemPromptMode,
		inheritProjectContext: agent.inheritProjectContext,
		inheritGlobalContext: agent.inheritGlobalContext,
		inheritSkills: agent.inheritSkills,
		...(agent.defaultContext !== undefined ? { defaultContext: agent.defaultContext } : {}),
		...(agent.acceptanceRole !== undefined ? { acceptanceRole: agent.acceptanceRole } : {}),
		...(agent.disabled !== undefined ? { disabled: agent.disabled } : {}),
		systemPrompt: agent.systemPrompt,
		...(agent.skills ? { skills: [...agent.skills] } : {}),
		...(agent.skillPath ? { skillPath: [...agent.skillPath] } : {}),
		...(agent.tools ? { tools: [...agent.tools] } : {}),
		...(agent.excludeTools ? { excludeTools: [...agent.excludeTools] } : {}),
		...(agent.allowNestedSubagents !== undefined ? { allowNestedSubagents: agent.allowNestedSubagents } : {}),
		...(agent.allowedAgents !== undefined ? { allowedAgents: [...agent.allowedAgents] } : {}),
		...(agent.mcpDirectTools ? { mcpDirectTools: [...agent.mcpDirectTools] } : {}),
		...(!agent.extensionsFromDefault && agent.extensions ? { extensions: [...agent.extensions] } : {}),
		...(agent.subagentOnlyExtensions ? { subagentOnlyExtensions: [...agent.subagentOnlyExtensions] } : {}),
		...(agent.mutationTools ? { mutationTools: [...agent.mutationTools] } : {}),
		...(agent.toolBudget !== undefined ? { toolBudget: agent.toolBudget } : {}),
	};
}

function cloneOverrideValue(override: BuiltinAgentOverrideConfig): BuiltinAgentOverrideConfig {
	return {
		...(override.description !== undefined ? { description: override.description } : {}),
		...(override.machine !== undefined ? { machine: override.machine } : {}),
		...(override.output !== undefined ? { output: override.output } : {}),
		...(override.outputMode !== undefined ? { outputMode: override.outputMode } : {}),
		...(override.defaultReads !== undefined ? { defaultReads: override.defaultReads === false ? false : [...override.defaultReads] } : {}),
		...(override.model !== undefined ? { model: override.model } : {}),
		...(override.defaultProvider !== undefined ? { defaultProvider: override.defaultProvider } : {}),
		...(override.fast !== undefined ? { fast: override.fast } : {}),
		...(override.thinking !== undefined ? { thinking: override.thinking } : {}),
		...(override.systemPromptMode !== undefined ? { systemPromptMode: override.systemPromptMode } : {}),
		...(override.inheritProjectContext !== undefined ? { inheritProjectContext: override.inheritProjectContext } : {}),
		...(override.inheritGlobalContext !== undefined ? { inheritGlobalContext: override.inheritGlobalContext } : {}),
		...(override.inheritSkills !== undefined ? { inheritSkills: override.inheritSkills } : {}),
		...(override.defaultContext !== undefined ? { defaultContext: override.defaultContext } : {}),
		...(override.acceptanceRole !== undefined ? { acceptanceRole: override.acceptanceRole } : {}),
		...(override.disabled !== undefined ? { disabled: override.disabled } : {}),
		...(override.systemPrompt !== undefined ? { systemPrompt: override.systemPrompt } : {}),
		...(override.skills !== undefined ? { skills: override.skills === false ? false : [...override.skills] } : {}),
		...(override.tools !== undefined ? { tools: Array.isArray(override.tools) ? [...override.tools] : override.tools } : {}),
		...(override.excludeTools !== undefined ? { excludeTools: override.excludeTools === false ? false : [...override.excludeTools] } : {}),
		...(override.allowNestedSubagents !== undefined ? { allowNestedSubagents: override.allowNestedSubagents } : {}),
		...(override.allowedAgents !== undefined ? { allowedAgents: override.allowedAgents === false ? false : [...override.allowedAgents] } : {}),
		...(override.extensions !== undefined ? { extensions: override.extensions === false ? false : [...override.extensions] } : {}),
		...(override.subagentOnlyExtensions !== undefined ? { subagentOnlyExtensions: override.subagentOnlyExtensions === false ? false : [...override.subagentOnlyExtensions] } : {}),
		...(override.mutationTools !== undefined ? { mutationTools: override.mutationTools === false ? false : [...override.mutationTools] } : {}),
		...(override.toolBudget !== undefined ? { toolBudget: override.toolBudget === false ? false : { ...override.toolBudget, ...(Array.isArray(override.toolBudget.block) ? { block: [...override.toolBudget.block] } : {}) } } : {}),
	};
}

function isProjectRootCandidate(dir: string): boolean {
	return isDirectory(getProjectConfigDir(dir)) || isDirectory(path.join(dir, ".agents"));
}

function findProjectRootCandidates(cwd: string): string[] {
	const roots: string[] = [];
	const windowsProfile = process.env.HOMEDRIVE && process.env.HOMEPATH
		? `${process.env.HOMEDRIVE}${process.env.HOMEPATH}`
		: undefined;
	const homeDirs = new Set([os.homedir(), process.env.HOME, process.env.USERPROFILE, windowsProfile]
		.filter((value): value is string => Boolean(value?.trim()))
		.filter(isDirectory)
		.map((value) => fs.realpathSync.native(value)));
	let currentDir = cwd;
	while (true) {
		// ~/.pi and ~/.agents are user configuration, never an implicit project.
		if (isDirectory(currentDir) && homeDirs.has(fs.realpathSync.native(currentDir))) return roots;
		if (isProjectRootCandidate(currentDir)) roots.push(currentDir);

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return roots;
		currentDir = parentDir;
	}
}

export function findNearestGitRoot(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		if (fs.existsSync(path.join(currentDir, ".git"))) return currentDir;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

function readProjectRootResolution(projectRoot: string): ProjectRootResolution | undefined {
	const settingsPath = path.join(getProjectConfigDir(projectRoot), "settings.json");
	if (!fs.existsSync(settingsPath)) return undefined;
	const settings = readSettingsFileStrict(settingsPath);
	const subagents = settings.subagents;
	if (!subagents || typeof subagents !== "object" || Array.isArray(subagents)) return undefined;

	const value = (subagents as Record<string, unknown>).projectRootResolution;
	if (value === undefined) return undefined;
	if (value === "nearest" || value === "git-root") return value;
	throw new Error(`Subagent settings in '${settingsPath}' have invalid 'projectRootResolution'; expected 'nearest' or 'git-root'.`);
}

export function findNearestProjectRoot(cwd: string): string | null {
	return findProjectRootCandidates(cwd)[0] ?? null;
}

export function findConfiguredProjectRoot(cwd: string): string | null {
	const candidates = findProjectRootCandidates(cwd);
	const nearestRoot = candidates[0];
	if (!nearestRoot) return null;

	let policyRoot: string | undefined;
	let policyRootIndex = -1;
	for (const [index, candidate] of candidates.entries()) {
		const mode = readProjectRootResolution(candidate);
		if (mode === "nearest") return nearestRoot;
		if (mode === "git-root") {
			policyRoot = candidate;
			policyRootIndex = index;
			break;
		}
	}
	if (!policyRoot) return nearestRoot;

	const gitRoot = findNearestGitRoot(cwd);
	const gitProjectRoot = gitRoot
		? candidates.slice(policyRootIndex).find((candidate) => path.resolve(candidate) === path.resolve(gitRoot))
		: undefined;
	const configuredGitRoot = fs.existsSync(path.join(policyRoot, ".git")) ? policyRoot : undefined;
	return gitProjectRoot ?? configuredGitRoot ?? nearestRoot;
}

function getUserAgentSettingsPath(): string {
	return path.join(getAgentDir(), "settings.json");
}

const PLAIN_NPM_SOURCE = /^npm:((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*)(?:@[A-Za-z0-9._~^<>=*|+-]+)?$/u;
const PLAIN_GIT_SOURCE = /^(?:git:|https:\/\/)((?:[a-z0-9]+(?:-[a-z0-9]+)*\.)+[a-z]{2,63})\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*?)(?:\.git)?(?:@[A-Za-z0-9][A-Za-z0-9._-]*)?$/u;

/**
 * The package identity Pi gives a source, for the plain forms `npm:<name>[@<version>]`, `git:<host>/<owner>/<repo>[@<ref>]`
 * and `https://<host>/<owner>/<repo>[@<ref>]` only; undefined for every other spelling, which Pi may read as another package.
 */
export function plainPackageIdentity(source: string): string | undefined {
	const npm = PLAIN_NPM_SOURCE.exec(source);
	if (npm) return `npm:${npm[1]}`;
	const git = PLAIN_GIT_SOURCE.exec(source);
	return git && !git[1]!.startsWith("www.") && !git[3]!.endsWith(".git") ? `git:${git[1]}/${git[2]}/${git[3]}` : undefined;
}

/**
 * The identities of the packages whose extensions a Pi started in `cwd` would load in full, by the rule Pi applies to
 * its user settings and `<cwd>/.pi/settings.json` (read only when the project is trusted). An entry with any `extensions`
 * filter or with `autoload: false` does not count, except a project `autoload: false` entry with no extension patterns,
 * which leaves the user entry in force. Every entry must be a plain source (see `plainPackageIdentity`) or a path; any
 * other source could be a second spelling of a counted package, so it throws. It does not check that a package is installed.
 */
export function configuredPackageIdentities(cwd: string, projectTrusted: boolean): Set<string> {
	type Entry = string | Record<string, unknown>;
	const read = (file: string, keep: "first" | "last") => {
		const packages = readSettingsFileStrict(file).packages;
		const entries = new Map<string, Entry>();
		for (const entry of Array.isArray(packages) ? packages as unknown[] : []) {
			const source = typeof entry === "string" ? entry : typeof entry === "object" && entry !== null && "source" in entry && typeof entry.source === "string" ? entry.source : undefined;
			// Every npm or git source has a scheme, so a path with no colon, one starting with ., / or ~, or a Windows drive path is never one of them.
			if (source !== undefined && (!source.includes(":") || /^\s*[./~]/u.test(source) || /^\s*[A-Za-z]:[\\/]/u.test(source))) continue;
			const identity = source === undefined ? undefined : plainPackageIdentity(source);
			if (!identity) throw new Error(`The machine's ${file} lists the package ${JSON.stringify(source ?? entry)}, which this check cannot compare with certainty. Write it as npm:<name>[@<version>], git:<host>/<owner>/<repo>[@<ref>] or https://<host>/<owner>/<repo> there, or remove machine placement.`);
			if (!(keep === "first" && entries.has(identity))) entries.set(identity, entry as Entry);
		}
		return entries;
	};
	// Pi keeps the first user entry and the last project entry for a package.
	const user = read(path.join(getAgentDir(), "settings.json"), "first");
	const project = projectTrusted ? read(path.join(cwd, getConfigDirName(), "settings.json"), "last") : new Map<string, Entry>();
	const loadsAll = (entry: Entry) => typeof entry === "string" || (entry.autoload !== false && !("extensions" in entry));
	const addsNothing = (entry: Entry) => typeof entry !== "string" && entry.autoload === false && (!("extensions" in entry) || (Array.isArray(entry.extensions) && entry.extensions.length === 0));
	const identities = new Set<string>();
	for (const identity of new Set([...user.keys(), ...project.keys()])) {
		const projectEntry = project.get(identity);
		const deciding = projectEntry !== undefined && !addsNothing(projectEntry) ? projectEntry : user.get(identity);
		if (deciding !== undefined && loadsAll(deciding)) identities.add(identity);
	}
	return identities;
}

function getProjectAgentSettingsPath(cwd: string): string | null {
	const projectRoot = findConfiguredProjectRoot(cwd);
	return projectRoot ? path.join(getProjectConfigDir(projectRoot), "settings.json") : null;
}

function readSettingsFileStrict(filePath: string): Record<string, unknown> {
	if (!fs.existsSync(filePath)) return {};
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf-8");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to read settings file '${filePath}': ${message}`, { cause: error });
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to parse settings file '${filePath}': ${message}`, { cause: error });
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Settings file '${filePath}' must contain a JSON object.`);
	}
	return parsed as Record<string, unknown>;
}

function writeSettingsFile(filePath: string, settings: Record<string, unknown>): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const targetPath = resolveSettingsWriteTarget(filePath);
	let existingMode: number | undefined;
	try {
		existingMode = fs.statSync(targetPath).mode & 0o7777;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
	if (existingMode !== undefined) fs.accessSync(targetPath, fs.constants.W_OK);

	const tempMode = existingMode === undefined ? undefined : existingMode | 0o200;
	// Reuse the atomic temp/rename path while retaining settings' newline and existing mode.
	const writeAtomicSettings = createAtomicJsonWriter({
		mode: tempMode,
		fs: {
			mkdirSync: fs.mkdirSync,
			writeFileSync: (tempPath, data, options) => {
				return fs.writeFileSync(tempPath, `${data}\n`, options);
			},
			renameSync: (sourcePath, destinationPath) => {
				if (existingMode !== undefined) fs.chmodSync(sourcePath, existingMode);
				fs.renameSync(sourcePath, destinationPath);
			},
			rmSync: fs.rmSync,
		},
	});
	writeAtomicSettings(targetPath, settings);
}

function parseOverrideStringArrayOrFalse(
	value: unknown,
	meta: { filePath: string; name: string; field: string },
): string[] | false | undefined {
	if (value === undefined) return undefined;
	if (value === false) return false;
	if (!Array.isArray(value)) {
		throw new Error(`Builtin override '${meta.name}' in '${meta.filePath}' has invalid '${meta.field}'; expected an array of strings or false.`);
	}

	const items: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") {
			throw new Error(`Builtin override '${meta.name}' in '${meta.filePath}' has invalid '${meta.field}'; expected an array of strings or false.`);
		}
		const trimmed = item.trim();
		if (trimmed) items.push(trimmed);
	}
	return items;
}

function parseToolsOverride(
	value: unknown,
	meta: { filePath: string; name: string },
): BuiltinAgentOverrideConfig["tools"] | undefined {
	if (typeof value === "string" && value.trim() === "inherit") return "inherit";
	if (value === undefined || value === false || Array.isArray(value)) {
		return parseOverrideStringArrayOrFalse(value, { ...meta, field: "tools" });
	}
	throw new Error(`Builtin override '${meta.name}' in '${meta.filePath}' has invalid 'tools'; expected an array of strings, "inherit", or false.`);
}

export function validateOptionalMachine(value: unknown, label: string): string | undefined {
	if (value === undefined || value === false) return undefined;
	if (typeof value !== "string" || !value.trim()) throw new Error(label + " must be a non-empty string or false.");
	const machine = value.trim();
	if (machine.length > 128) throw new Error(label + " must be 128 characters or fewer.");
	if (/[\u0000-\u001f\u007f]/u.test(machine)) throw new Error(label + " contains control characters.");
	return machine;
}

function parseBuiltinOverrideEntry(
	name: string,
	value: unknown,
	filePath: string,
): BuiltinAgentOverrideConfig | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Builtin override '${name}' in '${filePath}' must be an object.`);
	}

	const input = value as Record<string, unknown>;
	if (Object.hasOwn(input, "fallbackModels")) {
		throw new Error(`Builtin override '${name}' in '${filePath}' uses removed field 'fallbackModels'; configure one model instead.`);
	}
	if (Object.hasOwn(input, "advertise")) {
		throw new Error(`Builtin override '${name}' in '${filePath}' uses removed field 'advertise'; subagent_agents lists every enabled agent, so remove it.`);
	}
	if (Object.hasOwn(input, "launcher")) {
		throw new Error(`Builtin override '${name}' in '${filePath}' sets 'launcher', which settings overrides do not support; set 'launcher' in a user agent file instead.`);
	}
	for (const key of Object.keys(input)) {
		if (Object.hasOwn(BUILTIN_OVERRIDE_FIELDS, key)) continue;
		const suggestion = closestMatch(key, Object.keys(BUILTIN_OVERRIDE_FIELDS));
		throw new Error(`Builtin override '${name}' in '${filePath}' has unknown field '${key}'.${suggestion ? ` Did you mean '${suggestion}'?` : ""}`);
	}
	const override: BuiltinAgentOverrideConfig = {};

	if ("description" in input) {
		if (typeof input.description === "string" && input.description.trim()) {
			override.description = input.description.trim();
		} else {
			throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'description'; expected a non-empty string.`);
		}
	}

	if ("output" in input) {
		if ((typeof input.output === "string" && input.output.trim()) || input.output === false) override.output = input.output;
		else throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'output'; expected a non-empty string or false.`);
	}

	if ("outputMode" in input) {
		if (input.outputMode === "inline" || input.outputMode === "file-only") {
			override.outputMode = input.outputMode;
		} else {
			throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'outputMode'; expected 'inline' or 'file-only'.`);
		}
	}

	if ("model" in input) {
		if (typeof input.model === "string" || input.model === false) override.model = input.model;
		else throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'model'; expected a string or false.`);
	}

	if ("fast" in input) {
		if (typeof input.fast === "boolean") override.fast = input.fast;
		else throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'fast'; expected a boolean.`);
	}

	if ("thinking" in input) {
		const setting = THINKING_SETTINGS.find((candidate) => candidate === input.thinking);
		if (setting !== undefined || input.thinking === false) override.thinking = setting ?? false;
		else throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'thinking'; expected one of ${THINKING_SETTINGS.join(", ")}, or false.`);
	}

	if ("systemPromptMode" in input) {
		if (input.systemPromptMode === "append" || input.systemPromptMode === "replace") {
			override.systemPromptMode = input.systemPromptMode;
		} else {
			throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'systemPromptMode'; expected 'append' or 'replace'.`);
		}
	}

	if ("inheritProjectContext" in input) {
		if (typeof input.inheritProjectContext === "boolean") {
			override.inheritProjectContext = input.inheritProjectContext;
		} else {
			throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'inheritProjectContext'; expected a boolean.`);
		}
	}

	if ("inheritGlobalContext" in input) {
		if (typeof input.inheritGlobalContext === "boolean") {
			override.inheritGlobalContext = input.inheritGlobalContext;
		} else {
			throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'inheritGlobalContext'; expected a boolean.`);
		}
	}

	if ("inheritSkills" in input) {
		if (typeof input.inheritSkills === "boolean") {
			override.inheritSkills = input.inheritSkills;
		} else {
			throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'inheritSkills'; expected a boolean.`);
		}
	}

	if ("defaultContext" in input) {
		if (input.defaultContext === "fresh" || input.defaultContext === "fork" || input.defaultContext === false) {
			override.defaultContext = input.defaultContext;
		} else {
			throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'defaultContext'; expected 'fresh', 'fork', or false.`);
		}
	}

	if ("acceptanceRole" in input) {
		if (input.acceptanceRole === "read-only" || input.acceptanceRole === "writer" || input.acceptanceRole === false) {
			override.acceptanceRole = input.acceptanceRole;
		} else {
			throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'acceptanceRole'; expected 'read-only', 'writer', or false.`);
		}
	}

	if ("disabled" in input) {
		if (typeof input.disabled === "boolean") {
			override.disabled = input.disabled;
		} else {
			throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'disabled'; expected a boolean.`);
		}
	}


	if ("toolBudget" in input) {
		if (input.toolBudget === false) {
			override.toolBudget = false;
		} else if (input.toolBudget && typeof input.toolBudget === "object" && !Array.isArray(input.toolBudget)) {
			override.toolBudget = input.toolBudget as ToolBudgetConfig;
		} else {
			throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'toolBudget'; expected an object or false.`);
		}
	}

	if ("systemPrompt" in input) {
		if (typeof input.systemPrompt === "string") override.systemPrompt = input.systemPrompt;
		else throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'systemPrompt'; expected a string.`);
	}

	if (input.machine === false) override.machine = false;
	else {
		const machine = validateOptionalMachine(input.machine, `Builtin override '${name}' in '${filePath}' field 'machine'`);
		if (machine !== undefined) override.machine = machine;
	}

	const defaultReads = parseOverrideStringArrayOrFalse(input.defaultReads, { filePath, name, field: "defaultReads" });
	if (defaultReads !== undefined) override.defaultReads = defaultReads;


	if ("defaultProvider" in input) {
		if (input.defaultProvider === false) override.defaultProvider = false;
		else if (typeof input.defaultProvider === "string" && input.defaultProvider.trim()) override.defaultProvider = input.defaultProvider.trim();
		else throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'defaultProvider'; expected a non-empty string or false.`);
	}

	const skills = parseOverrideStringArrayOrFalse(input.skills, { filePath, name, field: "skills" });
	if (skills !== undefined) override.skills = skills;

	const tools = parseToolsOverride(input.tools, { filePath, name });
	if (tools !== undefined) override.tools = tools;
	const excludeTools = parseOverrideStringArrayOrFalse(input.excludeTools, { filePath, name, field: "excludeTools" });
	if (excludeTools !== undefined) override.excludeTools = excludeTools;
	if ("allowNestedSubagents" in input) {
		if (typeof input.allowNestedSubagents === "boolean") override.allowNestedSubagents = input.allowNestedSubagents;
		else throw new Error(`Builtin override '${name}' in '${filePath}' has invalid 'allowNestedSubagents'; expected a boolean.`);
	}
	const allowedAgents = parseOverrideStringArrayOrFalse(input.allowedAgents, { filePath, name, field: "allowedAgents" });
	if (allowedAgents !== undefined) override.allowedAgents = allowedAgents === false ? false : normalizeCapabilityCeilingAllowedAgents(allowedAgents);

	const extensions = parseOverrideStringArrayOrFalse(input.extensions, { filePath, name, field: "extensions" });
	if (extensions !== undefined) override.extensions = extensions && resolveDeclaredExtensionPaths(extensions, filePath);

	const subagentOnlyExtensions = parseOverrideStringArrayOrFalse(input.subagentOnlyExtensions, { filePath, name, field: "subagentOnlyExtensions" });
	if (subagentOnlyExtensions !== undefined) override.subagentOnlyExtensions = subagentOnlyExtensions && resolveDeclaredExtensionPaths(subagentOnlyExtensions, filePath);

	const mutationTools = parseOverrideStringArrayOrFalse(input.mutationTools, { filePath, name, field: "mutationTools" });
	if (mutationTools !== undefined) override.mutationTools = mutationTools;

	return Object.keys(override).length > 0 ? override : undefined;
}

function readSubagentSettings(filePath: string | null): SubagentSettings {
	if (!filePath) return EMPTY_SUBAGENT_SETTINGS;
	const settings = readSettingsFileStrict(filePath);
	const subagents = settings.subagents;
	if (!subagents || typeof subagents !== "object" || Array.isArray(subagents)) return EMPTY_SUBAGENT_SETTINGS;

	const subagentsObject = subagents as Record<string, unknown>;
	let disableBuiltins: boolean | undefined;
	if ("disableBuiltins" in subagentsObject) {
		if (typeof subagentsObject.disableBuiltins === "boolean") disableBuiltins = subagentsObject.disableBuiltins;
		else throw new Error(`Subagent settings in '${filePath}' have invalid 'disableBuiltins'; expected a boolean.`);
	}
	let disableThinking: boolean | undefined;
	if ("disableThinking" in subagentsObject) {
		if (typeof subagentsObject.disableThinking === "boolean") disableThinking = subagentsObject.disableThinking;
		else throw new Error(`Subagent settings in '${filePath}' have invalid 'disableThinking'; expected a boolean.`);
	}
	let defaultInheritGlobalContext: boolean | undefined;
	if ("defaultInheritGlobalContext" in subagentsObject) {
		if (typeof subagentsObject.defaultInheritGlobalContext === "boolean") defaultInheritGlobalContext = subagentsObject.defaultInheritGlobalContext;
		else throw new Error(`Subagent settings in '${filePath}' have invalid 'defaultInheritGlobalContext'; expected a boolean.`);
	}
	let defaultModel: string | undefined;
	if ("defaultModel" in subagentsObject) {
		if (typeof subagentsObject.defaultModel === "string" && subagentsObject.defaultModel.trim()) {
			defaultModel = subagentsObject.defaultModel.trim();
		} else {
			throw new Error(`Subagent settings in '${filePath}' have invalid 'defaultModel'; expected a non-empty string.`);
		}
	}
	let defaultProvider: string | undefined;
	if ("defaultProvider" in subagentsObject) {
		if (typeof subagentsObject.defaultProvider === "string" && subagentsObject.defaultProvider.trim()) {
			defaultProvider = subagentsObject.defaultProvider.trim();
		} else {
			throw new Error(`Subagent settings in '${filePath}' have invalid 'defaultProvider'; expected a non-empty string.`);
		}
	}
	let defaultThinking: string | undefined;
	if ("defaultThinking" in subagentsObject) {
		const value = typeof subagentsObject.defaultThinking === "string" ? subagentsObject.defaultThinking.trim() : "";
		if (!value) throw new Error(`Subagent settings in '${filePath}' have invalid 'defaultThinking'; expected a non-empty string.`);
		const setting = THINKING_SETTINGS.find((candidate) => candidate === value);
		if (setting === undefined) throw new Error(`Subagent settings in '${filePath}' have invalid 'defaultThinking'; expected one of ${THINKING_SETTINGS.join(", ")}.`);
		defaultThinking = setting;
	}
	let maxThinking: ThinkingLevel | undefined;
	if ("maxThinking" in subagentsObject) {
		try {
			maxThinking = parseThinkingLevel(subagentsObject.maxThinking, `'${filePath}' subagents.maxThinking`);
		} catch (error) {
			throw new Error(`Subagent settings in '${filePath}' have invalid 'maxThinking'; expected one of off, minimal, low, medium, high, xhigh, or max.`, { cause: error instanceof Error ? error : undefined });
		}
	}
	let defaultExtensions: string[] | undefined;
	if ("defaultExtensions" in subagentsObject) {
		if (!Array.isArray(subagentsObject.defaultExtensions)
			|| subagentsObject.defaultExtensions.some((item) => typeof item !== "string" || !item.trim())) {
			throw new Error(`Subagent settings in '${filePath}' have invalid 'defaultExtensions'; expected an array of non-empty strings.`);
		}
		defaultExtensions = resolveDeclaredExtensionPaths(subagentsObject.defaultExtensions.map((item) => item.trim()), filePath);
	}
	let defaultSubagentOnlyExtensions: string[] | undefined;
	if ("defaultSubagentOnlyExtensions" in subagentsObject) {
		if (!Array.isArray(subagentsObject.defaultSubagentOnlyExtensions)
			|| subagentsObject.defaultSubagentOnlyExtensions.some((item) => typeof item !== "string" || !item.trim())) {
			throw new Error(`Subagent settings in '${filePath}' have invalid 'defaultSubagentOnlyExtensions'; expected an array of non-empty strings.`);
		}
		defaultSubagentOnlyExtensions = resolveDeclaredExtensionPaths(subagentsObject.defaultSubagentOnlyExtensions.map((item) => item.trim()), filePath);
	}
	let agentScanDirs: string[] | undefined;
	if ("agentScanDirs" in subagentsObject) {
		if (!Array.isArray(subagentsObject.agentScanDirs)
			|| subagentsObject.agentScanDirs.some((item) => typeof item !== "string" || !item.trim())) {
			throw new Error(`Subagent settings in '${filePath}' have invalid 'agentScanDirs'; expected an array of non-empty strings.`);
		}
		agentScanDirs = subagentsObject.agentScanDirs.map((item) => item.trim());
	}
	let agentExcludeDirs: string[] | undefined;
	if ("agentExcludeDirs" in subagentsObject) {
		if (!Array.isArray(subagentsObject.agentExcludeDirs)
			|| subagentsObject.agentExcludeDirs.some((item) => typeof item !== "string" || !item.trim())) {
			throw new Error(`Subagent settings in '${filePath}' have invalid 'agentExcludeDirs'; expected an array of non-empty strings.`);
		}
		agentExcludeDirs = subagentsObject.agentExcludeDirs.map((item) => item.trim());
	}
	const modelScope = parseModelScopeConfig(subagentsObject.modelScope, { filePath });
	let worktreeSetupHook: string | undefined;
	if ("worktreeSetupHook" in subagentsObject) {
		if (typeof subagentsObject.worktreeSetupHook === "string" && subagentsObject.worktreeSetupHook.trim()) {
			worktreeSetupHook = subagentsObject.worktreeSetupHook.trim();
		} else {
			throw new Error(`Subagent settings in '${filePath}' have invalid 'worktreeSetupHook'; expected a non-empty string.`);
		}
	}
	let worktreeSetupHookTimeoutMs: number | undefined;
	if ("worktreeSetupHookTimeoutMs" in subagentsObject) {
		const timeoutMs = subagentsObject.worktreeSetupHookTimeoutMs;
		if (typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs > 0) worktreeSetupHookTimeoutMs = timeoutMs;
		else throw new Error(`Subagent settings in '${filePath}' have invalid 'worktreeSetupHookTimeoutMs'; expected a positive integer.`);
	}

	const parsed: Record<string, BuiltinAgentOverrideConfig> = {};
	const providerOverrides: Record<string, Record<string, BuiltinAgentOverrideConfig>> = {};
	const agentOverrides = subagentsObject.agentOverrides;
	const agentOverridesByProvider = subagentsObject.agentOverridesByProvider;
	const parsedSettings: SubagentSettings = {
		overrides: parsed,
		providerOverrides,
		...(defaultModel !== undefined ? { defaultModel } : {}),
		...(defaultProvider !== undefined ? { defaultProvider } : {}),
		...(defaultThinking !== undefined ? { defaultThinking } : {}),
		...(maxThinking !== undefined ? { maxThinking } : {}),
		...(defaultExtensions !== undefined ? { defaultExtensions } : {}),
		...(defaultSubagentOnlyExtensions !== undefined ? { defaultSubagentOnlyExtensions } : {}),
		...(defaultInheritGlobalContext !== undefined ? { defaultInheritGlobalContext } : {}),
		...(agentScanDirs !== undefined ? { agentScanDirs } : {}),
		...(agentExcludeDirs !== undefined ? { agentExcludeDirs } : {}),
		...(disableBuiltins !== undefined ? { disableBuiltins } : {}),
		...(disableThinking !== undefined ? { disableThinking } : {}),
		...(modelScope !== undefined ? { modelScope } : {}),
		...(worktreeSetupHook !== undefined ? { worktreeSetupHook } : {}),
		...(worktreeSetupHookTimeoutMs !== undefined ? { worktreeSetupHookTimeoutMs } : {}),
	};
	if (agentOverrides && typeof agentOverrides === "object" && !Array.isArray(agentOverrides)) {
		for (const [name, value] of Object.entries(agentOverrides)) {
			const override = parseBuiltinOverrideEntry(name, value, filePath);
			if (override) parsed[name] = override;
		}
	}
	if (agentOverridesByProvider !== undefined) {
		if (!agentOverridesByProvider || typeof agentOverridesByProvider !== "object" || Array.isArray(agentOverridesByProvider)) {
			throw new Error(`Subagent settings in '${filePath}' have invalid 'agentOverridesByProvider'; expected an object keyed by provider.`);
		}
		for (const [provider, value] of Object.entries(agentOverridesByProvider)) {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				throw new Error(`Subagent settings in '${filePath}' have invalid 'agentOverridesByProvider.${provider}'; expected an object keyed by agent.`);
			}
			const entries: Record<string, BuiltinAgentOverrideConfig> = {};
			for (const [agentName, agentValue] of Object.entries(value)) {
				const override = parseBuiltinOverrideEntry(`agentOverridesByProvider.${provider}.${agentName}`, agentValue, filePath);
				if (override) entries[agentName] = override;
			}
			providerOverrides[provider] = entries;
		}
	}
	return parsedSettings;
}

export interface SubagentWorktreeSetupSettings {
	worktreeSetupHook?: string;
	worktreeSetupHookTimeoutMs?: number;
	/** Set when the hook path came from project settings, which a repository commits and so must keep inside itself. */
	worktreeSetupHookFromProject?: true;
}

/**
 * Worktree setup hook overrides from Pi settings files, read with the same scope
 * and trust rules as agent discovery. Each key resolves independently: project
 * settings, then user settings. `extensions/subagent/config.json` stays the caller's fallback.
 */
export function resolveSubagentWorktreeSetupSettings(cwd: string, scope: AgentScope, projectTrusted: boolean | undefined): SubagentWorktreeSetupSettings {
	const userSettings = scope === "project" ? EMPTY_SUBAGENT_SETTINGS : readSubagentSettings(getUserAgentSettingsPath());
	const projectSettings = scope === "user" || projectTrusted === false ? EMPTY_SUBAGENT_SETTINGS : readSubagentSettings(getProjectAgentSettingsPath(path.resolve(cwd)));
	const worktreeSetupHook = projectSettings.worktreeSetupHook ?? userSettings.worktreeSetupHook;
	const worktreeSetupHookTimeoutMs = projectSettings.worktreeSetupHookTimeoutMs ?? userSettings.worktreeSetupHookTimeoutMs;
	return {
		...(worktreeSetupHook !== undefined ? { worktreeSetupHook } : {}),
		...(worktreeSetupHookTimeoutMs !== undefined ? { worktreeSetupHookTimeoutMs } : {}),
		...(projectSettings.worktreeSetupHook !== undefined ? { worktreeSetupHookFromProject: true as const } : {}),
	};
}

function selectProviderOverrides(settings: SubagentSettings, provider: string | undefined): SubagentSettings {
	if (!provider) return settings;
	const selected = settings.providerOverrides[provider];
	if (!selected) return settings;
	const overrides = { ...settings.overrides };
	for (const [name, override] of Object.entries(selected)) {
		overrides[name] = { ...overrides[name], ...override };
	}
	return { ...settings, overrides };
}

function resolveSubagentDefaultProvider(
	userSettings: SubagentSettings,
	projectSettings: SubagentSettings,
	projectSettingsPath: string | null,
): string | undefined {
	if (projectSettingsPath && projectSettings.defaultProvider !== undefined) return projectSettings.defaultProvider;
	return userSettings.defaultProvider;
}

function resolveSubagentDefaultModel(
	userSettings: SubagentSettings,
	projectSettings: SubagentSettings,
	userSettingsPath: string,
	projectSettingsPath: string | null,
	defaultProvider: string | undefined,
): AgentModelSourceInfo | undefined {
	if (projectSettingsPath && projectSettings.defaultModel !== undefined) {
		return { type: "subagents.defaultModel", scope: "project", path: projectSettingsPath, model: projectSettings.defaultModel, ...(defaultProvider ? { defaultProvider } : {}) };
	}
	return userSettings.defaultModel !== undefined
		? { type: "subagents.defaultModel", scope: "user", path: userSettingsPath, model: userSettings.defaultModel, ...(defaultProvider ? { defaultProvider } : {}) }
		: undefined;
}

function applySubagentDefaultModel(agents: AgentConfig[], defaultModel: AgentModelSourceInfo | undefined, defaultProvider: string | undefined): AgentConfig[] {
	if (!defaultModel && !defaultProvider) return agents;
	return agents.map((agent) => {
		if (agent.model !== undefined && (agent.modelProvider !== undefined || !defaultProvider)) return agent;
		const next = {
			...agent,
			...(agent.model === undefined && defaultModel ? { model: defaultModel.model, modelSource: defaultModel } : {}),
			...(defaultProvider ? { modelProvider: defaultProvider } : {}),
		};
		const frontmatterFields = agentFrontmatterFields.get(agent);
		if (frontmatterFields) agentFrontmatterFields.set(next, frontmatterFields);
		return next;
	});
}

function resolveSubagentDefaultThinking(
	userSettings: SubagentSettings,
	projectSettings: SubagentSettings,
	projectSettingsPath: string | null,
): string | undefined {
	if (projectSettingsPath && projectSettings.defaultThinking !== undefined) return projectSettings.defaultThinking;
	return userSettings.defaultThinking;
}

function applySubagentDefaultThinking(agents: AgentConfig[], defaultThinking: string | undefined): AgentConfig[] {
	if (defaultThinking === undefined) return agents;
	return agents.map((agent) => {
		if (agent.thinking !== undefined) return agent;
		const next = { ...agent, thinking: defaultThinking };
		const frontmatterFields = agentFrontmatterFields.get(agent);
		if (frontmatterFields) agentFrontmatterFields.set(next, frontmatterFields);
		return next;
	});
}

/**
 * Gives agents set to `thinking: "inherit"` the launching session's current level. Discovery is cached, so this
 * runs on every lookup and a level change reaches the next launch. The level belongs to that launch, not to the
 * agent's definition, so the definition digest is taken first.
 */
export function resolveInheritedThinking<T extends { agents: AgentConfig[] }>(discovered: T, currentLevel: () => ThinkingLevel): T {
	if (!discovered.agents.some((agent) => agent.thinking === INHERIT_THINKING)) return discovered;
	const thinking = currentLevel();
	return {
		...discovered,
		agents: discovered.agents.map((agent) => agent.thinking === INHERIT_THINKING
			? { ...agent, definitionDigest: agentDefinitionDigest(agent), thinking }
			: agent),
	};
}

function resolveSubagentMaxThinking(
	userSettings: SubagentSettings,
	projectSettings: SubagentSettings,
	projectSettingsPath: string | null,
): ThinkingLevel | undefined {
	if (projectSettingsPath && projectSettings.maxThinking !== undefined) return projectSettings.maxThinking;
	return userSettings.maxThinking;
}

function applySubagentMaxThinking(agents: AgentConfig[], maxThinking: ThinkingLevel | undefined): AgentConfig[] {
	if (maxThinking === undefined) return agents;
	return agents.map((agent) => agent.maxThinking === maxThinking ? agent : { ...agent, maxThinking });
}

function resolveSubagentDefaultExtensions(
	userSettings: SubagentSettings,
	projectSettings: SubagentSettings,
	projectSettingsPath: string | null,
): string[] | undefined {
	if (projectSettingsPath && projectSettings.defaultExtensions !== undefined) return projectSettings.defaultExtensions;
	return userSettings.defaultExtensions;
}

function applySubagentDefaultExtensions(agents: AgentConfig[], defaultExtensions: string[] | undefined): AgentConfig[] {
	if (defaultExtensions === undefined) return agents;
	return agents.map((agent) => {
		if (agent.extensions !== undefined) return agent;
		const next = { ...agent, extensions: [...defaultExtensions], extensionsFromDefault: true };
		const frontmatterFields = agentFrontmatterFields.get(agent);
		if (frontmatterFields) agentFrontmatterFields.set(next, frontmatterFields);
		return next;
	});
}

function resolveSubagentDefaultSubagentOnlyExtensions(
	userSettings: SubagentSettings,
	projectSettings: SubagentSettings,
	projectSettingsPath: string | null,
): string[] | undefined {
	if (projectSettingsPath && projectSettings.defaultSubagentOnlyExtensions !== undefined) return projectSettings.defaultSubagentOnlyExtensions;
	return userSettings.defaultSubagentOnlyExtensions;
}

function applySubagentDefaultSubagentOnlyExtensions(agents: AgentConfig[], defaultSubagentOnlyExtensions: string[] | undefined): AgentConfig[] {
	if (defaultSubagentOnlyExtensions === undefined) return agents;
	return agents.map((agent) => {
		if (agent.subagentOnlyExtensions !== undefined) return agent;
		const next = { ...agent, subagentOnlyExtensions: [...defaultSubagentOnlyExtensions] };
		const frontmatterFields = agentFrontmatterFields.get(agent);
		if (frontmatterFields) agentFrontmatterFields.set(next, frontmatterFields);
		return next;
	});
}

function resolveSubagentDefaultInheritGlobalContext(
	userSettings: SubagentSettings,
	projectSettings: SubagentSettings,
	projectSettingsPath: string | null,
): boolean | undefined {
	if (projectSettingsPath && projectSettings.defaultInheritGlobalContext !== undefined) return projectSettings.defaultInheritGlobalContext;
	return userSettings.defaultInheritGlobalContext;
}

// The parsed field is a plain boolean, so only the frontmatter key tells an explicit `false` from an unset field.
function applySubagentDefaultInheritGlobalContext(agents: AgentConfig[], defaultInheritGlobalContext: boolean | undefined): AgentConfig[] {
	if (!defaultInheritGlobalContext) return agents;
	return agents.map((agent) => {
		const frontmatterFields = agentFrontmatterFields.get(agent);
		if (agent.inheritGlobalContext || frontmatterFields?.has("inheritGlobalContext")) return agent;
		const next = { ...agent, inheritGlobalContext: true };
		if (frontmatterFields) agentFrontmatterFields.set(next, frontmatterFields);
		return next;
	});
}

function applySubagentDefaults(
	agents: AgentConfig[],
	defaultModel: AgentModelSourceInfo | undefined,
	defaultProvider: string | undefined,
	defaultThinking: string | undefined,
	defaultExtensions: string[] | undefined,
	defaultSubagentOnlyExtensions: string[] | undefined,
	defaultInheritGlobalContext: boolean | undefined,
): AgentConfig[] {
	return applySubagentDefaultInheritGlobalContext(
		applySubagentDefaultSubagentOnlyExtensions(
			applySubagentDefaultExtensions(
				applySubagentDefaultThinking(applySubagentDefaultModel(agents, defaultModel, defaultProvider), defaultThinking),
				defaultExtensions,
			),
			defaultSubagentOnlyExtensions,
		),
		defaultInheritGlobalContext,
	);
}

function applyToolsOverride(target: AgentConfig, toolsOverride: string[] | false | "inherit"): void {
	if (toolsOverride === "inherit") {
		delete target.tools;
		delete target.mcpDirectTools;
		return;
	}
	const { tools, mcpDirectTools } = splitToolList(toolsOverride === false ? [] : toolsOverride);
	if (tools === undefined) delete target.tools; else target.tools = tools;
	if (mcpDirectTools === undefined) delete target.mcpDirectTools; else target.mcpDirectTools = mcpDirectTools;
}

function applyBuiltinOverride(
	agent: AgentConfig,
	override: BuiltinAgentOverrideConfig,
	meta: { scope: "user" | "project"; path: string },
): AgentConfig {
	const overrideInfo: BuiltinAgentOverrideInfo = {
		...meta,
		base: agent.override?.base ?? cloneOverrideBase(agent),
		fields: [...new Set([...(agent.override?.fields ?? []), ...Object.keys(override)])].sort(),
		fieldScopes: Object.fromEntries(Object.entries({ ...agent.override?.fieldScopes }).map(([field, scopes]) => [field, [...scopes]])),
		paths: { ...agent.override?.paths, [meta.scope]: meta.path },
	};
	for (const field of Object.keys(override)) {
		const scopes = overrideInfo.fieldScopes![field] ?? [];
		overrideInfo.fieldScopes![field] = [...new Set([...scopes, meta.scope])].sort();
	}
	const next: AgentConfig = {
		...agent,
		override: overrideInfo,
	};

	if (override.description !== undefined) next.description = override.description;
	if (override.machine !== undefined) { if (override.machine === false) delete next.machine; else next.machine = override.machine; }
	if (override.output !== undefined) { if (override.output === false) delete next.output; else next.output = override.output; }
	if (override.outputMode !== undefined) next.outputMode = override.outputMode;
	if (override.defaultReads !== undefined) { if (override.defaultReads === false) delete next.defaultReads; else next.defaultReads = [...override.defaultReads]; }
	if (override.model !== undefined) {
		if (override.model === false) delete next.model; else next.model = override.model;
		delete next.modelSource;
	}
	if (override.defaultProvider !== undefined) {
		if (override.defaultProvider === false) delete next.modelProvider;
		else next.modelProvider = override.defaultProvider;
	}
	if (override.fast !== undefined) next.fast = override.fast;
	if (override.thinking !== undefined) { if (override.thinking === false) delete next.thinking; else next.thinking = override.thinking; }
	if (override.systemPromptMode !== undefined) next.systemPromptMode = override.systemPromptMode;
	if (override.inheritProjectContext !== undefined) next.inheritProjectContext = override.inheritProjectContext;
	if (override.inheritGlobalContext !== undefined) next.inheritGlobalContext = override.inheritGlobalContext;
	if (override.inheritSkills !== undefined) next.inheritSkills = override.inheritSkills;
	if (override.defaultContext !== undefined) { if (override.defaultContext === false) delete next.defaultContext; else next.defaultContext = override.defaultContext; }
	if (override.acceptanceRole !== undefined) { if (override.acceptanceRole === false) delete next.acceptanceRole; else next.acceptanceRole = override.acceptanceRole; }
	if (override.disabled !== undefined) next.disabled = override.disabled;
	if (override.systemPrompt !== undefined) next.systemPrompt = override.systemPrompt;
	if (override.skills !== undefined) { if (override.skills === false) delete next.skills; else next.skills = [...override.skills]; }
	if (override.tools !== undefined) applyToolsOverride(next, override.tools);
	if (override.excludeTools !== undefined) { if (override.excludeTools === false) delete next.excludeTools; else next.excludeTools = [...override.excludeTools]; }
	if (override.allowNestedSubagents !== undefined) next.allowNestedSubagents = override.allowNestedSubagents;
	if (override.allowedAgents !== undefined) { if (override.allowedAgents === false) delete next.allowedAgents; else next.allowedAgents = [...override.allowedAgents]; }
	if (override.extensions !== undefined) { if (override.extensions === false) delete next.extensions; else next.extensions = [...override.extensions]; }
	if (override.subagentOnlyExtensions !== undefined) { if (override.subagentOnlyExtensions === false) delete next.subagentOnlyExtensions; else next.subagentOnlyExtensions = [...override.subagentOnlyExtensions]; }
	if (override.mutationTools !== undefined) { if (override.mutationTools === false) delete next.mutationTools; else next.mutationTools = [...override.mutationTools]; }
	if (override.toolBudget !== undefined) { if (override.toolBudget === false) delete next.toolBudget; else next.toolBudget = override.toolBudget; }

	return next;
}

function clearBuiltinThinking(agent: AgentConfig, meta: { scope: "user" | "project"; path: string }): AgentConfig {
	if (agent.thinking === undefined) return agent;
	const { thinking: _thinking, ...next } = agent;
	return { ...next, override: agent.override ?? { ...meta, base: cloneOverrideBase(agent) } };
}

function applyBuiltinOverrides(
	builtinAgents: AgentConfig[],
	userSettings: SubagentSettings,
	projectSettings: SubagentSettings,
	userSettingsPath: string,
	projectSettingsPath: string | null,
): AgentConfig[] {
	const projectBulkDisabled = projectSettings.disableBuiltins === true && projectSettingsPath !== null;
	const userBulkDisabled = projectSettings.disableBuiltins === undefined && userSettings.disableBuiltins === true;
	const projectThinkingConfigured = projectSettings.disableThinking !== undefined && projectSettingsPath !== null;
	const disableThinking = projectThinkingConfigured ? projectSettings.disableThinking === true : userSettings.disableThinking === true;
	const disableThinkingMeta = projectThinkingConfigured
		? { scope: "project" as const, path: projectSettingsPath! }
		: { scope: "user" as const, path: userSettingsPath };

	const applyGlobalThinking = (agent: AgentConfig, hasExplicitThinkingOverride: boolean): AgentConfig => {
		if (!disableThinking || hasExplicitThinkingOverride) return agent;
		return clearBuiltinThinking(agent, disableThinkingMeta);
	};

	return builtinAgents.map((agent) => {
		const projectOverride = projectSettings.overrides[agent.name];
		const userOverride = userSettings.overrides[agent.name];
		if (projectOverride && projectSettingsPath) {
			const withUserOverride = userOverride
				? applyBuiltinOverride(agent, userOverride, { scope: "user", path: userSettingsPath })
				: agent;
			return applyGlobalThinking(
				applyBuiltinOverride(withUserOverride, projectOverride, { scope: "project", path: projectSettingsPath }),
				projectOverride.thinking !== undefined || (!projectThinkingConfigured && userOverride?.thinking !== undefined),
			);
		}

		if (projectBulkDisabled && projectSettingsPath) {
			return applyGlobalThinking(
				applyBuiltinOverride(agent, { disabled: true }, { scope: "project", path: projectSettingsPath }),
				false,
			);
		}

		if (userOverride) {
			return applyGlobalThinking(
				applyBuiltinOverride(agent, userOverride, { scope: "user", path: userSettingsPath }),
				!projectThinkingConfigured && userOverride.thinking !== undefined,
			);
		}

		if (userBulkDisabled) {
			return applyGlobalThinking(
				applyBuiltinOverride(agent, { disabled: true }, { scope: "user", path: userSettingsPath }),
				false,
			);
		}

		return applyGlobalThinking(agent, false);
	});
}

function applyCustomAgentOverride(
	agent: AgentConfig,
	override: BuiltinAgentOverrideConfig,
	meta: { scope: "user" | "project"; path: string },
): AgentConfig {
	const next = applyBuiltinOverride(agent, override, meta);
	const frontmatterFields = agentFrontmatterFields.get(agent);
	if (frontmatterFields) agentFrontmatterFields.set(next, frontmatterFields);
	return next;
}

function applyCustomAgentOverrides(
	agents: AgentConfig[],
	userSettings: SubagentSettings,
	projectSettings: SubagentSettings,
	userSettingsPath: string,
	projectSettingsPath: string | null,
): AgentConfig[] {
	// Apply user then project so project fields win without dropping user-only fields.
	return agents.map((agent) => {
		const userOverride = userSettings.overrides[agent.name];
		const withUserOverride = userOverride
			? applyCustomAgentOverride(agent, userOverride, { scope: "user", path: userSettingsPath })
			: agent;

		const projectOverride = projectSettings.overrides[agent.name];
		if (projectOverride && projectSettingsPath) {
			return applyCustomAgentOverride(withUserOverride, projectOverride, { scope: "project", path: projectSettingsPath });
		}

		return withUserOverride;
	});
}

export interface RuntimeAgentSettingsContext {
	cwd: string;
	scope: AgentScope;
	preferredModelProvider?: string;
	projectTrusted?: boolean;
}

function runtimeAgentOverrides(settings: SubagentSettings): SubagentSettings {
	const overrides: Record<string, BuiltinAgentOverrideConfig> = {};
	for (const [name, override] of Object.entries(settings.overrides)) {
		const narrowed: BuiltinAgentOverrideConfig = {};
		if (override.model !== undefined) narrowed.model = override.model;
		if (override.defaultProvider !== undefined) narrowed.defaultProvider = override.defaultProvider;
		if (override.fast !== undefined) narrowed.fast = override.fast;
		if (override.thinking !== undefined) narrowed.thinking = override.thinking;
		if (Object.keys(narrowed).length > 0) overrides[name] = narrowed;
	}
	return { ...settings, overrides };
}

/**
 * Runtime-registered agents keep their extension-owned definition (prompt,
 * tools, context, budgets, and every other launch field) but follow the same
 * model-tier settings as every other agent: `subagents.defaultModel`,
 * `defaultProvider`, `defaultThinking`, and the `model`, `defaultProvider`,
 * `fast`, and `thinking` fields of `agentOverrides.<name>`, user then project,
 * provider-scoped overrides included. Other override fields are ignored for
 * runtime agents. A definition `model` still wins over `defaultModel`.
 */
export function applyRuntimeAgentSettings(agents: AgentConfig[], context: RuntimeAgentSettingsContext): AgentConfig[] {
	if (agents.length === 0) return agents;
	const sources = getAgentDiscoverySources(context.cwd, context.preferredModelProvider, false, undefined, context.projectTrusted !== false);
	const { user, project } = settingsForScope(sources, context.scope);
	const defaultProvider = resolveSubagentDefaultProvider(user, project, sources.projectSettingsPath);
	const defaultModel = resolveSubagentDefaultModel(user, project, sources.userSettingsPath, sources.projectSettingsPath, defaultProvider);
	const defaultThinking = resolveSubagentDefaultThinking(user, project, sources.projectSettingsPath);
	const withDefaults = applySubagentDefaultThinking(applySubagentDefaultModel(agents, defaultModel, defaultProvider), defaultThinking);
	return applyCustomAgentOverrides(withDefaults, runtimeAgentOverrides(user), runtimeAgentOverrides(project), sources.userSettingsPath, sources.projectSettingsPath);
}

export function buildBuiltinOverrideConfig(
	base: BuiltinAgentOverrideBase,
	draft: Pick<AgentConfig, "model" | "modelProvider" | "fast" | "thinking" | "systemPromptMode" | "inheritProjectContext" | "inheritGlobalContext" | "inheritSkills" | "defaultContext" | "acceptanceRole" | "disabled" | "systemPrompt" | "skills" | "tools" | "allowNestedSubagents" | "mcpDirectTools" | "extensions" | "subagentOnlyExtensions" | "mutationTools" | "toolBudget"> & Partial<Pick<AgentConfig, "description" | "machine" | "output" | "outputMode" | "defaultReads" | "excludeTools">>,
): BuiltinAgentOverrideConfig | undefined {
	const override: BuiltinAgentOverrideConfig = {};
	if (draft.machine !== base.machine) override.machine = draft.machine ?? false;

	if (draft.description !== undefined) {
		const description = draft.description.trim();
		if (description && description !== base.description) override.description = description;
	}
	if (draft.output !== base.output) override.output = draft.output ?? false;
	if (draft.outputMode !== undefined && draft.outputMode !== base.outputMode) override.outputMode = draft.outputMode;
	if (!arraysEqual(draft.defaultReads, base.defaultReads)) override.defaultReads = draft.defaultReads ? [...draft.defaultReads] : false;
	if (draft.model !== base.model) override.model = draft.model ?? false;
	if (draft.modelProvider !== base.modelProvider) override.defaultProvider = draft.modelProvider ?? false;
	if (draft.fast !== base.fast) override.fast = draft.fast === true;
	if (draft.thinking !== base.thinking) override.thinking = draft.thinking ?? false;
	if (draft.systemPromptMode !== base.systemPromptMode) override.systemPromptMode = draft.systemPromptMode;
	if (draft.inheritProjectContext !== base.inheritProjectContext) override.inheritProjectContext = draft.inheritProjectContext;
	if (draft.inheritGlobalContext !== base.inheritGlobalContext) override.inheritGlobalContext = draft.inheritGlobalContext;
	if (draft.inheritSkills !== base.inheritSkills) override.inheritSkills = draft.inheritSkills;
	if (draft.defaultContext !== base.defaultContext) override.defaultContext = draft.defaultContext ?? false;
	if (draft.acceptanceRole !== base.acceptanceRole) override.acceptanceRole = draft.acceptanceRole ?? false;
	if (draft.disabled !== base.disabled) override.disabled = draft.disabled ?? false;
	if (draft.systemPrompt !== base.systemPrompt) override.systemPrompt = draft.systemPrompt;
	if (!arraysEqual(draft.skills, base.skills)) override.skills = draft.skills ? [...draft.skills] : false;

	const baseTools = joinToolList(base);
	const draftTools = joinToolList(draft);
	if (!arraysEqual(draftTools, baseTools)) override.tools = draftTools ? [...draftTools] : false;
	if (!arraysEqual(draft.excludeTools, base.excludeTools)) override.excludeTools = draft.excludeTools ? [...draft.excludeTools] : false;
	if (draft.allowNestedSubagents !== base.allowNestedSubagents) override.allowNestedSubagents = draft.allowNestedSubagents === true;
	if (!arraysEqual(draft.extensions, base.extensions)) override.extensions = draft.extensions ? [...draft.extensions] : false;
	if (!arraysEqual(draft.subagentOnlyExtensions, base.subagentOnlyExtensions)) {
		override.subagentOnlyExtensions = draft.subagentOnlyExtensions ? [...draft.subagentOnlyExtensions] : false;
	}
	if (!arraysEqual(draft.mutationTools, base.mutationTools)) override.mutationTools = draft.mutationTools ? [...draft.mutationTools] : false;
	if (JSON.stringify(draft.toolBudget) !== JSON.stringify(base.toolBudget)) override.toolBudget = draft.toolBudget ?? false;

	return Object.keys(override).length > 0 ? override : undefined;
}

export function saveBuiltinAgentOverride(
	cwd: string,
	name: string,
	scope: "user" | "project",
	override: BuiltinAgentOverrideConfig,
): string {
	const filePath = scope === "project" ? getProjectAgentSettingsPath(cwd) : getUserAgentSettingsPath();
	if (!filePath) throw new Error("Project override is not available here. No project config root was found.");

	return withSettingsFileLease(filePath, () => {
		const settings = readSettingsFileStrict(filePath);
		const subagents = settings.subagents && typeof settings.subagents === "object" && !Array.isArray(settings.subagents)
			? { ...(settings.subagents as Record<string, unknown>) }
			: {};
		const agentOverrides = subagents.agentOverrides && typeof subagents.agentOverrides === "object" && !Array.isArray(subagents.agentOverrides)
			? { ...(subagents.agentOverrides as Record<string, unknown>) }
			: {};

		agentOverrides[name] = cloneOverrideValue(override);
		subagents.agentOverrides = agentOverrides;
		settings.subagents = subagents;
		writeSettingsFile(filePath, settings);
		return filePath;
	});
}

export function removeBuiltinAgentOverride(cwd: string, name: string, scope: "user" | "project", options?: { preserveMachine?: boolean }): { path: string; removed: boolean; machinePreserved: boolean } {
	const filePath = scope === "project" ? getProjectAgentSettingsPath(cwd) : getUserAgentSettingsPath();
	if (!filePath) throw new Error("Project override is not available here. No project config root was found.");
	if (!fs.existsSync(filePath)) return { path: filePath, removed: false, machinePreserved: false };

	return withSettingsFileLease(filePath, () => {
		const settings = readSettingsFileStrict(filePath);
		const subagents = settings.subagents;
		if (!subagents || typeof subagents !== "object" || Array.isArray(subagents)) return { path: filePath, removed: false, machinePreserved: false };
		const nextSubagents = { ...(subagents as Record<string, unknown>) };
		const agentOverrides = nextSubagents.agentOverrides;
		if (!agentOverrides || typeof agentOverrides !== "object" || Array.isArray(agentOverrides)) return { path: filePath, removed: false, machinePreserved: false };

		const nextOverrides = { ...(agentOverrides as Record<string, unknown>) };
		const current = nextOverrides[name];
		if (!Object.prototype.hasOwnProperty.call(nextOverrides, name)) return { path: filePath, removed: false, machinePreserved: false };
		const configuredMachine = current && typeof current === "object" && !Array.isArray(current) ? (current as Record<string, unknown>).machine : undefined;
		const machine = configuredMachine === false || (typeof configuredMachine === "string" && configuredMachine.trim()) ? configuredMachine : undefined;
		if (options?.preserveMachine && machine !== undefined) nextOverrides[name] = { machine };
		else delete nextOverrides[name];
		if (Object.keys(nextOverrides).length > 0) nextSubagents.agentOverrides = nextOverrides;
		else delete nextSubagents.agentOverrides;

		if (Object.keys(nextSubagents).length > 0) settings.subagents = nextSubagents;
		else delete settings.subagents;

		writeSettingsFile(filePath, settings);
		return { path: filePath, removed: true, machinePreserved: options?.preserveMachine === true && machine !== undefined };
	});
}

export function mergeBuiltinAgentOverride(
	cwd: string,
	name: string,
	scope: "user" | "project",
	fields: BuiltinAgentOverrideConfig,
): string {
	const filePath = scope === "project" ? getProjectAgentSettingsPath(cwd) : getUserAgentSettingsPath();
	if (!filePath) throw new Error("Project override is not available here. No project config root was found.");

	return withSettingsFileLease(filePath, () => {
		const settings = readSettingsFileStrict(filePath);
		const subagents = settings.subagents && typeof settings.subagents === "object" && !Array.isArray(settings.subagents)
			? { ...(settings.subagents as Record<string, unknown>) }
			: {};
		const agentOverrides = subagents.agentOverrides && typeof subagents.agentOverrides === "object" && !Array.isArray(subagents.agentOverrides)
			? { ...(subagents.agentOverrides as Record<string, unknown>) }
			: {};

		const existing = agentOverrides[name];
		const base = existing && typeof existing === "object" && !Array.isArray(existing)
			? existing as Record<string, unknown>
			: {};
		agentOverrides[name] = { ...base, ...cloneOverrideValue(fields) };
		subagents.agentOverrides = agentOverrides;
		settings.subagents = subagents;
		writeSettingsFile(filePath, settings);
		return filePath;
	});
}

export function removeBuiltinAgentOverrideFields(
	cwd: string,
	name: string,
	scope: "user" | "project",
	fields: string[],
): { path: string; removed: boolean } {
	const filePath = scope === "project" ? getProjectAgentSettingsPath(cwd) : getUserAgentSettingsPath();
	if (!filePath) throw new Error("Project override is not available here. No project config root was found.");
	if (!fs.existsSync(filePath)) return { path: filePath, removed: false };

	return withSettingsFileLease(filePath, () => {
		const settings = readSettingsFileStrict(filePath);
		const subagents = settings.subagents;
		if (!subagents || typeof subagents !== "object" || Array.isArray(subagents)) return { path: filePath, removed: false };
		const agentOverrides = (subagents as Record<string, unknown>).agentOverrides;
		if (!agentOverrides || typeof agentOverrides !== "object" || Array.isArray(agentOverrides)) return { path: filePath, removed: false };

		const entry = (agentOverrides as Record<string, unknown>)[name];
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { path: filePath, removed: false };

		const nextEntry: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
		let removed = false;
		for (const field of fields) {
			if (Object.prototype.hasOwnProperty.call(nextEntry, field)) {
				delete nextEntry[field];
				removed = true;
			}
		}
		if (!removed) return { path: filePath, removed: false };

		const nextSubagents = { ...(subagents as Record<string, unknown>) };
		if (Object.keys(nextEntry).length > 0) {
			(nextSubagents.agentOverrides as Record<string, unknown>)[name] = nextEntry;
		} else {
			const nextOverrides = { ...(agentOverrides as Record<string, unknown>) };
			delete nextOverrides[name];
			if (Object.keys(nextOverrides).length > 0) nextSubagents.agentOverrides = nextOverrides;
			else delete nextSubagents.agentOverrides;
		}
		if (Object.keys(nextSubagents).length > 0) settings.subagents = nextSubagents;
		else delete settings.subagents;
		writeSettingsFile(filePath, settings);
		return { path: filePath, removed: true };
	});
}

const DISCOVERY_PRUNED_DIR_NAMES = new Set([".git", "node_modules", ".pi", "sync-backups"]);

function isDiscoveryNestedProjectRoot(dir: string): boolean {
	return isDirectory(getProjectConfigDir(dir)) || isDirectory(path.join(dir, ".agents"));
}

function shouldPruneDiscoveryDir(rootDir: string, dir: string, dirName: string): boolean {
	if (DISCOVERY_PRUNED_DIR_NAMES.has(dirName)) return true;
	if (fs.existsSync(path.join(dir, ".git"))) return true;
	return path.resolve(dir) !== path.resolve(rootDir) && isDiscoveryNestedProjectRoot(dir);
}

function listFilesRecursive(
	dir: string,
	predicate: (fileName: string) => boolean,
	rootDir = dir,
	visitedDirectories = new Set<string>(),
	inspectedDirectories = new Set<string>(),
): string[] {
	const files: string[] = [];
	if (!fs.existsSync(dir)) return files;
	inspectedDirectories.add(path.resolve(dir));
	let realDir: string;
	try {
		realDir = fs.realpathSync(dir);
	} catch {
		return files;
	}
	if (visitedDirectories.has(realDir)) return files;
	visitedDirectories.add(realDir);

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return files;
	}

	for (const entry of entries) {
		const filePath = path.join(dir, entry.name);
		let isDirectory = entry.isDirectory();
		if (entry.isSymbolicLink()) {
			try {
				isDirectory = fs.statSync(filePath).isDirectory();
			} catch {
				isDirectory = false;
			}
		}
		if (isDirectory) {
			if (!shouldPruneDiscoveryDir(rootDir, filePath, entry.name)) {
				files.push(...listFilesRecursive(filePath, predicate, rootDir, visitedDirectories, inspectedDirectories));
			}
			continue;
		}
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		if (!predicate(entry.name)) continue;
		files.push(filePath);
	}
	return files;
}

export interface AgentDefinitionInspection {
	files: string[];
	state: AgentDefinitionDirectoryState;
}

const agentDefinitionInspectionDirectories = new WeakMap<AgentDefinitionInspection, string[]>();

function rememberAgentDefinitionInspection(inspection: AgentDefinitionInspection, directories: Iterable<string>): AgentDefinitionInspection {
	agentDefinitionInspectionDirectories.set(inspection, [...new Set([...directories].map((directory) => path.resolve(directory)))]);
	return inspection;
}

function inspectedAgentDefinitionDirectories(inspection: AgentDefinitionInspection, root: string): string[] {
	return agentDefinitionInspectionDirectories.get(inspection) ?? [path.resolve(root)];
}

/** Narrow filesystem seam so unavailable paths can be tested without permissions. */
export interface AgentDefinitionInspectionFs {
	existsSync(filePath: string): boolean;
	realpathSync?(filePath: string): string;
	statSync(filePath: string): { isDirectory(): boolean };
	readdirSync(dir: string): fs.Dirent[];
}

const DEFAULT_AGENT_DEFINITION_INSPECTION_FS: AgentDefinitionInspectionFs = {
	existsSync: fs.existsSync,
	realpathSync: fs.realpathSync,
	statSync: fs.statSync,
	readdirSync: (dir) => fs.readdirSync(dir, { withFileTypes: true }),
};

/**
 * Inspect one agent-definition directory while retaining traversal failure
 * state. A nested unreadable directory makes the whole inspection unavailable,
 * preventing a partial traversal from being reported as empty or complete.
 */
export function inspectAgentDefinitionDirectory(dir: string, operations: AgentDefinitionInspectionFs = DEFAULT_AGENT_DEFINITION_INSPECTION_FS, isExcluded: (filePath: string) => boolean = () => false): AgentDefinitionInspection {
	const root = path.resolve(dir);
	if (isExcluded(root)) return rememberAgentDefinitionInspection({ files: [], state: "empty" }, []);
	try {
		if (!operations.existsSync(root)) return rememberAgentDefinitionInspection({ files: [], state: "absent" }, [root]);
		if (!operations.statSync(root).isDirectory()) return rememberAgentDefinitionInspection({ files: [], state: "not-directory" }, [root]);
	} catch {
		return rememberAgentDefinitionInspection({ files: [], state: "unreadable" }, [root]);
	}
	const files: string[] = [];
	let unreadable = false;
	const visitedDirectories = new Set<string>();
	const inspectedDirectories = new Set<string>();
	const visit = (current: string): void => {
		inspectedDirectories.add(path.resolve(current));
		let realDir: string;
		try {
			realDir = operations.realpathSync?.(current) ?? path.resolve(current);
		} catch {
			unreadable = true;
			return;
		}
		if (visitedDirectories.has(realDir)) return;
		visitedDirectories.add(realDir);

		let entries: fs.Dirent[];
		try {
			entries = operations.readdirSync(current).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			unreadable = true;
			return;
		}
		for (const entry of entries) {
			const filePath = path.join(current, entry.name);
			if (isExcluded(filePath)) continue;
			let isDirectory = entry.isDirectory();
			if (entry.isSymbolicLink()) {
				try {
					isDirectory = operations.statSync(filePath).isDirectory();
				} catch {
					isDirectory = false;
				}
			}
			if (isDirectory) {
				if (!shouldPruneDiscoveryDir(root, filePath, entry.name)) visit(filePath);
				continue;
			}
			if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md") && !entry.name.endsWith(".chain.md") && !isLegacyAgentSkillPath(root, filePath)) files.push(filePath);
		}
	};
	visit(root);
	return rememberAgentDefinitionInspection({ files, state: unreadable ? "unreadable" : files.length ? "candidates" : "empty" }, inspectedDirectories);
}

function isLegacyAgentSkillPath(rootDir: string, filePath: string): boolean {
	const relative = path.relative(rootDir, filePath);
	const parts = relative.split(path.sep).map((part) => part.toLowerCase());
	if (path.basename(rootDir).toLowerCase() === ".agents") {
		parts.unshift(".agents");
	}
	return parts.some((part, index) => part === ".agents" && parts[index + 1] === "skills");
}

function isJsonSerializable(value: unknown): boolean {
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(isJsonSerializable);
	if (value && typeof value === "object") return Object.values(value).every(isJsonSerializable);
	return false;
}

function parseAgentRunnerFrontmatter(raw: string | undefined, agentName: string): AgentRunnerConfig | undefined {
	if (raw === undefined || !raw.trim()) return undefined;
	let parsed: unknown;
	try {
		parsed = parseYaml(raw);
	} catch (error) {
		throw new Error(`Agent '${agentName}' has invalid runner frontmatter: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`Agent '${agentName}' has invalid runner frontmatter; expected an object.`);
	}
	const runner = parsed as Record<string, unknown>;
	if (runner.type === "pi") {
		if (Object.keys(runner).some((key) => key !== "type")) throw new Error(`Agent '${agentName}' has invalid Pi runner frontmatter; only 'type' is supported.`);
		return { type: "pi" };
	}
	if (runner.type === "external-job") {
		if (typeof runner.provider !== "string" || !runner.provider.trim() || runner.provider.trim() !== runner.provider) {
			throw new Error(`Agent '${agentName}' external-job runner requires a non-empty trimmed provider string.`);
		}
		if (runner.options !== undefined && (!runner.options || typeof runner.options !== "object" || Array.isArray(runner.options) || !isJsonSerializable(runner.options))) {
			throw new Error(`Agent '${agentName}' external-job runner options must be a JSON-serializable object.`);
		}
		const supported = new Set(["type", "provider", "options"]);
		const unknown = Object.keys(runner).filter((key) => !supported.has(key));
		if (unknown.length > 0) throw new Error(`Agent '${agentName}' external-job runner has unsupported fields: ${unknown.join(", ")}.`);
		return {
			type: "external-job",
			provider: runner.provider,
			...(runner.options ? { options: runner.options as Record<string, unknown> } : {}),
		};
	}
	if (runner.type !== "external-cli") {
		throw new Error(`Agent '${agentName}' has invalid runner.type; expected 'pi', 'external-cli', or 'external-job'.`);
	}
	if (typeof runner.command !== "string" || !runner.command.trim()) {
		throw new Error(`Agent '${agentName}' external-cli runner requires a non-empty command string.`);
	}
	if (runner.args !== undefined && (!Array.isArray(runner.args) || runner.args.some((arg) => typeof arg !== "string"))) {
		throw new Error(`Agent '${agentName}' external-cli runner args must be an array of strings.`);
	}
	if (runner.adapter !== undefined && !isCodeOwnedExternalCliAdapterId(runner.adapter)) throw new Error(`Agent '${agentName}' external-cli runner adapter must be ${CODE_OWNED_EXTERNAL_CLI_ADAPTER_LABEL}.`);
	if (runner.adapter !== undefined && Array.isArray(runner.args) && runner.args.length > 0) throw new Error(`Agent '${agentName}' ${runner.adapter} adapter owns its argv; runner args are not supported.`);
	if (runner.promptDelivery !== undefined && runner.promptDelivery !== "stdin") {
		throw new Error(`Agent '${agentName}' external-cli runner promptDelivery must be 'stdin'.`);
	}
	const capabilities = parseExternalCliCapabilityNarrowing(runner.capabilities, `Agent '${agentName}' external-cli runner capabilities`);
	const supported = new Set(["type", "adapter", "command", "args", "promptDelivery", "capabilities"]);
	const unknown = Object.keys(runner).filter((key) => !supported.has(key));
	if (unknown.length > 0) throw new Error(`Agent '${agentName}' external-cli runner has unsupported fields: ${unknown.join(", ")}.`);
	const runnerArgs = Array.isArray(runner.args) ? runner.args.filter((arg): arg is string => typeof arg === "string") : undefined;
	return {
		type: "external-cli",
		...(isCodeOwnedExternalCliAdapterId(runner.adapter) ? { adapter: runner.adapter } : {}),
		command: runner.command.trim(),
		...(runnerArgs?.length ? { args: runnerArgs } : {}),
		...(runner.promptDelivery ? { promptDelivery: "stdin" as const } : {}),
		...(capabilities ? { capabilities } : {}),
	};
}

function validateExternalRunnerProfile(frontmatter: Record<string, string>, agentName: string, runner: AgentRunnerConfig | undefined): void {
	if (runner?.type !== "external-cli" && runner?.type !== "external-job") return;
	// The code-owned Claude Code adapters accept an explicit model and thinking level:
	// both are translated into their own argv rather than into a Pi child model.
	const adapterAcceptsOverrides = runner.type === "external-cli" && isClaudeCodeAdapterId(runner.adapter);
	const unsupported = ["tools", "excludeTools", "allowNestedSubagents", "allowedAgents", "model", "thinking", "extensions", "subagentOnlyExtensions", "mutationTools", "maxSubagentDepth", "skills", "skill", "skillPath", "toolBudget", "permission", "permissions"]
		.filter((field) => frontmatter[field] !== undefined && !(adapterAcceptsOverrides && (field === "model" || field === "thinking")));
	if (unsupported.length > 0) {
		throw new Error(`Agent '${agentName}' uses runner.type='${runner.type}' and declares unsupported Pi-only fields: ${unsupported.join(", ")}.`);
	}
}

function parseAgentAcceptanceFrontmatter(raw: string | undefined, agentName: string): AcceptanceInput | undefined {
	if (raw === undefined || !raw.trim()) return undefined;
	let parsed: unknown;
	try {
		parsed = parseYaml(raw);
	} catch (error) {
		throw new Error(`Agent '${agentName}' has invalid acceptance frontmatter: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
	const errors = validateAcceptanceInput(parsed, `Agent '${agentName}' acceptance frontmatter`);
	if (errors.length > 0) throw new Error(errors.join(" "));
	return parsed as AcceptanceInput;
}

interface AgentDefinitionFile {
	filePath: string;
	content: string;
}

function readAgentDefinitionFiles(dir: string, inspection = inspectAgentDefinitionDirectory(dir)): AgentDefinitionFile[] {
	const files: AgentDefinitionFile[] = [];
	for (const filePath of inspection.files) {
		if (isLegacyAgentSkillPath(dir, filePath)) {
			continue;
		}

		try {
			files.push({ filePath, content: fs.readFileSync(filePath, "utf-8") });
		} catch {
			continue;
		}
	}
	return files;
}

// Explicit ./ and ../ entries are relative to the file that declares them, not the launch cwd.
function resolveDeclaredExtensionPaths(paths: string[] | undefined, declaringFilePath: string): string[] | undefined {
	if (paths === undefined) return undefined;
	const baseDir = path.dirname(declaringFilePath);
	return paths.map((entry) => {
		const trimmed = entry.trim();
		if (trimmed === "." || trimmed === ".." || trimmed.startsWith("./") || trimmed.startsWith("../")) {
			return path.resolve(baseDir, trimmed);
		}
		return entry;
	});
}

function loadAgentsFromDefinitionFiles(files: AgentDefinitionFile[], source: AgentSource, discoveryPriority?: number, packageSource?: Omit<PackageSubagentPath, "dir" | "scope">): { agents: AgentConfig[]; diagnostics: AgentDiscoveryDiagnostic[] } {
	const agents: AgentConfig[] = [];
	const diagnostics: AgentDiscoveryDiagnostic[] = [];

	for (const { filePath, content } of files) {
		let name: string | undefined;
		let runtimeName: string | undefined;
		let packageSpecified = false;
		try {
		const { frontmatter, body } = parseFrontmatter(content);

		if (!frontmatter.name || !frontmatter.description) {
			continue;
		}

		const localName = frontmatter.name;
		name = localName;
		const parsedPackage = parsePackageName(frontmatter.package, `Agent '${localName}' package`);
		packageSpecified = parsedPackage.packageName !== undefined || parsedPackage.error !== undefined;
		if (parsedPackage.error) throw new Error(parsedPackage.error);
		const packageName = parsedPackage.packageName;
		runtimeName = buildRuntimeName(localName, packageName);

		const runner = parseAgentRunnerFrontmatter(frontmatter.runner, localName);
		validateExternalRunnerProfile(frontmatter, localName, runner);
		const rawTools = parseUnquotedList(frontmatter.tools);
		const parsedTools = splitToolList(rawTools);
		const tools = parsedTools.tools ?? [];
		const mcpDirectTools = parsedTools.mcpDirectTools ?? [];
		const excludeTools = parseUnquotedList(frontmatter.excludeTools);
		const parsedAllowedAgents = parseFrontmatterList(frontmatter.allowedAgents);
		const allowedAgents = parsedAllowedAgents === undefined ? undefined : normalizeCapabilityCeilingAllowedAgents(parsedAllowedAgents);
		const defaultReads = parseFrontmatterList(frontmatter.defaultReads);
		const aliases = normalizeAgentAliases(parseFrontmatterList(frontmatter.aliases ?? frontmatter.alias), runtimeName);
		const profileError = validateCodeOwnedProfileRunner({ name: runtimeName, localName, aliases, runner });
		if (profileError) throw new Error(profileError);
		const skillStr = frontmatter.skill || frontmatter.skills;
		const skills = parseFrontmatterList(skillStr);
		const skillPath = parseFrontmatterList(frontmatter.skillPath);
		if (frontmatter.fallbackModels !== undefined) throw new Error(`Agent '${filePath}' uses removed frontmatter field 'fallbackModels'. Configure one model instead.`);
		const systemPromptMode = frontmatter.systemPromptMode === "replace"
			? "replace"
			: frontmatter.systemPromptMode === "append"
				? "append"
				: defaultSystemPromptMode(localName);
		const inheritProjectContext = frontmatter.inheritProjectContext === "true"
			? true
			: frontmatter.inheritProjectContext === "false"
				? false
				: defaultInheritProjectContext(localName);
		const inheritGlobalContext = frontmatter.inheritGlobalContext === "true";
		const inheritSkills = frontmatter.inheritSkills === "true"
			? true
			: frontmatter.inheritSkills === "false"
				? false
				: defaultInheritSkills();
		const defaultContext = frontmatter.defaultContext === "fork"
			? "fork" as const
			: frontmatter.defaultContext === "fresh"
				? "fresh" as const
				: undefined;
		let defaultAsync: boolean | undefined;
		if (frontmatter.async !== undefined) {
			if (frontmatter.async === "true") defaultAsync = true;
			else if (frontmatter.async === "false") defaultAsync = false;
			else throw new Error(`Agent '${localName}' has invalid async frontmatter; expected true or false.`);
		}
		let defaultTimeoutMs: number | undefined;
		if (frontmatter.timeoutMs !== undefined) {
			const parsed = Number(frontmatter.timeoutMs);
			if (!Number.isInteger(parsed) || parsed <= 0) {
				throw new Error(`Agent '${localName}' has invalid timeoutMs frontmatter; expected a positive integer.`);
			}
			defaultTimeoutMs = parsed;
		}
		let defaultToolTimeoutMs: number | undefined;
		if (frontmatter.toolTimeoutMs !== undefined) {
			const parsed = Number(frontmatter.toolTimeoutMs);
			if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 2_147_483_647) {
				throw new Error(`Agent '${localName}' has invalid toolTimeoutMs frontmatter; expected a positive integer no larger than 2147483647.`);
			}
			defaultToolTimeoutMs = parsed;
		}
		const defaultAcceptance = parseAgentAcceptanceFrontmatter(frontmatter.acceptance, localName);
		let outputMode: OutputMode | undefined;
		if (frontmatter.outputMode !== undefined) {
			if (frontmatter.outputMode === "inline" || frontmatter.outputMode === "file-only") outputMode = frontmatter.outputMode;
			else throw new Error(`Agent '${localName}' has invalid outputMode frontmatter; expected 'inline' or 'file-only'.`);
		}
		let acceptanceRole: AcceptanceRole | undefined;
		if (frontmatter.acceptanceRole !== undefined && frontmatter.acceptanceRole.trim()) {
			if (frontmatter.acceptanceRole === "read-only" || frontmatter.acceptanceRole === "writer") acceptanceRole = frontmatter.acceptanceRole;
			else throw new Error(`Agent '${localName}' has invalid acceptanceRole frontmatter; expected 'read-only' or 'writer'.`);
		}
		let thinking: string | false | undefined;
		if (frontmatter.thinking !== undefined) {
			if (frontmatter.thinking === "false") thinking = false;
			else {
				const setting = THINKING_SETTINGS.find((candidate) => candidate === frontmatter.thinking);
				if (setting === undefined) throw new Error(`Agent '${localName}' has invalid thinking frontmatter; expected one of ${THINKING_SETTINGS.join(", ")}, or false.`);
				thinking = setting;
			}
		}

		const extensions = resolveDeclaredExtensionPaths(parseUnquotedList(frontmatter.extensions), filePath);
		const subagentOnlyExtensions = resolveDeclaredExtensionPaths(parseUnquotedList(frontmatter.subagentOnlyExtensions), filePath);
		const mutationTools = parseUnquotedList(frontmatter.mutationTools);
		let fast: boolean | undefined;
		if (frontmatter.fast !== undefined) {
			if (frontmatter.fast === "true") fast = true;
			else if (frontmatter.fast === "false") fast = false;
			else throw new Error(`Agent '${localName}' has invalid fast frontmatter; expected true or false.`);
		}
		let allowNestedSubagents: boolean | undefined;
		if (frontmatter.allowNestedSubagents !== undefined) {
			if (frontmatter.allowNestedSubagents === "true") allowNestedSubagents = true;
			else if (frontmatter.allowNestedSubagents === "false") allowNestedSubagents = false;
			else throw new Error(`Agent '${localName}' has invalid allowNestedSubagents frontmatter; expected true or false.`);
		}

		const extraFields: Record<string, string> = {};
		for (const [key, value] of Object.entries(frontmatter)) {
			if (!KNOWN_FIELDS.has(key)) extraFields[key] = value;
		}

		const parsedMaxSubagentDepth = Number(frontmatter.maxSubagentDepth);
		if (frontmatter.permission !== undefined && frontmatter.permissions !== undefined) {
			throw new Error(`Agent '${localName}' cannot declare both permission and permissions frontmatter.`);
		}
		const permissionSource = frontmatter.permissions ?? frontmatter.permission;
		const permissions = permissionSource?.trim()
			? validatePermissionRules(parseYaml(permissionSource), `Agent '${localName}' permissions`)
			: undefined;
		let toolBudget: ToolBudgetConfig | undefined;
		if (frontmatter.toolBudget !== undefined && frontmatter.toolBudget.trim()) {
			const parsed = JSON.parse(frontmatter.toolBudget) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error(`Agent '${localName}' has invalid toolBudget frontmatter; expected a JSON object.`);
			}
			toolBudget = parsed as ToolBudgetConfig;
		}
		let outputSchema: JsonSchemaObject | undefined;
		if (frontmatter.outputSchema !== undefined && frontmatter.outputSchema.trim()) {
			const parsed: unknown = JSON.parse(frontmatter.outputSchema);
			assertJsonSchemaObject(parsed, `Agent '${localName}' outputSchema`);
			outputSchema = parsed;
		}

		const maxSubagentDepth = Number.isInteger(parsedMaxSubagentDepth) && parsedMaxSubagentDepth >= 0
			? parsedMaxSubagentDepth
			: undefined;
		const memory = parseMemoryFrontmatter(frontmatter.memory);
		const machine = validateOptionalMachine(frontmatter.machine, `Agent '${runtimeName}' frontmatter 'machine'`);
		const launcher = frontmatter.launcher;
		if (launcher !== undefined && !RUNNER_LAUNCHER_NAME_PATTERN.test(launcher)) {
			throw new Error(`Agent '${runtimeName}' frontmatter 'launcher' ${JSON.stringify(launcher)} is invalid; launcher names ${RUNNER_LAUNCHER_NAME_RULE}.`);
		}
		if (launcher !== undefined && (runner?.type === "external-cli" || runner?.type === "external-job" || machine !== undefined)) {
			throw new Error(`Agent '${runtimeName}' sets 'launcher', which wraps the local Pi background runner, so it cannot be combined with ${machine !== undefined ? "'machine'" : `runner.type='${runner!.type}'`}.`);
		}
		const agent: AgentConfig = {
			name: runtimeName,
			...(runner !== undefined ? { runner } : {}),
			localName,
			...(packageName !== undefined ? { packageName } : {}),
			...(packageSource?.packageName ? { packageSourceName: packageSource.packageName } : {}),
			...(packageSource?.packageVersion ? { packageSourceVersion: packageSource.packageVersion } : {}),
			...(packageSource?.packageRoot ? { packageSourceRoot: packageSource.packageRoot } : {}),
			description: frontmatter.description,
			...(aliases !== undefined ? { aliases } : {}),
			...(rawTools !== undefined ? { tools } : {}),
			...(excludeTools !== undefined ? { excludeTools } : {}),
			...(allowNestedSubagents !== undefined ? { allowNestedSubagents } : {}),
			...(allowedAgents !== undefined ? { allowedAgents } : {}),
			...(mcpDirectTools.length > 0 ? { mcpDirectTools } : {}),
			...(frontmatter.model !== undefined ? { model: frontmatter.model } : {}),
			...(fast !== undefined ? { fast } : {}),
			...(thinking !== undefined ? { thinking } : {}),
			systemPromptMode,
			inheritProjectContext,
			inheritGlobalContext,
			inheritSkills,
			...(defaultContext !== undefined ? { defaultContext } : {}),
			...(defaultAsync !== undefined ? { defaultAsync } : {}),
			...(defaultTimeoutMs !== undefined ? { defaultTimeoutMs } : {}),
			...(defaultToolTimeoutMs !== undefined ? { defaultToolTimeoutMs } : {}),
			...(defaultAcceptance !== undefined ? { defaultAcceptance } : {}),
			...(acceptanceRole !== undefined ? { acceptanceRole } : {}),
			systemPrompt: body,
			source,
			filePath,
			...(discoveryPriority !== undefined ? { discoveryPriority } : {}),
			...(skills?.length ? { skills } : {}),
			...(skillPath?.length ? { skillPath } : {}),
			...(extensions !== undefined ? { extensions } : {}),
			...(subagentOnlyExtensions !== undefined ? { subagentOnlyExtensions } : {}),
			...(mutationTools?.length ? { mutationTools } : {}),
			...(machine !== undefined ? { machine } : {}),
			...(launcher !== undefined ? { launcher } : {}),
			...(frontmatter.output !== undefined ? { output: frontmatter.output } : {}),
			...(outputMode !== undefined ? { outputMode } : {}),
			...(outputSchema !== undefined ? { outputSchema } : {}),
			...(defaultReads?.length ? { defaultReads } : {}),
			defaultProgress: frontmatter.defaultProgress === "true",
			interactive: frontmatter.interactive === "true",
			...(maxSubagentDepth !== undefined ? { maxSubagentDepth } : {}),
			...(toolBudget !== undefined ? { toolBudget } : {}),
			...(permissions !== undefined ? { permissions } : {}),
			...(memory !== undefined ? { memory } : {}),
			...(Object.keys(extraFields).length > 0 ? { extraFields } : {}),
		};
		agentFrontmatterFields.set(agent, new Set(Object.keys(frontmatter)));
		agents.push(agent);
		} catch (error) {
			diagnostics.push({ source, filePath, ...(name ? { name } : {}), ...(runtimeName && runtimeName !== name ? { runtimeName } : {}), ...(packageSpecified ? { packageSpecified: true } : {}), ...(discoveryPriority !== undefined ? { discoveryPriority } : {}), error: error instanceof Error ? error.message : String(error) });
		}
	}

	return { agents, diagnostics };
}

function loadAgentsFromDir(dir: string, source: AgentSource, discoveryPriority?: number, packageSource?: Omit<PackageSubagentPath, "dir" | "scope">, inspection = inspectAgentDefinitionDirectory(dir)): { agents: AgentConfig[]; diagnostics: AgentDiscoveryDiagnostic[] } {
	return loadAgentsFromDefinitionFiles(readAgentDefinitionFiles(dir, inspection), source, discoveryPriority, packageSource);
}

function reportAgentDefinitionDirectory(source: AgentSource, dir: string, inspection: AgentDefinitionInspection): AgentDefinitionDirectoryReport {
	return {
		source,
		path: path.resolve(dir),
		state: inspection.state,
		...(inspection.state === "candidates" ? { candidateCount: inspection.files.length } : {}),
	};
}

function loadChainsFromDir(dir: string, source: AgentSource): { chains: ChainConfig[]; diagnostics: ChainDiscoveryDiagnostic[]; files: string[]; directories: string[] } {
	const chains = new Map<string, ChainConfig>();
	const diagnostics: ChainDiscoveryDiagnostic[] = [];
	const directories = new Set<string>();
	const files = listFilesRecursive(dir, (fileName) => fileName.endsWith(".chain.md") || fileName.endsWith(".chain.json"), dir, new Set<string>(), directories);

	for (const filePath of files) {
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		try {
			const chain = filePath.endsWith(".chain.json") ? parseJsonChain(content, source, filePath) : parseChain(content, source, filePath);
			const existing = chains.get(chain.name);
			if (existing && existing.filePath.endsWith(".chain.json") && filePath.endsWith(".chain.md")) continue;
			chains.set(chain.name, chain);
		} catch (error) {
			diagnostics.push({ source, filePath, error: error instanceof Error ? error.message : String(error) });
			continue;
		}
	}

	return { chains: Array.from(chains.values()), diagnostics, files, directories: [...directories] };
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function resolveNearestProjectAgentDirs(cwd: string): { readDirs: string[]; candidateDirs: string[]; preferredDir: string | null } {
	const projectRoot = findConfiguredProjectRoot(cwd);
	if (!projectRoot) return { readDirs: [], candidateDirs: [], preferredDir: null };

	const legacyDir = path.join(projectRoot, ".agents");
	const preferredDir = path.join(getProjectConfigDir(projectRoot), "agents");
	const candidateDirs = [legacyDir, preferredDir];
	const readDirs: string[] = [];
	if (isDirectory(legacyDir)) readDirs.push(legacyDir);
	if (isDirectory(preferredDir)) readDirs.push(preferredDir);

	return { readDirs, candidateDirs, preferredDir };
}

function resolveNearestProjectChainDirs(cwd: string): { readDirs: string[]; preferredDir: string | null } {
	const projectRoot = findConfiguredProjectRoot(cwd);
	if (!projectRoot) return { readDirs: [], preferredDir: null };

	const preferredDir = path.join(getProjectConfigDir(projectRoot), "chains");
	return {
		readDirs: isDirectory(preferredDir) ? [preferredDir] : [],
		preferredDir,
	};
}
const BUILTIN_AGENTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "agents");
// Candidate files and inspection state must describe the same cached builtin scan.
const BUILTIN_AGENT_DEFINITION_INSPECTION = inspectAgentDefinitionDirectory(BUILTIN_AGENTS_DIR);
const BUILTIN_AGENT_DEFINITION_FILES = readAgentDefinitionFiles(BUILTIN_AGENTS_DIR, BUILTIN_AGENT_DEFINITION_INSPECTION);

export const EXTRA_AGENT_DIRS_ENV = "PI_SUBAGENT_EXTRA_AGENT_DIRS";

// Additional read-only directories to scan for agent definitions, supplied by the
// launcher via PI_SUBAGENT_EXTRA_AGENT_DIRS (PATH-style, split on os/path delimiter).
// Lets a hermetic wrapper (e.g. a Nix-store install) expose bundled agents without
// copying or symlinking them into the writable agent dir. Loaded as "user" source,
// at lower precedence than agents the user placed in their own agent dir.
function extraUserAgentDirs(): string[] {
	const raw = process.env[EXTRA_AGENT_DIRS_ENV];
	if (!raw) return [];
	return raw
		.split(path.delimiter)
		.map((dir) => dir.trim())
		.filter((dir) => dir.length > 0);
}

interface AgentScanDirs {
	dirs: string[];
	watchPaths: string[];
}

function readConfiguredAgentScanDirs(filePath: string | null, key: "agentScanDirs" | "agentExcludeDirs" = "agentScanDirs"): string[] {
	if (!filePath) return [];
	try {
		const settings = readSettingsFileStrict(filePath);
		const subagents = settings.subagents;
		if (!subagents || typeof subagents !== "object" || Array.isArray(subagents)) return [];
		const dirs = (subagents as Record<string, unknown>)[key];
		return Array.isArray(dirs) ? dirs.filter((dir): dir is string => typeof dir === "string" && dir.trim().length > 0) : [];
	} catch {
		return [];
	}
}

// Resolve existing ancestors to canonicalize missing descendants of symlinks.
function canonicalAgentPath(filePath: string): string {
	const resolved = path.resolve(filePath);
	try {
		return fs.realpathSync(resolved);
	} catch {
		const parent = path.dirname(resolved);
		return parent === resolved ? resolved : path.join(canonicalAgentPath(parent), path.basename(resolved));
	}
}

function agentExclusionRoots(userSettingsPath: string, projectSettingsPath: string | null): Array<{ resolved: string; real: string }> {
	return [userSettingsPath, projectSettingsPath].flatMap((settingsPath) => settingsPath
		? readConfiguredAgentScanDirs(settingsPath, "agentExcludeDirs").map((entry) => {
			const resolved = path.resolve(path.dirname(settingsPath), expandHomePath(entry.trim()).replace(/[\\/]+/g, path.sep));
			return { resolved, real: canonicalAgentPath(resolved) };
		}) : []);
}

function agentExclusions(roots: Array<{ resolved: string; real: string }>): (filePath: string) => boolean {
	return (filePath) => {
		if (!roots.length) return false;
		if (roots.some((root) => isPathWithin(root.resolved, filePath))) return true;
		const real = canonicalAgentPath(filePath);
		return roots.some((root) => isPathWithin(root.real, real));
	};
}

function expandAgentScanDirPattern(pattern: string, isExcluded: (filePath: string) => boolean): AgentScanDirs {
	const expanded = expandHomePath(pattern.trim()).replace(/[\\/]+/g, path.sep);
	if (!expanded) return { dirs: [], watchPaths: [] };
	const wildcardMatches = [...expanded.matchAll(/\*/g)];
	if (wildcardMatches.length === 0) {
		const dir = path.resolve(expanded);
		return { dirs: !isExcluded(dir) && fs.existsSync(dir) ? [dir] : [], watchPaths: [dir] };
	}
	const parts = expanded.split(path.sep);
	const wildcardIndex = parts.findIndex((part) => part.includes("*"));
	if (wildcardMatches.length !== 1 || wildcardIndex === -1 || parts[wildcardIndex] !== "*") return { dirs: [], watchPaths: [] };
	const base = path.resolve(parts.slice(0, wildcardIndex).join(path.sep) || path.sep);
	if (isExcluded(base)) return { dirs: [], watchPaths: [base] };
	const rest = parts.slice(wildcardIndex + 1);
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(base, { withFileTypes: true });
	} catch {
		return { dirs: [], watchPaths: [base] };
	}
	const candidateDirs = entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(base, entry.name, ...rest));
	return {
		dirs: candidateDirs.filter((dir) => !isExcluded(dir) && fs.existsSync(dir)),
		watchPaths: [base, ...candidateDirs],
	};
}

function settingsAgentScanDirs(entries: string[], isExcluded: (filePath: string) => boolean): AgentScanDirs {
	const dirs = new Set<string>();
	const watchPaths = new Set<string>();
	for (const entry of entries) {
		const expanded = expandAgentScanDirPattern(entry, isExcluded);
		for (const dir of expanded.dirs) dirs.add(dir);
		for (const watchPath of expanded.watchPaths) watchPaths.add(watchPath);
	}
	return { dirs: [...dirs], watchPaths: [...watchPaths] };
}

export interface AgentDiscoveryAllResult {
	builtin: AgentConfig[];
	package: AgentConfig[];
	user: AgentConfig[];
	project: AgentConfig[];
	cwd: string;
	agentDiagnostics?: AgentDiscoveryDiagnostic[];
	chains: ChainConfig[];
	chainDiagnostics: ChainDiscoveryDiagnostic[];
	userDir: string;
	projectDir: string | null;
	userChainDir: string;
	projectChainDir: string | null;
	userSettingsPath: string;
	projectSettingsPath: string | null;
	maxThinking?: ThinkingLevel;
	modelScope?: ModelScopeConfig;
}

/**
 * A single fresh source scan with both projections retained. The effective
 * projection intentionally remains separate from the all-source projection:
 * disabled and shadowed definitions are needed for diagnostics and runtime
 * collision checks even when they are not launchable.
 */
export interface AgentDiscoverySnapshot {
	effective: AgentDiscoveryResult;
	all: AgentDiscoveryAllResult;
}

/** Undefined uses synchronous npm lookup; null skips global npm discovery. */
export interface AgentDiscoveryOptions {
	globalNpmRoot?: string | null;
	/** False when the session declined project trust: project settings, agents, chains and packages are ignored. Defaults to true. */
	projectTrusted?: boolean;
}

interface LoadedAgentDirectory {
	dir: string;
	inspection: AgentDefinitionInspection;
	loaded: ReturnType<typeof loadAgentsFromDir>;
	packageEntry?: PackageSubagentPath;
}

interface AgentDiscoverySources {
	cwd: string;
	preferredModelProvider?: string;
	userDir: string;
	userDirOld: string;
	userDirNew: string;
	userChainDir: string;
	projectAgentDirs: string[];
	projectCandidateDirs: string[];
	projectAgentsDir: string | null;
	projectChainDirs: string[];
	projectChainDir: string | null;
	userSettingsPath: string;
	projectSettingsPath: string | null;
	userSettings?: SubagentSettings;
	projectSettings?: SubagentSettings;
	packageSubagentPaths: PackageSubagentPaths;
	builtinLoaded: ReturnType<typeof loadAgentsFromDefinitionFiles>;
	userLoaded: LoadedAgentDirectory[];
	projectLoaded: LoadedAgentDirectory[];
	projectInspections: Map<string, AgentDefinitionInspection>;
	packageLoaded: LoadedAgentDirectory[];
	userChains?: ReturnType<typeof loadChainsFromDir>;
	projectChainLoaded?: Array<{ dir: string; loaded: ReturnType<typeof loadChainsFromDir> }>;
	packageChainLoaded?: Array<{ entry: PackageChainPath; loaded: ReturnType<typeof loadChainsFromDir> }>;
	isExcluded: (filePath: string) => boolean;
	exclusionRoots: Array<{ resolved: string; real: string }>;
	identityWatchPaths: string[];
	chainWatchPaths?: Set<string>;
	watchPaths: string[];
}

interface AgentDiscoveryCacheEntry {
	sources: AgentDiscoverySources;
	fingerprint: string;
}

const agentDiscoveryCache = new Map<string, AgentDiscoveryCacheEntry>();

function isPathWithin(root: string, candidate: string): boolean {
	const relative = path.relative(path.resolve(root), path.resolve(candidate));
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function addDirectoryWatchPaths(paths: Set<string>, root: string, files: readonly string[], directories: readonly string[] = []): void {
	const resolvedRoot = path.resolve(root);
	paths.add(resolvedRoot);
	// The initial recursive inspection is already bounded to this discovery
	// root. Keep every visited directory in the fingerprint so a file added to
	// an existing empty nested directory invalidates the snapshot too.
	for (const directory of directories) {
		if (isPathWithin(resolvedRoot, directory)) paths.add(path.resolve(directory));
	}
	for (const file of files) {
		paths.add(path.resolve(file));
		let current = path.resolve(path.dirname(file));
		while (isPathWithin(resolvedRoot, current)) {
			paths.add(current);
			if (current === resolvedRoot) break;
			current = path.dirname(current);
		}
	}
}

function watchPathSignature(filePath: string, isExcluded?: (filePath: string) => boolean): string {
	try {
		const stat = fs.statSync(filePath);
		if (stat.isDirectory()) {
			const entries = fs.readdirSync(filePath, { withFileTypes: true })
				.filter((entry) => !isExcluded || !isExcluded(path.join(filePath, entry.name)))
				.sort((left, right) => left.name.localeCompare(right.name))
				.map((entry) => `${entry.name}:${entry.isDirectory() ? "d" : entry.isSymbolicLink() ? (isExcluded ? `l:${canonicalAgentPath(path.join(filePath, entry.name))}` : "l") : "f"}`)
				.join("|");
			return `directory:${entries}`;
		}
		return `file:${stat.size}:${stat.mtimeMs}`;
	} catch {
		return "missing";
	}
}

function discoveryFingerprint(sources: AgentDiscoverySources): string {
	const exclusionIdentity = JSON.stringify(sources.exclusionRoots.map((root) => ({ resolved: root.resolved, real: canonicalAgentPath(root.resolved) })));
	// A retargeted exclusion needs a fresh scan before fingerprinting old roots.
	if (exclusionIdentity !== JSON.stringify(sources.exclusionRoots)) return exclusionIdentity;
	const rootIdentities = JSON.stringify(sources.identityWatchPaths.map((root) => [root, canonicalAgentPath(root)]));
	// Package metadata can redirect agents outside an excluded tree without chains.
	const unfilteredPaths = new Set([...sources.packageSubagentPaths.watchPaths, ...(sources.chainWatchPaths ?? [])]);
	return exclusionIdentity + "\n" + rootIdentities + "\n" + [...new Set([...sources.watchPaths, ...unfilteredPaths])]
		.filter((filePath) => unfilteredPaths.has(filePath) || filePath === sources.userSettingsPath || filePath === sources.projectSettingsPath || !sources.isExcluded(filePath))
		.sort((left, right) => left.localeCompare(right))
		.map((filePath) => `${filePath}:${watchPathSignature(filePath, sources.exclusionRoots.length && !unfilteredPaths.has(filePath) ? sources.isExcluded : undefined)}`)
		.join("\n");
}

function discoveryCacheKey(cwd: string, preferredModelProvider: string | undefined, globalNpmRoot: string | null | undefined, projectTrusted: boolean): string {
	return JSON.stringify([
		path.resolve(cwd),
		preferredModelProvider ?? null,
		globalNpmRoot === undefined ? ["default"] : ["override", globalNpmRoot],
		projectTrusted,
		getProjectConfigDir(path.resolve(cwd)),
		getAgentDir(),
		os.homedir(),
		process.env.HOME ?? "",
		process.env.USERPROFILE ?? "",
		process.env[EXTRA_AGENT_DIRS_ENV] ?? "",
		process.env.PI_OFFLINE ?? "",
		process.env.APPDATA ?? "",
	]);
}

function projectDiscoveryWatchPaths(cwd: string): string[] {
	const paths: string[] = [];
	let current = path.resolve(cwd);
	while (true) {
		paths.push(getProjectConfigDir(current), path.join(current, ".agents"), path.join(current, ".git"));
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return paths;
}

function packageEntryIncluded(scope: AgentScope, packageScopes: PackageSubagentPath["scope"]): boolean {
	if (scope === "both" || packageScopes.has("root")) return true;
	return packageScopes.has(scope);
}

function buildAgentDiscoverySources(cwd: string, preferredModelProvider: string | undefined, globalNpmRoot: string | null | undefined, projectTrusted: boolean): AgentDiscoverySources {
	const effectiveCwd = path.resolve(cwd);
	const userDirOld = path.join(getAgentDir(), "agents");
	const userDirNew = path.join(os.homedir(), ".agents");
	const userChainDir = getUserChainDir();
	// The project's settings choose its root, so an untrusted project contributes no directories or settings at all.
	const { readDirs: projectAgentDirs, candidateDirs: projectCandidateDirs, preferredDir: projectAgentsDir } = projectTrusted
		? resolveNearestProjectAgentDirs(effectiveCwd)
		: { readDirs: [], candidateDirs: [], preferredDir: null };
	const { readDirs: projectChainDirs, preferredDir: projectChainDir } = projectTrusted ? resolveNearestProjectChainDirs(effectiveCwd) : { readDirs: [], preferredDir: null };
	const userSettingsPath = getUserAgentSettingsPath();
	const projectSettingsPath = projectTrusted ? getProjectAgentSettingsPath(effectiveCwd) : null;
	const packageSubagentPaths = collectPackageSubagentPaths(effectiveCwd, { includeUser: true, includeProject: true, globalNpmRoot, projectTrusted });
	const exclusionRoots = agentExclusionRoots(userSettingsPath, projectSettingsPath);
	const isExcluded = agentExclusions(exclusionRoots);
	const userScanDirs = settingsAgentScanDirs(readConfiguredAgentScanDirs(userSettingsPath), isExcluded);
	const projectScanDirs = settingsAgentScanDirs(readConfiguredAgentScanDirs(projectSettingsPath), isExcluded);

	const builtinLoaded = loadAgentsFromDefinitionFiles(BUILTIN_AGENT_DEFINITION_FILES, "builtin");
	const userLoaded = [...extraUserAgentDirs(), ...userScanDirs.dirs, userDirOld, userDirNew].filter((dir) => !isExcluded(dir)).map((dir, discoveryPriority): LoadedAgentDirectory => {
		const inspection = inspectAgentDefinitionDirectory(dir, undefined, isExcluded);
		return { dir, inspection, loaded: loadAgentsFromDir(dir, "user", discoveryPriority, undefined, inspection) };
	});
	const projectInspections = new Map(projectCandidateDirs.filter((dir) => !isExcluded(dir)).map((dir) => [dir, inspectAgentDefinitionDirectory(dir, undefined, isExcluded)]));
	const projectLoaded = [...projectScanDirs.dirs, ...projectAgentDirs].filter((dir) => !isExcluded(dir)).map((dir, discoveryPriority): LoadedAgentDirectory => {
		const inspection = projectInspections.get(dir) ?? inspectAgentDefinitionDirectory(dir, undefined, isExcluded);
		return { dir, inspection, loaded: loadAgentsFromDir(dir, "project", discoveryPriority, undefined, inspection) };
	});
	const packageLoaded = packageSubagentPaths.agents.filter((entry) => !isExcluded(entry.dir)).map((entry, index): LoadedAgentDirectory => {
		const inspection = inspectAgentDefinitionDirectory(entry.dir, undefined, isExcluded);
		return { dir: entry.dir, inspection, packageEntry: entry, loaded: loadAgentsFromDir(entry.dir, "package", packageSubagentPaths.agents.length - index, entry, inspection) };
	});

	const watchPaths = new Set<string>([
		userSettingsPath,
		...(projectSettingsPath ? [projectSettingsPath] : []),
		...(projectTrusted ? [...projectDiscoveryWatchPaths(effectiveCwd), ...findProjectRootCandidates(effectiveCwd).map((root) => path.join(getProjectConfigDir(root), "settings.json"))] : []),
		...userScanDirs.watchPaths,
		...projectScanDirs.watchPaths,
		...packageSubagentPaths.watchPaths,
	]);
	for (const directory of userLoaded) addDirectoryWatchPaths(watchPaths, directory.dir, directory.inspection.files, inspectedAgentDefinitionDirectories(directory.inspection, directory.dir));
	for (const dir of projectCandidateDirs) {
		const inspection = projectInspections.get(dir);
		addDirectoryWatchPaths(watchPaths, dir, inspection?.files ?? [], inspection ? inspectedAgentDefinitionDirectories(inspection, dir) : []);
	}
	for (const directory of projectLoaded) addDirectoryWatchPaths(watchPaths, directory.dir, directory.inspection.files, inspectedAgentDefinitionDirectories(directory.inspection, directory.dir));
	for (const directory of packageLoaded) addDirectoryWatchPaths(watchPaths, directory.dir, directory.inspection.files, inspectedAgentDefinitionDirectories(directory.inspection, directory.dir));

	const userDir = process.env.PI_CODING_AGENT_DIR ? userDirOld : fs.existsSync(userDirNew) ? userDirNew : userDirOld;
	return {
		cwd: effectiveCwd,
		...(preferredModelProvider !== undefined ? { preferredModelProvider } : {}),
		userDir,
		userDirOld,
		userDirNew,
		userChainDir,
		projectAgentDirs,
		projectCandidateDirs: projectCandidateDirs.filter((dir) => !isExcluded(dir)),
		projectAgentsDir,
		projectChainDirs,
		projectChainDir,
		userSettingsPath,
		projectSettingsPath,
		packageSubagentPaths,
		builtinLoaded,
		userLoaded,
		projectLoaded,
		projectInspections,
		packageLoaded,
		isExcluded,
		exclusionRoots,
		// Aliases outside excluded lexical subtrees can be retargeted into allowed
		// storage. Watch only their identity, never the excluded target's contents.
		identityWatchPaths: [...new Set([
			...userScanDirs.watchPaths, ...projectScanDirs.watchPaths,
			...extraUserAgentDirs(), userDirOld, userDirNew, ...projectCandidateDirs,
			...packageSubagentPaths.agents.map((entry) => entry.dir),
		])]
			.filter((dir) => !exclusionRoots.some((root) => isPathWithin(root.resolved, dir)) && isExcluded(dir)),
		watchPaths: [...watchPaths].filter((filePath) => !isExcluded(filePath) || filePath === userSettingsPath || filePath === projectSettingsPath),
	};
}

function ensureDiscoveryChains(sources: AgentDiscoverySources): void {
	if (sources.userChains) return;
	sources.packageChainLoaded = sources.packageSubagentPaths.chains.map((entry) => ({ entry, loaded: loadChainsFromDir(entry.dir, "package") }));
	sources.userChains = loadChainsFromDir(sources.userChainDir, "user");
	sources.projectChainLoaded = sources.projectChainDirs.map((dir) => ({ dir, loaded: loadChainsFromDir(dir, "project") }));
	const watchPaths = new Set(sources.packageSubagentPaths.watchPaths);
	addDirectoryWatchPaths(watchPaths, sources.userChainDir, sources.userChains.files, sources.userChains.directories);
	for (const chain of sources.projectChainLoaded) addDirectoryWatchPaths(watchPaths, chain.dir, chain.loaded.files, chain.loaded.directories);
	for (const chain of sources.packageChainLoaded) addDirectoryWatchPaths(watchPaths, chain.entry.dir, chain.loaded.files, chain.loaded.directories);
	sources.chainWatchPaths = watchPaths;
	sources.watchPaths = [...new Set([...sources.watchPaths, ...watchPaths])];
}

function getAgentDiscoverySources(cwd: string, preferredModelProvider?: string, includeChains = false, globalNpmRoot?: string | null, projectTrusted = true): AgentDiscoverySources {
	const key = discoveryCacheKey(cwd, preferredModelProvider, globalNpmRoot, projectTrusted);
	const cached = agentDiscoveryCache.get(key);
	if (cached && cached.fingerprint === discoveryFingerprint(cached.sources)) {
		if (includeChains && !cached.sources.userChains) {
			ensureDiscoveryChains(cached.sources);
			cached.fingerprint = discoveryFingerprint(cached.sources);
		}
		return cached.sources;
	}
	const sources = buildAgentDiscoverySources(cwd, preferredModelProvider, globalNpmRoot, projectTrusted);
	const entry = { sources, fingerprint: discoveryFingerprint(sources) };
	agentDiscoveryCache.set(key, entry);
	if (includeChains) {
		ensureDiscoveryChains(sources);
		entry.fingerprint = discoveryFingerprint(sources);
	}
	return sources;
}

/** Clear process-local discovery snapshots, primarily for hosts that reload settings in place. */
export function clearAgentDiscoveryCache(): void {
	agentDiscoveryCache.clear();
}

function ensureSettingsForScope(sources: AgentDiscoverySources, scope: AgentScope, preferredModelProvider?: string): void {
	if (scope !== "project" && sources.userSettings === undefined) {
		if (sources.packageSubagentPaths.settingsErrors.user) throw sources.packageSubagentPaths.settingsErrors.user;
		sources.userSettings = selectProviderOverrides(readSubagentSettings(sources.userSettingsPath), preferredModelProvider);
	}
	if (scope !== "user" && sources.projectSettings === undefined) {
		if (sources.packageSubagentPaths.settingsErrors.project) throw sources.packageSubagentPaths.settingsErrors.project;
		sources.projectSettings = selectProviderOverrides(readSubagentSettings(sources.projectSettingsPath), preferredModelProvider);
	}
}

function settingsForScope(sources: AgentDiscoverySources, scope: AgentScope): { user: SubagentSettings; project: SubagentSettings } {
	// Parse only settings that participate in this projection. The source cache
	// still retains both source trees, while malformed out-of-scope settings do
	// not make an otherwise valid scoped projection fail.
	ensureSettingsForScope(sources, scope, sources.preferredModelProvider);
	return {
		user: scope === "project" ? EMPTY_SUBAGENT_SETTINGS : sources.userSettings ?? EMPTY_SUBAGENT_SETTINGS,
		project: scope === "user" ? EMPTY_SUBAGENT_SETTINGS : sources.projectSettings ?? EMPTY_SUBAGENT_SETTINGS,
	};
}

function configuredAgentsForScope(sources: AgentDiscoverySources, scope: AgentScope, settingsScope = scope): {
	builtin: AgentConfig[];
	package: AgentConfig[];
	user: AgentConfig[];
	project: AgentConfig[];
	userSettings: SubagentSettings;
	projectSettings: SubagentSettings;
	maxThinking?: ThinkingLevel;
	modelScope?: ModelScopeConfig;
} {
	const { user: userSettings, project: projectSettings } = settingsForScope(sources, settingsScope);
	const defaultProvider = resolveSubagentDefaultProvider(userSettings, projectSettings, sources.projectSettingsPath);
	const defaultModel = resolveSubagentDefaultModel(userSettings, projectSettings, sources.userSettingsPath, sources.projectSettingsPath, defaultProvider);
	const defaultThinking = resolveSubagentDefaultThinking(userSettings, projectSettings, sources.projectSettingsPath);
	const maxThinking = resolveSubagentMaxThinking(userSettings, projectSettings, sources.projectSettingsPath);
	const defaultExtensions = resolveSubagentDefaultExtensions(userSettings, projectSettings, sources.projectSettingsPath);
	const defaultSubagentOnlyExtensions = resolveSubagentDefaultSubagentOnlyExtensions(userSettings, projectSettings, sources.projectSettingsPath);
	const defaultInheritGlobalContext = resolveSubagentDefaultInheritGlobalContext(userSettings, projectSettings, sources.projectSettingsPath);
	const applyDefaults = (agents: AgentConfig[]): AgentConfig[] => applySubagentDefaults(agents, defaultModel, defaultProvider, defaultThinking, defaultExtensions, defaultSubagentOnlyExtensions, defaultInheritGlobalContext);
	const builtin = applyBuiltinOverrides(applyDefaults(sources.builtinLoaded.agents), userSettings, projectSettings, sources.userSettingsPath, sources.projectSettingsPath);
	const user = applyCustomAgentOverrides(
		applyDefaults(scope === "project" ? [] : sources.userLoaded.flatMap((loaded) => loaded.loaded.agents)),
		userSettings,
		projectSettings,
		sources.userSettingsPath,
		sources.projectSettingsPath,
	);
	const projectMap = new Map<string, AgentConfig>();
	if (scope !== "user") for (const loaded of sources.projectLoaded) for (const agent of loaded.loaded.agents) projectMap.set(agent.name, agent);
	const project = applyCustomAgentOverrides(applyDefaults(Array.from(projectMap.values())), userSettings, projectSettings, sources.userSettingsPath, sources.projectSettingsPath);
	const packageMap = new Map<string, AgentConfig>();
	for (const loaded of sources.packageLoaded) {
		if (!loaded.packageEntry || !packageEntryIncluded(scope, loaded.packageEntry.scope)) continue;
		for (const agent of loaded.loaded.agents) if (!packageMap.has(agent.name)) packageMap.set(agent.name, agent);
	}
	const packageAgents = applyCustomAgentOverrides(applyDefaults(Array.from(packageMap.values())), userSettings, projectSettings, sources.userSettingsPath, sources.projectSettingsPath);
	return {
		builtin,
		package: packageAgents,
		user,
		project,
		userSettings,
		projectSettings,
		maxThinking,
		modelScope: projectSettings.modelScope ?? userSettings.modelScope,
	};
}

function discoveryDirectories(sources: AgentDiscoverySources, scope: AgentScope): AgentDefinitionDirectoryReport[] {
	const directories: AgentDefinitionDirectoryReport[] = [reportAgentDefinitionDirectory("builtin", BUILTIN_AGENTS_DIR, BUILTIN_AGENT_DEFINITION_INSPECTION)];
	if (scope !== "project") for (const directory of sources.userLoaded) directories.push(reportAgentDefinitionDirectory("user", directory.dir, directory.inspection));
	if (scope !== "user") {
		const reported = new Set<string>();
		for (const dir of sources.projectCandidateDirs) {
			reported.add(path.resolve(dir));
			directories.push(reportAgentDefinitionDirectory("project", dir, sources.projectInspections.get(dir)!));
		}
		for (const directory of sources.projectLoaded) {
			if (!reported.has(path.resolve(directory.dir))) directories.push(reportAgentDefinitionDirectory("project", directory.dir, directory.inspection));
		}
	}
	for (const directory of sources.packageLoaded) {
		if (directory.packageEntry && packageEntryIncluded(scope, directory.packageEntry.scope)) directories.push(reportAgentDefinitionDirectory("package", directory.dir, directory.inspection));
	}
	return directories;
}

function discoveryDiagnostics(sources: AgentDiscoverySources, scope: AgentScope): AgentDiscoveryDiagnostic[] {
	return [
		...sources.builtinLoaded.diagnostics,
		...(scope === "project" ? [] : sources.userLoaded.flatMap((loaded) => loaded.loaded.diagnostics)),
		...(scope === "user" ? [] : sources.projectLoaded.flatMap((loaded) => loaded.loaded.diagnostics)),
		...sources.packageLoaded
			.filter((loaded) => loaded.packageEntry && packageEntryIncluded(scope, loaded.packageEntry.scope))
			.flatMap((loaded) => loaded.loaded.diagnostics),
	];
}

function buildEffectiveDiscovery(sources: AgentDiscoverySources, scope: AgentScope): AgentDiscoveryResult {
	const configured = configuredAgentsForScope(sources, scope);
	const merged = mergeAgentsForScope(scope, configured.user, configured.project, configured.builtin, configured.package);
	const agents = applySubagentMaxThinking(merged.filter((agent) => agent.disabled !== true), configured.maxThinking);
	const disabledAgents = merged.filter((agent) => agent.disabled === true).map((agent) => agent.name);
	return {
		agents,
		...(disabledAgents.length ? { disabledAgents } : {}),
		agentDiagnostics: discoveryDiagnostics(sources, scope),
		projectAgentsDir: sources.projectAgentsDir,
		cwd: sources.cwd,
		scope,
		directories: discoveryDirectories(sources, scope),
		...(configured.modelScope !== undefined ? { modelScope: configured.modelScope } : {}),
		...(configured.maxThinking !== undefined ? { maxThinking: configured.maxThinking } : {}),
	};
}

function buildAllDiscovery(sources: AgentDiscoverySources, includeChains: boolean, settingsScope: AgentScope): AgentDiscoveryAllResult {
	if (includeChains) ensureDiscoveryChains(sources);
	const configured = configuredAgentsForScope(sources, "both", settingsScope);
	const packageChainMap = new Map<string, ChainConfig>();
	const packageChainDiagnostics: ChainDiscoveryDiagnostic[] = [];
	for (const chain of sources.packageChainLoaded ?? []) {
		packageChainDiagnostics.push(...chain.loaded.diagnostics);
		for (const definition of chain.loaded.chains) if (!packageChainMap.has(definition.name)) packageChainMap.set(definition.name, definition);
	}
	const projectChainMap = new Map<string, ChainConfig>();
	const projectChainDiagnostics: ChainDiscoveryDiagnostic[] = [];
	for (const chain of sources.projectChainLoaded ?? []) {
		projectChainDiagnostics.push(...chain.loaded.diagnostics);
		for (const definition of chain.loaded.chains) projectChainMap.set(definition.name, definition);
	}
	const chains = [
		...Array.from(packageChainMap.values()),
		...(sources.userChains?.chains ?? []),
		...Array.from(projectChainMap.values()),
	];
	return {
		builtin: applySubagentMaxThinking(configured.builtin, configured.maxThinking),
		package: applySubagentMaxThinking(configured.package, configured.maxThinking),
		user: applySubagentMaxThinking(configured.user, configured.maxThinking),
		project: applySubagentMaxThinking(configured.project, configured.maxThinking),
		agentDiagnostics: [
			...sources.builtinLoaded.diagnostics,
			...sources.userLoaded.flatMap((loaded) => loaded.loaded.diagnostics),
			...sources.packageLoaded.flatMap((loaded) => loaded.loaded.diagnostics),
			...sources.projectLoaded.flatMap((loaded) => loaded.loaded.diagnostics),
		],
		chains,
		chainDiagnostics: [...packageChainDiagnostics, ...(sources.userChains?.diagnostics ?? []), ...projectChainDiagnostics],
		cwd: sources.cwd,
		userDir: sources.userDir,
		projectDir: sources.projectAgentsDir,
		userChainDir: sources.userChainDir,
		projectChainDir: sources.projectChainDir,
		userSettingsPath: sources.userSettingsPath,
		projectSettingsPath: sources.projectSettingsPath,
		...(configured.maxThinking !== undefined ? { maxThinking: configured.maxThinking } : {}),
		...(configured.modelScope !== undefined ? { modelScope: configured.modelScope } : {}),
	};
}

export function discoverAgentSnapshot(
	cwd: string,
	scope: AgentScope,
	preferredModelProvider?: string,
	options: AgentDiscoveryOptions & { includeChains?: boolean } = {},
): AgentDiscoverySnapshot {
	const includeChains = options.includeChains !== false;
	const projectTrusted = options.projectTrusted !== false;
	const trustedScope = trustedDiscoveryScope(cwd, scope, projectTrusted);
	const sources = getAgentDiscoverySources(cwd, preferredModelProvider, includeChains, options.globalNpmRoot, projectTrusted);
	return { effective: buildEffectiveDiscovery(sources, trustedScope), all: buildAllDiscovery(sources, includeChains, trustedScope) };
}

// Pi loads nothing from an untrusted project's `.pi` directory, so declined trust leaves user scope.
// A trusted lookup keeps its scope as given, including an omitted one from untyped callers.
function trustedDiscoveryScope(cwd: string, scope: AgentScope, projectTrusted: boolean): AgentScope {
	if (projectTrusted) return scope;
	if (scope === "project") throw new Error(projectScopeRequiresTrustMessage(path.resolve(cwd)));
	return "user";
}

function discoverAgentsUncached(cwd: string, scope: AgentScope, preferredModelProvider?: string, options: AgentDiscoveryOptions = {}): AgentDiscoveryResult {
	const effectiveCwd = path.resolve(cwd);
	const userDirOld = path.join(getAgentDir(), "agents");
	const userDirNew = path.join(os.homedir(), ".agents");
	const { readDirs: projectAgentDirs, candidateDirs: projectCandidateDirs, preferredDir: projectAgentsDir } = resolveNearestProjectAgentDirs(effectiveCwd);
	const userSettingsPath = getUserAgentSettingsPath();
	const projectSettingsPath = getProjectAgentSettingsPath(effectiveCwd);
	const userSettings = selectProviderOverrides(scope === "project" ? EMPTY_SUBAGENT_SETTINGS : readSubagentSettings(userSettingsPath), preferredModelProvider);
	const projectSettings = selectProviderOverrides(scope === "user" ? EMPTY_SUBAGENT_SETTINGS : readSubagentSettings(projectSettingsPath), preferredModelProvider);
	const defaultProvider = resolveSubagentDefaultProvider(userSettings, projectSettings, projectSettingsPath);
	const defaultModel = resolveSubagentDefaultModel(userSettings, projectSettings, userSettingsPath, projectSettingsPath, defaultProvider);
	const defaultThinking = resolveSubagentDefaultThinking(userSettings, projectSettings, projectSettingsPath);
	const maxThinking = resolveSubagentMaxThinking(userSettings, projectSettings, projectSettingsPath);
	const defaultExtensions = resolveSubagentDefaultExtensions(userSettings, projectSettings, projectSettingsPath);
	const defaultSubagentOnlyExtensions = resolveSubagentDefaultSubagentOnlyExtensions(userSettings, projectSettings, projectSettingsPath);
	const defaultInheritGlobalContext = resolveSubagentDefaultInheritGlobalContext(userSettings, projectSettings, projectSettingsPath);
	const modelScope = projectSettings.modelScope ?? userSettings.modelScope;
	const packageSubagentPaths = collectPackageSubagentPaths(effectiveCwd, { includeUser: scope !== "project", includeProject: scope !== "user", globalNpmRoot: options.globalNpmRoot });
	const isExcluded = agentExclusions(agentExclusionRoots(userSettingsPath, projectSettingsPath));
	const directories: AgentDefinitionDirectoryReport[] = [reportAgentDefinitionDirectory("builtin", BUILTIN_AGENTS_DIR, BUILTIN_AGENT_DEFINITION_INSPECTION)];
	const builtinLoaded = loadAgentsFromDefinitionFiles(BUILTIN_AGENT_DEFINITION_FILES, "builtin");
	const applyDefaults = (agents: AgentConfig[]): AgentConfig[] => applySubagentDefaults(agents, defaultModel, defaultProvider, defaultThinking, defaultExtensions, defaultSubagentOnlyExtensions, defaultInheritGlobalContext);
	const builtinAgents = applyBuiltinOverrides(applyDefaults(builtinLoaded.agents), userSettings, projectSettings, userSettingsPath, projectSettingsPath);
	const userScanDirs = settingsAgentScanDirs(userSettings.agentScanDirs ?? [], isExcluded);
	const projectScanDirs = settingsAgentScanDirs(projectSettings.agentScanDirs ?? [], isExcluded);
	const userLoaded = scope === "project" ? [] : [...extraUserAgentDirs(), ...userScanDirs.dirs, userDirOld, userDirNew].filter((dir) => !isExcluded(dir)).map((dir, discoveryPriority) => {
		const inspection = inspectAgentDefinitionDirectory(dir, undefined, isExcluded);
		directories.push(reportAgentDefinitionDirectory("user", dir, inspection));
		return loadAgentsFromDir(dir, "user", discoveryPriority, undefined, inspection);
	});
	const userAgents = applyCustomAgentOverrides(applyDefaults(userLoaded.flatMap((loaded) => loaded.agents)), userSettings, projectSettings, userSettingsPath, projectSettingsPath);
	const projectInspections = scope === "user" ? new Map<string, AgentDefinitionInspection>() : new Map(projectCandidateDirs.filter((dir) => !isExcluded(dir)).map((dir) => [dir, inspectAgentDefinitionDirectory(dir, undefined, isExcluded)]));
	if (scope !== "user") for (const [dir, inspection] of projectInspections) directories.push(reportAgentDefinitionDirectory("project", dir, inspection));
	const projectLoaded = scope === "user" ? [] : [...projectScanDirs.dirs, ...projectAgentDirs].filter((dir) => !isExcluded(dir)).map((dir, discoveryPriority) => {
		const inspection = projectInspections.get(dir) ?? inspectAgentDefinitionDirectory(dir, undefined, isExcluded);
		if (!projectInspections.has(dir)) directories.push(reportAgentDefinitionDirectory("project", dir, inspection));
		return loadAgentsFromDir(dir, "project", discoveryPriority, undefined, inspection);
	});
	const projectAgents = applyCustomAgentOverrides(applyDefaults(projectLoaded.flatMap((loaded) => loaded.agents)), userSettings, projectSettings, userSettingsPath, projectSettingsPath);
	const packageLoaded = packageSubagentPaths.agents.filter((entry) => !isExcluded(entry.dir)).map((entry, index) => {
		const inspection = inspectAgentDefinitionDirectory(entry.dir, undefined, isExcluded);
		directories.push(reportAgentDefinitionDirectory("package", entry.dir, inspection));
		return loadAgentsFromDir(entry.dir, "package", packageSubagentPaths.agents.length - index, entry, inspection);
	});
	const packageMap = new Map<string, AgentConfig>();
	for (const loaded of packageLoaded) for (const agent of loaded.agents) if (!packageMap.has(agent.name)) packageMap.set(agent.name, agent);
	const packageAgents = applyCustomAgentOverrides(applyDefaults(Array.from(packageMap.values())), userSettings, projectSettings, userSettingsPath, projectSettingsPath);
	const merged = mergeAgentsForScope(scope, userAgents, projectAgents, builtinAgents, packageAgents);
	const agents = applySubagentMaxThinking(merged.filter((agent) => agent.disabled !== true), maxThinking);
	const disabledAgents = merged.filter((agent) => agent.disabled === true).map((agent) => agent.name);
	const agentDiagnostics = [...builtinLoaded.diagnostics, ...userLoaded.flatMap((loaded) => loaded.diagnostics), ...projectLoaded.flatMap((loaded) => loaded.diagnostics), ...packageLoaded.flatMap((loaded) => loaded.diagnostics)];
	return { agents, ...(disabledAgents.length ? { disabledAgents } : {}), agentDiagnostics, projectAgentsDir, cwd: effectiveCwd, scope, directories, ...(modelScope !== undefined ? { modelScope } : {}), ...(maxThinking !== undefined ? { maxThinking } : {}) };
}

export function discoverAgents(cwd: string, scope: AgentScope, preferredModelProvider?: string, options: AgentDiscoveryOptions = {}): AgentDiscoveryResult {
	const projectTrusted = options.projectTrusted !== false;
	const trustedScope = trustedDiscoveryScope(cwd, scope, projectTrusted);
	// The uncached path always loads the project's own package.json entries.
	if (projectTrusted && trustedScope !== "both") return discoverAgentsUncached(cwd, trustedScope, preferredModelProvider, options);
	const sources = getAgentDiscoverySources(cwd, preferredModelProvider, false, options.globalNpmRoot, projectTrusted);
	return buildEffectiveDiscovery(sources, trustedScope);
}

export function discoverAgentsAll(cwd: string, preferredModelProvider?: string, options: AgentDiscoveryOptions = {}): AgentDiscoveryAllResult {
	return discoverAgentSnapshot(cwd, "both", preferredModelProvider, options).all;
}
