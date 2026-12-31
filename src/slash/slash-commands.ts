import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { keyText, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, type Component, type KeyId, type TUI } from "@earendil-works/pi-tui";
import { discoverAgentSnapshot, discoverAgents, formatUnknownAgentError, resolveDiscoveredAgent, unknownAgentDiagnosticContext, type AgentConfig, type AgentDiscoveryDiagnostic, type AgentScope, type UnknownAgentDiagnosticContext } from "../agents/agents.ts";
import { listRuntimeAgentConfigs, mergeRuntimeAgents } from "../agents/runtime-agent-registry.ts";
import { resolveExistingReadPaths } from "../shared/settings.ts";
import {
	DEFAULT_PROVIDER_MODELS_MAX_AGE_DAYS,
	applySubagentProfile,
	checkSubagentProfile,
	generateProfilesForProvider,
	listSubagentProfiles,
	readSubagentProfile,
	refreshProviderModelCatalog,
} from "../profiles/profiles.ts";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import { findModelInfo, toModelInfo } from "../shared/model-info.ts";
import { shortenPath } from "../shared/formatters.ts";
import { canRenderComponents } from "../shared/extension-context.ts";
import { listAsyncRuns, formatAsyncRunProgressLabel, type AsyncRunSummary } from "../runs/background/async-status.ts";
import { encodeInspectReply, handleInspectRpcArgs, INSPECT_WIDGET_KEY } from "../runs/background/inspect-rpc.ts";
import { listScheduledRunSummaries } from "../runs/background/scheduled-runs.ts";
import { resolveAsyncStatusChild } from "../runs/shared/child-identity.ts";
import { readStatus } from "../shared/utils.ts";
import type { SlashSubagentResponse, SlashSubagentUpdate } from "./slash-bridge.ts";
import { registerPromptWorkflowCommands } from "./prompt-workflows.ts";
import { collectSubagentCost, formatSubagentCostReport } from "./subagent-cost.ts";
import { openSubagentsAdmin } from "./subagents-admin.ts";
import { SUBAGENT_GUIDE_TOPICS } from "../extension/subagent-guide.ts";
import { getInspectorPlugins } from "../inspectors/plugins.ts";
import {
	applySlashUpdate,
	buildSlashInitialResult,
	failSlashResult,
	finalizeSlashResult,
} from "./slash-live-state.ts";
import {
	SLASH_RESULT_TYPE,
	SLASH_TEXT_RESULT_TYPE,
	SLASH_TEXT_VIEW_ONLY_DETAILS,
	SLASH_SUBAGENT_CANCEL_EVENT,
	SLASH_SUBAGENT_REQUEST_EVENT,
	SLASH_SUBAGENT_RESPONSE_EVENT,
	SLASH_SUBAGENT_STARTED_EVENT,
	SLASH_SUBAGENT_UPDATE_EVENT,
	DIRS,
	type FleetKeybindingsConfig,
	type SingleResult,
	type SubagentState,
} from "../shared/types.ts";
import { toolCall } from "../shared/tool-call.ts";

interface InlineConfig {
	output?: string | false;
	outputMode?: "inline" | "file-only";
	reads?: string[] | false;
	model?: string;
	skill?: string[] | false;
}

const parseInlineConfig = (raw: string): InlineConfig => {
	const config: InlineConfig = {};
	for (const part of raw.split(",")) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		const key = trimmed.slice(0, eq).trim();
		const val = trimmed.slice(eq + 1).trim();
		switch (key) {
			case "output": config.output = val === "false" ? false : val; break;
			case "outputMode": if (val === "inline" || val === "file-only") config.outputMode = val; break;
			case "reads": config.reads = val === "false" ? false : val.split("+").filter(Boolean); break;
			case "model": config.model = val || undefined; break;
			case "skill": case "skills": config.skill = val === "false" ? false : val.split("+").filter(Boolean); break;
		}
	}
	return config;
};

const parseAgentToken = (token: string): { name: string; config: InlineConfig } => {
	const bracket = token.indexOf("[");
	if (bracket === -1) return { name: token, config: {} };
	const end = token.lastIndexOf("]");
	return { name: token.slice(0, bracket), config: parseInlineConfig(token.slice(bracket + 1, end !== -1 ? end : undefined)) };
};

const extractExecutionFlags = (rawArgs: string): { args: string; bg: boolean; fork: boolean } => {
	let args = rawArgs.trim();
	let bg = false;
	let fork = false;

	while (true) {
		if (args.endsWith(" --bg") || args === "--bg") {
			bg = true;
			args = args === "--bg" ? "" : args.slice(0, -5).trim();
			continue;
		}
		if (args.endsWith(" --fork") || args === "--fork") {
			fork = true;
			args = args === "--fork" ? "" : args.slice(0, -7).trim();
			continue;
		}
		break;
	}

	return { args, bg, fork };
};

function discoverSlashAgents(pi: ExtensionAPI, cwd: string, scope: AgentScope): { agents: AgentConfig[]; agentDiagnostics?: AgentDiscoveryDiagnostic[]; unknownAgentDiagnosticContext: UnknownAgentDiagnosticContext } {
	if (listRuntimeAgentConfigs(pi).length === 0) {
		const discovered = discoverAgents(cwd, scope);
		return { ...discovered, unknownAgentDiagnosticContext: unknownAgentDiagnosticContext(discovered) };
	}
	const snapshot = discoverAgentSnapshot(cwd, scope, undefined, { includeChains: false });
	const discovered = snapshot.effective;
	const all = snapshot.all;
	const configuredAgents: AgentConfig[] = [
		...all.builtin,
		...all.package,
		...(scope !== "project" ? all.user : []),
		...(scope !== "user" ? all.project : []),
	];
	const merged = mergeRuntimeAgents(pi, discovered, configuredAgents, { cwd, scope });
	return { ...merged, unknownAgentDiagnosticContext: { ...unknownAgentDiagnosticContext(discovered), agents: merged.agents } };
}

const makeAgentCompletions = (pi: ExtensionAPI, state: SubagentState) => (prefix: string) => {
	if (!state.baseCwd || prefix.includes(" ")) return null;
	return discoverSlashAgents(pi, state.baseCwd, "both").agents
		.filter((agent) => agent.name.startsWith(prefix))
		.map((agent) => ({ value: agent.name, label: agent.name }));
};

const makeProviderCompletions = (state: SubagentState) => (prefix: string) => {
	if (prefix.includes(" ")) return null;
	const available = state.lastUiContext?.modelRegistry?.getAvailable?.();
	if (!Array.isArray(available)) return null;
	const providers = [...new Set(available
		.map((model) => typeof model?.provider === "string" ? model.provider : "")
		.filter(Boolean))]
		.sort((a, b) => a.localeCompare(b));
	return providers
		.filter((provider) => provider.startsWith(prefix))
		.map((provider) => ({ value: provider, label: provider }));
};

function sendSlashText(pi: ExtensionAPI, text: string): void {
	pi.sendMessage({ customType: SLASH_TEXT_RESULT_TYPE, content: text, display: true, details: SLASH_TEXT_VIEW_ONLY_DETAILS });
}

async function withSlashStatus<T>(
	ctx: ExtensionContext,
	text: string,
	run: () => Promise<T>,
): Promise<T> {
	if (ctx.hasUI) ctx.ui.setStatus("subagent-slash-text", text);
	try {
		return await run();
	} finally {
		if (ctx.hasUI) ctx.ui.setStatus("subagent-slash-text", undefined);
	}
}

type Theme = ExtensionContext["ui"]["theme"];

type StopSelectorTarget = {
	kind: "async" | "scheduled";
	id: string;
	label: string;
	detail: string;
	actionLabel: string;
};

type StopAllTarget = Omit<StopSelectorTarget, "kind" | "id"> & { kind: "all"; ids: string[] };
type StopPickerTarget = StopSelectorTarget | StopAllTarget;
type StopSelectorResult = { confirmed: boolean; target?: StopPickerTarget };

function commandForTarget(target: StopSelectorTarget): string {
	return target.kind === "scheduled"
		? toolCall("subagent_schedule", { op: "pause", id: target.id })
		: toolCall("subagent_stop", { ids: [target.id] });
}

function formatAsyncStopTarget(run: AsyncRunSummary): StopSelectorTarget {
	const progress = formatAsyncRunProgressLabel(run);
	const cwd = run.cwd ? shortenPath(run.cwd) : shortenPath(run.asyncDir);
	return {
		kind: "async",
		id: run.id,
		label: `${run.id} · ${run.mode} · ${progress}`,
		detail: `${run.state} · ${cwd}`,
		actionLabel: "stop async run",
	};
}

function scheduledStopTargets(ctx: ExtensionContext, _state: SubagentState): StopSelectorTarget[] {
	try {
		return listScheduledRunSummaries(ctx.cwd)
			.filter((schedule) => !schedule.paused && !schedule.activeRunId && schedule.trigger.nextRunAt)
			.sort((left, right) => left.trigger.nextRunAt!.localeCompare(right.trigger.nextRunAt!))
			.map((schedule) => ({
				kind: "scheduled" as const,
				id: schedule.id,
				label: `${schedule.id} · ${schedule.name}`,
				detail: `scheduled · ${schedule.trigger.nextRunAt}`,
				actionLabel: "pause schedule",
			}));
	} catch {
		return [];
	}
}

function discoverStopTargets(ctx: ExtensionContext, state: SubagentState): StopSelectorTarget[] {
	const sessionId = state.currentSessionId ?? ctx.sessionManager.getSessionId() ?? undefined;
	const asyncTargets = listAsyncRuns(DIRS.async, {
		states: ["queued", "running"],
		...(sessionId ? { sessionId } : {}),
	}).map(formatAsyncStopTarget);
	return [...asyncTargets, ...scheduledStopTargets(ctx, state)];
}

function stopFallbackText(targets: StopSelectorTarget[]): string {
	if (targets.length === 0) return "No active current-session async runs or scheduled subagent runs to stop.";
	const lines = ["Subagent stop targets:", ""];
	for (const target of targets) {
		lines.push(`- ${target.label}`);
		lines.push(`  ${target.detail}`);
		lines.push(`  ${target.actionLabel}: ${commandForTarget(target)}`);
		if (target.kind === "async") lines.push(`  slash: /subagents stop ${target.id}`);
	}
	return lines.join("\n");
}

function stopPickerTargets(targets: StopSelectorTarget[]): StopPickerTarget[] {
	const ids = targets.filter((target) => target.kind === "async").map((target) => target.id);
	if (ids.length < 2) return targets;
	return [{ kind: "all", ids, label: `${ids.length} async runs`, detail: ids.join(", "), actionLabel: "stop all" }, ...targets];
}

function selectForegroundDetachControl(state: SubagentState, requested: string) {
	const controls = [...state.foregroundControls.values()];
	if (requested) {
		const matches = controls.filter((control) => control.runId === requested || control.runId.startsWith(requested));
		if (matches.length > 1) throw new Error(`Ambiguous foreground run id prefix '${requested}' matched: ${matches.map((control) => control.runId).join(", ")}. Provide a longer id.`);
		return matches[0];
	}
	const singleControls = controls.filter((control) => control.mode === "single");
	if (state.lastForegroundControlId) {
		const latest = state.foregroundControls.get(state.lastForegroundControlId);
		if (latest?.mode === "single") return latest;
	}
	return singleControls.sort((left, right) => right.updatedAt - left.updatedAt)[0];
}

class SubagentsStopSelector implements Component {
	readonly width = 84;
	private selected = 0;
	private confirming = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly targets: StopPickerTarget[];
	private readonly done: (result: StopSelectorResult) => void;

	constructor(tui: TUI, theme: Theme, targets: StopPickerTarget[], done: (result: StopSelectorResult) => void) {
		this.tui = tui;
		this.theme = theme;
		this.targets = targets;
		this.done = done;
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.done({ confirmed: false });
			return;
		}
		if (this.confirming) {
			if (matchesKey(data, "return") || data.toLowerCase() === "y") {
				this.done({ confirmed: true, target: this.targets[this.selected] });
				return;
			}
			if (data.toLowerCase() === "n" || matchesKey(data, "backspace")) {
				this.confirming = false;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			this.selected = Math.max(0, this.selected - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.selected = Math.min(this.targets.length - 1, this.selected + 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "return")) {
			this.confirming = true;
			this.tui.requestRender();
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const contentWidth = Math.max(0, Math.min(this.width, Math.floor(width)));
		const lines = [this.theme.bold("Stop subagent run"), this.theme.fg("dim", "Select a current-session async run to stop, or a scheduled run to cancel."), ""];
		const maxRows = 10;
		const start = Math.max(0, Math.min(this.selected - maxRows + 1, Math.max(0, this.targets.length - maxRows)));
		for (let index = start; index < Math.min(this.targets.length, start + maxRows); index++) {
			const target = this.targets[index]!;
			const selected = index === this.selected;
			const marker = selected ? "›" : " ";
			const action = target.kind === "scheduled" ? this.theme.fg("warning", target.actionLabel) : this.theme.fg("accent", target.actionLabel);
			const labelWidth = Math.max(0, contentWidth - marker.length - target.actionLabel.length - 2);
			lines.push(`${marker} ${action} ${target.label.slice(0, labelWidth)}`);
			if (selected) lines.push(this.theme.fg("dim", `  ${target.detail}`.slice(0, contentWidth)));
		}
		if (this.targets.length > maxRows) lines.push(this.theme.fg("dim", `Showing ${start + 1}-${Math.min(this.targets.length, start + maxRows)} of ${this.targets.length}`));
		lines.push("");
		if (this.confirming) {
			const target = this.targets[this.selected]!;
			lines.push(this.theme.fg("warning", `Confirm: ${target.actionLabel} ${target.kind === "all" ? target.label : target.id}?`));
			if (target.kind !== "scheduled") lines.push(this.theme.fg("dim", target.kind === "all" ? "Stop ends these runs; scheduled runs are not paused." : "Stop ends this run; use interrupt for a resumable pause."));
			lines.push(this.theme.fg("dim", "Enter/Y confirms · N returns · Esc cancels"));
		} else {
			lines.push(this.theme.fg("dim", "↑↓/jk select · Enter confirm · Esc cancel"));
		}
		return lines.map((line) => truncateToWidth(line, contentWidth));
	}
}

function parseSingleRequiredArg(args: string, usage: string): { ok: true; value: string } | { ok: false; message: string } {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	if (parts.length !== 1) return { ok: false, message: usage };
	return { ok: true, value: parts[0]! };
}

function getProfileWorkerModel(profile: { subagents?: { agentOverrides?: Record<string, { model?: string }> } }): string | undefined {
	const model = profile.subagents?.agentOverrides?.worker?.model;
	return typeof model === "string" && model.trim() ? model.trim() : undefined;
}

function isStaleExtensionContextError(error: unknown): boolean {
	return error instanceof Error
		&& (error.message.includes("This extension ctx is stale")
			|| error.message.includes("Extension context no longer active"));
}

function slashHasUI(ctx: ExtensionContext): boolean | undefined {
	try {
		return ctx.hasUI;
	} catch (error) {
		if (isStaleExtensionContextError(error)) return undefined;
		throw error;
	}
}


async function requestSlashRun(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	requestId: string,
	params: SubagentParamsLike,
	signal?: AbortSignal,
): Promise<SlashSubagentResponse> {
	return new Promise((resolve, reject) => {
		let done = false;
		let started = false;
		let startTimeout: ReturnType<typeof setTimeout> | undefined;

		const onStarted = (data: unknown) => {
			if (done || signal?.aborted || !data || typeof data !== "object") return;
			if ((data as { requestId?: unknown }).requestId !== requestId) return;
			started = true;
			if (startTimeout) clearTimeout(startTimeout);
			try {
				if (ctx.hasUI) ctx.ui.setStatus("subagent-slash", "running...");
			} catch (error) {
				if (isStaleExtensionContextError(error)) {
					finish(() => reject(error));
					return;
				}
				throw error;
			}
		};

		const onResponse = (data: unknown) => {
			if (done || signal?.aborted || !data || typeof data !== "object") return;
			const response = data as Partial<SlashSubagentResponse>;
			if (response.requestId !== requestId) return;
			if (startTimeout) clearTimeout(startTimeout);
			finish(() => resolve(response as SlashSubagentResponse));
		};

		const onUpdate = (data: unknown) => {
			if (done || signal?.aborted || !data || typeof data !== "object") return;
			const update = data as SlashSubagentUpdate;
			if (update.requestId !== requestId) return;
			applySlashUpdate(requestId, update);
			try {
				if (!ctx.hasUI) return;
				const tool = update.currentTool ? ` ${update.currentTool}` : "";
				const count = update.toolCount ?? 0;
				const liveDetailKey = keyText("app.tools.expand");
				ctx.ui.setStatus("subagent-slash", `${count} tools${tool}${liveDetailKey ? ` | ${liveDetailKey} live detail` : ""}`);
			} catch (error) {
				if (isStaleExtensionContextError(error)) {
					finish(() => reject(error));
					return;
				}
				throw error;
			}
		};

		const onTerminalInput = ctx.hasUI
			? ctx.ui.onTerminalInput((input) => {
				if (!matchesKey(input, Key.escape)) return undefined;
				pi.events.emit(SLASH_SUBAGENT_CANCEL_EVENT, { requestId });
				finish(() => reject(new Error("Cancelled")));
				return { consume: true };
			})
			: undefined;

		const unsubStarted = pi.events.on(SLASH_SUBAGENT_STARTED_EVENT, onStarted);
		const unsubResponse = pi.events.on(SLASH_SUBAGENT_RESPONSE_EVENT, onResponse);
		const unsubUpdate = pi.events.on(SLASH_SUBAGENT_UPDATE_EVENT, onUpdate);

		let onAbort: () => void;
		const finish = (next: () => void) => {
			if (done) return;
			done = true;
			if (startTimeout) clearTimeout(startTimeout);
			unsubStarted();
			unsubResponse();
			unsubUpdate();
			try {
				onTerminalInput?.();
			} catch (error) {
				if (!isStaleExtensionContextError(error)) throw error;
			}
			signal?.removeEventListener("abort", onAbort);
			next();
		};
		onAbort = () => finish(() => reject(new Error("Slash subagent request canceled during session replacement or reload.")));
		startTimeout = setTimeout(() => {
			finish(() => reject(new Error(
				"Slash subagent bridge did not start within 15s. Ensure the extension is loaded correctly.",
			)));
		}, 15_000);

		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			pi.events.emit(SLASH_SUBAGENT_REQUEST_EVENT, { requestId, params, ctx });
		} catch (error) {
			if (isStaleExtensionContextError(error)) {
				finish(() => reject(error));
				return;
			}
			throw error;
		}

		// Bridge emits STARTED synchronously during REQUEST emit.
		// If not started, no bridge received the request.
		if (!started && done) return;
		if (!started) {
			finish(() => reject(new Error(
				"No slash subagent bridge responded. Ensure the subagent extension is loaded correctly.",
			)));
		}
	});
}

function extractSlashMessageText(content: string | Array<{ type?: string; text?: string }>): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function formatExportPathList(paths: string[]): string {
	return paths.map((file) => `- \`${file}\``).join("\n");
}

function collectResultPaths(results: SingleResult[], getPath: (result: SingleResult) => string | undefined): string[] {
	return results
		.map(getPath)
		.filter((file): file is string => typeof file === "string" && file.length > 0);
}

function buildSlashExportText(response: SlashSubagentResponse): string {
	const output = extractSlashMessageText(response.result.content) || response.errorText || "(no output)";
	const results = response.result.details?.results ?? [];
	const sessionFiles = collectResultPaths(results, (result) => result.sessionFile);
	const savedOutputs = collectResultPaths(results, (result) => result.savedOutputPath);
	const artifactOutputs = collectResultPaths(results, (result) => result.artifactPaths?.outputPath);
	const sections = ["## Subagent result", output];
	if (sessionFiles.length > 0) sections.push("## Child session exports", formatExportPathList(sessionFiles));
	if (savedOutputs.length > 0) sections.push("## Saved outputs", formatExportPathList(savedOutputs));
	if (artifactOutputs.length > 0) sections.push("## Artifact outputs", formatExportPathList(artifactOutputs));
	return sections.join("\n\n");
}

function persistSlashSessionSnapshot(ctx: ExtensionContext): void {
	try {
		if (!ctx.sessionManager) return;
		const sessionManager = ctx.sessionManager as typeof ctx.sessionManager & {
			_rewriteFile?: () => void;
			flushed?: boolean;
		};
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile || typeof sessionManager._rewriteFile !== "function") return;
		fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
		sessionManager._rewriteFile();
		sessionManager.flushed = true;
	} catch (error) {
		console.error("Failed to persist slash session snapshot for export:", error);
	}
}

async function runSlashSubagent(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	params: SubagentParamsLike,
	signal?: AbortSignal,
): Promise<void> {
	if (signal?.aborted) return;
	const initialHasUI = slashHasUI(ctx);
	if (initialHasUI === undefined) return;
	try {
		if (initialHasUI) ctx.ui.setToolsExpanded(false);
	} catch (error) {
		if (isStaleExtensionContextError(error)) return;
		throw error;
	}
	const requestId = randomUUID();
	const initialDetails = buildSlashInitialResult(requestId, params);
	const initialText = extractSlashMessageText(initialDetails.result.content) || "Running subagent...";
	try {
		pi.sendMessage({
			customType: SLASH_RESULT_TYPE,
			content: initialText,
			display: true,
			details: initialDetails,
		});
	} catch (error) {
		if (isStaleExtensionContextError(error)) return;
		throw error;
	}
	persistSlashSessionSnapshot(ctx);

	try {
		const response = await requestSlashRun(pi, ctx, requestId, params, signal);
		if (signal?.aborted) return;
		const hasUI = slashHasUI(ctx);
		if (hasUI === undefined) return;
		const finalDetails = finalizeSlashResult(response);
		pi.sendMessage({
			customType: SLASH_RESULT_TYPE,
			content: buildSlashExportText(response),
			display: !hasUI,
			details: finalDetails,
		});
		persistSlashSessionSnapshot(ctx);
		if (hasUI) {
			ctx.ui.setStatus("subagent-slash", undefined);
		}
		if (response.isError && hasUI) {
			ctx.ui.notify(response.errorText || "Subagent failed", "error");
		}
	} catch (error) {
		if (signal?.aborted || isStaleExtensionContextError(error)) return;
		const message = error instanceof Error ? error.message : String(error);
		const hasUI = slashHasUI(ctx);
		if (hasUI === undefined) return;
		const failedDetails = failSlashResult(requestId, params, message);
		pi.sendMessage({
			customType: SLASH_RESULT_TYPE,
			content: `## Subagent result\n\n${message}`,
			display: !hasUI,
			details: failedDetails,
		});
		persistSlashSessionSnapshot(ctx);
		if (hasUI) {
			ctx.ui.setStatus("subagent-slash", undefined);
		}
		if (message === "Cancelled") {
			if (hasUI) ctx.ui.notify("Cancelled", "warning");
			return;
		}
		if (hasUI) ctx.ui.notify(message, "error");
	}
}

function slashRunWorkflowScript(key: string, child: SubagentParamsLike): string {
	return `return runs.run(${JSON.stringify(key)}, ${JSON.stringify(child)})`;
}

type SlashCommand = Parameters<ExtensionAPI["registerCommand"]>[1];

function subagentsCommand(commands: ReadonlyMap<string, SlashCommand>): SlashCommand {
	const items = Array.from(commands, ([name, command]) => ({ value: name, label: name, description: command.description }));
	return {
		description: "Open the agent picker or type a space for subcommands",
		async getArgumentCompletions(prefix) {
			const input = prefix.trimStart();
			const separator = input.search(/\s/);
			if (separator < 0) {
				const matches = items.filter((item) => item.value.startsWith(input));
				// While a menu is open, Enter only inserts the selection; a name typed in full should run.
				return matches.length === 1 && matches[0]!.value === input ? null : matches;
			}
			const name = input.slice(0, separator);
			const args = input.slice(separator).trimStart();
			const matches = await commands.get(name)?.getArgumentCompletions?.(args);
			// Pi replaces the entire argument prefix, not just the last word.
			return matches?.map((item) => ({ ...item, value: `${name} ${item.value}` })) ?? null;
		},
		async handler(args, ctx) {
			const input = args.trim() || "admin";
			const name = input.split(/\s/, 1)[0]!;
			const command = commands.get(name);
			if (!command) {
				ctx.ui.notify(`Unknown /subagents command '${name}'. To manage an agent, use /subagents admin <agent>.`, "error");
				return;
			}
			await command.handler(input.slice(name.length).trimStart(), ctx);
		},
	};
}

export function registerSlashCommands(
	pi: ExtensionAPI,
	state: SubagentState,
	options: {
		watchdogCommand?: SlashCommand;
		fleetKeybindings?: FleetKeybindingsConfig;
		foregroundDetachShortcut?: string;
		/** disabledFeatures "workflow-scripts": /run launches its one child directly instead of through a script. */
		workflowScriptsDisabled?: boolean;
	} = {},
): { dispose: () => void } {
	let fleetOpen = false;
	let disposed = false;
	const pendingRequests = new Set<AbortController>();
	const runCommand = (ctx: ExtensionContext, params: SubagentParamsLike): Promise<void> => {
		if (disposed) return Promise.resolve();
		const controller = new AbortController();
		pendingRequests.add(controller);
		return runSlashSubagent(pi, ctx, params, controller.signal).finally(() => pendingRequests.delete(controller));
	};
	const launchCommand = (ctx: ExtensionContext, params: SubagentParamsLike): void => {
		void runCommand(ctx, params);
	};
	const showFleet = async (ctx: ExtensionContext) => {
		state.lastUiContext = ctx;
		if (!canRenderComponents(ctx)) {
			await runCommand(ctx, { action: "status", view: "fleet" });
			return;
		}
		if (fleetOpen) {
			ctx.ui.notify("Subagent fleet inspector is already open.", "info");
			return;
		}
		fleetOpen = true;
		try {
			const { openSubagentFleet } = await import("../tui/fleet.ts");
			await openSubagentFleet(ctx, state, { asyncDirRoot: DIRS.async, inspectorPlugins: () => getInspectorPlugins(pi), resultsDir: DIRS.results, fleetKeybindings: options.fleetKeybindings });
		} finally {
			fleetOpen = false;
		}
	};

	const commands = new Map<string, SlashCommand>();
	commands.set("admin", {
		description: "Inspect an agent or edit its model, thinking, or prompt",
		getArgumentCompletions: makeAgentCompletions(pi, state),
		handler: async (args, ctx) => {
			await openSubagentsAdmin(pi, ctx, args);
		},
	});

	pi.registerCommand("run", {
		description: "Run one subagent through a workflow script: /run agent[output=file] [task] [--bg] [--fork]",
		getArgumentCompletions: makeAgentCompletions(pi, state),
		handler: async (args, ctx) => {
			const { args: cleanedArgs, bg, fork } = extractExecutionFlags(args);
			const input = cleanedArgs.trim();
			const firstSpace = input.indexOf(" ");
			if (!input) { ctx.ui.notify("Usage: /run <agent> [task] [--bg] [--fork]", "error"); return; }
			const { name: agentName, config: inline } = parseAgentToken(firstSpace === -1 ? input : input.slice(0, firstSpace));
			const task = firstSpace === -1 ? "" : input.slice(firstSpace + 1).trim();

			if (!state.baseCwd) { ctx.ui.notify("Subagent session cwd is not initialized yet", "error"); return; }
			const discovered = discoverSlashAgents(pi, state.baseCwd, "both");
			const resolvedAgent = resolveDiscoveredAgent(agentName, discovered);
			if (resolvedAgent.diagnostic) {
				ctx.ui.notify(`Agent '${agentName}' has invalid configuration: ${resolvedAgent.diagnostic.error}`, "error");
				return;
			}
			if (resolvedAgent.error || !resolvedAgent.agent) {
				ctx.ui.notify(resolvedAgent.error ?? formatUnknownAgentError(agentName, discovered.unknownAgentDiagnosticContext), "error");
				return;
			}

			let finalTask = task;
			if (inline.reads && Array.isArray(inline.reads) && inline.reads.length > 0) {
				const existingReads = inline.reads.filter((read) => resolveExistingReadPaths([read], state.baseCwd).length > 0);
				if (existingReads.length > 0) finalTask = `[Read from: ${existingReads.join(", ")}]\n\n${finalTask}`;
			}
			const child: SubagentParamsLike = { agent: agentName, task: finalTask, agentScope: "both" };
			if (inline.output !== undefined) child.output = inline.output;
			if (inline.outputMode !== undefined) child.outputMode = inline.outputMode;
			if (inline.skill !== undefined) child.skill = inline.skill;
			if (inline.model) child.model = inline.model;
			if (fork) child.context = "fork";
			launchCommand(ctx, options.workflowScriptsDisabled ? { ...child, async: bg } : { workflowScript: slashRunWorkflowScript("run", child), async: bg });
		},
	});

	commands.set("fleet", {
		description: "Open the live subagent fleet inspector",
		handler: async (_args, ctx) => showFleet(ctx),
	});

	commands.set("cost", {
		description: "Show parent and subagent child usage cost for this session",
		handler: async (_args, ctx) => {
			sendSlashText(pi, formatSubagentCostReport(collectSubagentCost(ctx, state)));
		},
	});

	commands.set("doctor", {
		description: "Show subagent diagnostics",
		handler: async (_args, ctx) => {
			await runCommand(ctx, { action: "doctor" });
		},
	});

	pi.registerCommand("subagents-inspect-rpc", {
		description: "Host integration bridge: answer an async child inspection request with a correlated widget payload (no model turn)",
		handler: async (args, ctx) => {
			if (ctx.mode === "tui") {
				ctx.ui.notify(`Inspection replies are emitted only on RPC surfaces. Use /subagents fleet or ${toolCall("subagent_status", { view: "transcript" })} interactively.`, "info");
				return;
			}
			if (!ctx.hasUI) return;
			const reply = handleInspectRpcArgs(args, { state });
			// Emit-then-retract in one handler: stdio delivers the two widget
			// updates in order, the host buffers the payload by requestId, and
			// the dedicated key never accumulates visible state.
			ctx.ui.setWidget(INSPECT_WIDGET_KEY, encodeInspectReply(reply));
			ctx.ui.setWidget(INSPECT_WIDGET_KEY, undefined);
		},
	});

	commands.set("guide", {
		description: "Show a packaged subagents guide topic",
		getArgumentCompletions: (prefix) => prefix.includes(" ") ? null : SUBAGENT_GUIDE_TOPICS
			.filter((topic) => topic.startsWith(prefix))
			.map((topic) => ({ value: topic, label: topic })),
		handler: async (args, ctx) => {
			const topic = args.trim();
			if (topic.includes(" ")) {
				ctx.ui.notify("Usage: /subagents guide [topic]", "error");
				return;
			}
			await runCommand(ctx, { action: "guide", ...(topic ? { topic } : {}) });
		},
	});

	commands.set("refine", {
		description: "Generate a bounded project-local refinement overlay for one subagent",
		getArgumentCompletions: makeAgentCompletions(pi, state),
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts.length !== 1) {
				ctx.ui.notify("Usage: /subagents refine <agent>", "error");
				return;
			}
			await runCommand(ctx, { action: "refine", agent: parts[0] });
		},
	});

	const detachForegroundRun = (args: string, ctx: ExtensionContext): void => {
		const id = args.trim();
		let control: ReturnType<typeof selectForegroundDetachControl>;
		try {
			control = selectForegroundDetachControl(state, id);
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			return;
		}
		if (!control) {
			ctx.ui.notify(id ? `No active foreground run found for '${id}'.` : "No active foreground single-subagent run to detach.", "info");
			return;
		}
		if (control.mode !== "single") {
			ctx.ui.notify("/subagents detach currently supports single-subagent runs only.", "error");
			return;
		}
		if (!control.detach?.()) {
			ctx.ui.notify(`Foreground run ${control.runId} is not currently detachable.`, "info");
			return;
		}
		sendSlashText(pi, `Detached foreground run ${control.runId} without terminating its child. Use ${toolCall("subagent_status", { id: control.runId })} or ${toolCall("subagent_wait", { id: control.runId })} to recover the eventual result. This does not daemonize the process or guarantee survival across Pi reload/restart.`);
	};

	commands.set("detach", {
		description: "Detach the active foreground single-subagent run without terminating it",
		handler: async (args, ctx) => detachForegroundRun(args, ctx),
	});

	if (options.foregroundDetachShortcut) {
		pi.registerShortcut(options.foregroundDetachShortcut as KeyId, {
			description: "Detach the active foreground subagent and keep it running in the background",
			handler: async (ctx) => detachForegroundRun("", ctx),
		});
	}

	commands.set("stop", {
		description: "Stop a background run or one child: stop [run-id] [child-id]",
		handler: async (args, ctx) => {
			const [id, childId, ...extra] = args.trim().split(/\s+/).filter(Boolean);
			if (extra.length > 0) {
				sendSlashText(pi, "Usage: /subagents stop [run-id] [child-id]");
				return;
			}
			if (id) {
				await runCommand(ctx, childId ? { action: "stop", id, childId } : { action: "stop", id });
				return;
			}

			let targets: StopSelectorTarget[];
			try {
				targets = discoverStopTargets(ctx, state);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(message, "error");
				return;
			}
			if (!canRenderComponents(ctx)) {
				sendSlashText(pi, stopFallbackText(targets));
				return;
			}
			if (targets.length === 0) {
				ctx.ui.notify("No active current-session async runs or scheduled subagent runs to stop.", "info");
				return;
			}

			const result = await ctx.ui.custom<StopSelectorResult>(
				(tui, theme, _kb, done) => new SubagentsStopSelector(tui, theme, stopPickerTargets(targets), done),
				{ overlay: true, overlayOptions: { anchor: "center", width: 88, maxHeight: "80%" } },
			);
			if (!result?.confirmed || !result.target) return;
			if (result.target.kind === "all") {
				for (const id of result.target.ids) await runCommand(ctx, { action: "stop", id });
				return;
			}
			if (result.target.kind === "scheduled") {
				await runCommand(ctx, { action: "schedule.pause", id: result.target.id });
				return;
			}
			await runCommand(ctx, { action: "stop", id: result.target.id });
		},
	});

	commands.set("steer", {
		description: "Steer a background run or one child: steer <run-id> [--child <child-id>] <message>",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const usage = "Usage: /subagents steer <run-id> [--child <child-id>] <message>";
			const [id, ...rest] = tokens;
			if (!id || id.startsWith("--")) {
				sendSlashText(pi, usage);
				return;
			}
			// Only the optional child selector is parsed as a flag. Everything
			// after the run id (or selector) is free-form message text, including
			// a leading token such as `--verbose`.
			let childId: string | undefined;
			let messageStart = 0;
			if (rest[0] === "--child" && rest[1] && !rest[1].startsWith("--")) {
				childId = rest[1];
				messageStart = 2;
			}
			const message = rest.slice(messageStart).join(" ").trim();
			if (!message) {
				sendSlashText(pi, usage);
				return;
			}
			let targetId = id;
			let childIndex: number | undefined;
			if (childId !== undefined) {
				const sessionId = state.currentSessionId ?? ctx.sessionManager.getSessionId() ?? undefined;
				const run = listAsyncRuns(DIRS.async, {
					runId: id,
					states: ["queued", "running", "paused"],
					...(sessionId ? { sessionId } : {}),
				})[0];
				const status = run ? readStatus(run.asyncDir) : null;
				if (!run || !status) {
					sendSlashText(pi, `No current-session async run found for '${id}'.`);
					return;
				}
				const resolutionStatus = {
					...status,
					steps: status.steps?.map((step, index) => ({ ...step, children: run.steps[index]?.children ?? step.children })),
				};
				const resolution = resolveAsyncStatusChild(resolutionStatus, childId, { includeNested: true });
				if (!resolution.ok) {
					sendSlashText(pi, resolution.message);
					return;
				}
				if (resolution.child.nested) targetId = resolution.child.nested.id;
				else if (resolution.child.step.runId) targetId = resolution.child.step.runId;
				else childIndex = resolution.child.index;
			}
			await runCommand(ctx, {
				action: "steer",
				id: targetId,
				message,
				...(childIndex !== undefined ? { index: childIndex } : {}),
				// Host-style exact-child authority, matching the extension RPC
				// nonRecoveringSteer guarantee: never swap the addressed child for
				// a pause-and-revive replacement after a missed acknowledgment.
				steeringRecovery: false,
			});
		},
	});

	registerPromptWorkflowCommands({
		pi,
		run: async (params, ctx) => {
			launchCommand(ctx, params);
		},
	});

	commands.set("models", {
		description: "Show model mappings for discovered subagents",
		getArgumentCompletions: makeAgentCompletions(pi, state),
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed) {
				await runCommand(ctx, { action: "models" });
				return;
			}
			const parts = trimmed.split(/\s+/).filter(Boolean);
			if (parts.length !== 1) {
				ctx.ui.notify("Usage: /subagents models [agent-name]", "error");
				return;
			}
			await runCommand(ctx, { action: "models", agent: parts[0]! });
		},
	});

	commands.set("profiles", {
		description: "List saved subagent profiles",
		handler: async (_args, _ctx) => {
			const profiles = listSubagentProfiles();
			if (profiles.length === 0) {
				sendSlashText(pi, "Subagent profiles\n\nNo subagent profiles found in ~/.pi/agent/profiles/pi-subagents/");
				return;
			}
			sendSlashText(pi, `Subagent profiles\n\n${profiles.join("\n")}`);
		},
	});

	commands.set("load-profile", {
		description: "Load a subagent profile into ~/.pi/agent/settings.json",
		getArgumentCompletions: (prefix) => {
			if (prefix.includes(" ")) return null;
			return listSubagentProfiles()
				.filter((name) => name.startsWith(prefix))
				.map((name) => ({ value: name, label: name }));
		},
		handler: async (args, ctx) => {
			const parsed = parseSingleRequiredArg(args, "Usage: /subagents load-profile <name>");
			if (parsed.ok === false) {
				ctx.ui.notify(parsed.message, "error");
				return;
			}
			try {
				await withSlashStatus(ctx, `Loading profile ${parsed.value}…`, async () => {
					const { profile } = readSubagentProfile(parsed.value);
					const workerModel = getProfileWorkerModel(profile);
					const result = applySubagentProfile(parsed.value);
					const lines = [
						`Loaded subagent profile: ${parsed.value}`,
						`Profile: ${result.filePath}`,
						`Updated: ${result.settingsPath}`,
					];

					if (workerModel && typeof pi.setModel === "function" && typeof ctx.modelRegistry?.find === "function" && typeof ctx.modelRegistry?.getAvailable === "function") {
						const shouldSwitch = await ctx.ui.confirm(
							"",
							`Profile loaded. Also switch this session to the profile worker model?\n\n${workerModel}`,
						);
						if (shouldSwitch) {
							const modelInfo = findModelInfo(workerModel, ctx.modelRegistry.getAvailable().map(toModelInfo));
							const model = modelInfo ? ctx.modelRegistry.find(modelInfo.provider, modelInfo.id) : undefined;
							if (!modelInfo || !model) {
								lines.push(`Could not switch current session model: '${workerModel}' is not available in the current model registry.`);
							} else {
								const success = await pi.setModel(model);
								if (success) lines.push(`Current session model switched to: ${modelInfo.fullId}`);
								else lines.push(`Could not switch current session model to '${workerModel}': no API key or provider access is available.`);
							}
						}
					} else if (workerModel) {
						lines.push(`Profile worker model: ${workerModel}`);
					}

					sendSlashText(pi, lines.join("\n"));
				});
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	commands.set("refresh-provider-models", {
		description: "Refresh the cached model catalog for one provider",
		getArgumentCompletions: makeProviderCompletions(state),
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const force = /(?:^|\s)--force$/.test(trimmed) || /(?:^|\s)force$/.test(trimmed);
			const withoutForce = trimmed.replace(/(?:^|\s)(?:--force|force)$/, "").trim();
			const parsed = parseSingleRequiredArg(withoutForce, "Usage: /subagents refresh-provider-models <provider> [--force]");
			if (parsed.ok === false) {
				ctx.ui.notify(parsed.message, "error");
				return;
			}
			try {
				await withSlashStatus(ctx, `Refreshing provider models for ${parsed.value}…`, async () => {
					const result = await refreshProviderModelCatalog(pi, ctx, parsed.value, { force, maxAgeDays: DEFAULT_PROVIDER_MODELS_MAX_AGE_DAYS });
					const lines = [
						"Provider model catalog",
						`Provider: ${parsed.value}`,
						`Status: ${result.reused ? "fresh cache reused" : "refreshed"}`,
						`File: ${result.filePath}`,
						`Models: ${result.catalog.models.length}`,
						`Refreshed at: ${result.catalog.refreshedAt}`,
					];
					if (result.heuristicFallbackCount > 0) {
						lines.push(`Warning: ${result.heuristicFallbackCount} model${result.heuristicFallbackCount === 1 ? " was" : "s were"} classified with name heuristics fallback.`);
					}
					sendSlashText(pi, lines.join("\n"));
				});
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	commands.set("generate-profiles", {
		description: "Generate <provider>.quota and <provider>.quality subagent profiles",
		getArgumentCompletions: makeProviderCompletions(state),
		handler: async (args, ctx) => {
			const parsed = parseSingleRequiredArg(args, "Usage: /subagents generate-profiles <provider>");
			if (parsed.ok === false) {
				ctx.ui.notify(parsed.message, "error");
				return;
			}
			try {
				await withSlashStatus(ctx, `Generating profiles for ${parsed.value}…`, async () => {
					const result = await generateProfilesForProvider(pi, ctx, parsed.value, { maxAgeDays: DEFAULT_PROVIDER_MODELS_MAX_AGE_DAYS });
					const lines = [
						"Generated subagent profiles",
						`Provider: ${parsed.value}`,
						`Catalog: ${result.catalogPath}`,
						`Quota: ${result.quotaPath}`,
						`  cheap=${result.quotaModels.cheap}`,
						`  medium=${result.quotaModels.medium}`,
						`  strong=${result.quotaModels.strong}`,
						`Quality: ${result.qualityPath}`,
						`  cheap=${result.qualityModels.cheap}`,
						`  medium=${result.qualityModels.medium}`,
						`  strong=${result.qualityModels.strong}`,
					];
					if (result.selectedHeuristicFallbackCount > 0) {
						lines.push(`Warning: generated profiles depend on heuristic-only classification for ${result.selectedHeuristicFallbackCount} selected model${result.selectedHeuristicFallbackCount === 1 ? "" : "s"}.`);
					} else if (result.heuristicFallbackCount > 0) {
						lines.push(`Warning: provider catalog still contains ${result.heuristicFallbackCount} heuristic-classified model${result.heuristicFallbackCount === 1 ? "" : "s"}.`);
					}
					sendSlashText(pi, lines.join("\n"));
				});
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	commands.set("check-profile", {
		description: "Check whether a saved profile still points to usable models",
		getArgumentCompletions: (prefix) => {
			if (prefix.includes(" ")) return null;
			return listSubagentProfiles()
				.filter((name) => name.startsWith(prefix))
				.map((name) => ({ value: name, label: name }));
		},
		handler: async (args, ctx) => {
			const parsed = parseSingleRequiredArg(args, "Usage: /subagents check-profile <name>");
			if (parsed.ok === false) {
				ctx.ui.notify(parsed.message, "error");
				return;
			}
			try {
				await withSlashStatus(ctx, `Checking profile ${parsed.value}…`, async () => {
					const result = await checkSubagentProfile(pi, ctx, parsed.value);
					const lines = [
						"Subagent profile check",
						`Profile: ${result.profileName}`,
						`File: ${result.filePath}`,
						"",
						...result.results.map((entry) => `${entry.agent} → ${entry.model} — registry ${entry.inRegistry ? "ok" : "missing"}; probe ${entry.probe.status}${entry.probe.message ? ` (${entry.probe.message.split(/\r?\n/, 1)[0]})` : ""}`),
					];
					sendSlashText(pi, lines.join("\n"));
				});
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	if (options.watchdogCommand) commands.set("watchdog", options.watchdogCommand);
	pi.registerCommand("subagents", subagentsCommand(commands));

	return {
		dispose: () => {
			if (disposed) return;
			disposed = true;
			// A reload revokes the command context; do not let delayed responses
			// resume a command against the old Pi context.
			for (const controller of pendingRequests) controller.abort();
			pendingRequests.clear();
		},
	};
}
