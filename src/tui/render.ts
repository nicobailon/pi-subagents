import * as path from "node:path";
import { createHash } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { getMarkdownTheme, keyText, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { unresolvedChildWatchdogBlockers } from "../watchdog/child-status.ts";
import {
	type AgentProgress,
	type AsyncJobState,
	type AsyncJobStep,
	type AsyncParallelGroupStatus,
	type AsyncWidgetLayout,
	type Details,
	type HostStepState,
	type HostStepVerdict,
	type NestedRunSummary,
	type NestedStepSummary,
	type TokenUsage,
	type WorkflowGraphNode,
	type WorkflowNodeStatus,
	type MainWindowRendererConfig,
	type WorkflowPreflightLane,
	MAX_WIDGET_JOBS,
	WIDGET_ANIMATION_INTERVAL_MS,
	WIDGET_KEY,
} from "../shared/types.ts";
import { previewDisplayText, sanitizeDisplayText, truncateDisplayText } from "../shared/display-text.ts";
import { formatShortcutLabel } from "../shared/shortcuts.ts";
import { formatTokens, formatUsage, formatDuration, formatModelThinking, formatToolCall, shortenPath } from "../shared/formatters.ts";
import { formatTokenStat, formatToolUseStat, formatTurnWords, runFactParts } from "../shared/run-facts.ts";
import { getDisplayItems, getSingleResultOutput, PROMPT_REDACTED } from "../shared/utils.ts";
import { flatToLogicalStepIndex } from "../runs/background/parallel-groups.ts";
import { formatNestedAggregate } from "../runs/shared/nested-render.ts";
import { aggregateStepStatus, formatActivityAge, formatActivityLabel, formatAgentRunningLabel, formatParallelOutcome } from "../shared/status-format.ts";
import { contextModeBadge, contextModePrefix } from "../runs/shared/context-mode.ts";
import { shouldSuppressSingleStep, stripRepeatedAgentPrefix, withDuplicateLabelDiscriminators } from "./render-helpers.ts";
import { runningTone } from "./running-tone.ts";
import { childThinkingLevel, type ThinkingLevel } from "../shared/model-info.ts";
import { buildWorkflowChatProgressRows, type WorkflowChatProgressRow } from "../workflows/chat-progress.ts";
import { formatWorkflowPreflight, formatWorkflowPreflightPlanSummary, formatWorkflowPreflightWarningSummary, formatWorkflowPreflightWarnings } from "../workflows/workflow-preflight.ts";
import { encodeAsyncStatusSnapshotWidget } from "../runs/background/async-status-snapshot.ts";
import { projectAsyncWorkflowRows, workflowChildOwners, workflowOwnerRunId, type AsyncStatusWorkflowRow } from "../runs/shared/async-status-projection.ts";
import { hostStepReportName, hostStepVerdictLabel } from "../runs/shared/host-step-status.ts";
import { workflowGraphStageNodes } from "../runs/shared/workflow-graph.ts";
import { formatWorkflowChecklistBottleneck, formatWorkflowChecklistPhase, formatWorkflowChecklistSummary, projectWorkflowChecklist, type WorkflowChecklistItem, type WorkflowChecklistProjection, type WorkflowChecklistState, type WorkflowChecklistStep } from "../workflows/workflow-checklist.ts";

type Theme = ExtensionContext["ui"]["theme"];

interface WorkflowWidgetProjection {
	now: number;
	/** The session's directory (`ctx.cwd`). It is not `process.cwd()` after a resume from another project. */
	sessionCwd?: string;
	inlineFleetCovered?: boolean;
	children?: AsyncJobState[];
	materializedKeys?: Set<string>;
	stages: WorkflowGraphNode[];
	steps: AsyncJobStep[];
	stageProgress?: { total: number; current?: number };
	plannedKeys?: Set<string>;
	checklist?: WorkflowChecklistProjection;
}

type WorkflowWidgetProjectionLookup = (job: AsyncJobState) => WorkflowWidgetProjection;

interface MainWindowRenderLayout {
	horizontalSpacing: number;
	compactResultMaxLines?: number;
}

function resolveMainWindowRenderLayout(config?: MainWindowRendererConfig): MainWindowRenderLayout {
	return {
		horizontalSpacing: config?.horizontalSpacing ?? 2,
		...(config?.compactResultMaxLines !== undefined ? { compactResultMaxLines: config.compactResultMaxLines } : {}),
	};
}

function mainWindowIndent(layout: MainWindowRenderLayout, level: number): string {
	return " ".repeat(Math.max(0, layout.horizontalSpacing * level));
}

function capCompactMainWindowResult(component: Component, layout: MainWindowRenderLayout, theme: Theme, enabled: boolean): Component {
	const maxLines = layout.compactResultMaxLines;
	if (!enabled || maxLines === undefined) return component;
	const capped = new Container();
	capped.render = (width: number) => {
		const lines = component.render(width);
		if (lines.length <= maxLines) return lines;
		const visibleRows = maxLines === 1 ? 1 : maxLines - 1;
		const hiddenCount = lines.length - visibleRows;
		const hint = theme.fg("accent", `… ${hiddenCount} rows hidden · ${expandKeyHint("to expand")}`);
		if (maxLines === 1) return [truncLine(`${lines[0] ?? ""} ${hint}`, width)];
		return [...lines.slice(0, visibleRows), truncLine(hint, width)];
	};
	return capped;
}

const shortId = (value: unknown): string | undefined => typeof value === "string" ? value.slice(0, 8) : undefined;
const shortIds = (value: unknown): string | undefined => Array.isArray(value) ? value.map(shortId).filter(Boolean).join(", ") : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;
const named = (value: unknown, key: string): string | undefined => typeof value === "object" && value !== null ? text((value as Record<string, unknown>)[key]) : undefined;

// The field each subagent tool's call row shows after the tool name; a rare tool's op comes first.
const CALL_ROW_FIELDS: Record<string, (args: Record<string, unknown>) => Array<string | undefined>> = {
	subagent: (args) => {
		if (Array.isArray(args.tasks)) return [`parallel ×${args.tasks.length}`];
		const inline = named(args.agent, "name");
		return inline ? [inline, "(inline)"] : [text(args.agent) ?? "?"];
	},
	subagent_workflow: (args) => [text(args.file) ?? text(args.name) ?? (args.script !== undefined ? "(script)" : "(reply block)"), args.validate === true ? "validate" : undefined],
	subagent_agents: (args) => [text(args.agent) ?? (text(args.search) ? `search ${args.search}` : undefined)],
	subagent_status: (args) => [shortId(args.id), text(args.view)],
	subagent_steer: (args) => [shortId(args.id)],
	subagent_resume: (args) => [shortId(args.id)],
	subagent_stop: (args) => [args.interrupt === true ? "interrupt" : undefined, shortIds(args.ids)],
	subagent_wait: (args) => [shortId(args.id) ?? (args.all === true ? "all" : undefined)],
	subagent_reply: (args) => [shortId(args.replyTo)],
	subagent_schedule: (args) => [text(args.name) ?? shortId(args.id)],
	subagent_mission: (args) => [text(args.missionId) ?? named(args.mission, "title")],
	subagent_lane: (args) => [text(args.laneId)],
	subagent_worktree: (args) => [text(args.repo) ?? text(args.handoffPath)],
	subagent_agent_edit: (args) => [text(args.agent) ?? named(args.config, "name")],
	subagent_refine: (args) => [text(args.agent)],
	subagent_watchdog: (args) => [text(args.model) ?? text(args.scope)],
	subagent_inspector: (args) => [shortId(args.id)],
	subagent_project: (args) => [text(args.cwd)],
	subagent_spawn_budget: (args) => [typeof args.additional === "number" ? `+${args.additional}` : undefined],
	subagent_child_command: (args) => [shortId(args.id)],
	subagent_dismiss: (args) => [shortIds(args.ids)],
};

/** What a subagent tool's call row shows after its name: the op of a rare tool, then the field that tells calls apart. */
export function subagentToolCallFields(tool: string, args: Record<string, unknown>): string[] {
	return [text(args.op), ...(CALL_ROW_FIELDS[tool]?.(args) ?? [])].filter((field): field is string => field !== undefined);
}

export function expandKeyHint(action: string): string {
	// keyText is empty wherever Pi's app keybindings are not loaded (RPC, print mode), even when the key is bound.
	return `Press ${keyText("app.tools.expand") || "the expand key"} ${action}`;
}

export function liveDetailHintText(): string {
	return expandKeyHint("for live detail");
}

function workflowDetailHintText(): string {
	return expandKeyHint("for details");
}

function foregroundSingleHintText(shortcut?: string): string {
	if (!shortcut) return liveDetailHintText();
	const label = formatShortcutLabel(shortcut);
	return `${liveDetailHintText()} · ${label} to run in background`;
}

function getTermWidth(): number {
	return process.stdout.columns || 120;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ansiStylePattern = /\x1b\[[0-9;]*m/y;

/**
 * Truncate a line to maxWidth, preserving ANSI styling through the ellipsis.
 * 
 * pi-tui's truncateToWidth adds \x1b[0m before ellipsis which resets all styling,
 * causing background color bleed in the TUI. This implementation tracks active
 * ANSI styles and re-applies them before the ellipsis.
 * 
 * Uses Intl.Segmenter for proper Unicode/emoji handling (not char-by-char).
 */
export function truncLine(text: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(text) <= maxWidth) return text;

	const targetWidth = maxWidth - 1;
	let result = "";
	let currentWidth = 0;
	let activeStyles: string[] = [];
	let i = 0;

	while (i < text.length) {
		ansiStylePattern.lastIndex = i;
		const ansiMatch = ansiStylePattern.exec(text);
		if (ansiMatch) {
			const code = ansiMatch[0];
			result += code;

			if (code === "\x1b[0m" || code === "\x1b[m") {
				activeStyles = [];
			} else {
				activeStyles.push(code);
			}
			i += code.length;
			continue;
		}

		let end = text.indexOf("\x1b[", i);
		if (end === i) end = text.indexOf("\x1b[", i + 2);
		if (end === -1) end = text.length;
		const textPortion = text.slice(i, end);
		for (const seg of segmenter.segment(textPortion)) {
			const grapheme = seg.segment;
			const graphemeWidth = grapheme === "\x1b" ? 0 : visibleWidth(grapheme);

			if (currentWidth + graphemeWidth > targetWidth) {
				return result + activeStyles.join("") + "…";
			}

			result += grapheme;
			currentWidth += graphemeWidth;
		}
		i = end;
	}

	return result + activeStyles.join("") + "…";
}

function wrapPlainText(text: string, maxWidth: number): string[] {
	if (maxWidth <= 0) return [""];
	const lines: string[] = [];
	for (const rawLine of text.split("\n")) {
		if (rawLine.length === 0) {
			lines.push("");
			continue;
		}
		let current = "";
		let currentWidth = 0;
		for (const seg of segmenter.segment(rawLine)) {
			const grapheme = seg.segment;
			const graphemeWidth = visibleWidth(grapheme);
			if (graphemeWidth > maxWidth) continue;
			if (currentWidth > 0 && currentWidth + graphemeWidth > maxWidth) {
				lines.push(current);
				current = grapheme;
				currentWidth = graphemeWidth;
				continue;
			}
			current += grapheme;
			currentWidth += graphemeWidth;
		}
		lines.push(current);
	}
	return lines;
}

const RUNNING_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const STATIC_RUNNING_GLYPH = "●";

type ProgressSeedSource = Partial<Pick<AgentProgress, "index" | "toolCount" | "tokens" | "durationMs" | "lastActivityAt" | "currentToolStartedAt" | "turnCount">>;

function runningSeed(...values: Array<number | undefined>): number | undefined {
	let seed: number | undefined;
	for (const value of values) {
		if (value === undefined || !Number.isFinite(value)) continue;
		seed = (seed ?? 0) + Math.trunc(value);
	}
	return seed;
}

function runningGlyph(seed?: number): string {
	if (seed === undefined) return STATIC_RUNNING_GLYPH;
	return RUNNING_FRAMES[Math.abs(seed) % RUNNING_FRAMES.length]!;
}

function animatedSeed(seed: number | undefined, frame: number | undefined): number | undefined {
	if (frame === undefined) return seed;
	return (seed ?? 0) + frame;
}

function progressRunningSeed(progress: ProgressSeedSource | undefined): number | undefined {
	if (!progress) return undefined;
	return runningSeed(
		progress.index,
		progress.toolCount,
		progress.tokens,
		progress.durationMs,
		progress.lastActivityAt,
		progress.currentToolStartedAt,
		progress.turnCount,
	);
}

interface LegacyResultAnimationContext {
	state: { subagentResultAnimationTimer?: ReturnType<typeof setInterval> };
}

export function clearLegacyResultAnimationTimer(context: LegacyResultAnimationContext): void {
	const timer = context.state.subagentResultAnimationTimer;
	if (!timer) return;
	clearInterval(timer);
	context.state.subagentResultAnimationTimer = undefined;
}

function extractOutputTarget(task: string): string | undefined {
	const writeToMatch = task.match(/\[Write to:\s*([^\]\n]+)\]/i);
	if (writeToMatch?.[1]?.trim()) return writeToMatch[1].trim();
	const findingsMatch = task.match(/(?:Write your findings to(?: exactly this path)?|The runtime will persist it to exactly this path):\s*([^\r\n]+)/i);
	if (findingsMatch?.[1]?.trim()) return findingsMatch[1].trim();
	const outputMatch = task.match(/[Oo]utput(?:\s+to)?\s*:\s*(\S+)/i);
	if (outputMatch?.[1]?.trim()) return outputMatch[1].trim();
	return undefined;
}

function hasEmptyTextOutputWithoutOutputTarget(task: string, output: string): boolean {
	if (output.trim()) return false;
	return !extractOutputTarget(task);
}

function getToolCallLines(
	result: Pick<Details["results"][number], "messages" | "toolCalls">,
	expanded: boolean,
): string[] {
	if (result.messages) {
		return getDisplayItems(result.messages)
			.filter((item): item is { type: "tool"; name: string; args: Record<string, unknown> } => item.type === "tool")
			.map((item) => formatToolCall(item.name, item.args, expanded));
	}
	return result.toolCalls?.map((toolCall) => expanded ? toolCall.expandedText : toolCall.text) ?? [];
}

const ansiEscapePattern = /\x1b\[[0-9;]*m/g;
const noisyStatusPatterns = [
	/^(?:i|we)\s+(?:will|need|can|should|am|are)\b/i,
	/^i(?:'m|’m| am)\b/i,
	/\bso i (?:will|need|can)\b/i,
	/^(?:checking|fetching|reading|inspecting|verifying|collecting|confirming|polling)\b/i,
	/^(?:async\s+subagent\s+)?[\w.-]+\s*·\s*(?:step|agent)\s+\d+\/\d+\s*·/i,
	/^(?:Step|Agent)\s+\d+\/\d+:\s+[\w.-]+\s*·\s*(?:running|queued|pending|complete|completed)\b/i,
	/^(?:async\s+subagent\s+)?[\w.-]+(?:\s+\[(?:fresh|fork|mixed)\])?\s*·\s*(?:running|queued|pending|complete|completed|done)\b/i,
	/^Press\s+\S+\s+for\s+live\s+detail$/i,
	/^output:\s+.+\/async-subagent-runs\//i,
];
const liveOutputWordSignalPattern = /\b(?:access denied|denied|error|exception|fail(?:ed|ure)?|fatal|panic|rejected|timeout|timed out|unable|warning)\b/i;
const liveOutputCodeSignalPattern = /\bE[A-Z0-9_]{2,}\b/;

function oneLine(text: string): string {
	return text.replace(ansiEscapePattern, "").replace(/\s+/g, " ").trim();
}

const COMPACT_TASK_MAX_CHARS = 96;

/** Display label for a child run: the derived session name (agent + task
 *  excerpt) when the launcher provided one, else the bare agent name. */
function childDisplayName(result: { agent?: string; sessionName?: string } | undefined, fallback = "subagent"): string {
	return result?.sessionName?.trim() || result?.agent || fallback;
}

export function compactTaskText(task: string | undefined, label?: string): string | undefined {
	const taskText = task?.trim();
	const labelText = label?.trim();
	const normalizedTask = taskText && taskText !== PROMPT_REDACTED ? oneLine(taskText) : "";
	const normalizedLabel = labelText && labelText !== PROMPT_REDACTED ? oneLine(labelText) : "";
	const normalized = normalizedLabel && normalizedTask && normalizedLabel !== normalizedTask
		? `${normalizedLabel} — ${normalizedTask}`
		: normalizedLabel || normalizedTask;
	if (!normalized) return undefined;
	return previewDisplayText(normalized, COMPACT_TASK_MAX_CHARS);
}

const EXPANDED_TASK_MAX_LINES = 8;

/** Runs on every spinner frame, so the task is cut to what the line cap can show before any sanitizing or wrapping. */
function expandedTaskLines(task: string | undefined, label: string | undefined, width: number): string[] | undefined {
	const taskText = task?.trim();
	if (!taskText || taskText === PROMPT_REDACTED || width <= 0) return undefined;
	const shown = truncateDisplayText(taskText, EXPANDED_TASK_MAX_LINES * width);
	const labelText = label?.trim() && label.trim() !== PROMPT_REDACTED ? sanitizeDisplayText(label) : "";
	const head = labelText && labelText !== sanitizeDisplayText(shown) ? `${labelText} — ` : "";
	const lines: string[] = [];
	for (const rawLine of `task: ${head}${shown}`.split("\n")) {
		const content = sanitizeDisplayText(rawLine);
		if (!content) {
			if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
			continue;
		}
		const indent = rawLine.match(/^[ \t]*/)![0].replace(/\t/g, "  ").slice(0, Math.floor(width / 2));
		for (const part of wrapPlainText(content, width - indent.length)) lines.push(`${indent}${part}`);
		if (lines.length > EXPANDED_TASK_MAX_LINES) break;
	}
	if (lines.length <= EXPANDED_TASK_MAX_LINES && shown.length === taskText.length) return lines;
	return [...lines.slice(0, EXPANDED_TASK_MAX_LINES), "…"];
}

export interface AsyncLaneProjection {
	label?: string;
	role: string;
	phase?: string;
	state: AsyncJobState["status"] | AsyncJobStep["status"];
	gate?: string;
	next?: string;
	output?: string;
	workspace?: string;
	/** The run's cwd is the session's directory, so the row leaves `workspace:` out; set from the full paths, before any display bounding. */
	workspaceIsSessionDir?: true;
	ref: string;
	chips: string[];
}

const LANE_VALUE_MAX_CHARS = 48;

function boundedLaneValue(value: string | undefined, maxChars = LANE_VALUE_MAX_CHARS): string | undefined {
	if (!value?.trim() || value.trim() === PROMPT_REDACTED) return undefined;
	return previewDisplayText(oneLine(value), maxChars);
}

function workflowNodeStepStatus(status: WorkflowNodeStatus): AsyncJobStep["status"] {
	switch (status) {
		case "completed":
			return "completed";
		case "detached":
			return "paused";
		default:
			return status;
	}
}

function workflowNodeStatusLabel(status: WorkflowNodeStatus): string {
	switch (status) {
		case "completed":
			return "complete";
		case "detached":
			return "paused";
		default:
			return status;
	}
}

function workflowStepPriority(step: AsyncJobStep, currentNodeId?: string): number {
	const isCurrent = step.workflowKey === currentNodeId;
	if (step.status === "running" || (isCurrent && step.status !== "complete" && step.status !== "completed")) return 0;
	const gate = laneGate(step);
	if (
		step.status === "failed"
		|| step.status === "partial"
		|| step.status === "paused"
		|| step.status === "stopped"
		|| step.status === "rejected"
		|| step.toolBudgetBlocked === true
		|| step.turnBudgetExceeded === true
		|| step.activityState === "needs_attention"
		|| step.watchdog?.phase === "stale"
		|| unresolvedChildWatchdogBlockers(step.watchdog).length > 0
		|| gate !== undefined
	) return 1;
	if (step.status === "pending") return 2;
	return 3;
}

/** Merge materialized child rows with the planned workflow stages for rendering. */
function workflowWidgetSteps(job: AsyncJobState, planned = job.mode === "workflow" ? workflowGraphStageNodes(job.workflowGraph) : []): AsyncJobStep[] {
	const loaded = job.steps ?? [];
	if (planned.length === 0) return loaded;

	const loadedIndexesByKey = new Map<string, number[]>();
	for (const [index, step] of loaded.entries()) {
		if (!step.workflowKey) continue;
		const indexes = loadedIndexesByKey.get(step.workflowKey) ?? [];
		indexes.push(index);
		loadedIndexesByKey.set(step.workflowKey, indexes);
	}
	const consumed = new Set<number>();
	const entries: Array<{ step: AsyncJobStep; order: number }> = [];
	for (const [order, node] of planned.entries()) {
		const loadedIndex = loadedIndexesByKey.get(node.id)?.find((index) => !consumed.has(index));
		if (loadedIndex !== undefined) {
			consumed.add(loadedIndex);
			const loadedStep = loaded[loadedIndex]!;
			entries.push({
				step: {
					...loadedStep,
					index: node.flatIndex ?? loadedStep.index ?? order,
					agent: loadedStep.agent || node.agent || job.agents?.[0] || "workflow",
					phase: loadedStep.phase ?? node.phase,
					label: loadedStep.label ?? node.label,
					workflowKey: loadedStep.workflowKey ?? node.id,
					...(loadedStep.outputName === undefined && node.outputName !== undefined ? { outputName: node.outputName } : {}),
					...(loadedStep.structured === undefined && node.structured !== undefined ? { structured: node.structured } : {}),
					...(loadedStep.error === undefined && node.error !== undefined ? { error: node.error } : {}),
				},
				order,
			});
			continue;
		}
		entries.push({
			step: {
				index: node.flatIndex ?? order,
				agent: node.agent ?? job.agents?.[0] ?? "workflow",
				status: workflowNodeStepStatus(node.status),
				workflowKey: node.id,
				label: node.label,
				...(node.phase ? { phase: node.phase } : {}),
				...(node.outputName ? { outputName: node.outputName } : {}),
				...(node.structured !== undefined ? { structured: node.structured } : {}),
				...(node.error ? { error: node.error } : {}),
			},
			order,
		});
	}
	for (const [index, step] of loaded.entries()) {
		if (!consumed.has(index)) entries.push({ step, order: planned.length + index });
	}
	entries.sort((left, right) => workflowStepPriority(left.step, job.workflowGraph?.currentNodeId) - workflowStepPriority(right.step, job.workflowGraph?.currentNodeId) || left.order - right.order);
	return entries.map(({ step }) => step);
}

function workflowStageProgress(job: AsyncJobState, stages = job.mode === "workflow" ? workflowGraphStageNodes(job.workflowGraph) : []): { total: number; current?: number } | undefined {
	if (job.mode !== "workflow") return undefined;
	if (stages.length === 0) return undefined;
	const currentId = job.workflowGraph?.currentNodeId;
	const currentIndex = currentId ? stages.findIndex((stage) => stage.id === currentId) : -1;
	if (currentIndex >= 0 && stages[currentIndex]?.status !== "completed") return { total: stages.length, current: currentIndex };
	const runningIndex = stages.findIndex((stage) => stage.status === "running");
	if (runningIndex >= 0) return { total: stages.length, current: runningIndex };
	const indexedStage = job.currentStep !== undefined && job.currentStep >= 0 ? stages[job.currentStep] : undefined;
	if (indexedStage && indexedStage.status !== "completed") return { total: stages.length, current: job.currentStep };
	if (stages.every((stage) => stage.status === "completed")) return { total: stages.length, current: stages.length - 1 };
	return { total: stages.length };
}

function buildWorkflowWidgetProjection(job: AsyncJobState, now = Date.now()): WorkflowWidgetProjection {
	const stages = job.mode === "workflow" ? workflowGraphStageNodes(job.workflowGraph) : [];
	const stageProgress = workflowStageProgress(job, stages);
	const clock = job.status === "running" ? now : job.updatedAt;
	const loadedSteps = workflowWidgetSteps(job, stages);
	const steps = job.mode === "workflow" ? loadedSteps.map((step) => step.status === "running" && step.startedAt !== undefined && clock !== undefined
		? { ...step, durationMs: Math.max(0, clock - step.startedAt) } : step) : loadedSteps;
	const projection: WorkflowWidgetProjection = { stages, steps, now };
	if (stageProgress) projection.stageProgress = stageProgress;
	if (stages.length) projection.plannedKeys = new Set(stages.map((node) => node.id));
	if (job.mode === "workflow") {
		const checklist = projectWorkflowChecklist({
			graph: job.workflowGraph,
			steps: job.steps,
			hostSteps: job.hostSteps,
			preflight: job.preflight,
			trace: job.workflow?.trace,
			now: clock,
		});
		if (checklist.total > 0) projection.checklist = checklist;
	}
	return projection;
}

function workflowWidgetProjectionLookup(now = Date.now(), childrenByParent = new Map<string, AsyncJobState[]>(), sessionCwd?: string): WorkflowWidgetProjectionLookup {
	const projections = new WeakMap<AsyncJobState, WorkflowWidgetProjection>();
	return (job: AsyncJobState) => {
		const cached = projections.get(job);
		if (cached) return cached;
		const projection = buildWorkflowWidgetProjection(job, now);
		if (sessionCwd !== undefined) projection.sessionCwd = sessionCwd;
		const children = childrenByParent.get(job.asyncId);
		if (children?.length) {
			projection.children = children;
			projection.materializedKeys = new Set(children.flatMap((child) => [child.asyncId, ...(child.workflowKey ? [child.workflowKey] : [])]));
			for (const step of projection.steps) {
				if (step.runId && projection.materializedKeys.has(step.runId) && step.workflowKey) projection.materializedKeys.add(step.workflowKey);
			}
		}
		projections.set(job, projection);
		return projection;
	};
}

function laneStepForJob(job: AsyncJobState, steps = workflowWidgetSteps(job)): AsyncJobStep | undefined {
	if (steps.length === 0) return undefined;
	const graphCurrent = job.workflowGraph?.currentNodeId;
	if (graphCurrent) {
		const current = steps.find((step) => step.workflowKey === graphCurrent);
		if (current) return current;
	}
	if (job.currentStep !== undefined) {
		const current = steps[job.currentStep];
		if (current && (current.index === undefined || current.index === job.currentStep)) return current;
		// Active parallel groups retain flat indices while exposing only the group slice.
		const indexedCurrent = steps.find((step) => step.index === job.currentStep);
		if (indexedCurrent) return indexedCurrent;
		return steps[0];
	}
	return steps.find((step) => step.status === "running")
		?? steps.find((step) => step.status === "pending")
		?? steps.at(-1);
}

function laneTraceForJob(job: AsyncJobState): NonNullable<AsyncJobState["workflow"]>["trace"][number] | undefined {
	return Array.isArray(job.workflow?.trace) ? job.workflow.trace.at(-1) : undefined;
}

function laneGate(step: AsyncJobStep | undefined): string | undefined {
	const review = step?.review?.status ?? step?.acceptance?.reviewResult?.status;
	if (review === "blockers") return "review blockers";
	if (review === "review-required") return "review required";
	if (review === "reviewed") return "reviewed";
	const acceptance = step?.acceptance?.status;
	if (acceptance === "review-required") return "acceptance review";
	if (acceptance === "checked" || acceptance === "verified" || acceptance === "accepted") return "acceptance";
	return undefined;
}

function laneNextAction(state: AsyncLaneProjection["state"], step: AsyncJobStep | undefined, output: string | undefined, gate: string | undefined): string | undefined {
	if (unresolvedChildWatchdogBlockers(step?.watchdog).length > 0) return "resolve watchdog blockers";
	if (step?.watchdog?.phase === "stale") return "inspect stale state";
	if (step?.toolBudgetBlocked === true || step?.turnBudgetExceeded === true) return "inspect blocked state";
	if (gate === "review blockers") return "resolve review blockers";
	if (gate === "review required" || gate === "acceptance review") return "review output";
	if (step?.activityState === "needs_attention") return "inspect attention";
	if (state === "queued" || state === "pending") return "await launch";
	if (state === "failed" || state === "rejected") return "inspect failure";
	if (state === "partial") return "inspect partial state";
	if (state === "paused") return "inspect paused state";
	if (state === "stopped") return "inspect stopped state";
	if ((state === "complete" || state === "completed") && gate === "reviewed") return "ready";
	if ((state === "complete" || state === "completed") && output) return "inspect output";
	return undefined;
}

function isTerminalLaneState(state: AsyncJobState["status"]): boolean {
	return state !== "queued" && state !== "running";
}

/** Project already-loaded async status facts into one bounded, render-only lane row. */
export function projectAsyncLane(job: AsyncJobState, ...args: [selectedStep?: AsyncJobStep, sessionCwd?: string]): AsyncLaneProjection | undefined {
	const selectedStep = args.length === 0 ? laneStepForJob(job) : args[0];
	const sessionCwd = args[1];
	const trace = laneTraceForJob(job);
	const workspace = job.cwd ? boundedLaneValue(shortenPath(job.cwd)) : undefined;
	// Compare the unshortened paths: `workspace` is bounded to 48 chars, so two different long
	// directories can share a display value while only one of them is the session's own directory.
	const workspaceIsSessionDir = job.cwd !== undefined && sessionCwd !== undefined && shortenPath(job.cwd) === shortenPath(sessionCwd);
	const label = compactTaskText(selectedStep?.description, selectedStep?.label)
		?? boundedLaneValue(trace?.label)
		?? (workspace ? undefined : boundedLaneValue(selectedStep?.workflowKey ?? job.workflowKey));
	const role = boundedLaneValue(selectedStep?.agent ?? trace?.agent ?? job.agents?.[0] ?? widgetJobName(job), 32) ?? "subagent";
	const phase = boundedLaneValue(selectedStep?.phase ?? trace?.phase);
	const gate = laneGate(selectedStep);
	const output = boundedLaneValue(selectedStep?.outputName);
	const ref = boundedLaneValue(selectedStep?.workflowKey ?? job.workflowKey ?? job.asyncId.slice(0, 8), 24) ?? job.asyncId.slice(0, 8);
	const chips = [
		selectedStep?.context,
		selectedStep?.structured ? "structured" : undefined,
		selectedStep?.activityState === "active_long_running" ? "long-running" : undefined,
		selectedStep?.activityState === "needs_attention" ? "attention" : undefined,
		selectedStep?.watchdog?.phase === "stale" ? "stale" : undefined,
		unresolvedChildWatchdogBlockers(selectedStep?.watchdog).length > 0 ? `wd:${unresolvedChildWatchdogBlockers(selectedStep?.watchdog).length}` : undefined,
		selectedStep?.toolBudgetBlocked === true || selectedStep?.turnBudgetExceeded === true ? "blocked" : undefined,
	].filter((chip): chip is string => Boolean(chip));
	const state = isTerminalLaneState(job.status) ? job.status : selectedStep?.status ?? job.status;
	const next = laneNextAction(state, selectedStep, output, gate);
	if (!label && !phase && !gate && !output && !selectedStep?.workflowKey && !job.workflowKey && !trace?.label && !trace?.phase) return undefined;
	return { ...(label ? { label } : {}), role, ...(phase ? { phase } : {}), state, ...(gate ? { gate } : {}), ...(next ? { next } : {}), ...(output ? { output } : {}), ...(workspace ? { workspace } : {}), ...(workspaceIsSessionDir ? { workspaceIsSessionDir: true as const } : {}), ref, chips };
}

function laneStateLabel(state: AsyncLaneProjection["state"], theme: Theme): string {
	if (state === "running") return theme.fg("accent", "running");
	if (state === "queued" || state === "pending") return theme.fg("muted", state);
	if (state === "complete" || state === "completed") return theme.fg("success", "complete");
	if (state === "failed" || state === "rejected") return theme.fg("error", state === "rejected" ? "rejected" : "failed");
	return theme.fg("warning", state);
}

/** The lane's label, role and state, leaving out each one its row already shows; undefined when the row shows all of them. */
function formatLaneProjection(lane: AsyncLaneProjection, theme: Theme, header?: LaneRowHeader): string | undefined {
	const label = lane.label && rowShows(header?.text, lane.label) ? undefined : boundedLaneValue(lane.label, 56);
	const role = lane.role === header?.agent ? undefined : `role:${lane.role}`;
	const identity = [label, role].filter(Boolean).join(" · ");
	const state = lane.state === header?.state ? undefined : laneStateLabel(lane.state, theme);
	return [identity ? theme.bold(identity) : undefined, state].filter(Boolean).join(" · ") || undefined;
}

/**
 * A step row's label, cut so the badge and state after it (`after`) fit in `width`. The lane lines below compare against
 * the label as shown, so a cut label's text and agent come back there instead of being lost to truncation.
 */
function fitRowLabel(label: string, before: string, after: string, width: number): string {
	const room = width - visibleWidth(before) - visibleWidth(after);
	return visibleWidth(label) <= room ? label : truncLine(label, Math.max(8, room));
}

/** Whether `value` appears in the row's text as a whole term, so a label `Fix` doesn't match `Fixture`. */
function rowShows(text: string | undefined, value: string): boolean {
	if (!text || !value) return false;
	const term = /[\p{L}\p{N}_-]/u;
	for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
		if (!term.test(text[at - 1] ?? "") && !term.test(text[at + value.length] ?? "")) return true;
	}
	return false;
}

function formatLaneChip(chip: string, theme: Theme): string {
	const text = `[${chip}]`;
	if (chip === "blocked") return theme.fg("error", text);
	if (chip === "stale") return theme.fg("warning", text);
	return text;
}

/** What the row above a lane already shows, so the lane's lines don't repeat it. */
interface LaneRowHeader {
	/** The row's label, e.g. `Review #1610 (reviewer)`; a lane label inside it is not repeated. */
	text?: string;
	/** Set only when the row renders the agent as such, not when a task or session name merely mentions it. */
	agent?: string;
	/** Set only when the row shows the state in text or in a glyph that names it alone. */
	state?: AsyncLaneProjection["state"];
	/** Chip values the row already states: its context badge, or `long-running` when its activity text says so. */
	chips?: readonly (string | undefined)[];
}

function formatLaneProjectionDetails(lane: AsyncLaneProjection, theme: Theme, header?: LaneRowHeader): string | undefined {
	const details = [
		lane.phase ? `phase:${lane.phase}` : undefined,
		lane.gate ? `gate:${lane.gate}` : undefined,
		lane.next ? `next:${lane.next}` : undefined,
		lane.output ? `out:${lane.output}` : undefined,
		lane.workspace
			? (lane.workspaceIsSessionDir ? undefined : `workspace:${lane.workspace}`)
			: lane.ref ? `ref:${lane.ref}` : undefined,
	].filter(Boolean);
	const chips = lane.chips.filter((chip) => !header?.chips?.includes(chip)).map((chip) => formatLaneChip(chip, theme));
	return [...(details.length ? [theme.fg("dim", details.join(" · "))] : []), ...chips].join(" · ") || undefined;
}

function formatLaneProjectionLines(lane: AsyncLaneProjection, theme: Theme, indent: string, header?: LaneRowHeader): string[] {
	const details = formatLaneProjectionDetails(lane, theme, header);
	const identity = formatLaneProjection(lane, theme, header);
	if (!identity) return details ? [`${indent}${details}`] : [];
	return [
		`${indent}${identity}`,
		...(details ? [`${indent}  ${details}`] : []),
	];
}

function laneRenderKey(job: AsyncJobState, projection?: WorkflowWidgetProjection): unknown {
	const selectedStep = projection ? laneStepForJob(job, projection.steps) : laneStepForJob(job);
	const lane = projectAsyncLane(job, selectedStep);
	return lane ? [lane.label, lane.role, lane.phase, lane.state, lane.gate, lane.next, lane.output, lane.workspace, lane.ref, lane.chips] : undefined;
}

function widgetLaneDetailLines(job: AsyncJobState, theme: Theme, projection?: WorkflowWidgetProjection): string[] {
	if (job.steps?.length && (job.mode === "parallel" || job.mode === "chain")) return [];
	const selectedStep = projection ? laneStepForJob(job, projection.steps) : laneStepForJob(job);
	const lane = projectAsyncLane(job, selectedStep, projection?.sessionCwd);
	return lane ? formatLaneProjectionLines(lane, theme, "  ", jobRowHeader(job)) : [];
}

function workflowPreflightLines(job: AsyncJobState): string[] {
	if (job.mode !== "workflow" || !job.preflight) return [];
	return [
		...formatWorkflowPreflight(job.preflight, { indent: "  " }).split("\n"),
		...(job.workflow?.preflightWarnings ? formatWorkflowPreflightWarnings(job.workflow.preflightWarnings, { indent: "  " }).split("\n") : []),
	];
}

function workflowLabelForResult(details: Details, resultIndex: number): string | undefined {
	const flatIndex = foregroundResultIndex(details, resultIndex);
	const visit = (nodes: NonNullable<Details["workflowGraph"]>["nodes"]): string | undefined => {
		for (const node of nodes) {
			if (node.flatIndex === flatIndex && node.label.trim()) return node.label;
			const nested = node.children ? visit(node.children) : undefined;
			if (nested) return nested;
		}
		return undefined;
	};
	return details.workflowGraph ? visit(details.workflowGraph.nodes) : undefined;
}

function reportedProgressRow(progress: Pick<AgentProgress, "progressText" | "progressUpdatedAt">, theme: Theme, indent: string, width: number): string | undefined {
	const text = progress.progressText?.trim();
	if (!text) return undefined;
	let updated = "";
	if (progress.progressUpdatedAt !== undefined) {
		const age = formatActivityAge(Math.max(0, Date.now() - progress.progressUpdatedAt));
		updated = age === "now" ? " · updated now" : ` · updated ${age} ago`;
	}
	return truncLine(theme.fg("dim", `${indent}progress: ${sanitizeDisplayText(text)}${updated}`), width);
}

function foregroundProgressForResult(details: Details, resultIndex: number): AgentProgress | undefined {
	const result = details.results[resultIndex];
	if (result?.progress) return result.progress;
	const index = result?.index ?? resultIndex;
	const indexed = details.progress?.find((progress) => progress.index === index);
	if (indexed) return indexed;
	return result?.agent
		? details.progress?.find((progress) => progress.agent === result.agent && progress.status === "running")
		: undefined;
}

function foregroundResultIndex(details: Details, resultIndex: number): number {
	const result = details.results[resultIndex];
	if (typeof result?.index === "number") return result.index;
	return foregroundProgressForResult(details, resultIndex)?.index ?? resultIndex;
}

function foregroundResultDisplayName(
	details: Details,
	resultIndex: number,
	result: Details["results"][number] | undefined,
	fallback: string,
): string {
	const progress = foregroundProgressForResult(details, resultIndex);
	const agent = normalizedParallelDisplayText(result?.agent) ?? normalizedParallelDisplayText(progress?.agent);
	const workflowLabel = normalizedParallelDisplayText(workflowLabelForResult(details, resultIndex));
	if (workflowLabel) return compactTaskText(undefined, workflowLabel) ?? workflowLabel;

	const sessionName = normalizedParallelDisplayText(result?.sessionName) ?? normalizedParallelDisplayText(progress?.sessionName);
	if (sessionName) {
		const sessionTask = stripRepeatedAgentPrefix(sessionName, agent);
		if (sessionTask && sessionTask !== PROMPT_REDACTED && sessionTask.toLowerCase() !== agent?.toLowerCase()) {
			return compactTaskText(sessionTask) ?? sessionTask;
		}
	}

	return compactTaskText(result?.task) ?? compactTaskText(progress?.task) ?? agent ?? fallback;
}

function foregroundSingleDisplayName(result: Details["results"][number] | undefined): string {
	return normalizedParallelDisplayText(result?.agent)
		?? normalizedParallelDisplayText(result?.sessionName)
		?? compactTaskText(result?.task)
		?? "subagent";
}

function hasLiveOutputSignal(line: string): boolean {
	const clean = oneLine(line);
	return liveOutputWordSignalPattern.test(clean) || liveOutputCodeSignalPattern.test(clean);
}

function isNoisyStatusLine(line: string): boolean {
	const clean = oneLine(line);
	return clean.length > 0
		&& clean.length <= 240
		&& !hasLiveOutputSignal(clean)
		&& noisyStatusPatterns.some((pattern) => pattern.test(clean));
}

function latestActivityText(line: string): string {
	return oneLine(line)
		.replace(/^i (?:will|can|need to|am going to)\s+/i, "")
		.replace(/^i(?:'m|’m| am)\s+/i, "");
}

function progressUpdateSummary(lines: string[]): string {
	const counts = new Map<string, number>();
	for (const line of lines) counts.set(line.toLowerCase(), (counts.get(line.toLowerCase()) ?? 0) + 1);
	const exactRepeatCount = Math.max(...counts.values());
	const latest = latestActivityText(lines[lines.length - 1]!);
	const repeat = exactRepeatCount > 1 ? ` · repeated ${exactRepeatCount}×` : "";
	return `↻ ${lines.length} progress updates${repeat} · latest: ${latest}`;
}

function compactRecentOutputLines(recentOutput: string[] | undefined): string[] {
	const lines: string[] = [];
	const noisyLines: string[] = [];
	const otherLines: string[] = [];
	for (const rawLine of recentOutput ?? []) {
		const line = oneLine(rawLine);
		if (!line || line === "(running...)") continue;
		lines.push(line);
		(isNoisyStatusLine(line) ? noisyLines : otherLines).push(line);
	}
	if (noisyLines.length >= 4 && !otherLines.some(hasLiveOutputSignal)) {
		if (otherLines.length === 0) {
			return [
				progressUpdateSummary(noisyLines),
				"pattern: repeated short status lines",
			];
		}
		const visibleTail = otherLines.slice(-3);
		const hiddenSignals = otherLines.slice(0, -3).filter(hasLiveOutputSignal);
		return [
			progressUpdateSummary(noisyLines),
			...(hiddenSignals.length > 0 ? [`… ${hiddenSignals.length} older signal ${hiddenSignals.length === 1 ? "line" : "lines"}: ${hiddenSignals.at(-1)}`] : []),
			...visibleTail,
		].slice(0, 5);
	}
	if (lines.length <= 5) return lines;

	const tail = lines.slice(-5);
	const hiddenSignals = lines.slice(0, -5).filter(hasLiveOutputSignal);
	if (hiddenSignals.length === 0) return tail;
	return [
		`… ${hiddenSignals.length} older signal ${hiddenSignals.length === 1 ? "line" : "lines"}: ${hiddenSignals.at(-1)}`,
		...lines.slice(-4),
	];
}

function compactWorkflowError(error: string): string {
	const outputMatch = error.match(/(?:^|\n)Output:\s*([\s\S]+)/);
	if (!outputMatch) return oneLine(error);
	const prefix = oneLine(error.slice(0, outputMatch.index)).replace(/:$/, "") || "Failed";
	const outputLines = outputMatch[1]!.split(/\r?\n/).map(oneLine).filter(Boolean);
	const allOutputLinesAreNoisy = outputLines.length > 0 && outputLines.every(isNoisyStatusLine);
	const latest = outputLines.at(-1);
	return allOutputLinesAreNoisy && latest
		? `${prefix} · latest: ${latestActivityText(latest)}`
		: `${prefix} · ${oneLine(outputMatch[1] ?? "")}`;
}

const WORKFLOW_LIVE_ROW_LIMIT = 8;

function visibleWorkflowRows(rows: WorkflowChatProgressRow[]): { rows: WorkflowChatProgressRow[]; hiddenRows: number } {
	if (rows.length <= WORKFLOW_LIVE_ROW_LIMIT) return { rows, hiddenRows: 0 };
	const selected = new Set<string>();
	const add = (row: WorkflowChatProgressRow): void => {
		if (selected.size >= WORKFLOW_LIVE_ROW_LIMIT || selected.has(row.key)) return;
		selected.add(row.key);
	};
	for (const row of [...rows].reverse()) {
		if (row.state === "failed" || row.state === "detached") add(row);
	}
	for (const row of [...rows].reverse()) add(row);
	return {
		rows: rows.filter((row) => selected.has(row.key)),
		hiddenRows: rows.length - selected.size,
	};
}

/**
 * Lines for at most `cap` rows: every unfinished row plus the newest finished ones, in order, with the
 * older finished rows folded into one line, because live widgets list rows oldest first. When unfinished
 * rows alone fill `cap`, only they are returned, possibly more than `cap`.
 */
function foldEarlierDoneLines<T extends { state: string }>(rows: readonly T[], cap: number, line: (row: T) => string, foldLine: (hidden: number) => string): string[] {
	if (rows.length <= cap) return rows.map(line);
	const unfinished = rows.filter((row) => row.state !== "complete");
	if (unfinished.length >= cap) return unfinished.map(line);
	// rows.length > cap, so at least two rows fold into the one line.
	const hidden = rows.length - cap + 1;
	const lines: string[] = [];
	let skipped = 0;
	for (const row of rows) {
		if (skipped < hidden && row.state === "complete") {
			if (++skipped === hidden) lines.push(foldLine(hidden));
			continue;
		}
		lines.push(line(row));
	}
	return lines;
}

function snapshotNowForProgress(progress: Pick<AgentProgress, "currentToolStartedAt" | "durationMs" | "lastActivityAt">): number | undefined {
	if (progress.currentToolStartedAt !== undefined && progress.durationMs !== undefined) return progress.currentToolStartedAt + progress.durationMs;
	return progress.lastActivityAt;
}

function renderToolArgsPreview(value: string, maxLength: number, expanded: boolean): string {
	const normalized = sanitizeDisplayText(value);
	if (expanded || normalized.length <= maxLength) return normalized;
	return `${truncateDisplayText(normalized, maxLength)}...`;
}

function formatCurrentToolLine(
	progress: Pick<AgentProgress, "currentTool" | "currentToolArgs" | "currentToolStartedAt">,
	availableWidth: number,
	expanded: boolean,
	snapshotNow?: number,
): string | undefined {
	if (!progress.currentTool) return undefined;
	const maxToolArgsLen = Math.max(50, availableWidth - 20);
	const toolArgsPreview = progress.currentToolArgs
		? renderToolArgsPreview(progress.currentToolArgs, maxToolArgsLen, expanded)
		: "";
	const durationSuffix = progress.currentToolStartedAt !== undefined && snapshotNow !== undefined
		? ` | ${formatDuration(Math.max(0, snapshotNow - progress.currentToolStartedAt))}`
		: "";
	return toolArgsPreview
		? `${progress.currentTool}: ${toolArgsPreview}${durationSuffix}`
		: `${progress.currentTool}${durationSuffix}`;
}

function buildLiveStatusLine(progress: Pick<AgentProgress, "activityState" | "lastActivityAt">, snapshotNow?: number): string | undefined {
	if (progress.lastActivityAt !== undefined && snapshotNow !== undefined) return formatActivityLabel(progress.lastActivityAt, progress.activityState, snapshotNow);
	if (progress.activityState === "needs_attention") return "needs attention";
	if (progress.activityState === "active_long_running") return "active but long-running";
	if (progress.lastActivityAt !== undefined) return "active";
	return undefined;
}

function themeBold(theme: Theme, text: string): string {
	return ((theme as { bold?: (value: string) => string }).bold?.(text)) ?? text;
}

function statJoin(theme: Theme, parts: string[]): string {
	return parts.filter(Boolean).map((part) => theme.fg("dim", part)).join(` ${theme.fg("dim", "·")} `);
}

function formatTotalCostStat(totalCost: Details["totalCost"] | undefined): string {
	if (!totalCost || (totalCost.inputTokens === 0 && totalCost.outputTokens === 0 && totalCost.costUsd === 0)) return "";
	const parts: string[] = [];
	if (totalCost.inputTokens) parts.push(`in:${formatTokens(totalCost.inputTokens)}`);
	if (totalCost.outputTokens) parts.push(`out:${formatTokens(totalCost.outputTokens)}`);
	if (totalCost.costUsd) parts.push(`$${totalCost.costUsd.toFixed(4)}`);
	return parts.join(" ");
}

function formatProgressStats(theme: Theme, progress: Pick<AgentProgress, "toolCount" | "tokens" | "durationMs"> & { window?: number; windowPeak?: number } | undefined, includeDuration = true, turns?: number): string {
	if (!progress) return turns !== undefined ? statJoin(theme, runFactParts({ turns })) : "";
	return statJoin(theme, runFactParts({ turns, tools: progress.toolCount, tokens: progressTokens(progress), durationMs: includeDuration ? progress.durationMs : undefined }));
}

/** A progress snapshot's turn count; a terminal `ProgressSummary` does not carry one. */
function progressTurns(progress: object | undefined): number | undefined {
	return progress && "turnCount" in progress && typeof progress.turnCount === "number" ? progress.turnCount : undefined;
}

/** A progress snapshot's tokens as a `TokenUsage` while its window is known, so the row can say `18k window · 1.1k spent`. */
function progressTokens(progress: { tokens?: number; window?: number; windowPeak?: number }): TokenUsage | number | undefined {
	if (progress.tokens === undefined) return undefined;
	if (progress.window === undefined) return progress.tokens;
	return { input: 0, output: 0, total: progress.tokens, window: progress.window, ...(progress.windowPeak !== undefined ? { windowPeak: progress.windowPeak } : {}) };
}

function firstOutputLine(text: string): string {
	return text.split("\n").find((line) => line.trim())?.trim() ?? "";
}

function resultStatusLine(result: Details["results"][number], output: string): string {
	if (result.detached) return result.detachedReason ? `Detached: ${result.detachedReason}` : "Detached";
	if (result.stopped) return "Stopped";
	if (result.interrupted) return "Paused";
	if (result.exitCode !== 0) return `Error: ${result.error ?? (firstOutputLine(output) || `exit ${result.exitCode}`)}`;
	if (result.acceptance?.status && result.acceptance.status !== "not-required") return `Done · acceptance: ${result.acceptance.status}`;
	if (hasEmptyTextOutputWithoutOutputTarget(result.task, output)) return "Done (no text output)";
	return "Done";
}

type ResultPresentation = {
	glyph: string;
	label: "running" | "detached" | "stopped" | "paused" | "failed" | "partial" | "completed";
	tone: "accent" | "warning" | "error" | "success";
	/** Recorded thinking level of the one child a running presentation stands for. */
	thinking?: ThinkingLevel;
};

function semanticResultPresentation(input: {
	running?: boolean;
	detached?: boolean;
	stopped?: boolean;
	interrupted?: boolean;
	failed?: boolean;
	partial?: boolean;
	completedWithoutOutput?: boolean;
	seed?: number;
	frame?: number;
	thinking?: ThinkingLevel;
}): ResultPresentation {
	if (input.running) {
		const glyph = input.frame !== undefined ? runningGlyph((input.seed ?? 0) + input.frame) : runningGlyph(input.seed);
		return { glyph, label: "running", tone: "accent", ...(input.thinking ? { thinking: input.thinking } : {}) };
	}
	if (input.detached) return { glyph: "■", label: "detached", tone: "warning" };
	if (input.stopped) return { glyph: "■", label: "stopped", tone: "warning" };
	if (input.interrupted) return { glyph: "■", label: "paused", tone: "warning" };
	if (input.failed) return { glyph: "✗", label: "failed", tone: "error" };
	if (input.partial) return { glyph: "■", label: "partial", tone: "warning" };
	return { glyph: "✓", label: "completed", tone: input.completedWithoutOutput ? "warning" : "success" };
}

function hasTerminalResultFlag(result: Details["results"][number]): boolean {
	return Boolean(result.detached || result.stopped || result.interrupted);
}

function hasTerminalResult(result: Details["results"][number]): boolean {
	if (hasTerminalResultFlag(result)) return true;
	const status = result.progress?.status;
	if (status === "running" || status === "pending") return false;
	return result.exitCode !== undefined;
}

function isResultRunning(result: Details["results"][number], status = result.progress?.status): boolean {
	return status === "running" && !hasTerminalResultFlag(result);
}

function detailsHaveRunningResult(details: Details): boolean {
	return details.progress?.some((progress) => {
		if (progress.status !== "running") return false;
		const result = details.results.find((entry) => entry.progress?.index === progress.index) ?? details.results[progress.index];
		return !result || !hasTerminalResultFlag(result);
	})
		|| details.results.some((result) => isResultRunning(result))
		|| workflowGraphHasStatus(details, ["running"]);
}

function resultPresentation(result: Details["results"][number], output: string, running = isResultRunning(result), seed = progressRunningSeed(result.progress ?? result.progressSummary), frame?: number): ResultPresentation {
	return semanticResultPresentation({
		running,
		detached: result.detached,
		stopped: result.stopped,
		interrupted: result.interrupted,
		failed: result.exitCode !== 0,
		completedWithoutOutput: hasEmptyTextOutputWithoutOutputTarget(result.task, output),
		seed,
		frame,
		thinking: childThinkingLevel(result, result.progress),
	});
}

function presentationTone(presentation: ResultPresentation, theme: Theme): (text: string) => string {
	return presentation.label === "running" ? runningTone(theme, presentation.thinking) : (text) => theme.fg(presentation.tone, text);
}

function resultGlyph(result: Details["results"][number], output: string, theme: Theme, running = isResultRunning(result), seed = progressRunningSeed(result.progress ?? result.progressSummary), frame?: number): string {
	const presentation = resultPresentation(result, output, running, seed, frame);
	return presentationTone(presentation, theme)(presentation.glyph);
}

function styledResultPresentation(presentation: ResultPresentation, theme: Theme): { glyph: string; label: string } {
	const tone = presentationTone(presentation, theme);
	return {
		glyph: tone(presentation.glyph),
		label: tone(presentation.label),
	};
}

function compactCurrentActivity(progress: AgentProgress): string {
	const snapshotNow = snapshotNowForProgress(progress);
	return formatCurrentToolLine(progress, getTermWidth() - 4, false, snapshotNow) ?? buildLiveStatusLine(progress, snapshotNow) ?? "thinking…";
}

function textDigest(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function displayTextRenderKey(text: string): unknown[] {
	const normalized = sanitizeDisplayText(text);
	return [normalized.length, textDigest(normalized)];
}

function expandedStepActivityRenderKey(step: AsyncJobStep): unknown[] {
	return [
		step.recentTools?.slice(-3).map((tool) => [tool.tool, displayTextRenderKey(tool.args), tool.endMs]),
		compactRecentOutputLines(step.recentOutput).map(displayTextRenderKey),
	];
}

function widgetStepRenderKey(step: AsyncJobStep, index: number, expanded = false): unknown[] {
	return [
		step.index ?? index,
		step.agent,
		step.sessionName,
		step.workflowKey,
		step.phase,
		step.label,
		step.progressText,
		step.progressUpdatedAt,
		step.status,
		step.activityState,
		step.lastActivityAt,
		step.currentTool,
		step.currentToolArgs,
		step.currentToolStartedAt,
		step.currentPath,
		step.turnCount,
		step.toolCount,
		step.startedAt,
		step.endedAt,
		step.durationMs,
		step.tokens?.total,
		step.model,
		step.thinking,
		step.context,
		step.description,
		step.outputName,
		step.structured,
		step.acceptance?.status,
		step.acceptance?.reviewResult?.status,
		step.review?.status,
		step.toolBudgetBlocked,
		step.turnBudgetExceeded,
		step.timedOut,
		step.stopped,
		step.execution?.status,
		step.execution?.error,
		step.execution?.timedOut,
		step.execution?.interrupted,
		step.execution?.stopped,
		step.execution?.detached,
		step.watchdog?.phase,
		unresolvedChildWatchdogBlockers(step.watchdog).length,
		step.error,
		expanded ? expandedStepActivityRenderKey(step) : undefined,
		nestedRenderKey(step.children, expanded),
	];
}

function nestedRenderKey(children: NestedRunSummary[] | undefined, expanded = false): unknown[] {
	return (children ?? []).map((child) => [
		child.id,
		child.state,
		child.agent,
		child.sessionName,
		child.model,
		child.thinking,
		child.activityState,
		child.lastActivityAt,
		child.currentTool,
		child.currentToolStartedAt,
		child.currentPath,
		child.turnCount,
		child.toolCount,
		child.startedAt,
		child.endedAt,
		child.lastUpdate,
		child.error,
		child.totalTokens?.total,
		child.steps?.map((step, index) => widgetStepRenderKey({ ...step, agent: step.agent, status: step.status }, index, expanded)),
		nestedRenderKey(child.children, expanded),
	]);
}

function hostStepRenderKey(row: AsyncStatusWorkflowRow): unknown[] {
	return [
		row.kind,
		row.name,
		row.state,
		row.provider,
		row.role,
		row.verdict,
		row.reasonCode,
		row.detail,
		row.target,
		row.freshness,
		row.reportPath,
	];
}

export function widgetRenderKey(job: AsyncJobState, expanded = false): string {
	const projection = buildWorkflowWidgetProjection(job, job.updatedAt ?? 0);
	return JSON.stringify({
		asyncDir: job.asyncDir,
		parentWorkflowRunId: job.parentWorkflowRunId,
		workflowKey: job.workflowKey,
		status: job.status,
		description: job.mode === "workflow" ? job.description : undefined,
		activityState: job.activityState,
		lastActivityAt: job.lastActivityAt,
		currentTool: job.currentTool,
		currentToolStartedAt: job.currentToolStartedAt,
		currentPath: job.currentPath,
		turnCount: job.turnCount,
		toolCount: job.toolCount,
		mode: job.mode,
		agents: job.agents,
		currentStep: job.currentStep,
		chainStepCount: job.chainStepCount,
		parallelGroups: job.parallelGroups,
		workflowHostSteps: projectAsyncWorkflowRows([], job.hostSteps).map(hostStepRenderKey),
		workflowGraph: job.mode === "workflow" && job.workflowGraph ? {
			currentNodeId: job.workflowGraph.currentNodeId,
			stages: projection.stages.map((node) => [node.id, node.status, node.agent, node.phase, node.label, node.flatIndex, node.outputName, node.structured, node.error]),
		} : undefined,
		preflight: expanded ? job.preflight : job.preflight?.lanes.map((lane) => [lane.key, lane.mode, lane.decision, lane.claims, lane.expectedOutput]),
		preflightWarnings: expanded ? job.workflow?.preflightWarnings : undefined,
		checklist: projection.checklist ? {
			total: projection.checklist.total,
			done: projection.checklist.done,
			running: projection.checklist.running,
			queued: projection.checklist.queued,
			blocked: projection.checklist.blocked,
			failed: projection.checklist.failed,
			phases: projection.checklist.phases.map((phase) => [phase.key, phase.state, phase.done, phase.total, phase.running, phase.queued, phase.blocked, phase.failed, phase.paused, phase.stopped, phase.items.map((item) => [item.key, item.label, item.agent, item.state, item.preflight?.key, item.preflight?.mode, item.preflight?.decision, item.preflight?.claims, item.preflight?.expectedOutput, item.currentTool, item.currentPath, item.durationMs, item.toolCount, item.error])]),
		} : undefined,
		steps: job.steps?.map((step, index) => widgetStepRenderKey(step, index, expanded)),
		nestedChildren: nestedRenderKey(job.nestedChildren, expanded),
		lane: laneRenderKey(job, projection),
		stepsTotal: job.stepsTotal,
		runningSteps: job.runningSteps,
		completedSteps: job.completedSteps,
		activeParallelGroup: job.activeParallelGroup,
		startedAt: job.startedAt,
		updatedAt: job.updatedAt,
		timedOut: job.timedOut,
		stopped: job.stopped,
		totalTokens: job.totalTokens,
	});
}

function formatWidgetAgents(agents: string[]): string {
	const distinct = [...new Set(agents)];
	if (distinct.length === 1 && agents.length > 1) return `${distinct[0]} ×${agents.length}`;
	if (agents.length > 3) return `${agents.slice(0, 2).join(", ")} +${agents.length - 2} more`;
	return agents.join(", ");
}

function widgetJobName(job: AsyncJobState): string {
	if (job.mode === "parallel") return "parallel";
	if (job.mode === "chain") return "chain";
	if (job.mode === "single" && job.agents?.length === 1) return job.agents[0]!;
	if (job.agents?.length) return formatWidgetAgents(job.agents);
	return job.mode ?? "subagent";
}

function isSingleChildAsyncJob(job: AsyncJobState): boolean {
	return job.mode === "single"
		&& job.steps?.length === 1
		&& shouldSuppressSingleStep(job.chainStepCount, job.stepsTotal);
}

function isCompletedWidgetStepStatus(status: AsyncJobStep["status"]): boolean {
	return status === "complete" || status === "completed";
}

function singleChildAgentName(job: AsyncJobState, step: AsyncJobStep): string {
	return job.agents?.length === 1 ? job.agents[0]! : step.agent || widgetJobName(job);
}

function hasSingleChildDetailEvidence(job: AsyncJobState, step: AsyncJobStep): boolean {
	return Boolean(
		step.error?.trim()
		|| step.execution?.error?.trim()
		|| step.phase?.trim()
		|| step.label?.trim()
		|| step.workflowKey?.trim()
		|| step.outputName?.trim()
		|| step.lane
		|| job.workflowKey?.trim()
		|| job.lane
		|| laneTraceForJob(job)?.phase?.trim()
		|| laneTraceForJob(job)?.label?.trim()
		|| step.timedOut
		|| step.stopped
		|| step.execution?.timedOut
		|| step.execution?.interrupted
		|| step.execution?.stopped
		|| step.execution?.detached
		|| job.timedOut
		|| job.stopped
		|| ["failed", "partial", "paused", "stopped", "detached"].includes(step.execution?.status ?? "")
		|| step.acceptance?.status === "rejected"
		|| step.acceptance?.reviewResult?.status === "blockers"
		|| step.review?.status === "blockers",
	);
}

function shouldCollapseSingleChildDetails(job: AsyncJobState, step: AsyncJobStep): boolean {
	if (!isSingleChildAsyncJob(job) || hasSingleChildDetailEvidence(job, step)) return false;
	if (job.status === "running") return step.status === "running";
	if (job.status === "complete") return isCompletedWidgetStepStatus(step.status);
	return false;
}

/** A child's task in one line: its label and task, else its session name without the repeated agent name. */
export function stepTaskSummary(step: { description?: string; label?: string; sessionName?: string }, agentName: string | undefined): string | undefined {
	const task = compactTaskText(step.description, step.label);
	if (task) return task;
	const sessionName = step.sessionName?.trim();
	if (!sessionName) return undefined;
	const sessionTask = stripRepeatedAgentPrefix(sessionName, agentName);
	return sessionTask === agentName ? undefined : compactTaskText(sessionTask);
}

/**
 * What a job's row and its `widgetActivity` line print: agent name, context badge and activity. The row has no state text,
 * and its glyph names only `running` on its own (failed, partial and rejected share `✗`), so other states stay in the lane line.
 */
function jobRowHeader(job: AsyncJobState): LaneRowHeader {
	return {
		agent: widgetJobName(job),
		...(job.status === "running" ? { state: job.status } : {}),
		chips: [job.context, job.activityState === "active_long_running" ? "long-running" : undefined],
	};
}

/** Tool uses, tokens and turns are left out: every row this line goes under states them in `widgetStats`. */
function widgetActivity(job: AsyncJobState): string {
	const facts: string[] = [];
	if (job.currentTool && job.currentToolStartedAt !== undefined && job.updatedAt !== undefined) facts.push(`${job.currentTool} ${formatDuration(Math.max(0, job.updatedAt - job.currentToolStartedAt))}`);
	else if (job.currentTool) facts.push(job.currentTool);
	if (job.currentPath) facts.push(shortenPath(job.currentPath));
	const activity = buildLiveStatusLine(job, job.updatedAt);
	if (activity && facts.length) return `${activity} · ${facts.join(" · ")}`;
	if (activity) return activity;
	if (facts.length) return facts.join(" · ");
	if (job.status === "running") return "thinking…";
	if (job.status === "queued") return "queued…";
	if (job.status === "paused") return "Paused";
	if (job.status === "stopped") return "Stopped";
	if (job.status === "partial") return "Partial";
	if (job.status === "failed") return "Failed";
	return "Done";
}

function widgetStepRunningSeed(step: NonNullable<AsyncJobState["steps"]>[number], fallbackIndex?: number): number | undefined {
	return runningSeed(
		fallbackIndex,
		step.index,
		step.toolCount,
		step.turnCount,
		step.tokens?.total,
		step.lastActivityAt,
		step.currentToolStartedAt,
		step.durationMs,
	);
}

function widgetStepsRunningSeed(steps: Array<NonNullable<AsyncJobState["steps"]>[number]> | undefined): number | undefined {
	let seed: number | undefined;
	for (const [index, step] of (steps ?? []).entries()) seed = runningSeed(seed, widgetStepRunningSeed(step, index));
	return seed;
}

function widgetJobRunningSeed(job: AsyncJobState): number | undefined {
	return runningSeed(
		job.updatedAt,
		job.lastActivityAt,
		job.toolCount,
		job.turnCount,
		job.totalTokens?.total,
		job.currentStep,
		job.runningSteps,
		job.completedSteps,
		widgetStepsRunningSeed(job.steps),
	);
}

function widgetJobsRunningSeed(jobs: AsyncJobState[]): number | undefined {
	let seed: number | undefined;
	for (const job of jobs) seed = runningSeed(seed, widgetJobRunningSeed(job));
	return seed;
}

function activeHeaderTone(theme: Theme, hasActive: boolean): (text: string) => string {
	return hasActive ? runningTone(theme) : (text) => theme.fg("dim", text);
}

function widgetStatusGlyph(job: AsyncJobState, theme: Theme, frame?: number): string {
	if (job.status === "running") return runningTone(theme, job.mode === "single" ? childThinkingLevel(job.steps?.[0]) : undefined)(runningGlyph(animatedSeed(widgetJobRunningSeed(job), frame)));
	if (job.status === "queued") return theme.fg("muted", "◦");
	if (job.status === "complete") return theme.fg("success", "✓");
	if (job.status === "paused") return theme.fg("warning", "■");
	if (job.status === "stopped") return theme.fg("warning", "■");
	return theme.fg("error", "✗");
}

function widgetStepGlyph(status: AsyncJobStep["status"], theme: Theme, seed?: number, frame?: number, thinking?: ThinkingLevel): string {
	if (status === "running") return runningTone(theme, thinking)(runningGlyph(animatedSeed(seed, frame)));
	if (status === "complete" || status === "completed") return theme.fg("success", "✓");
	if (status === "failed") return theme.fg("error", "✗");
	if (status === "paused") return theme.fg("warning", "■");
	if (status === "stopped") return theme.fg("warning", "■");
	return theme.fg("muted", "◦");
}

function widgetStepStatus(status: AsyncJobStep["status"], theme: Theme, thinking?: ThinkingLevel): string {
	if (status === "running") return runningTone(theme, thinking)("running");
	if (status === "complete" || status === "completed") return theme.fg("success", "complete");
	if (status === "failed") return theme.fg("error", "failed");
	if (status === "paused") return theme.fg("warning", "paused");
	if (status === "stopped") return theme.fg("warning", "stopped");
	return theme.fg("dim", status);
}

function workflowChecklistStateLabel(state: WorkflowChecklistState): string {
	if (state === "running") return "running";
	if (state === "complete") return "complete";
	return state;
}

function workflowChecklistGlyph(item: { state: WorkflowChecklistState; startedAt?: number; durationMs?: number; toolCount?: number; currentToolStartedAt?: number; thinking?: ThinkingLevel }, theme: Theme, frame?: number): string {
	if (item.state === "running") return runningTone(theme, item.thinking)(runningGlyph(animatedSeed(runningSeed(item.startedAt, item.durationMs, item.toolCount, item.currentToolStartedAt), frame)));
	if (item.state === "complete") return theme.fg("success", "✓");
	if (item.state === "blocked") return theme.fg("error", "!");
	if (item.state === "failed") return theme.fg("error", "✗");
	if (item.state === "paused" || item.state === "stopped") return theme.fg("warning", "■");
	return theme.fg("muted", "◦");
}

function workflowChecklistItemPriority(state: WorkflowChecklistState): number {
	if (state === "blocked") return 0;
	if (state === "failed") return 1;
	if (state === "running") return 2;
	if (state === "paused") return 3;
	if (state === "stopped") return 4;
	if (state === "queued") return 5;
	return 6;
}

function workflowChecklistItemLine(item: WorkflowChecklistItem, theme: Theme, indent: string, frame: number | undefined, includeError: boolean): string {
	const identity = [item.label, item.agent && item.agent !== item.label ? item.agent : undefined].filter(Boolean).join(" · ");
	const context = contextModeBadge(theme, item.context);
	const state = item.state === "complete" ? "" : ` ${theme.fg("dim", `· ${workflowChecklistStateLabel(item.state)}`)}`;
	const details = [
		item.currentTool ? `${item.currentTool}${item.durationMs !== undefined ? ` ${formatDuration(item.durationMs)}` : ""}` : undefined,
		!item.currentTool && item.currentPath ? shortenPath(item.currentPath) : undefined,
		!item.currentTool && item.durationMs !== undefined ? formatDuration(item.durationMs) : undefined,
		item.toolCount !== undefined ? formatToolUseStat(item.toolCount) : undefined,
		item.outputName ? `out:${item.outputName}` : undefined,
		includeError && item.error ? `error:${oneLine(item.error)}` : undefined,
	].filter(Boolean).join(" · ");
	return `${indent}${workflowChecklistGlyph(item, theme, frame)} ${theme.bold(identity || item.key)}${context}${state}${details ? ` ${theme.fg("dim", `· ${details}`)}` : ""}`;
}

const COLLAPSED_WORKFLOW_PHASE_LIMIT = 4;
const EXPANDED_WIDGET_DONE_ITEMS = 4;

interface WorkflowChecklistWidgetOptions {
	includeSummary?: boolean;
	limitPhases?: boolean;
	includeBottleneckOutput?: boolean;
	includeItemErrors?: boolean;
	/** Above-editor widget: when expanded, the bottleneck leads and each phase lists only its newest done items. */
	liveWidget?: boolean;
}

function workflowChecklistWidgetLines(checklist: WorkflowChecklistProjection | undefined, theme: Theme, indent: string, expanded: boolean, frame?: number, options: WorkflowChecklistWidgetOptions = {}): string[] {
	if (!checklist?.total) return [];
	const includeSummary = options.includeSummary ?? true;
	const limitPhases = options.limitPhases ?? !expanded;
	const includeBottleneckOutput = options.includeBottleneckOutput ?? expanded;
	const includeItemErrors = options.includeItemErrors ?? true;
	const lines = includeSummary ? [`${indent}${theme.fg("dim", `Checklist ${formatWorkflowChecklistSummary(checklist)}`)}`] : [];
	const bottleneck = formatWorkflowChecklistBottleneck(checklist.bottleneck, { includeOutput: includeBottleneckOutput, includeError: !expanded, toolStat: formatToolUseStat });
	const tone = checklist.bottleneck?.state === "blocked" || checklist.bottleneck?.state === "failed" ? "error" : checklist.bottleneck?.state === "running" ? "accent" : "warning";
	const bottleneckLine = bottleneck ? `${indent}${theme.fg(tone, `bottleneck · ${bottleneck}`)}` : undefined;
	const liveExpanded = expanded && options.liveWidget === true;
	if (liveExpanded && bottleneckLine) lines.push(bottleneckLine);
	const phases = !limitPhases || checklist.phases.length <= COLLAPSED_WORKFLOW_PHASE_LIMIT
		? checklist.phases
		: checklist.phases
			.map((phase, index) => ({ phase, index }))
			.sort((left, right) => Number(left.phase.state !== "running") - Number(right.phase.state !== "running")
				|| Number(left.phase.state === "complete") - Number(right.phase.state === "complete")
				|| left.index - right.index)
			.slice(0, COLLAPSED_WORKFLOW_PHASE_LIMIT)
			.sort((left, right) => left.index - right.index)
			.map(({ phase }) => phase);
	for (const phase of phases) {
		const phaseItem = phase.items.find((item) => item.state === "running") ?? phase.items[0];
		const glyph = workflowChecklistGlyph({
			state: phase.state,
			startedAt: phaseItem?.startedAt,
			durationMs: phaseItem?.durationMs,
			toolCount: phaseItem?.toolCount,
			currentToolStartedAt: phaseItem?.currentToolStartedAt,
		}, theme, frame);
		lines.push(`${indent}${glyph} ${theme.bold(formatWorkflowChecklistPhase(phase))}`);
		if (expanded) {
			const items = [...phase.items].sort((left, right) => workflowChecklistItemPriority(left.state) - workflowChecklistItemPriority(right.state));
			const line = (item: WorkflowChecklistItem): string => workflowChecklistItemLine(item, theme, `${indent}  `, frame, includeItemErrors || item.kind === "host");
			const cap = liveExpanded ? items.filter((item) => item.state !== "complete").length + EXPANDED_WIDGET_DONE_ITEMS + 1 : items.length;
			lines.push(...foldEarlierDoneLines(items, cap, line, (hidden) => `${indent}  ${theme.fg("dim", `… ${hidden} earlier done`)}`));
		}
	}
	if (!liveExpanded && bottleneckLine) lines.push(bottleneckLine);
	return lines;
}

interface CompactWorkflowLaneRow {
	key: string;
	state: WorkflowChecklistState;
	/** Recorded thinking level of the lane's child when the lane stands for exactly one. */
	thinking?: ThinkingLevel;
	agent?: string;
	mode?: string;
	decision?: string;
	claims?: string;
	expectedOutput?: string;
	label?: string;
	toolUses?: number;
	durationMs?: number;
}

interface CompactWorkflowLaneCounts {
	total: number;
	done: number;
	active: number;
	queued: number;
	blocked: number;
	failed: number;
	paused: number;
	stopped: number;
}

function compactWorkflowLaneState(items: readonly { state: WorkflowChecklistState }[]): WorkflowChecklistState {
	let state: WorkflowChecklistState | undefined;
	for (const item of items) {
		if (state === undefined || workflowChecklistItemPriority(item.state) < workflowChecklistItemPriority(state)) state = item.state;
	}
	return state ?? "queued";
}

function compactWorkflowLaneOwner(items: readonly WorkflowChecklistItem[]): string | undefined {
	const owners = [...new Set(items.map((item) => item.agent ?? item.role).filter((value): value is string => Boolean(value?.trim())))];
	if (owners.length === 0) return undefined;
	return boundedLaneValue(owners.length > 2 ? `${owners.slice(0, 2).join(", ")} +${owners.length - 2}` : owners.join(", "), 32);
}

function compactWorkflowLaneLabel(items: readonly WorkflowChecklistItem[], key: string): string | undefined {
	const labels = [...new Set(items.map((item) => item.label).filter((value): value is string => Boolean(value?.trim() && value.trim() !== key)))];
	if (labels.length === 0) return undefined;
	return boundedLaneValue(labels.length > 1 ? `${labels[0]} +${labels.length - 1}` : labels[0], 48);
}

function compactWorkflowLaneRow(key: string, items: readonly WorkflowChecklistItem[], lane = items.find((item) => item.preflight)?.preflight, fallbackState: WorkflowChecklistState = "queued"): CompactWorkflowLaneRow {
	const state = items.length ? compactWorkflowLaneState(items) : fallbackState;
	const toolCounts = items.map((item) => item.toolCount).filter((value): value is number => value !== undefined);
	const durations = items.map((item) => item.durationMs).filter((value): value is number => value !== undefined);
	const label = compactWorkflowLaneLabel(items, key);
	return {
		key: boundedLaneValue(key, 40) ?? key,
		state,
		agent: compactWorkflowLaneOwner(items),
		...(items.length === 1 && items[0]?.thinking ? { thinking: items[0].thinking } : {}),
		...(lane?.mode ? { mode: lane.mode } : {}),
		...(lane?.decision ? { decision: boundedLaneValue(lane.decision, 56) } : {}),
		...(lane?.claims?.length ? { claims: boundedLaneValue(lane.claims.join(", "), 56) } : {}),
		...(lane?.expectedOutput ? { expectedOutput: boundedLaneValue(lane.expectedOutput, 56) } : {}),
		...(label ? { label } : {}),
		...(toolCounts.length ? { toolUses: toolCounts.reduce((sum, value) => sum + value, 0) } : {}),
		...(durations.length ? { durationMs: Math.max(...durations) } : {}),
	};
}

function compactWorkflowFallbackState(job: AsyncJobState): WorkflowChecklistState {
	if (job.activityState === "needs_attention" || job.timedOut || job.toolBudgetBlocked || job.turnBudgetExceeded) return "blocked";
	switch (job.status) {
		case "complete": return "complete";
		case "failed": return "failed";
		case "paused": return "paused";
		case "stopped": return "stopped";
		case "partial":
		case "rejected": return "blocked";
		default: return "queued";
	}
}

interface WorkflowLaneGroup {
	key: string;
	items: WorkflowChecklistItem[];
	lane?: WorkflowPreflightLane;
}

/** Group the loaded checklist by declared lane key, in the order the workflow declared it. */
function workflowLaneGroups(job: AsyncJobState, checklist: WorkflowChecklistProjection | undefined): WorkflowLaneGroup[] {
	const groups = new Map<string, WorkflowChecklistItem[]>();
	for (const item of checklist?.phases.flatMap((phase) => phase.items) ?? []) {
		const key = item.preflight?.key ?? item.key;
		const group = groups.get(key);
		if (group) group.push(item);
		else groups.set(key, [item]);
	}

	const lanes: WorkflowLaneGroup[] = [];
	const preflightKeys = new Set(job.preflight?.lanes.map((lane) => lane.key) ?? []);
	for (const lane of job.preflight?.lanes ?? []) {
		lanes.push({ key: lane.key, items: groups.get(lane.key) ?? [], lane });
	}
	for (const [key, items] of groups) {
		if (preflightKeys.has(key)) continue;
		lanes.push({ key, items });
	}
	return lanes;
}

/** Flatten the loaded checklist into one compact row per declared lane. */
function compactWorkflowLaneRows(job: AsyncJobState, checklist: WorkflowChecklistProjection | undefined): CompactWorkflowLaneRow[] {
	return workflowLaneGroups(job, checklist).map((group) => compactWorkflowLaneRow(
		group.key,
		group.items,
		group.lane ?? group.items.find((item) => item.preflight)?.preflight,
		group.lane ? compactWorkflowFallbackState(job) : "queued",
	));
}

function compactWorkflowLaneCounts(rows: readonly CompactWorkflowLaneRow[]): CompactWorkflowLaneCounts {
	const counts: CompactWorkflowLaneCounts = { total: rows.length, done: 0, active: 0, queued: 0, blocked: 0, failed: 0, paused: 0, stopped: 0 };
	for (const row of rows) {
		switch (row.state) {
			case "complete": counts.done++; break;
			case "running": counts.active++; break;
			case "queued": counts.queued++; break;
			case "blocked": counts.blocked++; break;
			case "failed": counts.failed++; break;
			case "paused": counts.paused++; break;
			case "stopped": counts.stopped++; break;
		}
	}
	return counts;
}

function compactWorkflowLaneLine(row: CompactWorkflowLaneRow, theme: Theme, indent: string, frame?: number): string {
	const owner = row.agent && row.mode ? `${row.agent}/${row.mode}` : row.agent ?? row.mode;
	const state = row.state === "complete" ? undefined : row.state === "running" ? "active" : row.state;
	const intent = [
		row.decision,
		row.claims,
		row.expectedOutput,
		!row.mode && row.label ? row.label : undefined,
	].filter((value): value is string => Boolean(value));
	return `${indent}${workflowChecklistGlyph({ state: row.state, durationMs: row.durationMs, toolCount: row.toolUses, thinking: row.thinking }, theme, frame)} ${theme.bold(row.key)}${owner ? ` ${theme.fg("dim", `· ${owner}`)}` : ""}${state ? ` ${theme.fg("dim", `· ${state}`)}` : ""}${intent.length ? ` ${theme.fg("dim", `· ${intent.join(" · ")}`)}` : ""}`;
}

function compactWorkflowShortId(job: AsyncJobState): string {
	return job.asyncId.slice(0, 8);
}

function compactWorkflowDisplayLabel(job: AsyncJobState): string {
	return boundedLaneValue(job.description, 64) ?? compactWorkflowShortId(job);
}

/** `includeTokens`: the expanded card also states the workflow's total tokens. */
function compactWorkflowStats(job: AsyncJobState, rows: readonly CompactWorkflowLaneRow[], theme: Theme, projection: WorkflowWidgetProjection, includeTokens = false): string {
	const counts = compactWorkflowLaneCounts(rows);
	const total = counts.total || projection.stageProgress?.total || job.stepsTotal || job.agents?.length || 0;
	const progress = [
		total > 0 ? `${counts.done}/${total} done` : undefined,
		counts.active ? `${counts.active} active` : undefined,
		counts.queued ? `${counts.queued} queued` : undefined,
		counts.blocked ? `${counts.blocked} blocked` : undefined,
		counts.failed ? `${counts.failed} failed` : undefined,
		counts.paused ? `${counts.paused} paused` : undefined,
		counts.stopped ? `${counts.stopped} stopped` : undefined,
	].filter((value): value is string => Boolean(value));
	const rowToolUses = rows.map((row) => row.toolUses).filter((value): value is number => value !== undefined);
	const toolUses = job.toolCount ?? (rowToolUses.length ? rowToolUses.reduce((sum, value) => sum + value, 0) : undefined);
	const rowDuration = rows.map((row) => row.durationMs).filter((value): value is number => value !== undefined);
	const end = job.status === "running" ? projection.now : job.updatedAt;
	const durationMs = job.status !== "queued" && job.startedAt !== undefined && end !== undefined
		? Math.max(0, end - job.startedAt)
		: job.status !== "queued" && rowDuration.length ? Math.max(...rowDuration) : undefined;
	// These stats sit beside compactWorkflowHeaderLine, which names a workflow by its short id when it has no usable
	// description; this repeats boundedLaneValue's check without normalising the text a second time per render.
	const description = job.description?.trim();
	const showId = Boolean(description) && description !== PROMPT_REDACTED;
	return statJoin(theme, [
		showId ? `id: ${compactWorkflowShortId(job)}` : undefined,
		...progress,
		...runFactParts({ turns: widgetJobTurns(job, projection.steps), tools: toolUses }),
		includeTokens && job.totalTokens?.total ? formatTokenStat(job.totalTokens) : undefined,
		durationMs !== undefined ? formatDuration(durationMs) : undefined,
	].filter((value): value is string => Boolean(value)));
}

interface CompactWorkflowBottleneck {
	text: string;
	tone: "warning" | "error";
}

function compactWorkflowBottleneck(rows: readonly CompactWorkflowLaneRow[], job: AsyncJobState): CompactWorkflowBottleneck | undefined {
	let row: CompactWorkflowLaneRow | undefined;
	for (const candidate of rows) {
		if (candidate.state !== "blocked" && candidate.state !== "failed" && candidate.state !== "paused" && candidate.state !== "stopped") continue;
		if (!row || workflowChecklistItemPriority(candidate.state) < workflowChecklistItemPriority(row.state)) row = candidate;
	}
	if (row) return { text: `${row.key} · ${row.state}`, tone: row.state === "blocked" || row.state === "failed" ? "error" : "warning" };
	if (job.activityState === "needs_attention" || job.timedOut || job.toolBudgetBlocked || job.turnBudgetExceeded) return { text: `workflow · ${job.activityState === "needs_attention" ? "needs attention" : "blocked"}`, tone: job.activityState === "needs_attention" ? "warning" : "error" };
	if (job.status === "failed" || job.status === "partial" || job.status === "rejected") return { text: `workflow · ${job.status}`, tone: "error" };
	if (job.status === "paused" || job.status === "stopped") return { text: `workflow · ${job.status}`, tone: "warning" };
	return undefined;
}

function compactWorkflowHeaderLine(job: AsyncJobState, theme: Theme, width?: number): string {
	const label = compactWorkflowDisplayLabel(job);
	const full = `${theme.fg("toolTitle", themeBold(theme, `async workflow: ${label}`))} ${theme.fg("dim", "─ background")}`;
	if (width === undefined || visibleWidth(full) <= width) return full;
	return `${theme.fg("toolTitle", themeBold(theme, `async workflow ${label}`))} ${theme.fg("dim", "· background")}`;
}

/** `lineBudget` is the room left for these lines; older done lanes fold so the newest and active ones fit. */
function compactWorkflowWidgetBodyLines(job: AsyncJobState, theme: Theme, frame: number | undefined, projection: WorkflowWidgetProjection, lineBudget?: number): string[] {
	const rows = compactWorkflowLaneRows(job, projection.checklist);
	const lines = [`  ${compactWorkflowStats(job, rows, theme, projection)}`];
	if (projection.inlineFleetCovered) return [...lines, `  ${theme.fg("dim", "Workflow children shown in Fleet roster")}`];
	const bottleneck = compactWorkflowBottleneck(rows, job);
	const hint = job.status === "running" || rows.some((row) => row.state === "running");
	if (rows.length) {
		const shown = rows.filter((row) => !projection.materializedKeys?.has(row.key));
		const cap = lineBudget === undefined ? shown.length : Math.max(1, lineBudget - lines.length - Number(Boolean(bottleneck)) - Number(hint));
		lines.push(...foldEarlierDoneLines(shown, cap, (row) => compactWorkflowLaneLine(row, theme, "  ", frame), (hidden) => `  ${theme.fg("dim", `… ${hidden} earlier done`)}`));
	} else {
		lines.push(`  ${theme.fg("dim", "◦ waiting for workflow lanes")}`);
	}
	if (bottleneck) lines.push(`  ${theme.fg(bottleneck.tone, `bottleneck · ${bottleneck.text}`)}`);
	if (hint) lines.push(`  ${theme.fg("accent", workflowDetailHintText())}`);
	return lines;
}

/** Turns, tool uses, tokens and duration are the row's stats segment; this line says only what the step is doing now. */
function widgetStepActivity(step: NonNullable<AsyncJobState["steps"]>[number], snapshotNow?: number): string {
	const facts: string[] = [];
	if (step.currentTool && step.currentToolStartedAt !== undefined && snapshotNow !== undefined) facts.push(`${step.currentTool} ${formatDuration(Math.max(0, snapshotNow - step.currentToolStartedAt))}`);
	else if (step.currentTool) facts.push(step.currentTool);
	if (step.currentPath) facts.push(shortenPath(step.currentPath));
	const activity = buildLiveStatusLine(step, snapshotNow);
	if (activity && facts.length) return `${activity} · ${facts.join(" · ")}`;
	if (activity) return activity;
	return facts.join(" · ");
}


function widgetChainDetails(job: AsyncJobState, theme: Theme, expanded = false, width = getTermWidth(), frame?: number, fullTask = false, sessionCwd?: string): string[] {
	if (!job.steps?.length) return [];
	const total = job.chainStepCount ?? job.steps.length;
	const lines: string[] = [];
	for (const span of buildAsyncChainStepSpans(total, job.steps.length, job.parallelGroups)) {
		const steps = job.steps.slice(span.start, span.start + span.count);
		if (span.isParallel) {
			lines.push(...parallelWidgetGroupDetails(job, theme, { steps, total: span.count, stepIndex: span.stepIndex, chainTotal: total }, expanded, width, frame, false, fullTask, sessionCwd));
			continue;
		}
		const step = steps[0];
		if (!step) {
			lines.push(`  ${theme.fg("dim", `◦ Step ${span.stepIndex + 1}/${total}: pending`)}`);
			continue;
		}
		lines.push(...foregroundStyleWidgetStepLines(job, theme, step, "Step", span.stepIndex + 1, total, expanded, width, frame, { fullTask, sessionCwd }));
	}
	return lines;
}

function widgetParallelAgentDetails(job: AsyncJobState, theme: Theme, expanded = false, width = getTermWidth(), frame?: number, fullTask = false, sessionCwd?: string): string[] {
	if (!job.steps?.length) return [];
	// Multi-job cards prefix every line with a 4-column tree continuation after this returns; the caller
	// passes the width left over after that prefix.
	const taskLines = (step: AsyncJobStep, indent: string): string[] => expanded && fullTask && step.status === "running"
		? (expandedTaskLines(step.description, step.label, width - indent.length) ?? []).map((line) => `${indent}${theme.fg("dim", line)}`)
		: [];
	if (job.mode === "single") return job.steps.flatMap((step) => taskLines(step, "  "));
	if (job.mode !== "parallel" && job.mode !== "chain") return [];
	if (job.mode === "chain" && !job.activeParallelGroup && job.parallelGroups?.length) return widgetChainDetails(job, theme, expanded, width, frame, fullTask, sessionCwd);
	const group = activeParallelWidgetGroup(job);
	if (group) return parallelWidgetGroupDetails(job, theme, group, expanded, width, frame, Boolean(job.activeParallelGroup), fullTask, sessionCwd);
	const total = job.stepsTotal ?? job.steps.length;
	const lines: string[] = [];
	for (const [index, step] of job.steps.entries()) {
		const marker = index === job.steps.length - 1 ? "└" : "├";
		const activity = widgetStepActivity(step, job.updatedAt);
		const itemTitle = job.mode === "parallel" || job.activeParallelGroup ? "Agent" : "Step";
		const modelDisplay = modelThinkingBadge(theme, step.model, step.thinking);
		const label = compactTaskText(step.description, step.label);
		const display = step.sessionName?.trim() || (label ? `${label} (${step.agent})` : step.agent);
		const thinking = childThinkingLevel(step);
		const stats = widgetStepStats(theme, step, { snapshotNow: job.updatedAt });
		// Canonical fact order. The model badge is dropped first when the row would not fit, so a long
		// model name never hides the row's state. The card's tree prefix is already reserved by its caller.
		const rowWidth = Math.max(0, width);
		const head = `  ${theme.fg("dim", `${marker} ${widgetStepGlyph(step.status, theme, widgetStepRunningSeed(step, index), frame, thinking)} ${itemTitle} ${index + 1}/${total}: ${display}`)}${contextModeBadge(theme, step.context)}`;
		const state = ` ${theme.fg("dim", `· ${widgetStepStatus(step.status, theme, thinking)}`)}`;
		const statsTail = stats ? ` ${theme.fg("dim", "·")} ${stats}` : "";
		const activityTail = activity ? ` ${theme.fg("dim", "·")} ${theme.fg("dim", activity)}` : "";
		// Only the state and the stats have to survive; trailing activity does not decide whether the badge fits.
		const withModel = `${head}${modelDisplay}${state}${statsTail}`;
		lines.push(!modelDisplay || visibleWidth(withModel) <= rowWidth ? `${withModel}${activityTail}` : `${head}${state}${statsTail}${activityTail}`);
		lines.push(...taskLines(step, "    "));
		const lane = projectAsyncLane(job, step, sessionCwd);
		if (lane) lines.push(...formatLaneProjectionLines(lane, theme, "    "));
		for (const nestedLine of formatNestedWidgetLines(step.children, theme, width, expanded, job.updatedAt, expanded ? 8 : 6)) lines.push(`    ${nestedLine}`);
	}
	return lines;
}

function parseParallelGroupAgentCount(label: string | undefined): number | undefined {
	if (!label || !label.startsWith("[") || !label.endsWith("]")) return undefined;
	const inner = label.slice(1, -1).trim();
	if (!inner) return 0;
	return inner.split("+").map((part) => part.trim()).filter(Boolean).length;
}

interface ChainStepSpan {
	stepIndex: number;
	start: number;
	count: number;
	isParallel: boolean;
	status?: WorkflowNodeStatus;
	label?: string;
	error?: string;
}

function buildChainStepSpans(details: Pick<Details, "chainAgents" | "workflowGraph">): ChainStepSpan[] {
	if (details.workflowGraph?.nodes?.length) {
		const spans: ChainStepSpan[] = [];
		let flatCursor = 0;
		for (const node of details.workflowGraph.nodes) {
			if (node.stepIndex === undefined) continue;
			if (node.kind === "parallel-group" || node.kind === "dynamic-parallel-group") {
				const childFlatIndexes = (node.children ?? [])
					.map((child) => child.flatIndex)
					.filter((value): value is number => typeof value === "number");
				const start = childFlatIndexes.length ? Math.min(...childFlatIndexes) : flatCursor;
				const count = node.children?.length ?? 0;
				spans.push({ stepIndex: node.stepIndex, start, count, isParallel: true, status: node.status, label: node.label, error: node.error });
				flatCursor = Math.max(flatCursor, start + count);
				continue;
			}
			const start = node.flatIndex ?? flatCursor;
			spans.push({ stepIndex: node.stepIndex, start, count: 1, isParallel: false, status: node.status, label: node.label, error: node.error });
			flatCursor = Math.max(flatCursor, start + 1);
		}
		if (spans.length) return spans.sort((left, right) => left.stepIndex - right.stepIndex);
	}

	if (!details.chainAgents?.length) return [];
	const spans: ChainStepSpan[] = [];
	let start = 0;
	for (let stepIndex = 0; stepIndex < details.chainAgents.length; stepIndex++) {
		const label = details.chainAgents[stepIndex]!;
		const parsedCount = parseParallelGroupAgentCount(label);
		const count = parsedCount ?? 1;
		spans.push({ stepIndex, start, count, isParallel: parsedCount !== undefined });
		start += count;
	}
	return spans;
}

function buildAsyncChainStepSpans(total: number, stepCount: number, parallelGroups: AsyncParallelGroupStatus[] = []): ChainStepSpan[] {
	const groupsByStep = new Map<number, AsyncParallelGroupStatus>();
	for (const group of parallelGroups) {
		if (!groupsByStep.has(group.stepIndex)) groupsByStep.set(group.stepIndex, group);
	}
	const spans: ChainStepSpan[] = [];
	let flatIndex = 0;
	for (let stepIndex = 0; stepIndex < total; stepIndex++) {
		const group = groupsByStep.get(stepIndex);
		if (group) {
			spans.push({ stepIndex, start: group.start, count: group.count, isParallel: true });
			flatIndex = Math.max(flatIndex, group.start + group.count);
			continue;
		}
		spans.push({ stepIndex, start: flatIndex, count: flatIndex < stepCount ? 1 : 0, isParallel: false });
		flatIndex++;
	}
	return spans;
}

interface ParallelWidgetGroup {
	steps: AsyncJobStep[];
	total: number;
	stepIndex?: number;
	chainTotal?: number;
}

interface ParallelWidgetStepRow {
	step: AsyncJobStep;
	index: number;
	rowLabel: string;
	showsAgent: boolean;
}

function normalizedParallelDisplayText(value: string | undefined): string | undefined {
	if (!value?.trim()) return undefined;
	const normalized = oneLine(value);
	return normalized && normalized !== PROMPT_REDACTED ? normalized : undefined;
}

/** The row name of a parallel step, and whether it renders the step's agent as such (`Label (agent)` or the bare agent). */
function parallelWidgetStepDisplay(step: AsyncJobStep): { displayName: string; showsAgent: boolean } {
	const agent = normalizedParallelDisplayText(step.agent);
	const explicitLabel = normalizedParallelDisplayText(step.label);
	if (explicitLabel) {
		const label = compactTaskText(step.description, explicitLabel) ?? explicitLabel;
		return agent ? { displayName: `${label} (${agent})`, showsAgent: true } : { displayName: label, showsAgent: false };
	}

	const sessionName = normalizedParallelDisplayText(step.sessionName);
	if (sessionName) {
		const sessionTask = stripRepeatedAgentPrefix(sessionName, agent);
		if (sessionTask && sessionTask !== PROMPT_REDACTED && sessionTask.toLowerCase() !== agent?.toLowerCase()) return { displayName: sessionTask, showsAgent: false };
	}

	const task = compactTaskText(step.description);
	if (task) return { displayName: task, showsAgent: false };
	return { displayName: agent ?? "subagent", showsAgent: agent !== undefined };
}

function parallelWidgetStepPriority(step: AsyncJobStep): number {
	if (step.status === "running" || step.activityState === "needs_attention") return 0;
	switch (step.status) {
		case "failed":
		case "rejected":
		case "partial":
		case "stopped":
		case "paused":
			return 1;
		case "complete":
		case "completed":
			return 2;
		default:
			return 3;
	}
}

function parallelWidgetStepRows(steps: AsyncJobStep[], total: number, prioritizeActive: boolean): ParallelWidgetStepRow[] {
	const indexed = steps.map((step, index) => ({ step, index, ...parallelWidgetStepDisplay(step) }));
	if (prioritizeActive) indexed.sort((left, right) => parallelWidgetStepPriority(left.step) - parallelWidgetStepPriority(right.step) || left.index - right.index);
	return withDuplicateLabelDiscriminators(indexed, total).map(({ displayName, ...row }) => row);
}

function activeParallelWidgetGroup(job: AsyncJobState): ParallelWidgetGroup | undefined {
	const steps = job.steps ?? [];
	if (!steps.length) return undefined;
	if (job.mode === "parallel") return { steps, total: job.stepsTotal ?? steps.length };
	if (job.mode !== "chain" || !job.activeParallelGroup) return undefined;

	const chainTotal = job.chainStepCount ?? job.stepsTotal ?? steps.length;
	const spans = buildAsyncChainStepSpans(chainTotal, steps.length, job.parallelGroups);
	const currentStep = job.currentStep;
	const activeSpan = currentStep === undefined
		? spans.find((span) => span.isParallel)
		: spans.find((span) => span.isParallel
			&& currentStep >= span.start
			&& currentStep < span.start + span.count);
	return {
		steps,
		total: activeSpan?.count ?? job.stepsTotal ?? steps.length,
		stepIndex: activeSpan?.stepIndex,
		chainTotal,
	};
}

function parallelWidgetGroupHeader(
	group: ParallelWidgetGroup,
	theme: Theme,
	frame?: number,
): string {
	const status = aggregateStepStatus(group.steps);
	const label = group.stepIndex !== undefined && group.chainTotal !== undefined
		? `Step ${group.stepIndex + 1}/${group.chainTotal}: parallel group`
		: "parallel group";
	return `  ${widgetStepGlyph(status, theme, widgetStepsRunningSeed(group.steps), frame)} ${themeBold(theme, label)} ${theme.fg("dim", "·")} ${theme.fg("dim", formatParallelOutcome(group.steps, group.total))}`;
}

function parallelWidgetGroupDetails(
	job: AsyncJobState,
	theme: Theme,
	group: ParallelWidgetGroup,
	expanded: boolean,
	width: number,
	frame: number | undefined,
	prioritizeActive: boolean,
	fullTask = false,
	sessionCwd?: string,
): string[] {
	const lines = [parallelWidgetGroupHeader(group, theme, frame)];
	const rows = parallelWidgetStepRows(group.steps, group.total, prioritizeActive);
	for (const [rowIndex, row] of rows.entries()) {
		const marker = rowIndex === rows.length - 1 && rows.length >= group.total ? "└─" : "├─";
		lines.push(...foregroundStyleWidgetStepLines(job, theme, row.step, "Agent", row.index + 1, group.total, expanded, width, frame, {
			rowLabel: row.rowLabel,
			rowShowsAgent: row.showsAgent,
			rowIndent: "    ",
			detailIndent: "      ",
			rowMarker: marker,
			includeCurrentPath: true,
			fullTask,
			sessionCwd,
		}));
	}
	for (let index = rows.length; index < group.total; index++) {
		const marker = index === group.total - 1 ? "└─" : "├─";
		lines.push(`    ${marker} ${theme.fg("muted", "◦")} ${theme.fg("dim", "pending")}`);
	}
	return lines;
}

function isDoneResult(result: Details["results"][number]): boolean {
	const status = result.progress?.status;
	if (status === "completed") return true;
	if (status === "running" || status === "pending") return false;
	if (result.interrupted || result.detached) return false;
	return result.exitCode === 0;
}

function workflowGraphHasStatus(details: Pick<Details, "workflowGraph">, statuses: WorkflowNodeStatus[]): boolean {
	return details.workflowGraph?.nodes.some((node) => statuses.includes(node.status)) ?? false;
}

interface ChainRenderResultEntry {
	kind: "result";
	resultIndex: number;
	rowNumber: number;
	rowLabel?: string;
	agentName: string;
	displayIndex: number;
	isParallel?: boolean;
}

interface ChainRenderGroupEntry {
	kind: "group";
	stepLabel: string;
	groupLabel?: string;
	status: WorkflowNodeStatus;
	error?: string;
}

type ChainRenderEntry = ChainRenderResultEntry | ChainRenderGroupEntry;

function chainSpanStatus(details: Details, span: ChainStepSpan): WorkflowNodeStatus {
	if (span.status) return span.status;
	const results = details.results.slice(span.start, span.start + span.count);
	if (results.some((result) => isResultRunning(result))) return "running";
	if (results.some((result) => !hasTerminalResultFlag(result) && (result.progress?.status === "failed" || result.exitCode !== 0) && !isResultRunning(result))) return "failed";
	if (results.some((result) => result.stopped)) return "stopped";
	if (results.some((result) => result.interrupted)) return "paused";
	if (results.some((result) => result.detached || result.progress?.status === "detached")) return "detached";
	if (results.length < span.count) return "pending";
	if (results.length > 0 && results.every(isDoneResult)) return "completed";
	return "pending";
}

function withDuplicateForegroundLabels(entries: ChainRenderResultEntry[], total: number): ChainRenderResultEntry[] {
	return withDuplicateLabelDiscriminators(
		entries.map((entry) => ({ ...entry, index: entry.displayIndex, displayName: entry.agentName })),
		total,
	).map(({ displayName, rowLabel, ...entry }) => ({
		...entry,
		rowLabel: rowLabel === displayName ? undefined : rowLabel.slice(0, -(displayName.length + 2)),
	}));
}

function buildChainRenderEntries(details: Details, label: MultiProgressLabel): ChainRenderEntry[] | undefined {
	if (details.mode !== "chain" || !label.hasParallelInChain || label.showActiveGroupOnly) return undefined;
	const entries: ChainRenderEntry[] = [];
	for (const span of buildChainStepSpans(details)) {
		if (span.isParallel) {
			entries.push({
				kind: "group",
				stepLabel: `Step ${span.stepIndex + 1}/${label.logicalStepCount}: parallel group`,
				groupLabel: span.label?.trim() || undefined,
				status: chainSpanStatus(details, span),
				error: span.error,
			});
			const groupEntries: ChainRenderResultEntry[] = [];
			for (let index = span.start; index < span.start + span.count; index++) {
				const result = details.results[index];
				const localIndex = foregroundResultIndex(details, index);
				const displayIndex = localIndex >= span.start && localIndex < span.start + span.count
					? localIndex - span.start
					: index - span.start;
				groupEntries.push({
					kind: "result",
					resultIndex: index,
					rowNumber: index - span.start + 1,
					agentName: foregroundResultDisplayName(details, index, result, `agent-${displayIndex + 1}`),
					displayIndex,
					isParallel: true,
				});
			}
			entries.push(...withDuplicateForegroundLabels(groupEntries, span.count));
			continue;
		}
		for (let index = span.start; index < span.start + span.count; index++) {
			const result = details.results[index];
			entries.push({
				kind: "result",
				resultIndex: index,
				rowNumber: span.stepIndex + 1,
				rowLabel: resultRowLabel(label, span.stepIndex + 1),
				agentName: foregroundResultDisplayName(details, index, result, details.chainAgents?.[span.stepIndex] ?? `step-${span.stepIndex + 1}`),
				displayIndex: foregroundResultIndex(details, index),
			});
		}
	}
	return entries;
}

interface MultiProgressLabel {
	headerLabel: string;
	itemTitle: "Step" | "Agent";
	totalCount: number;
	hasParallelInChain: boolean;
	activeParallelGroup: boolean;
	groupStartIndex: number;
	groupEndIndex: number;
	showActiveGroupOnly: boolean;
	logicalStepCount: number;
}

function buildMultiProgressLabel(details: Pick<Details, "mode" | "results" | "progress" | "totalSteps" | "currentStepIndex" | "chainAgents" | "workflowGraph">, hasRunning: boolean): MultiProgressLabel {
	const stepSpans = buildChainStepSpans(details);
	const hasParallelInChain = details.mode === "chain" && stepSpans.some((span) => span.isParallel);
	const activeParallelGroup = details.mode === "chain"
		&& details.currentStepIndex !== undefined
		&& stepSpans.some((span) => span.stepIndex === details.currentStepIndex && span.isParallel);
	const itemTitle: "Step" | "Agent" = details.mode === "parallel" || activeParallelGroup ? "Agent" : "Step";

	if (details.mode === "parallel") {
		const totalCount = details.totalSteps ?? details.results.length;
		const statuses: Array<"pending" | "running" | "completed" | "failed" | "stopped" | "detached"> = Array.from({ length: totalCount }, () => "pending");
		for (const progress of details.progress ?? []) {
			if (progress.index >= 0 && progress.index < totalCount) statuses[progress.index] = progress.status;
		}
		for (let i = 0; i < details.results.length; i++) {
			const result = details.results[i]!;
			const progressFromArray = details.progress?.find((progress) => progress.index === i)
				|| details.progress?.find((progress) => progress.agent === result.agent && progress.status === "running");
			const index = result.progress?.index ?? progressFromArray?.index ?? i;
			if (index < 0 || index >= totalCount) continue;
			const status = result.stopped
				? "stopped"
				: result.interrupted || result.detached
					? "detached"
					: result.progress?.status
						?? (result.exitCode === 0 ? "completed" : "failed");
			statuses[index] = status;
		}
		const running = statuses.filter((status) => status === "running").length;
		const done = statuses.filter((status) => status === "completed").length;
		const headerLabel = hasRunning
			? `${formatAgentRunningLabel(running)} · ${done}/${totalCount} done`
			: `${done}/${totalCount} done`;
		return { headerLabel, itemTitle, totalCount, hasParallelInChain, activeParallelGroup, groupStartIndex: 0, groupEndIndex: totalCount, showActiveGroupOnly: false, logicalStepCount: totalCount };
	}

	if (activeParallelGroup) {
		const currentStepIndex = details.currentStepIndex!;
		const span = stepSpans[currentStepIndex];
		const groupSize = span?.count ?? 1;
		const groupStart = span?.start ?? 0;
		const groupEnd = groupStart + groupSize;
		let running = 0;
		let done = 0;
		for (let index = groupStart; index < groupEnd; index++) {
			const progressEntry = details.progress?.find((progress) => progress.index === index);
			const resultEntry = details.results.find((result) => result.progress?.index === index) ?? details.results[index];
			if (progressEntry?.status === "running" && (!resultEntry || !hasTerminalResultFlag(resultEntry))) {
				running++;
				continue;
			}
			if (progressEntry?.status === "completed") {
				done++;
				continue;
			}
			if (resultEntry && isDoneResult(resultEntry)) done++;
		}
		const totalSteps = details.totalSteps ?? details.chainAgents?.length ?? 1;
		const headerLabel = hasRunning
			? `step ${currentStepIndex + 1}/${totalSteps} · parallel group: ${formatAgentRunningLabel(running)} · ${done}/${groupSize} done`
			: `step ${currentStepIndex + 1}/${totalSteps} · parallel group: ${done}/${groupSize} done`;
		return { headerLabel, itemTitle, totalCount: groupSize, hasParallelInChain, activeParallelGroup, groupStartIndex: groupStart, groupEndIndex: groupEnd, showActiveGroupOnly: true, logicalStepCount: totalSteps };
	}

	if (details.mode === "chain" && details.chainAgents?.length) {
		const totalCount = details.totalSteps ?? details.chainAgents.length;
		const doneLogical = stepSpans.filter((span) => {
			if (span.status && span.status !== "completed") return false;
			if (span.count === 0) return span.status === "completed";
			for (let index = span.start; index < span.start + span.count; index++) {
				const progressEntry = details.progress?.find((progress) => progress.index === index);
				const resultEntry = details.results.find((result) => result.progress?.index === index) ?? details.results[index];
				if (progressEntry?.status === "running" || progressEntry?.status === "pending" || progressEntry?.status === "failed") return false;
				if (!resultEntry || !isDoneResult(resultEntry)) return false;
			}
			return true;
		}).length;
		const currentStep = details.currentStepIndex !== undefined ? details.currentStepIndex + 1 : Math.min(totalCount, doneLogical + (hasRunning ? 1 : 0));
		const headerLabel = hasRunning ? `step ${currentStep}/${totalCount}` : `step ${doneLogical}/${totalCount}`;
		return { headerLabel, itemTitle, totalCount, hasParallelInChain, activeParallelGroup, groupStartIndex: 0, groupEndIndex: details.results.length, showActiveGroupOnly: false, logicalStepCount: totalCount };
	}

	const totalCount = details.totalSteps ?? details.results.length;
	const currentStep = details.currentStepIndex !== undefined ? details.currentStepIndex + 1 : Math.min(totalCount, details.results.filter(isDoneResult).length + (hasRunning ? 1 : 0));
	const done = details.results.filter(isDoneResult).length;
	const headerLabel = hasRunning ? `step ${currentStep}/${totalCount}` : `step ${done}/${totalCount}`;
	return { headerLabel, itemTitle, totalCount, hasParallelInChain, activeParallelGroup, groupStartIndex: 0, groupEndIndex: details.results.length, showActiveGroupOnly: false, logicalStepCount: totalCount };
}

function resultRowLabel(label: MultiProgressLabel, stepNumber: number): string | undefined {
	if (label.itemTitle === "Agent") return undefined;
	if (shouldSuppressSingleStep(label.logicalStepCount)) return undefined;
	return `Step ${stepNumber}/${label.logicalStepCount}`;
}

function buildForegroundResultEntries(
	details: Details,
	label: MultiProgressLabel,
	displayStart: number,
	displayEnd: number,
	useResultsDirectly: boolean,
): ChainRenderResultEntry[] {
	const fallbackLabel = label.itemTitle.toLowerCase();
	const entries = Array.from({ length: displayEnd - displayStart }, (_, offset): ChainRenderResultEntry => {
		const index = displayStart + offset;
		const result = details.results[index];
		const stableIndex = foregroundResultIndex(details, index);
		const rowNumber = label.showActiveGroupOnly ? index - label.groupStartIndex + 1 : stableIndex + 1;
		const fallbackAgent = useResultsDirectly
			? (result?.agent || `${fallbackLabel}-${rowNumber}`)
			: (details.chainAgents![index] || result?.agent || `${fallbackLabel}-${rowNumber}`);
		const displayIndex = label.activeParallelGroup && stableIndex >= label.groupStartIndex && stableIndex < label.groupEndIndex
			? stableIndex - label.groupStartIndex
			: label.activeParallelGroup ? index - label.groupStartIndex : stableIndex;
		return {
			kind: "result",
			resultIndex: index,
			rowNumber,
			rowLabel: resultRowLabel(label, rowNumber),
			agentName: foregroundResultDisplayName(details, index, result, fallbackAgent),
			displayIndex,
		};
	});
	return label.itemTitle === "Agent" ? withDuplicateForegroundLabels(entries, label.totalCount) : entries;
}

function widgetStats(job: AsyncJobState, theme: Theme, projection = buildWorkflowWidgetProjection(job), collapsed = false): string {
	const parts: string[] = [];
	const { stageProgress } = projection;
	const stepsTotal = stageProgress?.total ?? job.stepsTotal ?? (job.agents?.length ?? 1);
	const isSingleChild = isSingleChildAsyncJob(job);
	const checklistPrimary = collapsed && job.mode === "workflow" && projection.checklist !== undefined;
	if (checklistPrimary) {
		parts.push(formatWorkflowChecklistSummary(projection.checklist!));
	} else if (stageProgress) {
		const currentStage = stageProgress.current !== undefined ? projection.stages[stageProgress.current] : undefined;
		const focus = currentStage
			? [compactTaskText(undefined, currentStage.label) ?? boundedLaneValue(currentStage.id), currentStage.agent ? boundedLaneValue(currentStage.agent) : "", workflowNodeStatusLabel(currentStage.status)].filter(Boolean)
			: [];
		parts.push(["staged lane", stageProgress.current !== undefined ? `stage ${stageProgress.current + 1}/${stageProgress.total}` : `${stageProgress.total} stages`, ...focus].join(" · "));
	} else if (job.activeParallelGroup) {
		const running = job.runningSteps ?? (job.status === "running" ? 1 : 0);
		const done = job.completedSteps ?? (job.status === "complete" ? stepsTotal : 0);
		if (job.mode === "parallel") {
			if (job.status === "running" && running > 0) parts.push(formatAgentRunningLabel(running));
			if (stepsTotal > 0) parts.push(`${done}/${stepsTotal} done`);
		} else {
			const activeGroup = job.currentStep !== undefined
				? job.parallelGroups?.find((group) => job.currentStep! >= group.start && job.currentStep! < group.start + group.count)
				: job.parallelGroups?.find((group) => group.start === 0);
			const logicalStep = activeGroup?.stepIndex ?? job.currentStep ?? 0;
			const total = job.chainStepCount ?? stepsTotal;
			const groupParts = [`${done}/${stepsTotal} done`];
			if (job.status === "running" && running > 0) groupParts.unshift(formatAgentRunningLabel(running));
			parts.push(`step ${logicalStep + 1}/${total} · parallel group: ${groupParts.join(" · ")}`);
		}
	} else if (job.currentStep !== undefined) {
		if (job.mode === "chain") {
			const total = job.chainStepCount ?? stepsTotal;
			parts.push(`step ${flatToLogicalStepIndex(job.currentStep, total, job.parallelGroups ?? []) + 1}/${total}`);
		} else if (!isSingleChild) {
			parts.push(`step ${job.currentStep + 1}/${stepsTotal}`);
		}
	} else if (stepsTotal > 1) {
		parts.push(`steps ${stepsTotal}`);
	}
	if (projection.checklist && !checklistPrimary) parts.push(formatWorkflowChecklistSummary(projection.checklist));
	parts.push(...runFactParts({ turns: widgetJobTurns(job, projection.steps), tools: job.toolCount }));
	if (job.totalTokens?.total) parts.push(formatTokenStat(job.totalTokens) ?? "");
	const end = job.status === "running" && (job.mode === "workflow" || job.parentWorkflowRunId) ? projection.now : job.updatedAt;
	if (job.status !== "queued" && job.startedAt !== undefined && end !== undefined) parts.push(formatDuration(Math.max(0, end - job.startedAt)));
	return statJoin(theme, parts);
}

/**
 * A job row's turns: the sum of its lanes when every lane reports one, the single child's otherwise,
 * and nothing when the only number available is the runner's `max` across children — a row must not
 * present a maximum as a total beside summed tool uses and tokens.
 */
function widgetJobTurns(job: AsyncJobState, steps: readonly AsyncJobStep[] | undefined): number | undefined {
	// A workflow publishes the sum of its steps, so its own count is already a total.
	if (job.mode === "workflow") return job.turnCount;
	// During a chain's parallel group the job holds only that group's steps, so their sum is not the run's total.
	if (job.mode === "chain" && job.activeParallelGroup) return undefined;
	const lanes = steps ?? job.steps ?? [];
	// The runner publishes the busiest step's count, which is a total only over one lane.
	const laneCount = lanes.length || (job.stepsTotal ?? job.agents?.length ?? 1);
	if (laneCount <= 1) return job.turnCount;
	const counts = lanes.map((step) => step.turnCount);
	return counts.length > 0 && counts.every((value): value is number => value !== undefined)
		? counts.reduce((sum, value) => sum + value, 0)
		: undefined;
}

/** An external runner's own elapsed time; it is not the step's row duration, so it is stated beside it. */
function externalRunnerElapsedMs(step: NonNullable<AsyncJobState["steps"]>[number], snapshotNow = Date.now()): number | undefined {
	const process = step.externalProcess;
	if (step.runner?.type !== "external-cli" || !process) return undefined;
	return process.durationMs ?? Math.max(0, (process.endedAt ?? snapshotNow) - process.startedAt);
}

interface WidgetStepStatsOptions {
	snapshotNow?: number;
	/** `false` when the caller's row already shows how long the step took; an external runner's own elapsed time stays. */
	includeDuration?: boolean;
	/** The job's tokens, for a row that collapsed into its job's only child and so stands for the whole run. */
	fallbackTokens?: TokenUsage;
	/** `false` when the caller's row already states this step's turns. */
	includeTurns?: boolean;
	/** `false` when the caller's row already states this step's tool uses. */
	includeTools?: boolean;
}

function widgetStepStats(theme: Theme, step: NonNullable<AsyncJobState["steps"]>[number], options: WidgetStepStatsOptions = {}): string {
	const { snapshotNow = Date.now(), includeDuration = true, fallbackTokens, includeTurns = true, includeTools = true } = options;
	const externalElapsed = externalRunnerElapsedMs(step, snapshotNow);
	return statJoin(theme, [
		step.runner?.type === "external-cli" ? "external-cli" : "",
		...runFactParts({
			turns: includeTurns ? step.turnCount : undefined,
			tools: includeTools ? step.toolCount : undefined,
			tokens: step.tokens ?? fallbackTokens,
			contextLimit: step.contextLimit,
			durationMs: externalElapsed ?? (includeDuration ? step.durationMs : undefined),
		}),
	]);
}

function modelThinkingBadge(theme: Theme, model?: string, thinking?: string): string {
	const label = formatModelThinking(model, thinking);
	return label ? theme.fg("dim", ` (${label})`) : "";
}

/**
 * A row's optional segment — the model badge — kept only while the row still fits. It goes first
 * because it is the longest segment that no surface requires, so a long model name must never be
 * what hides a row's state or its stats.
 */
function fitOptionalSegment(width: number, head: string, optional: string, tail: string): string {
	if (!optional || visibleWidth(head) + visibleWidth(optional) + visibleWidth(tail) <= width) return `${head}${optional}${tail}`;
	return `${head}${tail}`;
}

/**
 * A job row's model badge: the one model every lane shares, or nothing. A lane whose model is unknown
 * suppresses it too, because one known model beside unknown ones would claim that model for the row.
 */
function widgetJobModelBadge(theme: Theme, steps: readonly NonNullable<AsyncJobState["steps"]>[number][] | undefined): string {
	const [first, ...rest] = (steps ?? []).map((step) => formatModelThinking(step.model, step.thinking));
	return first && rest.every((label) => label === first) ? theme.fg("dim", ` (${first})`) : "";
}

function widgetStepActivityLine(step: NonNullable<AsyncJobState["steps"]>[number], width: number, expanded: boolean, snapshotNow?: number): string {
	const toolLine = formatCurrentToolLine(step, width, expanded, snapshotNow);
	if (toolLine) return toolLine;
	const activity = buildLiveStatusLine(step, snapshotNow);
	if (activity) return activity;
	if (step.status === "running") return "thinking…";
	return "";
}

function widgetOutputPath(job: AsyncJobState, step: NonNullable<AsyncJobState["steps"]>[number]): string | undefined {
	if (typeof step.index !== "number") return undefined;
	return path.join(job.asyncDir, `output-${step.index}.log`);
}

function nestedRunName(run: NestedRunSummary): string {
	if (run.sessionName?.trim()) return run.sessionName.trim();
	if (run.agent) return run.agent;
	if (run.agents?.length) return formatWidgetAgents(run.agents);
	return run.id;
}

function nestedStatusGlyph(state: NestedRunSummary["state"] | NestedStepSummary["status"], theme: Theme, seed?: number, thinking?: ThinkingLevel): string {
	if (state === "running") return runningTone(theme, thinking)(runningGlyph(seed));
	if (state === "complete" || state === "completed") return theme.fg("success", "✓");
	if (state === "failed") return theme.fg("error", "✗");
	if (state === "partial") return theme.fg("warning", "■");
	if (state === "paused") return theme.fg("warning", "■");
	if (state === "stopped") return theme.fg("warning", "■");
	return theme.fg("muted", "◦");
}

function nestedRunSeed(run: NestedRunSummary): number | undefined {
	return runningSeed(run.lastUpdate, run.lastActivityAt, run.currentStep, run.toolCount, run.turnCount, run.totalTokens?.total, run.currentToolStartedAt);
}

function formatClockTime(ms: number | undefined): string | undefined {
	if (ms === undefined || !Number.isFinite(ms)) return undefined;
	const date = new Date(ms);
	const pad = (value: number) => value.toString().padStart(2, "0");
	return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function nestedRunEventTime(run: NestedRunSummary): number | undefined {
	return run.state === "running"
		? (run.lastActivityAt ?? run.currentToolStartedAt ?? run.lastUpdate ?? run.startedAt)
		: (run.endedAt ?? run.lastUpdate ?? run.lastActivityAt ?? run.startedAt);
}

function nestedStepTimestamp(step: NestedStepSummary, fallback?: number): string | undefined {
	return formatClockTime(step.status === "running"
		? (step.lastActivityAt ?? step.currentToolStartedAt ?? fallback ?? step.startedAt)
		: (step.endedAt ?? step.lastActivityAt ?? fallback ?? step.startedAt));
}

function nestedTimestampPrefix(timestamp: string | undefined): string {
	return timestamp ? `[${timestamp}] ` : "";
}

function nestedActivity(input: Pick<NestedRunSummary | NestedStepSummary, "activityState" | "lastActivityAt" | "currentTool" | "currentToolStartedAt" | "currentPath" | "turnCount" | "toolCount">, state: NestedRunSummary["state"] | NestedStepSummary["status"], snapshotNow?: number): string {
	const facts: string[] = [];
	if (input.currentTool && input.currentToolStartedAt !== undefined && snapshotNow !== undefined) facts.push(`${input.currentTool} ${formatDuration(Math.max(0, snapshotNow - input.currentToolStartedAt))}`);
	else if (input.currentTool) facts.push(input.currentTool);
	if (input.currentPath) facts.push(shortenPath(input.currentPath));
	if (input.turnCount !== undefined) facts.push(formatTurnWords(input.turnCount));
	if (input.toolCount !== undefined) facts.push(formatToolUseStat(input.toolCount));
	const activity = buildLiveStatusLine(input, snapshotNow);
	if (activity && facts.length) return `${activity} · ${facts.join(" · ")}`;
	if (activity) return activity;
	if (facts.length) return facts.join(" · ");
	if (state === "running") return "thinking…";
	if (state === "queued" || state === "pending") return "queued…";
	if (state === "paused") return "Paused";
	if (state === "stopped") return "Stopped";
	if (state === "partial") return "Partial";
	if (state === "failed") return "Failed";
	return "Done";
}

function formatNestedWidgetLines(children: NestedRunSummary[] | undefined, theme: Theme, width: number, expanded: boolean, snapshotNow?: number, lineBudget = expanded ? 12 : 1): string[] {
	if (!children?.length || lineBudget <= 0) return [];
	if (!expanded) {
		type CollapsedRow = { text: string; prefix: string };
		const rows: CollapsedRow[] = [];
		const maxLeaves = 4;
		const maxLines = Math.min(6, lineBudget);
		let leaves = 0;
		let overflow = 0;
		const appendLeaf = (step: NestedStepSummary | NestedRunSummary, prefix: string, fallback?: number): void => {
			if (leaves >= maxLeaves) {
				overflow++;
				return;
			}
			leaves++;
			const state = "status" in step ? step.status : step.state;
			const modelThinking = formatModelThinking(step.model, step.thinking);
			const activity = nestedActivity(step, state, snapshotNow ?? fallback);
			const timestamp = "status" in step ? nestedStepTimestamp(step, fallback) : formatClockTime(nestedRunEventTime(step));
			const error = step.error ? ` · ${step.error}` : "";
			const name = "status" in step ? childDisplayName(step) : nestedRunName(step);
			rows.push({
				prefix,
				text: `${nestedTimestampPrefix(timestamp)}${nestedStatusGlyph(state, theme, undefined, childThinkingLevel(step))} ${name} · ${state}${modelThinking ? ` · ${modelThinking}` : ""}${activity ? ` · ${activity}` : ""}${error}`,
			});
		};
		for (const child of children) {
			const steps = (child.mode === "parallel" || child.mode === "chain") ? child.steps ?? [] : [];
			if (steps.length > 0) {
				const ownerModelThinking = formatModelThinking(child.model, child.thinking);
				const ownerActivity = nestedActivity(child, child.state, snapshotNow ?? child.lastUpdate);
				const ownerError = child.error ? ` · ${child.error}` : "";
				rows.push({
					prefix: "↳ ",
					text: `OWNER ${nestedStatusGlyph(child.state, theme, nestedRunSeed(child), childThinkingLevel(child))} ${nestedRunName(child)} · ${child.state}${ownerModelThinking ? ` · ${ownerModelThinking}` : ""}${ownerActivity ? ` · ${ownerActivity}` : ""}${ownerError}`,
				});
				for (const step of steps) appendLeaf(step, "↳ │  ", child.lastUpdate);
			} else {
				appendLeaf(child, "↳ ", child.lastUpdate);
			}
		}
		if (overflow > 0) rows.push({ prefix: "↳ ", text: `… +${overflow} more nested leaves` });
		const visibleRows = rows.length <= maxLines
			? rows
			: overflow > 0
				? [...rows.slice(0, Math.max(0, maxLines - 1)), rows.at(-1)!]
				: rows.slice(0, maxLines);
		return visibleRows.map((row, index) => {
			const marker = index === visibleRows.length - 1 ? "└─" : "├─";
			const prefix = row.prefix;
			const text = row.text.startsWith("OWNER ") ? row.text.slice("OWNER ".length) : row.text;
			return truncLine(theme.fg("dim", `${prefix}${marker} ${text}`), width);
		});
	}
	const lines: string[] = [];
	const maxDepth = 2;
	const append = (items: NestedRunSummary[] | undefined, depth: number, prefix: string): void => {
		if (!items?.length || lines.length >= lineBudget) return;
		if (depth > maxDepth) {
			const aggregate = formatNestedAggregate(items);
			if (aggregate && lines.length < lineBudget) lines.push(theme.fg("dim", `${prefix}↳ ${aggregate}`));
			return;
		}
		for (let index = 0; index < items.length; index++) {
			const child = items[index]!;
			if (lines.length >= lineBudget) {
				const aggregate = formatNestedAggregate(items.slice(index));
				if (aggregate) lines[lines.length - 1] = theme.fg("dim", `${prefix}↳ ${aggregate}`);
				return;
			}
			const activity = nestedActivity(child, child.state, snapshotNow ?? child.lastUpdate);
			const error = child.error ? ` · ${child.error}` : "";
			const modelThinking = formatModelThinking(child.model, child.thinking);
			lines.push(theme.fg("dim", `${prefix}↳ ${nestedTimestampPrefix(formatClockTime(nestedRunEventTime(child)))}${nestedStatusGlyph(child.state, theme, nestedRunSeed(child), childThinkingLevel(child))} ${nestedRunName(child)} · ${child.state}${modelThinking ? ` · ${modelThinking}` : ""} · ${activity}${error}`));
			if (depth === maxDepth) {
				const aggregate = formatNestedAggregate([...(child.steps?.flatMap((step) => step.children ?? []) ?? []), ...(child.children ?? [])]);
				if (aggregate && lines.length < lineBudget) lines.push(theme.fg("dim", `${prefix}  ↳ ${aggregate}`));
				continue;
			}
			for (const step of child.steps ?? []) {
				if (lines.length >= lineBudget) return;
				const modelThinking = formatModelThinking(step.model, step.thinking);
				lines.push(theme.fg("dim", `${prefix}  ↳ ${nestedTimestampPrefix(nestedStepTimestamp(step, child.lastUpdate))}${nestedStatusGlyph(step.status, theme, undefined, childThinkingLevel(step))} ${childDisplayName(step)} · ${step.status}${modelThinking ? ` · ${modelThinking}` : ""} · ${nestedActivity(step, step.status, snapshotNow ?? child.lastUpdate)}`));
				append(step.children, depth + 1, `${prefix}    `);
			}
			append(child.children, depth + 1, `${prefix}  `);
		}
	};
	append(children, 0, "");
	return lines.map((line) => truncLine(line, width));
}

function foregroundStyleWidgetStepLines(
	job: AsyncJobState,
	theme: Theme,
	step: NonNullable<AsyncJobState["steps"]>[number],
	itemTitle: "Agent" | "Stage" | "Step",
	index: number,
	total: number,
	expanded: boolean,
	width: number,
	frame?: number,
	/**
	 * `fullTask`: the widget has exactly one running child, so an expanded row may spend lines on its whole task.
	 * `rowShowsAgent`: whether a caller's `rowLabel` renders the step's agent as such.
	 * `laneSummary: false`: the caller's row already names the lane, its role and state, so keep only the lane details;
	 * `laneChips` are the chip values that row shows.
	 */
	options?: { rowLabel?: string; rowShowsAgent?: boolean; rowIndent?: string; detailIndent?: string; rowMarker?: string; includeCurrentPath?: boolean; fullTask?: boolean; laneSummary?: boolean; laneChips?: readonly (string | undefined)[]; sessionCwd?: string },
): string[] {
	const rowIndent = options?.rowIndent ?? "  ";
	const detailIndent = options?.detailIndent ?? "    ";
	const thinking = childThinkingLevel(step);
	const status = widgetStepStatus(step.status, theme, thinking);
	const collapseDetails = shouldCollapseSingleChildDetails(job, step);
	// A row that collapsed into its job's only child stands for the whole run, so it also states the job's tokens.
	// Under a job row that already stated this child's turns and tool uses, this row states them once, not twice —
	// each suppression is gated on the job actually carrying that fact, so nothing is lost. The model badge is the
	// child row's: the job row leaves it out while this row is rendered, so a dropped job badge cannot hide it.
	const jobRowStatesThisChild = !collapseDetails && isSingleChildAsyncJob(job);
	const stats = widgetStepStats(theme, step, {
		snapshotNow: job.updatedAt,
		fallbackTokens: collapseDetails ? job.totalTokens : undefined,
		includeTurns: !(jobRowStatesThisChild && widgetJobTurns(job, job.steps) !== undefined),
		includeTools: !(jobRowStatesThisChild && job.toolCount !== undefined),
	});
	const modelDisplay = modelThinkingBadge(theme, step.model, step.thinking);
	const displayName = collapseDetails ? singleChildAgentName(job, step) : childDisplayName(step);
	const stageName = itemTitle === "Stage"
		? compactTaskText(undefined, step.label) ?? boundedLaneValue(step.workflowKey) ?? displayName
		: undefined;
	const stageIdentity = stageName && stageName !== displayName ? `${stageName} (${displayName})` : stageName ?? displayName;
	const rowLabel = collapseDetails ? displayName : (options?.rowLabel ?? `${itemTitle} ${index}/${total}: ${itemTitle === "Stage" ? stageIdentity : displayName}`);
	// A default row shows the agent as its name, or as the `<agent>: ` prefix of a generated session name.
	const rowShowsAgent = options?.rowLabel !== undefined && !collapseDetails
		? options.rowShowsAgent === true
		: displayName === step.agent || displayName.startsWith(`${step.agent}: `);
	const rowMarker = options?.rowMarker ? `${options.rowMarker} ` : "";
	const rowStart = `${rowIndent}${rowMarker}${widgetStepGlyph(step.status, theme, widgetStepRunningSeed(step, index - 1), frame, thinking)} `;
	// Canonical fact order: identity, context badge, model, state, then turns, tools, tokens, duration.
	const rowContext = contextModeBadge(theme, step.context);
	const rowState = ` ${theme.fg("dim", "·")} ${status}`;
	// The label is cut to leave room for the context badge, the state and the stats, which no other line repeats:
	// it must not be shortened to make room for a model badge the row may drop below. Callers reserve the prefixes
	// they add (the card's own tree prefix is already taken off by the time this card is built), so this width is
	// the row's whole budget.
	const rowStats = stats ? ` ${theme.fg("dim", "·")} ${stats}` : "";
	const shownLabel = fitRowLabel(rowLabel, rowStart, `${rowContext}${rowState}${rowStats}`, width);
	// The model badge is dropped first when the row would not fit, so a long model name never hides the state.
	const withModel = `${rowStart}${themeBold(theme, shownLabel)}${rowContext}${modelDisplay}${rowState}${rowStats}`;
	const lines = [modelDisplay && visibleWidth(withModel) > width
		? `${rowStart}${themeBold(theme, shownLabel)}${rowContext}${rowState}${rowStats}`
		: withModel];
	const lane = projectAsyncLane(job, step, options?.sessionCwd);
	if (lane && options?.laneSummary === false) {
		// The caller drops this step row and its context badge, so only the caller's own row can show the chip.
		const laneDetails = formatLaneProjectionDetails(lane, theme, { chips: options.laneChips });
		if (laneDetails) lines.push(`${detailIndent}${laneDetails}`);
	} else if (lane) lines.push(...formatLaneProjectionLines(lane, theme, detailIndent, { text: shownLabel, ...(rowShowsAgent && shownLabel === rowLabel ? { agent: step.agent } : {}), state: step.status, chips: [step.context] }));
	// Multi-job cards prefix every line with a 4-column tree continuation after this returns.
	const fullTask = expanded && options?.fullTask && step.status === "running" ? expandedTaskLines(step.description, step.label, width - detailIndent.length - 4) : undefined;
	const task = fullTask ? undefined : collapseDetails ? stepTaskSummary(step, displayName) : compactTaskText(step.description, step.label);
	for (const line of fullTask ?? []) lines.push(`${detailIndent}${theme.fg("dim", line)}`);
	if (task) lines.push(`${detailIndent}${theme.fg("dim", `task: ${task}`)}`);
	const progressRow = step.status === "running" ? reportedProgressRow(step, theme, detailIndent, width - 4) : undefined;
	if (progressRow) lines.push(progressRow);
	const activity = widgetStepActivityLine(step, width, expanded, job.updatedAt);
	const currentPath = options?.includeCurrentPath && step.currentPath ? shortenPath(step.currentPath) : undefined;
	const activityWithPath = currentPath && activity && !activity.includes(currentPath)
		? `${activity} · ${currentPath}`
		: activity ?? currentPath;
	if (activityWithPath) lines.push(`${detailIndent}${theme.fg("dim", `⎿  ${activityWithPath}`)}`);
	for (const nestedLine of formatNestedWidgetLines(step.children, theme, width, expanded, job.updatedAt, expanded ? 12 : 6)) {
		lines.push(`${detailIndent}${nestedLine}`);
	}
	const error = step.error?.trim() || step.execution?.error?.trim();
	if (error) lines.push(`${detailIndent}${theme.fg("error", `error: ${oneLine(error)}`)}`);
	if (step.status === "running") {
		if (!expanded) lines.push(`${detailIndent}${theme.fg("accent", liveDetailHintText())}`);
		const output = widgetOutputPath(job, step);
		if (output) lines.push(`${detailIndent}${theme.fg("dim", `output: ${shortenPath(output)}`)}`);
		if (expanded) {
			const liveStatus = buildLiveStatusLine(step, job.updatedAt);
			if (liveStatus && liveStatus !== activity) lines.push(`${detailIndent}${theme.fg("accent", liveStatus)}`);
			for (const tool of step.recentTools?.slice(-3) ?? []) {
				const maxArgsLen = Math.max(40, width - 30);
				const argsPreview = renderToolArgsPreview(tool.args, maxArgsLen, expanded);
				lines.push(`${detailIndent}  ${theme.fg("dim", `${tool.tool}${argsPreview ? `: ${argsPreview}` : ""}`)}`);
			}
			for (const line of compactRecentOutputLines(step.recentOutput)) {
				lines.push(`${detailIndent}  ${theme.fg("dim", line)}`);
			}
		}
	}
	return lines;
}

function hostStepWidgetLines(job: AsyncJobState, theme: Theme, indent: string): string[] {
	const rows = projectAsyncWorkflowRows([], job.hostSteps).filter((row) => row.kind);
	const visible = rows.slice(0, 8);
	const lines = visible.map((row) => {
		const state = hostStepVerdictLabel(row.state as HostStepState, row.verdict as HostStepVerdict | undefined);
		const glyph = state === "running" ? theme.fg("accent", "●")
			: state === "pending" ? theme.fg("muted", "◦")
			: state === "pass" ? theme.fg("success", "✓")
			: state === "fail" || state === "error" ? theme.fg("error", "✗")
			: theme.fg("warning", "■");
		const details = [
			row.provider ? `provider:${row.provider}` : undefined,
			row.role ? `role:${row.role}` : undefined,
			row.target,
			row.detail,
			row.reasonCode ? `reason:${row.reasonCode}` : undefined,
			row.freshness?.stale ? "stale" : row.freshness?.observedRef ? `ref:${row.freshness.observedRef}` : undefined,
			row.reportPath ? `out:${hostStepReportName(row.reportPath)}` : undefined,
		].filter(Boolean).join(" · ");
		return `${indent}${glyph} ${row.kind}: ${row.name} · ${state}${details ? ` · ${details}` : ""}`;
	});
	if (rows.length > visible.length) lines.push(`${indent}${theme.fg("dim", `… +${rows.length - visible.length} host steps hidden`)}`);
	return lines;
}

function foregroundStyleWidgetDetails(job: AsyncJobState, theme: Theme, expanded: boolean, width: number, frame?: number, projection = buildWorkflowWidgetProjection(job), fullTask = false): string[] {
	const steps = projection.steps.filter((step) => !projection.materializedKeys?.has(step.workflowKey ?? "") && !projection.materializedKeys?.has(step.runId ?? ""));
	const checklist = widgetChecklistWithoutMaterializedChildren(projection);
	if (!expanded && job.mode === "workflow") {
		return compactWorkflowWidgetBodyLines(job, theme, frame, projection);
	}
	if (!steps.length) {
		const lane = projectAsyncLane(job, laneStepForJob(job, steps), projection.sessionCwd);
		return [
			...(expanded ? workflowPreflightLines(job) : []),
			...workflowChecklistWidgetLines(checklist, theme, "  ", expanded, frame, { liveWidget: true }),
			...(lane ? formatLaneProjectionLines(lane, theme, "  ", jobRowHeader(job)) : []),
			...hostStepWidgetLines(job, theme, "  "),
			`  ${theme.fg("dim", `⎿  ${widgetActivity(job)}`)}`,
			...formatNestedWidgetLines(job.nestedChildren, theme, width, expanded, job.updatedAt, expanded ? 12 : 6).map((line) => `  ${line}`),
		];
	}
	if (job.mode === "chain" && !job.activeParallelGroup && job.parallelGroups?.length) return widgetChainDetails(job, theme, expanded, width, frame, fullTask, projection.sessionCwd);
	const lines: string[] = [
		...(expanded ? workflowPreflightLines(job) : []),
		...workflowChecklistWidgetLines(checklist, theme, "  ", expanded, frame, { includeItemErrors: !expanded, liveWidget: true }),
	];
	const group = activeParallelWidgetGroup(job);
	if (group) {
		lines.push(...parallelWidgetGroupDetails(job, theme, group, expanded, width, frame, Boolean(job.activeParallelGroup), fullTask, projection.sessionCwd));
	} else {
		const { stageProgress, plannedKeys } = projection;
		const total = job.mode === "chain"
			? job.chainStepCount ?? job.stepsTotal ?? steps.length
			: stageProgress?.total ?? job.stepsTotal ?? steps.length;
		const stageTotal = stageProgress?.total ?? total;
		const extraStepCount = plannedKeys
			? steps.filter((step) => step.workflowKey === undefined || !plannedKeys.has(step.workflowKey)).length
			: total;
		let extraStepIndex = 0;
		for (const [index, step] of steps.entries()) {
			const isPlannedStage = plannedKeys !== undefined && step.workflowKey !== undefined && plannedKeys.has(step.workflowKey);
			const itemTitle = isPlannedStage ? "Stage" : "Step";
			const displayIndex = isPlannedStage ? (step.index ?? index) + 1 : plannedKeys ? ++extraStepIndex : index + 1;
			const displayTotal = isPlannedStage ? stageTotal : extraStepCount;
			lines.push(...foregroundStyleWidgetStepLines(job, theme, step, itemTitle, displayIndex, displayTotal, expanded, width, frame, { fullTask, sessionCwd: projection.sessionCwd }));
		}
	}
	lines.push(...hostStepWidgetLines(job, theme, "  "));
	const attached = new Set(steps.flatMap((step) => step.children?.map((child) => child.id) ?? []));
	const unattached = job.nestedChildren?.filter((child) => !attached.has(child.id)) ?? [];
	for (const nestedLine of formatNestedWidgetLines(unattached, theme, width, expanded, job.updatedAt, expanded ? 12 : 6)) {
		lines.push(`  ${nestedLine}`);
	}
	return lines;
}

/** `reservedLines` are lines the caller renders after these, such as materialized workflow children. */
function buildSingleWidgetLines(job: AsyncJobState, theme: Theme, width: number, expanded: boolean, frame?: number, projection = buildWorkflowWidgetProjection(job), reservedLines = 0, fullTask = false): string[] {
	if (expanded && job.mode === "workflow" && (projection.checklist?.total || projection.children?.length)) {
		return widgetWorkflowCardLines(job, theme, width, frame, projection).map((line) => truncLine(line, width));
	}
	if ((!expanded || projection.inlineFleetCovered) && job.mode === "workflow") return [compactWorkflowHeaderLine(job, theme, width), ...compactWorkflowWidgetBodyLines(job, theme, frame, projection, widgetLineBudget(expanded) - 1 - reservedLines)].map((line) => truncLine(line, width));
	const stats = widgetStats(job, theme, projection, !expanded);
	const count = job.mode === "workflow"
		? projection.checklist?.total ?? projection.stageProgress?.total ?? job.stepsTotal ?? job.agents?.length ?? job.steps?.length
		: job.mode === "chain" ? job.chainStepCount : projection.stageProgress?.total ?? job.stepsTotal ?? job.agents?.length ?? job.steps?.length;
	const mode = widgetJobName(job);
	const title = isSingleChildAsyncJob(job)
		? "async subagent"
		: `async subagent ${mode}${count && count > 1 ? ` (${count})` : ""}`;
	const checklistPrimary = !expanded && job.mode === "workflow" && projection.checklist !== undefined;
	const collapseDetails = !checklistPrimary && job.steps?.length === 1 && shouldCollapseSingleChildDetails(job, job.steps[0]!);
	// The child row states the model while it is rendered, so the summary leaves it out: a badge this row would
	// drop on a narrow line would otherwise disappear from both rows.
	const childRowStatesModel = !collapseDetails && isSingleChildAsyncJob(job);
	const summary = fitOptionalSegment(
		width,
		`${widgetStatusGlyph(job, theme, frame)} ${themeBold(theme, mode)}${contextModeBadge(theme, job.context)}`,
		childRowStatesModel ? "" : widgetJobModelBadge(theme, projection.steps),
		stats ? ` ${theme.fg("dim", "·")} ${stats}` : "",
	);
	return [
		`${theme.fg("toolTitle", themeBold(theme, title))} ${theme.fg("dim", "· background")}`,
		...(collapseDetails ? [] : [summary]),
		...foregroundStyleWidgetDetails(job, theme, expanded, width, frame, projection, fullTask),
	].map((line) => truncLine(line, width));
}

function compactSingleWidgetLines(job: AsyncJobState, theme: Theme, width: number, frame?: number, projection = buildWorkflowWidgetProjection(job)): string[] {
	const fullLines = buildSingleWidgetLines(job, theme, width, false, frame, projection);
	if (fullLines.length <= 10 || !job.steps?.length || (job.mode !== "parallel" && !job.activeParallelGroup)) return fullLines;

	const group = activeParallelWidgetGroup(job);
	if (!group) return fullLines;
	const rows = parallelWidgetStepRows(group.steps, group.total, Boolean(job.activeParallelGroup));
	const lines = fullLines.slice(0, 2);
	lines.push(parallelWidgetGroupHeader(group, theme, frame));
	for (const [rowIndex, row] of rows.entries()) {
		const step = row.step;
		const thinking = childThinkingLevel(step);
		const status = widgetStepStatus(step.status, theme, thinking);
		const activity = widgetStepActivityLine(step, width, false, job.updatedAt);
		const stepStats = widgetStepStats(theme, step, { snapshotNow: job.updatedAt });
		const modelDisplay = modelThinkingBadge(theme, step.model, step.thinking);
		const task = compactTaskText(step.description, step.label);
		const taskSuffix = task ? ` ${theme.fg("dim", "·")} ${theme.fg("dim", `task: ${task}`)}` : "";
		const activitySuffix = activity ? ` ${theme.fg("dim", "·")} ${theme.fg("dim", activity)}` : "";
		const marker = rowIndex === rows.length - 1 && rowIndex >= group.total - 1 ? "└─" : "├─";
		const rowStart = `    ${marker} ${widgetStepGlyph(step.status, theme, widgetStepRunningSeed(step, row.index), frame, thinking)} `;
		// Canonical fact order: identity, context badge, model, state, then the stats, and only then what the step is
		// still doing. The label is cut to leave room for the context badge, the state and the stats; the model badge
		// is the first thing dropped when the row would not fit.
		const rowContext = contextModeBadge(theme, step.context);
		const rowState = ` ${theme.fg("dim", "·")} ${status}`;
		const rowStats = stepStats ? ` ${theme.fg("dim", "·")} ${stepStats}` : "";
		const shownLabel = fitRowLabel(row.rowLabel, rowStart, `${rowContext}${rowState}${rowStats}`, width);
		const tail = `${taskSuffix}${activitySuffix}`;
		const compose = (badge: string): string => `${rowStart}${themeBold(theme, shownLabel)}${rowContext}${badge}${rowState}${rowStats}`;
		const withModel = compose(modelDisplay);
		lines.push(`${!modelDisplay || visibleWidth(withModel) <= width ? withModel : compose("")}${tail}`);
		const progressRow = step.status === "running" ? reportedProgressRow(step, theme, "      ", width) : undefined;
		if (progressRow) lines.push(progressRow);
		const lane = projectAsyncLane(job, step, projection.sessionCwd);
		if (lane) lines.push(...formatLaneProjectionLines(lane, theme, "      ", { text: shownLabel, ...(row.showsAgent && shownLabel === row.rowLabel ? { agent: step.agent } : {}), state: step.status, chips: [step.context] }));
		for (const nestedLine of formatNestedWidgetLines(step.children, theme, width, false, job.updatedAt, 6)) lines.push(`      ${nestedLine}`);
	}
	lines.push(...hostStepWidgetLines(job, theme, "  "));
	if (job.steps.some((step) => step.status === "running")) lines.push(theme.fg("accent", `  ${liveDetailHintText()}`));
	return lines.map((line) => truncLine(line, width));
}

type WidgetRenderTier = "full" | "single-line" | "progressive";

interface WidgetLayoutSession {
	expanded: boolean;
	rows: number;
	columns: number;
	tier: WidgetRenderTier;
	lockedRows?: number;
	rootJobCount?: number;
	visibleJobKeys: string[];
}

const RESERVED_NON_WIDGET_ROWS = 19;

let widgetLayoutSession: WidgetLayoutSession | undefined;

function resetWidgetLayoutSession(): void {
	widgetLayoutSession = undefined;
}

function estimateAvailableWidgetRows(): number {
	const rows = process.stdout.rows || 30;
	return Math.max(1, rows - RESERVED_NON_WIDGET_ROWS);
}

function currentTerminalRows(): number {
	return process.stdout.rows || 30;
}

function currentTerminalColumns(): number {
	return process.stdout.columns || 120;
}

function widgetSessionMatches(expanded: boolean): boolean {
	return widgetLayoutSession?.expanded === expanded
		&& widgetLayoutSession.rows === currentTerminalRows()
		&& widgetLayoutSession.columns === currentTerminalColumns();
}

function widgetHeaderCounts(jobs: AsyncJobState[]): { running: AsyncJobState[]; queued: AsyncJobState[]; complete: AsyncJobState[]; failed: AsyncJobState[]; paused: AsyncJobState[]; stopped: AsyncJobState[] } {
	return {
		running: jobs.filter((job) => job.status === "running"),
		queued: jobs.filter((job) => job.status === "queued"),
		complete: jobs.filter((job) => job.status === "complete"),
		failed: jobs.filter((job) => job.status === "failed"),
		paused: jobs.filter((job) => job.status === "paused"),
		stopped: jobs.filter((job) => job.status === "stopped"),
	};
}

// Round elapsed tracking for the collapsed one-line widget, keyed per mounted ui.
// A "round" starts when the widget first observes a running job and ends when it
// observes none. Timing is snapshot-based (renderWidget/container.render
// observations), not a lifecycle-event clock, so sub-debounce transitions may be
// merged by the caller. State is intentionally not cleared in component.dispose():
// compaction can temporarily unmount the widget without ending the round.
interface WidgetRoundState {
	startedAt: number;
}
const roundStateByUi = new WeakMap<object, WidgetRoundState>();
function trackSubagentsRound(ui: object, jobs: readonly AsyncJobState[], now: number): void {
	const running = jobs.filter((job) => job.status === "running");
	if (running.length > 0) {
		// Seed from the oldest running job so a round restored after a session resume matches the job rows.
		if (!roundStateByUi.has(ui)) roundStateByUi.set(ui, { startedAt: Math.min(now, ...running.map((job) => job.startedAt ?? now)) });
		return;
	}
	roundStateByUi.delete(ui);
}
function roundElapsedSuffix(ui: object, now: number): string {
	const state = roundStateByUi.get(ui);
	return state ? ` ${formatRoundElapsed(now - state.startedAt)}` : "";
}
function formatRoundElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = total % 60;
	if (hours > 0) return `${hours}h${minutes}m${seconds}s`;
	if (minutes > 0) return `${minutes}m${seconds}s`;
	return `${seconds}s`;
}
const ATTENTION_STATUSES = ["failed", "stopped", "paused", "partial", "rejected"] as const;
/** The statuses a card row stands for, one per run. A workflow with materialized child runs counts
 *  through them, as `runningLeafAgentCount` does, so a workflow that failed because its child failed
 *  is one failure. The workflow adds its own status only when no child carries it, so a workflow that
 *  failed after its children finished still reads as failed. */
function leafStatuses(job: AsyncJobState, projectionFor: WorkflowWidgetProjectionLookup): AsyncJobState["status"][] {
	const children = job.mode === "workflow" ? projectionFor(job).children ?? [] : [];
	if (children.length === 0) return [job.status];
	const statuses = children.flatMap((child) => leafStatuses(child, projectionFor));
	return statuses.includes(job.status) ? statuses : [...statuses, job.status];
}
/** The one summary both states of the card show, so folded and unfolded cannot disagree.
 *  `roots` are the rows the card renders; a child run folded into a workflow row is counted
 *  through that row, so it is neither counted twice nor hidden. */
function widgetSummary(roots: AsyncJobState[], projectionFor: WorkflowWidgetProjectionLookup, runningSuffix = ""): { parts: string[]; counts: ReturnType<typeof widgetHeaderCounts>; hasActive: boolean } {
	const counts = widgetHeaderCounts(roots);
	const hasActive = counts.running.length > 0 || counts.queued.length > 0;
	const parts: string[] = [];
	const runningAgents = roots.reduce((total, job) => total + runningLeafAgentCount(job, projectionFor), 0);
	// A running workflow whose steps are not materialized child runs owns no counted agent, so the
	// card would otherwise look idle while it is working.
	if (runningAgents > 0) parts.push(`${formatAgentRunningLabel(runningAgents)}${runningSuffix}`);
	else if (counts.running.length > 0) parts.push(`${counts.running.length} running${runningSuffix}`);
	if (counts.queued.length > 0) parts.push(`${counts.queued.length} queued`);
	// Runs that need attention stay visible while other runs are active: folding the card, or having
	// a workflow row above them, must not hide a failure.
	const statuses = roots.flatMap((job) => leafStatuses(job, projectionFor));
	for (const status of ATTENTION_STATUSES) {
		const count = statuses.filter((leaf) => leaf === status).length;
		if (count > 0) parts.push(`${count} ${status}`);
	}
	if (!hasActive && counts.complete.length > 0) parts.push(`${counts.complete.length}/${roots.length} done`);
	return { parts, counts, hasActive };
}
function widgetSummaryText(summary: ReturnType<typeof widgetSummary>, total: number): string {
	return summary.parts.join(", ") || `${total} total`;
}
function buildSingleLineWidgetLines(jobs: AsyncJobState[], theme: Theme, width: number, frame?: number, elapsedSuffix = "", projectionFor: WorkflowWidgetProjectionLookup = workflowWidgetProjectionLookup()): string[] {
	const summary = widgetSummary(jobs, projectionFor, elapsedSuffix);
	const { counts, hasActive } = summary;
	const glyph = counts.running.length > 0 ? runningGlyph(animatedSeed(widgetJobsRunningSeed(counts.running), frame)) : hasActive ? "●" : "○";
	const tone = activeHeaderTone(theme, hasActive);
	return [truncLine(`${tone(glyph)} ${tone("subagents")} (${widgetSummaryText(summary, jobs.length)})`, width)];
}

function orderedWidgetJobs(jobs: AsyncJobState[]): AsyncJobState[] {
	return [
		...jobs.filter((job) => job.status === "running"),
		...jobs.filter((job) => job.status === "queued"),
		...jobs.filter((job) => job.status !== "running" && job.status !== "queued"),
	];
}

function progressiveJobKey(job: AsyncJobState): string {
	return job.asyncId;
}

function isProgressiveActiveJob(job: AsyncJobState | undefined): boolean {
	return job?.status === "running" || job?.status === "queued";
}

function selectProgressiveJobKeys(jobs: AsyncJobState[], previousKeys: string[], bodyRows: number): string[] {
	if (bodyRows <= 0) return [];
	const jobsByKey = new Map(jobs.map((job) => [progressiveJobKey(job), job]));
	const selected: string[] = [];
	const append = (key: string): void => {
		if (selected.includes(key) || !jobsByKey.has(key)) return;
		selected.push(key);
	};
	for (const key of previousKeys) {
		if (!isProgressiveActiveJob(jobsByKey.get(key))) continue;
		append(key);
		if (selected.length >= bodyRows) return selected;
	}
	for (const job of orderedWidgetJobs(jobs)) {
		if (!isProgressiveActiveJob(job)) continue;
		const key = progressiveJobKey(job);
		append(key);
		if (selected.length >= bodyRows) break;
	}
	if (selected.length >= bodyRows) return selected;
	for (const key of previousKeys) {
		if (isProgressiveActiveJob(jobsByKey.get(key))) continue;
		append(key);
		if (selected.length >= bodyRows) return selected;
	}
	for (const job of orderedWidgetJobs(jobs)) {
		const key = progressiveJobKey(job);
		append(key);
		if (selected.length >= bodyRows) break;
	}
	return selected;
}

// Counts the leaf entries collectFleetStatusEntries (fleet-status.ts) makes for a running async job,
// so this matches FleetView's "N active agents": a workflow counts only its loaded child runs;
// another job counts its active steps, synthesized from `agents` when it has no steps.
function runningLeafAgentCount(job: AsyncJobState, projectionFor: WorkflowWidgetProjectionLookup): number {
	if (job.mode === "workflow") return (projectionFor(job).children ?? []).reduce((total, child) => total + runningLeafAgentCount(child, projectionFor), 0);
	if (job.status !== "running") return 0;
	const sequential = job.mode === "chain" && !job.activeParallelGroup;
	const current = job.currentStep ?? 0;
	const steps = job.steps?.length
		? job.steps
		: job.agents?.map((_, index) => ({ index, status: sequential && index !== current ? "pending" : "running" }));
	if (!steps?.length) return 1;
	return steps.filter((step, offset) => ["running", "queued", "pending"].includes(step.status)
		&& !(step.status === "pending" && sequential && (step.index ?? offset) !== current)).length;
}

function progressiveHeaderLine(jobs: AsyncJobState[], theme: Theme, width: number, frame: number | undefined, projectionFor: WorkflowWidgetProjectionLookup): string {
	const summary = widgetSummary(jobs, projectionFor);
	const { counts, hasActive } = summary;
	const glyph = counts.running.length > 0 ? runningGlyph(animatedSeed(widgetJobsRunningSeed(counts.running), frame)) : hasActive ? "●" : "○";
	const tone = activeHeaderTone(theme, hasActive);
	return truncLine(`${tone(glyph)} ${tone("Async agents")} ${theme.fg("dim", "·")} ${theme.fg("dim", widgetSummaryText(summary, jobs.length))}`, width);
}

function progressiveJobLine(job: AsyncJobState, theme: Theme, width: number, frame?: number, projection = buildWorkflowWidgetProjection(job), compactRows = job.mode === "workflow" ? compactWorkflowLaneRows(job, projection.checklist) : undefined): string {
	const compactWorkflow = job.mode === "workflow";
	const stats = compactWorkflow ? compactWorkflowStats(job, compactRows ?? [], theme, projection) : widgetStats(job, theme, projection, true);
	if (compactWorkflow) {
		const bottleneck = compactWorkflowBottleneck(compactRows ?? [], job);
		const suffix = [stats, bottleneck ? theme.fg(bottleneck.tone, `bottleneck · ${bottleneck.text}`) : undefined].filter((value): value is string => Boolean(value)).join(` ${theme.fg("dim", "·")} `);
		return truncLine(`  ${widgetStatusGlyph(job, theme, frame)} ${compactWorkflowHeaderLine(job, theme, Math.max(0, width - 4))}${suffix ? ` ${theme.fg("dim", "·")} ${suffix}` : ""}`, width);
	}
	const activity = widgetActivity(job);
	const status = job.status === "complete" ? "done" : job.status;
	const lane = projectAsyncLane(job, laneStepForJob(job, projection.steps), projection.sessionCwd);
	const name = widgetJobName(job);
	const laneSummary = lane
		? [lane.label ?? (lane.role === name ? undefined : lane.role), lane.phase ? `phase:${lane.phase}` : undefined, lane.output ? `out:${lane.output}` : undefined, lane.workspace ? (lane.workspaceIsSessionDir ? undefined : `workspace:${lane.workspace}`) : `ref:${lane.ref}`].filter(Boolean).join(" · ")
		: "";
	// Only the context chip repeats the row: the activity text that also says `long-running` comes last and is often truncated.
	const laneSignals = lane
		? [lane.next ? `next:${lane.next}` : undefined, ...lane.chips.filter((chip) => chip !== job.context).map((chip) => formatLaneChip(chip, theme))].filter(Boolean).join(" · ")
		: "";
	const parts = [
		`${themeBold(theme, name)}${contextModeBadge(theme, job.context)}`,
		theme.fg("dim", status),
		laneSignals ? laneSignals : "",
		laneSummary ? theme.fg("dim", laneSummary) : "",
		stats,
		activity && activity.toLowerCase() !== status ? theme.fg("dim", activity) : "",
	].filter(Boolean);
	return truncLine(`  ${widgetStatusGlyph(job, theme, frame)} ${parts.join(` ${theme.fg("dim", "·")} `)}`, width);
}

function progressiveHiddenLine(hiddenJobs: AsyncJobState[], theme: Theme, width: number): string {
	const counts = widgetHeaderCounts(hiddenJobs);
	const parts: string[] = [];
	if (counts.running.length > 0) parts.push(`${counts.running.length} running`);
	if (counts.queued.length > 0) parts.push(`${counts.queued.length} queued`);
	const finished = counts.complete.length + counts.failed.length + counts.paused.length + counts.stopped.length;
	if (finished > 0) parts.push(`${finished} finished`);
	return truncLine(theme.fg("dim", `  +${hiddenJobs.length} more${parts.length ? ` (${parts.join(", ")})` : ""}`), width);
}

function buildProgressiveWidgetLines(jobs: AsyncJobState[], theme: Theme, width: number, lockedRows: number, previousKeys: string[], frame?: number, projectionFor: WorkflowWidgetProjectionLookup = workflowWidgetProjectionLookup(), elapsedSuffix = ""): { lines: string[]; visibleJobKeys: string[]; contentRows: number } {
	const rowCount = Math.max(1, lockedRows);
	if (rowCount === 1) return { lines: buildSingleLineWidgetLines(jobs, theme, width, frame, elapsedSuffix, projectionFor), visibleJobKeys: [], contentRows: 1 };

	const bodyRows = rowCount - 1;
	let visibleJobKeys = selectProgressiveJobKeys(jobs, previousKeys, bodyRows);
	const jobsByKey = new Map(jobs.map((job) => [progressiveJobKey(job), job]));
	let visibleJobs = visibleJobKeys.map((key) => jobsByKey.get(key)).filter((job): job is AsyncJobState => Boolean(job));
	let hiddenJobs = jobs.filter((job) => !visibleJobKeys.includes(progressiveJobKey(job)));
	const needsHiddenLine = hiddenJobs.length > 0;

	if (needsHiddenLine && visibleJobs.length >= bodyRows && bodyRows > 0) {
		visibleJobs = visibleJobs.slice(0, bodyRows - 1);
		visibleJobKeys = visibleJobs.map(progressiveJobKey);
		hiddenJobs = jobs.filter((job) => !visibleJobKeys.includes(progressiveJobKey(job)));
	}

	// Rows left after every visible job line show the visible workflows' lanes.
	let spareRows = rowCount - 1 - visibleJobs.length - (hiddenJobs.length > 0 ? 1 : 0);
	const lines = [progressiveHeaderLine(jobs, theme, width, frame, projectionFor)];
	for (const job of visibleJobs) {
		const projection = projectionFor(job);
		const laneRows = job.mode === "workflow" ? compactWorkflowLaneRows(job, projection.checklist) : undefined;
		lines.push(progressiveJobLine(job, theme, width, frame, projection, laneRows));
		if (!laneRows || projection.inlineFleetCovered) continue;
		const laneLines = foldEarlierDoneLines(laneRows, spareRows, (row) => truncLine(compactWorkflowLaneLine(row, theme, "    ", frame), width), (hidden) => truncLine(`    ${theme.fg("dim", `… ${hidden} earlier done`)}`, width)).slice(0, spareRows);
		lines.push(...laneLines);
		spareRows -= laneLines.length;
	}
	if (hiddenJobs.length > 0 && lines.length < rowCount) lines.push(progressiveHiddenLine(hiddenJobs, theme, width));
	const contentRows = Math.min(lines.length, rowCount);
	while (lines.length < rowCount) lines.push(" ");
	return { lines: lines.slice(0, rowCount), visibleJobKeys, contentRows };
}

function collapsedWidgetLineBudget(rows: number): number {
	return Math.max(10, Math.min(14, Math.floor(rows * 0.35)));
}

function paddedWidgetLine(line: string, width: number): string {
	if (width <= 2) return " ".repeat(Math.max(0, width));
	const text = ` ${truncLine(line, width - 2)} `;
	return `${text}${" ".repeat(Math.max(0, width - visibleWidth(text)))}`;
}

function widgetLineBudget(expanded: boolean): number {
	const rows = currentTerminalRows();
	return expanded ? Math.max(12, Math.min(24, Math.floor(rows * 0.55))) : collapsedWidgetLineBudget(rows);
}

/** `fleetCommand`: `/subagents-fleet` is registered, so the expanded cut-off line can point to the full detail there. */
function fitWidgetLineBudget(lines: string[], theme: Theme, width: number, expanded: boolean, fleetCommand = false): string[] {
	const budget = widgetLineBudget(expanded);
	if (lines.length <= budget) return lines;
	const visibleLines = Math.max(1, budget - 1);
	const hiddenCount = lines.length - visibleLines;
	const hint = expanded
		? `… ${hiddenCount} live-detail lines hidden${fleetCommand ? " · see /subagents-fleet" : ""}`
		: `… ${hiddenCount} lines hidden · ${expandKeyHint("to expand")}`;
	return [...lines.slice(0, visibleLines), truncLine(theme.fg("dim", hint), width)];
}

function fitAdaptiveWidgetLines(jobs: AsyncJobState[], buildLines: () => string[], theme: Theme, width: number, expanded: boolean, frame?: number, projectionFor?: WorkflowWidgetProjectionLookup, layout: AsyncWidgetLayout = "adaptive", elapsedSuffix = "", fleetCommand = false): string[] {
	if (expanded) {
		resetWidgetLayoutSession();
		return fitWidgetLineBudget(buildLines(), theme, width, true, fleetCommand);
	}

	const hasMatchingSession = widgetSessionMatches(expanded);
	const rows = currentTerminalRows();
	const columns = currentTerminalColumns();
	const availableRows = estimateAvailableWidgetRows();

	if (hasMatchingSession && widgetLayoutSession?.tier === "single-line") {
		return buildSingleLineWidgetLines(jobs, theme, width, frame, elapsedSuffix, projectionFor);
	}

	// A run leaving the crowded card frees the rows it was using, and the detailed layout may fit in them
	// again. Re-decide the tier then, the way a fresh mount would, instead of holding the compact tier for
	// the rest of the session. Content-only updates keep the fixed height they lock here (#186).
	if (hasMatchingSession && layout === "adaptive" && widgetLayoutSession?.tier === "progressive"
		&& jobs.length < (widgetLayoutSession.rootJobCount ?? 0)) {
		resetWidgetLayoutSession();
	}

	if (hasMatchingSession && widgetLayoutSession?.tier === "progressive" && widgetLayoutSession.lockedRows !== undefined) {
		const session = widgetLayoutSession;
		const lockedRows = widgetLayoutSession.lockedRows;
		let rendered = buildProgressiveWidgetLines(jobs, theme, width, lockedRows, session.visibleJobKeys, frame, projectionFor, elapsedSuffix);
		// The height stays fixed across content-only updates (#186). It grows when a new job would be hidden while the cap
		// has room, and shrinks to content only when root jobs leave, so finished jobs leave no blank rows.
		const capRows = Math.min(availableRows, collapsedWidgetLineBudget(rows));
		if (rendered.visibleJobKeys.length < jobs.length && lockedRows < capRows) {
			rendered = buildProgressiveWidgetLines(jobs, theme, width, capRows, session.visibleJobKeys, frame, projectionFor, elapsedSuffix);
			session.lockedRows = Math.max(lockedRows, rendered.contentRows);
		} else if (jobs.length < (session.rootJobCount ?? 0)) {
			session.lockedRows = rendered.contentRows;
		}
		session.rootJobCount = jobs.length;
		session.visibleJobKeys = rendered.visibleJobKeys;
		return rendered.lines.slice(0, session.lockedRows);
	}

	if (layout === "adaptive") {
		const lines = buildLines();
		if (lines.length <= availableRows) {
			widgetLayoutSession = { expanded, rows, columns, tier: "full", visibleJobKeys: [] };
			return fitWidgetLineBudget(lines, theme, width, false);
		}
		if (availableRows > 2 && jobs.length === 1 && projectionFor?.(jobs[0]!).stageProgress) {
			widgetLayoutSession = { expanded, rows, columns, tier: "full", visibleJobKeys: [] };
			return fitWidgetLineBudget(lines, theme, width, false);
		}
	}

	if (availableRows <= 2) {
		widgetLayoutSession = { expanded, rows, columns, tier: "single-line", visibleJobKeys: [] };
		return buildSingleLineWidgetLines(jobs, theme, width, frame, elapsedSuffix, projectionFor);
	}

	// Lock to the rows the content fills so the fixed-height card has no blank padding.
	const rendered = buildProgressiveWidgetLines(jobs, theme, width, Math.min(availableRows, collapsedWidgetLineBudget(rows)), [], frame, projectionFor, elapsedSuffix);
	const lockedRows = rendered.contentRows;
	widgetLayoutSession = { expanded, rows, columns, tier: "progressive", lockedRows, rootJobCount: jobs.length, visibleJobKeys: rendered.visibleJobKeys };
	return rendered.lines.slice(0, lockedRows);
}

const asyncWidgetUpdates = new WeakMap<ExtensionContext["ui"], (jobs: AsyncJobState[], sessionCwd: string) => void>();
const inlineWorkflowCoverage = new WeakMap<ExtensionContext["ui"], ReadonlyMap<string, string>>();
const asyncWidgetInvalidations = new WeakMap<ExtensionContext["ui"], () => void>();

function inlineWorkflowDescendantKey(children: AsyncJobState["nestedChildren"]): unknown {
	return children?.map((child) => [child.id, child.agent, inlineWorkflowDescendantKey(child.children)]);
}

function inlineWorkflowRowKey(job: AsyncJobState): unknown[] {
	return [
		job.asyncId,
		job.parentWorkflowRunId,
		job.workflowKey,
		job.mode,
		job.currentStep,
		job.activeParallelGroup,
		job.status,
		job.context,
		job.agents,
		job.steps?.map((step, index) => [
			step.index ?? index,
			step.workflowKey,
			step.agent,
			step.status,
			Boolean(step.runner),
			inlineWorkflowDescendantKey(step.children),
		]),
		inlineWorkflowDescendantKey(job.nestedChildren),
		job.hostSteps?.map((row) => [row.id, row.monitorKind, row.label]),
		Boolean(job.workflowGraph),
	];
}

/** Structural identity of the workflow rows that Fleet can cover. */
export function inlineWorkflowRenderKey(job: AsyncJobState, children: AsyncJobState[]): string {
	return JSON.stringify([inlineWorkflowRowKey(job), children.map(inlineWorkflowRowKey)]);
}

/** Presentation-only coverage from the mounted inline Fleet roster, never configuration. */
export function setInlineWorkflowCoverage(ui: ExtensionContext["ui"], coverage: ReadonlyMap<string, string>): void {
	const previous = inlineWorkflowCoverage.get(ui);
	if ((previous?.size ?? 0) === coverage.size && [...coverage].every(([id, key]) => previous?.get(id) === key)) return;
	if (coverage.size) inlineWorkflowCoverage.set(ui, coverage);
	else inlineWorkflowCoverage.delete(ui);
	asyncWidgetInvalidations.get(ui)?.();
}

/** Attach only to loaded workflow parents; orphan jobs remain top-level. */
function widgetJobTree(jobs: AsyncJobState[], now: number, owners: ReadonlyMap<string, string>, sessionCwd?: string): { roots: AsyncJobState[]; projectionFor: WorkflowWidgetProjectionLookup } {
	const parents = new Map(jobs.filter((job) => job.mode === "workflow").map((job) => [job.asyncId, job]));
	const childrenByParent = new Map<string, AsyncJobState[]>();
	const roots: AsyncJobState[] = [];
	for (const job of jobs) {
		const ownerRunId = workflowOwnerRunId(job.asyncId, job.parentWorkflowRunId, owners);
		const parent = ownerRunId ? parents.get(ownerRunId) : undefined;
		// Root-only adaptive summaries cannot advertise live work under a non-running parent.
		const keepLiveRoot = isProgressiveActiveJob(job) && parent?.status !== "running";
		if (parent && parent.asyncId !== job.asyncId && !keepLiveRoot) {
			const children = childrenByParent.get(parent.asyncId) ?? [];
			children.push(job);
			childrenByParent.set(parent.asyncId, children);
		} else roots.push(job);
	}
	return { roots, projectionFor: workflowWidgetProjectionLookup(now, childrenByParent, sessionCwd) };
}

/* --- one row per lane -------------------------------------------------------
 * An expanded workflow card stated each lane three times: the stats line counts
 * it, `Checklist ...` plus a phase header listed it again, and a `Step n/m` row
 * repeated it with the same state. A lane whose child run is materialized was
 * drawn a fourth time as its own card at the other indent, because widgetJobTree
 * folds the child under this card while the status checklist still lists the
 * lane. The card now keeps the compact row per lane — preflight intent, state,
 * tools — and moves the expanded-only evidence (error, live activity, output
 * tail) under that same row, so a lane has exactly one identity.
 */

function widgetLaneState(state: string | undefined): WorkflowChecklistState {
	switch (state) {
		case "completed":
		case "complete":
		case "done":
			return "complete";
		case "running":
		case "started":
		case "active":
			return "running";
		case "failed":
		case "error":
			return "failed";
		case "blocked":
		case "rejected":
		case "partial":
		case "needs_attention":
			return "blocked";
		case "paused":
		case "detached":
			return "paused";
		case "stopped":
		case "cancelled":
		case "canceled":
			return "stopped";
		default:
			return "queued";
	}
}

interface WorkflowLaneStage {
	key: string;
	state: WorkflowChecklistState;
	/** The run that owns `step`: the stage's child run when that run is in the widget, else the workflow. */
	job: AsyncJobState;
	step?: AsyncJobStep;
	child?: AsyncJobState;
}

interface WorkflowLaneRun {
	row: CompactWorkflowLaneRow;
	items: WorkflowChecklistItem[];
	stages: WorkflowLaneStage[];
}

function widgetChildDurationMs(child: AsyncJobState, now: number): number | undefined {
	return child.startedAt === undefined ? undefined : Math.max(0, (child.status === "running" ? now : child.updatedAt ?? now) - child.startedAt);
}

/** The child's status is newer than the workflow's step, except when the workflow blocked the stage, e.g. by rejecting its acceptance. */
function widgetChildLaneStage(child: AsyncJobState, key: string, itemState?: WorkflowChecklistState): WorkflowLaneStage {
	return { key, state: itemState === "blocked" ? "blocked" : widgetLaneState(child.status), job: child, step: buildWorkflowWidgetProjection(child).steps[0], child };
}

function widgetWorkflowLaneRuns(job: AsyncJobState, projection: WorkflowWidgetProjection): WorkflowLaneRun[] {
	const pending = [...(projection.children ?? [])];
	const runs: WorkflowLaneRun[] = workflowLaneGroups(job, projection.checklist).map((group) => {
		const row = compactWorkflowLaneRow(group.key, group.items, group.lane ?? group.items.find((item) => item.preflight)?.preflight, group.lane ? compactWorkflowFallbackState(job) : "queued");
		const children = pending.filter((child) => child.workflowKey === row.key
			|| child.asyncId === row.key
			|| (row.label !== undefined && child.description === row.label)
			|| group.items.some((item) => item.key === child.workflowKey));
		for (const child of children) pending.splice(pending.indexOf(child), 1);
		// Every stage of the lane stays under its one row, read from its own child run when it has one;
		// the lane takes the most urgent stage state, so a running stage keeps the lane running.
		const stages: WorkflowLaneStage[] = group.items.map((item) => {
			const child = children.find((candidate) => candidate.workflowKey === item.key || candidate.asyncId === item.key);
			return child
				? widgetChildLaneStage(child, item.key, item.state)
				: { key: item.key, state: item.state, job, step: projection.steps.find((step) => (step.workflowKey ?? step.runId) === item.key) };
		});
		for (const child of children) if (!stages.some((stage) => stage.child === child)) stages.push(widgetChildLaneStage(child, child.workflowKey ?? row.key));
		const durations = children.map((child) => widgetChildDurationMs(child, projection.now)).filter((value): value is number => value !== undefined);
		return {
			row: { ...row, ...(stages.length ? { state: compactWorkflowLaneState(stages) } : {}), ...(durations.length ? { durationMs: Math.max(...durations) } : {}) },
			items: group.items,
			stages,
		};
	});
	for (const child of pending) {
		const key = child.workflowKey ?? child.asyncId.slice(0, 8);
		const durationMs = widgetChildDurationMs(child, projection.now);
		runs.push({
			row: {
				key,
				state: widgetLaneState(child.status),
				...(child.agents?.[0] !== undefined ? { agent: child.agents[0] } : {}),
				...(child.description !== undefined ? { label: compactTaskText(child.description) ?? child.description } : {}),
				...(child.toolCount !== undefined ? { toolUses: child.toolCount } : {}),
				...(durationMs !== undefined ? { durationMs } : {}),
			},
			items: [],
			stages: [widgetChildLaneStage(child, key)],
		});
	}
	return runs;
}

/** A step's session name with the agent that runs it, or just the agent. */
function widgetSessionIdentity(step: AsyncJobStep): string {
	const session = step.sessionName?.trim();
	return session && session !== step.agent ? `${session} (${step.agent})` : step.agent;
}

/** One expanded lane: key, live state, what it is for, how long it took. */
function widgetWorkflowLaneRow(run: WorkflowLaneRun, theme: Theme, frame: number | undefined, marker: string, width: number): string {
	const row = run.row;
	const child = run.stages.find((stage) => stage.child)?.child;
	// A lane with one stage run by one agent is that agent: its session name, model and thinking level belong on the row.
	const only = run.stages.length === 1 && run.stages[0]!.child?.mode !== "parallel" && run.stages[0]!.child?.mode !== "chain" ? run.stages[0] : undefined;
	const name = (only?.step?.sessionName?.trim() ? widgetSessionIdentity(only.step) : undefined)
		?? row.agent ?? (child && child.mode !== "parallel" && child.mode !== "chain" ? widgetJobName(child) : undefined) ?? child?.agents?.join(", ") ?? row.label ?? row.key;
	const context = contextModeBadge(theme, run.items[0]?.context ?? only?.step?.context);
	const model = only?.step ? modelThinkingBadge(theme, only.step.model, only.step.thinking) : "";
	const state = row.state === "complete" ? undefined : row.state === "running" ? "active" : row.state;
	const stats = statJoin(theme, runFactParts({ turns: only?.step?.turnCount, tools: row.toolUses, durationMs: row.durationMs }));
	const intent = [row.decision, row.claims, row.expectedOutput, !row.mode && row.label ? row.label : undefined].filter((value): value is string => Boolean(value)).join(" · ");
	// Canonical fact order: identity, context badge, model, state, then turns, tools, tokens, duration. The model
	// badge is dropped first when it competes with the state or the stats; the trailing intent never decides it.
	const head = `  ${marker} ${theme.bold(row.key)} ${workflowChecklistGlyph({ state: row.state, durationMs: row.durationMs, toolCount: row.toolUses, thinking: row.thinking }, theme, frame)} ${themeBold(theme, name)}${context}`;
	const stateTail = state ? ` ${theme.fg("dim", `· ${state}`)}` : "";
	const statsTail = stats ? ` ${theme.fg("dim", `· ${stats}`)}` : "";
	const intentTail = intent ? ` ${theme.fg("dim", `· ${intent}`)}` : "";
	return truncLine(fitOptionalSegment(width, head, model, `${stateTail}${statsTail}`) + intentTail, width);
}

/** Expanded nested runs of `job` that none of `steps` owns: the step rows already show their own. */
function widgetUnattachedNestedLines(job: AsyncJobState, steps: readonly AsyncJobStep[], theme: Theme, width: number, indent: string): string[] {
	const attached = new Set(steps.flatMap((step) => step.children?.map((child) => child.id) ?? []));
	const unattached = job.nestedChildren?.filter((child) => !attached.has(child.id));
	return formatNestedWidgetLines(unattached, theme, width, true, job.updatedAt, 12).map((line) => `${indent}${line}`);
}

/** What a finished stage still has to say: an open gate or warning, and any error, on every agent of its child run. */
function widgetDoneStageProblemLines(stage: WorkflowLaneStage, items: readonly WorkflowChecklistItem[], theme: Theme, sessionCwd?: string): string[] {
	// A parallel or chain child can leave a problem on any agent, not only on the first one `stage.step` holds.
	const agentRows = stage.child?.mode === "parallel" || stage.child?.mode === "chain";
	const steps = agentRows ? stage.child!.steps ?? [] : stage.step ? [stage.step] : [];
	const lines: string[] = [];
	let stepError = false;
	for (const step of steps) {
		const lane = projectAsyncLane(stage.job, step, sessionCwd);
		const warning = lane && ((lane.gate !== undefined && lane.gate !== "reviewed" && lane.gate !== "acceptance")
			|| lane.chips.some((chip) => chip === "blocked" || chip === "stale" || chip === "attention" || chip.startsWith("wd:")));
		const details = warning ? formatLaneProjectionDetails(lane, theme) : undefined;
		const error = step.error?.trim() || step.execution?.error?.trim();
		const who = agentRows ? `${widgetSessionIdentity(step)}: ` : "";
		if (details) lines.push(`    ${who}${details}`);
		if (error) lines.push(`    ${theme.fg("error", `${who}error: ${oneLine(error)}`)}`);
		stepError ||= Boolean(error);
	}
	const itemError = items.find((item) => item.key === stage.key)?.error?.trim();
	if (itemError && !stepError) lines.push(`    ${theme.fg("error", `error: ${oneLine(itemError)}`)}`);
	return lines;
}

/** Expanded-only evidence for a lane: each unfinished stage's spend, task, failure and current work; a finished stage only its problems. */
/** `sessionCwd`: a lane's workspace that is the session directory is left out, as on every other lane line. */
function widgetLaneEvidenceLines(run: WorkflowLaneRun, theme: Theme, width: number, frame: number | undefined, fullTask: boolean, sessionCwd?: string): string[] {
	const lines: string[] = [];
	const several = run.stages.length > 1;
	for (const stage of run.stages) {
		const { step, child } = stage;
		const problems = stage.state === "complete" ? widgetDoneStageProblemLines(stage, run.items, theme, sessionCwd) : undefined;
		if (problems?.length === 0) continue;
		const agentRows = child?.mode === "parallel" || child?.mode === "chain";
		// A lane with several stages names each block, so each block keeps its own full stats. A lane with one
		// stage is its own row, which already states this lane's model, tools, turns and duration; its evidence adds
		// only what that row cannot state: tokens, and an external runner's own elapsed time.
		const stats = agentRows
			? statJoin(theme, runFactParts({
				// The child's own `turnCount` is the runner's max across its lanes, never a total.
				turns: widgetJobTurns(child, child.steps),
				// The lane row states its own tool uses when the checklist knows them, so the child's total is only
				// added when the row has none.
				tools: run.row.toolUses === undefined ? child.toolCount : undefined,
				tokens: child.totalTokens,
				// A context limit belongs to one agent's window; a parallel or chain child's totals are not that agent's.
				contextLimit: child.steps?.length === 1 ? step?.contextLimit : undefined,
			}))
			: step
				? several
					? widgetStepStats(theme, step, { snapshotNow: stage.job.updatedAt, includeDuration: several })
					: statJoin(theme, [
						...(step.runner?.type === "external-cli" ? ["external-cli"] : []),
						...runFactParts({
							// The lane row states this step's tool uses when the checklist knows them; when it does not, the
							// step is the only place they can come from.
							tools: run.row.toolUses === undefined ? step.toolCount : undefined,
							tokens: step.tokens,
							contextLimit: step.contextLimit,
							// An external runner's own elapsed time is not the lane's duration, so it is never omitted.
							durationMs: externalRunnerElapsedMs(step, stage.job.updatedAt),
						}),
					])
				: "";
		// A lane with several stages names the stage each block belongs to; a lane with one stage is its own row.
		if (several) {
			const model = step && !agentRows ? modelThinkingBadge(theme, step.model, step.thinking) : "";
			const context = contextModeBadge(theme, step?.context);
			const head = `    ${workflowChecklistGlyph({ state: stage.state }, theme, frame)} ${themeBold(theme, stage.key)} ${theme.fg("dim", "·")} ${step ? widgetSessionIdentity(step) : stage.key}${context}`;
			const state = ` ${theme.fg("dim", `· ${stage.state === "running" ? "active" : stage.state}`)}`;
			const statsTail = stats && !problems ? ` ${theme.fg("dim", `· ${stats}`)}` : "";
			// Canonical order, and the badge drops before the state and stats when it does not fit.
			lines.push(truncLine(fitOptionalSegment(width, head, model, `${state}${statsTail}`), width));
		} else if (stats && !problems) lines.push(`    ${stats}`);
		if (problems) {
			lines.push(...problems);
			continue;
		}
		// A child that runs several agents keeps the body of its old card (per-agent rows with their errors and output, its nested runs);
		// one step keeps the step evidence the old card showed.
		if (agentRows) {
			const childProjection = { ...buildWorkflowWidgetProjection(child), ...(sessionCwd !== undefined ? { sessionCwd } : {}) };
			for (const line of foregroundStyleWidgetDetails(child, theme, true, width - 2, frame, childProjection, fullTask)) lines.push(`  ${line}`);
		} else if (step) lines.push(...foregroundStyleWidgetStepLines(stage.job, theme, step, "Step", 1, 1, true, width, frame, { detailIndent: "    ", fullTask, laneSummary: false, laneChips: several ? [step.context] : [run.items[0]?.context ?? step.context], sessionCwd }).slice(1));
		const shownError = !agentRows ? step?.error?.trim() || step?.execution?.error?.trim() : undefined;
		const itemError = run.items.find((item) => item.key === stage.key)?.error?.trim();
		if (itemError && !shownError) lines.push(`    ${theme.fg("error", `error: ${oneLine(itemError)}`)}`);
		if (child && !agentRows) lines.push(...widgetUnattachedNestedLines(child, child.steps ?? [], theme, width, "    "));
	}
	return lines;
}

/** The one expanded workflow card: header, one stats line, then one row per lane. */
function widgetWorkflowCardLines(job: AsyncJobState, theme: Theme, width: number, frame: number | undefined, projection: WorkflowWidgetProjection): string[] {
	const runs = widgetWorkflowLaneRuns(job, projection);
	const rows = runs.map((run) => run.row);
	// The workflow's own state leads its stats: a workflow can fail or stop after every lane finished.
	const lines = [compactWorkflowHeaderLine(job, theme, width), `  ${widgetStatusGlyph(job, theme, frame)} ${compactWorkflowStats(job, rows, theme, projection, true)}`];
	if (projection.inlineFleetCovered) return [...lines, `  ${theme.fg("dim", "Workflow children shown in Fleet roster")}`];

	const stage = projection.stageProgress
		? [`  ${theme.fg("dim", `Stage ${projection.stageProgress.current !== undefined ? projection.stageProgress.current + 1 : "-"}/${projection.stageProgress.total}`)}`]
		: [];
	const ordered = [...runs].sort((left, right) => workflowChecklistItemPriority(left.row.state) - workflowChecklistItemPriority(right.row.state));
	const fullTask = ordered.filter((run) => run.row.state === "running").length === 1;
	const entries = ordered.map((run, index) => ({
		state: run.row.state,
		lines: [
			widgetWorkflowLaneRow(run, theme, frame, index === ordered.length - 1 ? "└─" : "├─", width),
			// Finished lanes are history: their row is enough unless something still needs attention.
			...widgetLaneEvidenceLines(run, theme, width, frame, fullTask, projection.sessionCwd),
		],
		dropped: false,
	}));
	// Keep the newest few finished lanes the expanded card always kept, fold the rest; a finished lane with a problem never folds.
	const finished = entries.filter((entry) => entry.state === "complete" && entry.lines.length === 1);
	for (const entry of finished.slice(0, Math.max(0, finished.length - EXPANDED_WIDGET_DONE_ITEMS))) entry.dropped = true;
	const foldCount = entries.filter((entry) => entry.dropped).length;
	const laneLines = foldCount > 0 ? [`  ${theme.fg("dim", `… ${foldCount} earlier done`)}`] : [];
	for (const entry of entries) if (!entry.dropped) laneLines.push(...entry.lines);
	if (rows.length === 0) laneLines.push(`  ${theme.fg("dim", "◦ waiting for workflow lanes")}`);
	// A step with a child run in the widget shows that child's step, so nested runs recorded on the workflow's step render here.
	const workflowSteps = projection.steps.filter((step) => !projection.materializedKeys?.has(step.workflowKey ?? "") && !projection.materializedKeys?.has(step.runId ?? ""));

	return [
		...lines,
		...workflowPreflightLines(job),
		...stage,
		...laneLines,
		// Host nodes keep their provider/verdict detail; the lane row only carries their state.
		...hostStepWidgetLines(job, theme, "  "),
		...widgetUnattachedNestedLines(job, workflowSteps, theme, width, "  "),
	];
}

function widgetChecklistWithoutMaterializedChildren(projection: WorkflowWidgetProjection): WorkflowChecklistProjection | undefined {
	const { checklist, materializedKeys } = projection;
	if (!checklist || !materializedKeys) return checklist;
	return { ...checklist, phases: checklist.phases.map((phase) => ({ ...phase, items: phase.items.filter((item) => !materializedKeys.has(item.key)) })) };
}

function materializedWidgetChildLines(job: AsyncJobState, theme: Theme, width: number, expanded: boolean, frame: number | undefined, projectionFor: WorkflowWidgetProjectionLookup, fullTask = false): string[] {
	const { children, inlineFleetCovered } = projectionFor(job);
	if (inlineFleetCovered || !children?.length) return [];
	const lines: string[] = [];
	const shown = orderedWidgetJobs(children).slice(0, MAX_WIDGET_JOBS);
	for (const [index, child] of shown.entries()) {
		const projection = projectionFor(child);
		const last = index === children.length - 1;
		const identity = child.workflowKey ?? child.asyncId;
		const stats = widgetStats(child, theme, projection, !expanded);
		lines.push(`  ${last ? "└─" : "├─"} ${fitOptionalSegment(
			// This line carries its own 5-column branch prefix; the card's tree prefix is reserved by its caller.
			Math.max(0, width - 5),
			`${theme.bold(identity)} ${widgetStatusGlyph(child, theme, frame)} ${themeBold(theme, widgetJobName(child))}${contextModeBadge(theme, child.context)}`,
			widgetJobModelBadge(theme, projection.steps),
			stats ? ` ${theme.fg("dim", "·")} ${stats}` : "",
		)}`);
		for (const detail of foregroundStyleWidgetDetails(child, theme, expanded, Math.max(0, width - 6), frame, projection, fullTask)) lines.push(`  ${last ? "  " : "│ "}${detail}`);
		for (const detail of materializedWidgetChildLines(child, theme, Math.max(0, width - 4), expanded, frame, projectionFor, fullTask)) lines.push(`    ${detail}`);
	}
	if (shown.length < children.length) lines.push(`  +${children.length - shown.length} more workflow children`);
	return lines;
}

function buildWidgetComponent(jobs: AsyncJobState[], ui: ExtensionContext["ui"], initiallyCollapsed = false, layout: AsyncWidgetLayout, sessionCwd: string, fleetCommand: boolean): (tui: { requestRender(): void }, theme: Theme) => Component {
	return (tui, theme) => {
		const container = new Container();
		let cachedRenderWidth: number | undefined;
		let cachedFrame: number | undefined;
		let cachedExpanded: boolean | undefined;
		let cachedLines: string[] | undefined;
		let cachedCoverage = "[]";
		let collapsed = initiallyCollapsed;
		const invalidate = (): void => {
			cachedLines = undefined;
			resetWidgetLayoutSession();
			tui.requestRender();
		};
		const invalidateCoverage = (): void => {
			cachedLines = undefined;
			tui.requestRender();
		};
		asyncWidgetInvalidations.set(ui, invalidateCoverage);
		const update = (nextJobs: AsyncJobState[], nextSessionCwd: string): void => {
			jobs = nextJobs;
			sessionCwd = nextSessionCwd;
			cachedLines = undefined;
			tui.requestRender();
		};
		asyncWidgetUpdates.set(ui, update);
		const component = Object.assign(container, {
			// Only the mouse fields used here, without requiring newer Pi type exports.
			handleMouse(event: { type: string; button: string; y: number; shift: boolean; alt: boolean; ctrl: boolean }) {
				if (event.type !== "click" || event.button !== "left" || event.y !== 0) return undefined;
				if (event.shift || event.alt || event.ctrl) return undefined;
				collapsed = !collapsed;
				invalidate();
				return { handled: true };
			},
			dispose(): void {
				if (asyncWidgetUpdates.get(ui) === update) asyncWidgetUpdates.delete(ui);
				if (asyncWidgetInvalidations.get(ui) === invalidateCoverage) asyncWidgetInvalidations.delete(ui);
			},
		});
		container.render = (renderWidth: number): string[] => {
			const now = Date.now();
			const frame = Math.floor(now / WIDGET_ANIMATION_INTERVAL_MS);
			trackSubagentsRound(ui, jobs, now);
			const expanded = ui.getToolsExpanded?.() ?? false;
			const coverage = inlineWorkflowCoverage.get(ui);
			const owners = workflowChildOwners(jobs);
			const covered = new Set<string>();
			if (coverage?.size) {
				const childrenByParent = new Map<string, AsyncJobState[]>();
				for (const child of jobs) {
					const ownerRunId = workflowOwnerRunId(child.asyncId, child.parentWorkflowRunId, owners);
					if (!ownerRunId) continue;
					const children = childrenByParent.get(ownerRunId) ?? [];
					children.push(child);
					childrenByParent.set(ownerRunId, children);
				}
				for (const job of jobs) {
					const snapshot = coverage.get(job.asyncId);
					if (snapshot === undefined) continue;
					const children = childrenByParent.get(job.asyncId) ?? [];
					if (!children.some((child) => childrenByParent.has(child.asyncId))
						&& snapshot === inlineWorkflowRenderKey(job, children)) covered.add(job.asyncId);
				}
			}
			const coverageKey = JSON.stringify([...covered]);
			if (cachedLines && cachedRenderWidth === renderWidth && cachedFrame === frame && cachedExpanded === expanded && cachedCoverage === coverageKey) return cachedLines;
			if (cachedCoverage !== coverageKey) resetWidgetLayoutSession();
			cachedCoverage = coverageKey;
			const width = Math.max(0, renderWidth - 2);
			const { roots, projectionFor } = widgetJobTree(jobs, now, owners, sessionCwd);
			for (const job of roots) projectionFor(job).inlineFleetCovered = covered.has(job.asyncId);
			const buildLines = (): string[] => expanded
				? buildWidgetLinesWithProjection(roots, theme, width, true, frame, projectionFor)
				: roots.length === 1 && !projectionFor(roots[0]!).children?.length
					? compactSingleWidgetLines(roots[0]!, theme, width, frame, projectionFor(roots[0]!))
					: buildWidgetLinesWithProjection(roots, theme, width, false, frame, projectionFor);
			cachedRenderWidth = renderWidth;
			cachedFrame = frame;
			cachedExpanded = expanded;
			const elapsedSuffix = roundElapsedSuffix(ui, now);
			// Count the same rows the rest of the widget renders: child runs fold into their parent
			// workflow there, so folding the whole card must not count them twice (#3416).
			cachedLines = (collapsed
				? buildSingleLineWidgetLines(roots, theme, width, frame, elapsedSuffix, projectionFor)
				: fitAdaptiveWidgetLines(roots, buildLines, theme, width, expanded, frame, projectionFor, layout, elapsedSuffix, fleetCommand)
			).map((line) => paddedWidgetLine(line, renderWidth));
			return cachedLines;
		};
		return component;
	};
}

/** Running children the widget shows, counted the way it renders them: a workflow step that has
 *  its own child job is that job's row, so it counts once. */
function runningWidgetChildCount(jobs: AsyncJobState[], projectionFor: WorkflowWidgetProjectionLookup): number {
	let running = 0;
	for (const job of jobs) {
		const { steps, materializedKeys, children } = projectionFor(job);
		if (!steps.length && job.status === "running") running++;
		for (const step of steps) {
			if (step.status === "running" && !materializedKeys?.has(step.workflowKey ?? "") && !materializedKeys?.has(step.runId ?? "")) running++;
		}
		if (children?.length) running += runningWidgetChildCount(children, projectionFor);
	}
	return running;
}

function buildWidgetLinesWithProjection(jobs: AsyncJobState[], theme: Theme, width = getTermWidth(), expanded = false, frame?: number, projectionFor: WorkflowWidgetProjectionLookup = workflowWidgetProjectionLookup()): string[] {
	if (jobs.length === 0) return [];
	// Expanded rows show a whole task only while exactly one child runs in the whole widget; with
	// more, the extra lines would push other running children past the widget's line budget.
	const fullTask = expanded && runningWidgetChildCount(jobs, projectionFor) === 1;
	if (jobs.length === 1) {
		const rootProjection = projectionFor(jobs[0]!);
		if (expanded && jobs[0]!.mode === "workflow" && (rootProjection.checklist?.total || rootProjection.children?.length)) {
			return buildSingleWidgetLines(jobs[0]!, theme, width, true, frame, rootProjection, 0, fullTask).map((line) => truncLine(line, width));
		}
		const childLines = materializedWidgetChildLines(jobs[0]!, theme, width, expanded, frame, projectionFor, fullTask).map((line) => truncLine(line, width));
		return [...buildSingleWidgetLines(jobs[0]!, theme, width, expanded, frame, rootProjection, childLines.length, fullTask), ...childLines];
	}
	const running = jobs.filter((job) => job.status === "running");
	const queued = jobs.filter((job) => job.status === "queued");
	const finished = jobs.filter((job) => job.status !== "running" && job.status !== "queued");

	const lines: string[] = [];
	const hasActive = running.length > 0 || queued.length > 0;
	const headerGlyph = running.length > 0 ? runningGlyph(animatedSeed(widgetJobsRunningSeed(running), frame)) : hasActive ? "●" : "○";
	const tone = activeHeaderTone(theme, hasActive);
	lines.push(truncLine(`${tone(headerGlyph)} ${tone("Async agents")} ${theme.fg("dim", "· background")}`, width));

	const items: string[][] = [];
	let hiddenRunning = 0;
	let hiddenFinished = 0;
	let queuedSummaryShown = false;
	let slots = MAX_WIDGET_JOBS;
	const compactCards: Array<{ item: string[]; job: AsyncJobState; projection: WorkflowWidgetProjection; bodyLength: number }> = [];
	const appendJob = (job: AsyncJobState): void => {
		const projection = projectionFor(job);
		if (expanded && job.mode === "workflow" && (projection.checklist?.total || projection.children?.length)) {
			// Every card line gets a 4-column tree prefix below, so the card is built to the width left over.
			items.push(widgetWorkflowCardLines(job, theme, Math.max(0, width - 4), frame, projection));
			return;
		}
		const compactWorkflow = (!expanded || projection.inlineFleetCovered) && job.mode === "workflow";
		const stats = compactWorkflow ? "" : widgetStats(job, theme, projection, !expanded);
		const details = compactWorkflow
			? compactWorkflowWidgetBodyLines(job, theme, frame, projection)
			: [
				`  ${theme.fg("dim", `⎿  ${widgetActivity(job)}`)}`,
				...widgetLaneDetailLines(job, theme, projection),
				...workflowChecklistWidgetLines(widgetChecklistWithoutMaterializedChildren(projection), theme, "  ", expanded, frame, { includeItemErrors: !expanded || !job.steps?.length, liveWidget: true }),
				...widgetParallelAgentDetails(job, theme, expanded, Math.max(0, width - 4), frame, fullTask, projection.sessionCwd),
			];
		const item = [
			compactWorkflow
				? compactWorkflowHeaderLine(job, theme, width)
				: fitOptionalSegment(
					Math.max(0, width - 4),
					`${widgetStatusGlyph(job, theme, frame)} ${themeBold(theme, widgetJobName(job))}${contextModeBadge(theme, job.context)}`,
					widgetJobModelBadge(theme, projection.steps),
					stats ? ` ${theme.fg("dim", "·")} ${stats}` : "",
				),
			...details,
			...materializedWidgetChildLines(job, theme, width, expanded, frame, projectionFor, fullTask),
		];
		items.push(item);
		if (compactWorkflow) compactCards.push({ item, job, projection, bodyLength: details.length });
	};

	for (const job of running) {
		if (slots <= 0) { hiddenRunning++; continue; }
		appendJob(job);
		slots--;
	}

	if (queued.length > 0 && slots > 0) {
		items.push([`${theme.fg("muted", "◦")} ${theme.fg("dim", `${queued.length} queued`)}`]);
		queuedSummaryShown = true;
		slots--;
	}

	for (const job of finished) {
		if (slots <= 0) { hiddenFinished++; continue; }
		appendJob(job);
		slots--;
	}

	const hiddenQueued = queued.length > 0 && !queuedSummaryShown ? queued.length : 0;
	const hiddenTotal = hiddenRunning + hiddenFinished + hiddenQueued;
	if (hiddenTotal > 0) {
		const parts: string[] = [];
		if (hiddenRunning > 0) parts.push(`${hiddenRunning} running`);
		if (hiddenQueued > 0) parts.push(`${hiddenQueued} queued`);
		if (hiddenFinished > 0) parts.push(`${hiddenFinished} finished`);
		items.push([theme.fg("dim", `+${hiddenTotal} more (${parts.join(", ")})`)]);
	}

	// Fold the oldest done lanes of compact workflow cards by the overflow, so later cards and
	// materialized children stay inside the line budget.
	let overflow = 1 + items.reduce((sum, item) => sum + item.length, 0) - widgetLineBudget(expanded);
	for (const card of compactCards) {
		if (overflow <= 0) break;
		const body = compactWorkflowWidgetBodyLines(card.job, theme, frame, card.projection, card.bodyLength - overflow);
		card.item.splice(1, card.bodyLength, ...body);
		overflow -= card.bodyLength - body.length;
	}

	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const last = i === items.length - 1;
		const branch = last ? "└─" : "├─";
		const continuation = last ? "   " : "│  ";
		lines.push(truncLine(`${theme.fg("dim", branch)} ${item[0]}`, width));
		for (const detail of item.slice(1)) {
			lines.push(truncLine(`${theme.fg("dim", continuation)} ${detail}`, width));
		}
	}

	return lines;
}

export function buildWidgetLines(jobs: AsyncJobState[], theme: Theme, width = getTermWidth(), expanded = false, frame?: number, sessionCwd?: string): string[] {
	const { roots, projectionFor } = widgetJobTree(jobs, Date.now(), workflowChildOwners(jobs), sessionCwd);
	return buildWidgetLinesWithProjection(roots, theme, width, expanded, frame, projectionFor);
}

/** `fleetCommand`: `/subagents-fleet` is registered (slash commands are enabled). */
export function renderWidget(ctx: ExtensionContext, jobs: AsyncJobState[], initiallyCollapsed = false, layout: AsyncWidgetLayout = "adaptive", fleetCommand = false): void {
	// Advance round tracking on every widget update, including the empty-jobs
	// cleanup path below, which never reaches container.render.
	trackSubagentsRound(ctx.ui, jobs, Date.now());
	if (jobs.length === 0) {
		resetWidgetLayoutSession();
		asyncWidgetUpdates.delete(ctx.ui);
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
		return;
	}
	if (!ctx.hasUI) return;
	if ((ctx as { mode?: string }).mode === "rpc") {
		ctx.ui.setWidget(WIDGET_KEY, encodeAsyncStatusSnapshotWidget(jobs));
		return;
	}
	// Pi replaces a widget by deleting and reinserting its key. Update the mounted
	// component instead so progress cannot move it past other extensions' widgets.
	const update = asyncWidgetUpdates.get(ctx.ui);
	if (update) update(jobs, ctx.cwd);
	else ctx.ui.setWidget(WIDGET_KEY, buildWidgetComponent(jobs, ctx.ui, initiallyCollapsed, layout, ctx.cwd, fleetCommand));
}

function renderSingleCompact(
	d: Details,
	r: Details["results"][number],
	theme: Theme,
	layout: MainWindowRenderLayout,
	frame?: number,
	foregroundDetachShortcut?: string,
): Component {
	const output = r.truncation?.text || getSingleResultOutput(r);
	const progress = r.progress || r.progressSummary;
	const isRunning = isResultRunning(r);
	const contextBadge = contextModeBadge(theme, r.context ?? d.context);
	const stats = statJoin(theme, [
		...(runFactParts({ turns: progressTurns(progress) ?? r.usage?.turns })),
		formatProgressStats(theme, progress),
	]);
	const c = new Container();
	const width = getTermWidth() - 4;
	const detailIndent = mainWindowIndent(layout, 1);
	const continuationIndent = mainWindowIndent(layout, 2) + (layout.horizontalSpacing > 0 ? " " : "");
	const modelDisplay = modelThinkingBadge(theme, r.progress?.model ?? r.model, r.thinking ?? r.progress?.thinking);
	// Canonical fact order: identity, context badge, model, then turns, tools, tokens, duration.
	c.addChild(new Text(truncLine(`${resultGlyph(r, output, theme, isRunning, undefined, frame)} ${theme.fg("toolTitle", theme.bold(foregroundSingleDisplayName(r)))}${contextBadge}${modelDisplay}${stats ? ` ${theme.fg("dim", "·")} ${stats}` : ""}`, width), 0, 0));

	if (isRunning && r.progress) {
		const task = compactTaskText(r.task);
		if (task) c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}task: ${task}`), width), 0, 0));
		const reportedRow = reportedProgressRow(r.progress, theme, detailIndent, width);
		if (reportedRow) c.addChild(new Text(reportedRow, 0, 0));
		const progressSnapshotNow = snapshotNowForProgress(r.progress);
		const activity = compactCurrentActivity(r.progress);
		c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}⎿  ${activity}`), width), 0, 0));
		const liveStatus = buildLiveStatusLine(r.progress, progressSnapshotNow);
		if (liveStatus && liveStatus !== activity) c.addChild(new Text(truncLine(theme.fg("dim", `${continuationIndent}${liveStatus}`), width), 0, 0));
		for (const nestedLine of formatNestedWidgetLines(r.children, theme, width, false, progressSnapshotNow)) {
			c.addChild(new Text(truncLine(`${detailIndent}${nestedLine}`, width), 0, 0));
		}
		c.addChild(new Text(truncLine(theme.fg("accent", `${detailIndent}${foregroundSingleHintText(foregroundDetachShortcut)}`), width), 0, 0));
		if (r.artifactPaths) c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}output: ${shortenPath(r.artifactPaths.outputPath)}`), width), 0, 0));
		return c;
	}

	for (const nestedLine of formatNestedWidgetLines(r.children, theme, width, false, r.progress?.lastActivityAt)) {
		c.addChild(new Text(truncLine(`${detailIndent}${nestedLine}`, width), 0, 0));
	}
	c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}⎿  ${resultStatusLine(r, output)}`), width), 0, 0));
	const preview = firstOutputLine(output);
	if (preview && r.exitCode === 0 && !hasEmptyTextOutputWithoutOutputTarget(r.task, output)) {
		c.addChild(new Text(truncLine(theme.fg("dim", `${continuationIndent}${preview}`), width), 0, 0));
	}
	if (r.sessionFile) c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}session: ${shortenPath(r.sessionFile)}`), width), 0, 0));
	if (r.artifactPaths) c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}output: ${shortenPath(r.artifactPaths.outputPath)}`), width), 0, 0));
	if (r.truncation?.artifactPath) c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}full output: ${shortenPath(r.truncation.artifactPath)}`), width), 0, 0));
	return c;
}

function workflowRowGlyph(row: WorkflowChatProgressRow, theme: Theme, frame?: number, thinking?: ThinkingLevel): string {
	if (row.state === "planned") return theme.fg("muted", "◦");
	if (row.state === "running") return runningTone(theme, thinking)(runningGlyph(frame));
	if (row.state === "complete") return theme.fg("success", "✓");
	if (row.state === "detached" || row.state === "stopped") return theme.fg("warning", "■");
	return theme.fg("error", "✗");
}

function workflowRowStateLabel(row: WorkflowChatProgressRow, theme: Theme, thinking?: ThinkingLevel): string {
	const label = (row.state === "complete" ? "complete" : row.state).padEnd(8);
	if (row.state === "planned") return theme.fg("dim", label);
	if (row.state === "running") return runningTone(theme, thinking)(label);
	if (row.state === "complete") return theme.fg("success", label);
	if (row.state === "detached" || row.state === "stopped") return theme.fg("warning", label);
	return theme.fg("error", label);
}

function workflowOverallState(rows: WorkflowChatProgressRow[], hasTerminalValue: boolean, isError?: boolean): "running" | "complete" | "failed" | "paused" {
	if (rows.some((row) => row.state === "failed")) return "failed";
	if (rows.some((row) => row.state === "detached")) return "paused";
	if (isError) return "failed";
	if ((rows.length > 0 && rows.every((row) => row.state === "complete")) || hasTerminalValue) return "complete";
	return "running";
}

function foregroundWorkflowChecklist(details: Details): WorkflowChecklistProjection | undefined {
	if (details.mode !== "workflow") return undefined;
	const stageNodes = details.workflowGraph ? workflowGraphStageNodes(details.workflowGraph) : [];
	const steps: WorkflowChecklistStep[] = details.results.flatMap((result, resultIndex) => {
		const workflowKey = (result as { workflowKey?: unknown }).workflowKey;
		if (details.workflowGraph && typeof workflowKey !== "string") return [];
		const node = typeof workflowKey === "string"
			? stageNodes.find((candidate) => candidate.id === workflowKey)
			: undefined;
		const progress = foregroundProgressForResult(details, resultIndex);
		const status = isResultRunning(result) || progress?.status === "running"
			? "running"
			: result.detached
				? "paused"
				: result.stopped
					? "stopped"
					: result.exitCode === 0
						? "complete"
						: "failed";
		return [{
			key: node?.id ?? (typeof workflowKey === "string" ? workflowKey : `result-${resultIndex + 1}`),
			label: node?.label ?? workflowLabelForResult(details, resultIndex) ?? result.task ?? result.agent,
			phase: node?.phase,
			agent: result.agent,
			thinking: result.thinking ?? progress?.thinking,
			status,
			context: result.context,
			activityState: progress?.activityState,
			startedAt: progress?.lastActivityAt !== undefined && progress.durationMs !== undefined ? progress.lastActivityAt - progress.durationMs : undefined,
			durationMs: progress?.durationMs,
			currentTool: progress?.currentTool,
			currentToolStartedAt: progress?.currentToolStartedAt,
			currentPath: progress?.currentPath,
			turnCount: progress?.turnCount,
			toolCount: progress?.toolCount ?? result.progressSummary?.toolCount,
			error: result.error,
			toolBudgetBlocked: result.toolBudgetBlocked,
			turnBudgetExceeded: result.turnBudgetExceeded,
			timedOut: result.timedOut,
			stopped: result.stopped,
			acceptance: result.acceptance ? { status: result.acceptance.status, reviewResult: result.acceptance.reviewResult ? { status: result.acceptance.reviewResult.status } : undefined } : undefined,
			review: result.review ? { status: result.review.status } : undefined,
			watchdog: result.watchdog,
		}];
	});
	const checklist = projectWorkflowChecklist({
		graph: details.workflowGraph,
		steps,
		hostSteps: details.workflow?.receipt?.hostSteps,
		preflight: details.preflight,
		trace: details.workflow?.trace,
		now: Date.now(),
	});
	return checklist.total > 0 ? checklist : undefined;
}

/** A multi-child result's total turns: the run's own projection, else the sum its child rows each report. */
function detailsTurns(details: Details): number | undefined {
	if (details.totalChildUsage?.turns) return details.totalChildUsage.turns;
	// `Usage.turns` is required on every result, so a child that has not started reports 0 rather than nothing.
	// The source order matches the rows' own: the details-level progress array first, then the result's.
	const turns = details.results.map((result, index) => progressTurns(foregroundProgressForResult(details, index)) ?? result.usage.turns);
	return turns.length ? turns.reduce((sum, value) => sum + value, 0) : undefined;
}

function renderWorkflowChatProgress(d: Details, result: AgentToolResult<Details>, theme: Theme, layout: MainWindowRenderLayout, frame?: number, expanded = false): Component {
	const workflow = d.workflow;
	const rows = workflow ? buildWorkflowChatProgressRows(workflow.trace, d.preflight) : d.preflight ? buildWorkflowChatProgressRows([], d.preflight) : [];
	const state = workflowOverallState(rows, workflow?.value !== undefined, result.isError);
	const glyph = state === "running" ? runningTone(theme)(runningGlyph(frame)) : state === "complete" ? theme.fg("success", "✓") : state === "paused" ? theme.fg("warning", "■") : theme.fg("error", "✗");
	const width = getTermWidth() - 4;
	const runId = d.runId ? d.runId.slice(0, 12) : "workflow";
	const repoLabel = d.chatProgress?.repoLabel ?? (d.chatProgress?.repoRelation === "same" ? "same repo" : "other repo");
	const phase = rows.find((row) => row.state === "running" && row.phase)?.phase ?? [...rows].reverse().find((row) => row.phase)?.phase;
	const c = new Container();
	const rowIndent = mainWindowIndent(layout, 1);
	c.addChild(new Text(truncLine(`${glyph} ${theme.fg("toolTitle", theme.bold("workflow"))} ${runId} ${theme.fg("dim", "·")} ${d.chatProgress?.repoRelation === "same" ? "same repo" : "other repo"} ${theme.fg("dim", "·")} ${state}`, width), 0, 0));
	c.addChild(new Text(truncLine(theme.fg("dim", `${rowIndent}Repo   ${repoLabel}`), width), 0, 0));
	if (d.preflight) c.addChild(new Text(truncLine(theme.fg("dim", formatWorkflowPreflightPlanSummary(d.preflight, { indent: rowIndent })), width), 0, 0));
	if (phase) c.addChild(new Text(truncLine(theme.fg("dim", `${rowIndent}Phase  ${phase}`), width), 0, 0));
	const checklist = projectWorkflowChecklist({ hostSteps: workflow?.receipt?.hostSteps, preflight: d.preflight, trace: workflow?.trace, now: Date.now() });
	for (const line of workflowChecklistWidgetLines(checklist, theme, rowIndent, false, frame, { limitPhases: !expanded, includeBottleneckOutput: expanded })) {
		c.addChild(new Text(truncLine(line, width), 0, 0));
	}
	if (rows.length === 0) {
		c.addChild(new Text(truncLine(theme.fg("dim", `${rowIndent}◦ waiting for workflow child launches`), width), 0, 0));
		return c;
	}
	const visible = visibleWorkflowRows(rows);
	if (visible.hiddenRows > 0) c.addChild(new Text(truncLine(theme.fg("dim", `${rowIndent}… ${visible.hiddenRows} older workflow rows hidden`), width), 0, 0));
	const childLevels = new Map((d.workflowChildren?.children ?? []).map((child) => [child.childId, childThinkingLevel(child)]));
	for (const row of visible.rows) {
		const thinking = childLevels.get(row.key);
		const status = workflowRowStateLabel(row, theme, thinking);
		const label = row.label && row.label !== row.key ? ` ${oneLine(row.label)}` : "";
		const duration = row.durationMs !== undefined ? ` ${theme.fg("dim", `· ${formatDuration(row.durationMs)}`)}` : "";
		const run = row.runId ? ` ${theme.fg("dim", `[${row.runId.slice(0, 8)}]`)}` : "";
		const error = row.error ? ` ${theme.fg(row.state === "detached" ? "warning" : "error", `· ${compactWorkflowError(row.error)}`)}` : "";
		const hints = expanded && row.preflight ? [
			row.preflight.mode ? `mode:${row.preflight.mode}` : undefined,
			row.preflight.decision ? `decision:${row.preflight.decision}` : undefined,
			row.preflight.claims?.length ? `claims:${row.preflight.claims.join(",")}` : undefined,
			row.preflight.expectedOutput ? `expected:${row.preflight.expectedOutput}` : undefined,
			row.preflight.independence ? `independence:${row.preflight.independence}` : undefined,
		].filter((value): value is string => Boolean(value)).join(" · ") : "";
		c.addChild(new Text(truncLine(`${rowIndent}${workflowRowGlyph(row, theme, frame, thinking)} ${status} ${theme.bold(row.key)}${label}${run}${duration}${error}${hints ? ` ${theme.fg("dim", `· ${hints}`)}` : ""}`, width), 0, 0));
	}
	if (workflow?.preflightWarnings?.length) {
		const warningLines = expanded
			? formatWorkflowPreflightWarnings(workflow.preflightWarnings, { indent: rowIndent }).split("\n")
			: [formatWorkflowPreflightWarningSummary(workflow.preflightWarnings, { indent: rowIndent, hint: "expand for debug" })];
		for (const warningLine of warningLines) c.addChild(new Text(truncLine(theme.fg("warning", warningLine), width), 0, 0));
	}
	if (workflow?.emits.length) c.addChild(new Text(truncLine(theme.fg("dim", `${rowIndent}Emits  ${workflow.emits.length}`), width), 0, 0));
	return c;
}

function renderMultiCompact(d: Details, theme: Theme, layout: MainWindowRenderLayout, frame?: number): Component {
	const hasRunning = detailsHaveRunningResult(d);
	const detached = d.results.some((r) => r.detached)
		|| workflowGraphHasStatus(d, ["detached"]);
	const stopped = d.results.some((r) => r.stopped)
		|| workflowGraphHasStatus(d, ["stopped"]);
	const failed = d.results.some((r) => !hasTerminalResultFlag(r) && r.exitCode !== 0 && !isResultRunning(r))
		|| workflowGraphHasStatus(d, ["failed"]);
	const paused = d.results.some((r) => r.interrupted)
		|| workflowGraphHasStatus(d, ["paused"]);
	const partial = workflowGraphHasStatus(d, ["partial"]);
	let totalSummary = d.progressSummary;
	if (!totalSummary) {
		let sawProgress = false;
		const summary = { toolCount: 0, tokens: 0, durationMs: 0 };
		for (const r of d.results) {
			const prog = r.progress || r.progressSummary;
			if (!prog) continue;
			sawProgress = true;
			summary.toolCount += prog.toolCount;
			summary.tokens += prog.tokens;
			summary.durationMs = d.mode === "chain" ? summary.durationMs + prog.durationMs : Math.max(summary.durationMs, prog.durationMs);
		}
		if (sawProgress) totalSummary = summary;
	}
	const multiLabel = buildMultiProgressLabel(d, hasRunning);
	const itemTitle = multiLabel.itemTitle;
	const workflowChecklist = foregroundWorkflowChecklist(d);
	const checklistPrimary = d.mode === "workflow" && workflowChecklist !== undefined;
	const totalTurns = detailsTurns(d);
	const stats = statJoin(theme, [checklistPrimary ? formatWorkflowChecklistSummary(workflowChecklist) : multiLabel.headerLabel, formatProgressStats(theme, totalSummary, true, totalTurns), formatTotalCostStat(d.totalCost)]);
	const aggregatePresentation = semanticResultPresentation({
		running: hasRunning,
		detached,
		stopped,
		interrupted: paused,
		failed,
		partial,
		seed: runningSeed(progressRunningSeed(totalSummary), d.currentStepIndex),
		frame,
	});
	const glyph = presentationTone(aggregatePresentation, theme)(aggregatePresentation.glyph);
	const contextBadge = contextModeBadge(theme, d.context);
	const c = new Container();
	const width = getTermWidth() - 4;
	const rowIndent = mainWindowIndent(layout, 1);
	const detailIndent = mainWindowIndent(layout, 2);
	c.addChild(new Text(truncLine(`${glyph} ${theme.fg("toolTitle", theme.bold(d.mode))}${contextBadge}${stats ? ` ${theme.fg("dim", "·")} ${stats}` : ""}`, width), 0, 0));
	if (checklistPrimary) {
		for (const line of workflowChecklistWidgetLines(workflowChecklist, theme, rowIndent, false, frame, { includeSummary: false })) {
			c.addChild(new Text(truncLine(line, width), 0, 0));
		}
		if (hasRunning || workflowChecklist.running > 0) c.addChild(new Text(truncLine(theme.fg("accent", `${rowIndent}${liveDetailHintText()}`), width), 0, 0));
		return c;
	}
	for (const line of workflowChecklistWidgetLines(workflowChecklist, theme, rowIndent, false, frame)) {
		c.addChild(new Text(truncLine(line, width), 0, 0));
	}

	const useResultsDirectly = multiLabel.hasParallelInChain || !d.chainAgents?.length;
	const displayStart = multiLabel.showActiveGroupOnly ? multiLabel.groupStartIndex : 0;
	const displayEnd = multiLabel.showActiveGroupOnly ? multiLabel.groupEndIndex : (useResultsDirectly ? d.results.length : d.chainAgents!.length);
	const chainEntries = buildChainRenderEntries(d, multiLabel);
	const renderEntries = chainEntries ?? buildForegroundResultEntries(d, multiLabel, displayStart, displayEnd, useResultsDirectly);
	for (const entry of renderEntries) {
		if (entry.kind === "group") {
			const glyph = widgetStepGlyph(entry.status as AsyncJobStep["status"], theme);
			const statusLabel = widgetStepStatus(entry.status as AsyncJobStep["status"], theme);
			const groupLabel = entry.groupLabel ? ` (${compactTaskText(undefined, entry.groupLabel) ?? entry.groupLabel})` : "";
			c.addChild(new Text(truncLine(`${rowIndent}${glyph} ${entry.stepLabel}${groupLabel} ${theme.fg("dim", "·")} ${statusLabel}`, width), 0, 0));
			if (entry.error) c.addChild(new Text(truncLine(theme.fg("error", `${detailIndent}⎿  Error: ${entry.error}`), width), 0, 0));
			continue;
		}
		const i = entry.resultIndex;
		const r = d.results[i];
		const rowNumber = entry.rowNumber;
		const agentName = entry.agentName;
		if (!r) {
			const pendingLabel = entry.rowLabel ?? (entry.isParallel ? "" : `${itemTitle} ${rowNumber}`);
			const labelPrefix = pendingLabel ? `${pendingLabel}: ` : "";
			c.addChild(new Text(truncLine(theme.fg("dim", `${rowIndent}◦ ${labelPrefix}${agentName} · pending`), width), 0, 0));
			continue;
		}
		const output = getSingleResultOutput(r);
		const progressFromArray = foregroundProgressForResult(d, i);
		const rProg = r.progress || progressFromArray || r.progressSummary;
		const rRunning = rProg && "status" in rProg && isResultRunning(r, rProg.status);
		const rPending = rProg && "status" in rProg && rProg.status === "pending";
		const stepStats = formatProgressStats(theme, rProg, true, progressTurns(rProg) ?? r.usage?.turns);
		const glyph = rPending ? theme.fg("dim", "◦") : resultGlyph(r, output, theme, rRunning, progressRunningSeed(rProg), frame);
		const pendingLabel = rPending ? ` ${theme.fg("dim", "· pending")}` : "";
		const stepLabel = entry.rowLabel;
		const rowProgressModel = rProg && "status" in rProg ? rProg : undefined;
		const rowModelDisplay = modelThinkingBadge(theme, rowProgressModel?.model ?? r.model, r.thinking ?? rowProgressModel?.thinking);
		const labelPrefix = stepLabel ? `${stepLabel}: ` : "";
		const line = `${glyph} ${labelPrefix}${themeBold(theme, agentName)}${contextModeBadge(theme, r.context)}${rowModelDisplay}${stepStats ? ` ${theme.fg("dim", "·")} ${stepStats}` : ""}${pendingLabel}`;
		c.addChild(new Text(truncLine(`${rowIndent}${line}`, width), 0, 0));
		if (rRunning || rPending) {
			const task = compactTaskText(r.task, workflowLabelForResult(d, i));
			if (task) c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}task: ${task}`), width), 0, 0));
		}
		const reportedRow = rRunning && progressFromArray ? reportedProgressRow(progressFromArray, theme, detailIndent, width) : undefined;
		if (reportedRow) c.addChild(new Text(reportedRow, 0, 0));
		if (rRunning && rProg && "status" in rProg) {
			const liveProgress = rProg as AgentProgress;
			const activity = compactCurrentActivity(liveProgress);
			c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}⎿  ${activity}`), width), 0, 0));
			for (const nestedLine of formatNestedWidgetLines(r.children, theme, width, false, snapshotNowForProgress(liveProgress))) {
				c.addChild(new Text(truncLine(`${detailIndent}${nestedLine}`, width), 0, 0));
			}
			c.addChild(new Text(truncLine(theme.fg("accent", `${detailIndent}${liveDetailHintText()}`), width), 0, 0));
		} else if (!rPending && (r.exitCode !== 0 || r.interrupted || r.detached || hasEmptyTextOutputWithoutOutputTarget(r.task, output))) {
			c.addChild(new Text(truncLine(theme.fg(r.exitCode !== 0 ? "error" : "dim", `${detailIndent}⎿  ${resultStatusLine(r, output)}`), width), 0, 0));
		}
		if (!rRunning && !rPending) {
			for (const nestedLine of formatNestedWidgetLines(r.children, theme, width, false, r.progress?.lastActivityAt)) {
				c.addChild(new Text(truncLine(`${detailIndent}${nestedLine}`, width), 0, 0));
			}
		}
		const outputTarget = extractOutputTarget(r.task);
		if (outputTarget) c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}output: ${outputTarget}`), width), 0, 0));
		if (r.artifactPaths) c.addChild(new Text(truncLine(theme.fg("dim", `${detailIndent}output: ${shortenPath(r.artifactPaths.outputPath)}`), width), 0, 0));
	}
	if (d.artifacts) c.addChild(new Text(truncLine(theme.fg("dim", `${rowIndent}artifacts: ${shortenPath(d.artifacts.dir)}`), width), 0, 0));
	return c;
}

export function renderSubagentSummary(
	result: AgentToolResult<Details>,
	options: { isPartial?: boolean },
	theme: Theme,
	/** Names a management reply after the tool that asked for it. */
	tool?: string,
): Component {
	const details = result.details;
	const results = details?.results ?? [];
	const hasSingleTerminalResult = results.length === 1 && hasTerminalResult(results[0]!);
	const hasOnlyTerminalResults = results.length > 0 && results.every(hasTerminalResult);
	const running = !hasSingleTerminalResult && !hasOnlyTerminalResults && (
		options.isPartial === true
		|| Boolean(details?.asyncId && details.mode !== "management")
		|| Boolean(details && detailsHaveRunningResult(details))
	);
	const stopped = results.some((entry) => entry.stopped)
		|| Boolean(details && workflowGraphHasStatus(details, ["stopped"]));
	const paused = results.some((entry) => entry.interrupted || entry.detached)
		|| Boolean(details && workflowGraphHasStatus(details, ["paused", "detached"]));
	const failed = result.isError === true
		|| results.some((entry) => !hasTerminalResultFlag(entry) && entry.exitCode !== 0 && !isResultRunning(entry))
		|| Boolean(details && workflowGraphHasStatus(details, ["failed"]));
	const partial = Boolean(details && workflowGraphHasStatus(details, ["partial"]));
	const state = running ? "running" : failed ? "failed" : stopped ? "stopped" : paused ? "paused" : partial ? "partial" : "completed";
	const glyph = state === "running"
		? runningTone(theme, details?.mode === "single" && results.length === 1 ? childThinkingLevel(results[0], results[0]?.progress) : undefined)(STATIC_RUNNING_GLYPH)
		: state === "completed"
			? theme.fg("success", "✓")
			: state === "failed"
				? theme.fg("error", "✗")
				: theme.fg("warning", "■");
	const label = details?.mode === "single" && results.length === 1
		? foregroundSingleDisplayName(results[0])
		: details?.mode === "management" && tool ? tool : details?.mode || "subagent";
	return new Text(
		truncLine(`${glyph} ${theme.fg("toolTitle", theme.bold(label))} ${theme.fg("dim", "·")} ${theme.fg(state === "failed" ? "error" : state === "completed" ? "success" : state === "running" ? "accent" : "warning", state)}`, getTermWidth() - 4),
		0,
		0,
	);
}

/** Shows the user the facts a launch reply carries after its first text block: one row each folded, in full expanded. */
export function withLaunchFacts(base: Component, result: Pick<AgentToolResult<Details>, "content">, expanded: boolean, theme: Theme): Component {
	const facts = result.content.slice(1).flatMap((part) => part.type === "text" && part.text.trim() ? [part.text.trim()] : []);
	if (facts.length === 0) return base;
	const dim = (text: string) => theme.fg("dim", text);
	if (expanded) {
		const container = new Container();
		container.addChild(base);
		for (const fact of facts) container.addChild(new Text(fact.split("\n").map(dim).join("\n"), 0, 0));
		return container;
	}
	return {
		render: (width: number) => [...base.render(width), ...facts.map((fact) => dim(truncLine(`↳ ${fact.split("\n")[0]}`, width)))],
		invalidate: () => base.invalidate(),
	};
}

export function renderSubagentResult(
	result: AgentToolResult<Details>,
	options: { expanded: boolean },
	theme: Theme,
	frame?: number,
	rendererConfig?: MainWindowRendererConfig,
	foregroundDetachShortcut?: string,
): Component {
	const layout = resolveMainWindowRenderLayout(rendererConfig);
	const compact = (component: Component): Component => capCompactMainWindowResult(component, layout, theme, !options.expanded);
	const d = result.details;
	if (d?.mode === "workflow" && d.chatProgress?.mode === "live-card" && d.workflow?.value === undefined && (!result.isError || (d.workflow?.trace.length ?? 0) > 0)) {
		return compact(renderWorkflowChatProgress(d, result, theme, options.expanded ? resolveMainWindowRenderLayout() : layout, frame, options.expanded));
	}
	if (!d || !d.results.length) {
		const t = result.content[0];
		const text = t?.type === "text" ? t.text : "(no output)";
		const contextPrefix = contextModePrefix(theme, d?.context);
		const width = getTermWidth() - 4;
		if (!text.includes("\n")) return compact(new Text(truncLine(`${contextPrefix}${text}`, width), 0, 0));
		if (d && !options.expanded && !result.isError) {
			const lines = text.split(/\r?\n/);
			const firstNonEmptyLine = lines.find((line) => line.trim())?.trim() || "(no output)";
			const compactLine = d.mode === "workflow" && d.preflight
				? formatWorkflowPreflightPlanSummary(d.preflight)
				: firstNonEmptyLine;
			const c = new Container();
			const detailIndent = mainWindowIndent(layout, 1);
			c.addChild(new Text(truncLine(`${contextPrefix}${compactLine} · ${lines.length} lines`, width), 0, 0));
			c.addChild(new Text(truncLine(theme.fg("accent", `${detailIndent}${expandKeyHint("for full output")}`), width), 0, 0));
			return compact(c);
		}
		const c = new Container();
		const wrapped = wrapPlainText(`${contextPrefix}${text}`, width);
		for (const line of wrapped) c.addChild(new Text(line, 0, 0));
		return c;
	}

	const expanded = options.expanded;
	const mdTheme = getMarkdownTheme();

	if (d.mode === "single" && d.results.length === 1) {
		const r = d.results[0];
		const detachableShortcut = d.asyncId || d.background ? undefined : foregroundDetachShortcut;
		if (!r) return compact(renderMultiCompact(d, theme, layout, frame));
		if (!expanded) return compact(renderSingleCompact(d, r, theme, layout, frame, detachableShortcut));
		const isRunning = isResultRunning(r);
		const contextBadge = contextModeBadge(theme, r.context ?? d.context);
		const output = r.truncation?.text || getSingleResultOutput(r);
		const presentation = styledResultPresentation(resultPresentation(r, output, isRunning, undefined, frame), theme);

		const expandedProgress = isRunning && r.progress ? r.progress : r.progressSummary;
		// An expanded row states at least what the compact row states: model, turns, tools, tokens, duration.
		const progressStats = expandedProgress
			? statJoin(theme, runFactParts({
				turns: progressTurns(expandedProgress) ?? r.usage?.turns,
				tools: expandedProgress.toolCount,
				tokens: progressTokens(expandedProgress),
				durationMs: expandedProgress.durationMs,
			}))
			: "";
		const progressInfo = progressStats ? ` | ${progressStats}` : "";
		const modelDisplay = modelThinkingBadge(theme, r.progress?.model ?? r.model, r.thinking ?? r.progress?.thinking);

		const w = getTermWidth() - 4;
		const fit = (text: string) => expanded ? text : truncLine(text, w);
		const toolCallLines = getToolCallLines(r, expanded);
		const c = new Container();
		// Canonical fact order: identity, context badge, model, state, then the facts.
		c.addChild(new Text(fit(`${presentation.glyph} ${theme.fg("toolTitle", theme.bold(foregroundSingleDisplayName(r)))}${contextBadge}${modelDisplay} ${theme.fg("dim", "·")} ${presentation.label}${progressInfo}`), 0, 0));
		c.addChild(new Spacer(1));
		const taskMaxLen = Math.max(20, w - 8);
		const taskPreview = expanded || r.task.length <= taskMaxLen
			? r.task
			: `${r.task.slice(0, taskMaxLen)}...`;
		c.addChild(
			new Text(fit(theme.fg("dim", `Task: ${taskPreview}`)), 0, 0),
		);
		c.addChild(new Spacer(1));
		if (!isRunning && (r.exitCode !== 0 || r.interrupted || r.detached || r.stopped)) {
			c.addChild(new Text(fit(theme.fg(r.exitCode !== 0 ? "error" : "dim", `  ⎿  ${resultStatusLine(r, output)}`)), 0, 0));
		}

		if (isRunning && r.progress) {
			const reportedRow = reportedProgressRow(r.progress, theme, "  ", w);
			if (reportedRow) c.addChild(new Text(fit(reportedRow), 0, 0));
			const progressSnapshotNow = snapshotNowForProgress(r.progress);
			for (const nestedLine of formatNestedWidgetLines(r.children, theme, w, true, progressSnapshotNow, 12)) {
				c.addChild(new Text(fit(`  ${nestedLine}`), 0, 0));
			}
			const toolLine = formatCurrentToolLine(r.progress, w, expanded, progressSnapshotNow);
			if (toolLine) {
				c.addChild(new Text(fit(theme.fg("warning", `> ${toolLine}`)), 0, 0));
			}
			const liveStatusLine = buildLiveStatusLine(r.progress, progressSnapshotNow);
			if (liveStatusLine) {
				c.addChild(new Text(fit(theme.fg("accent", liveStatusLine)), 0, 0));
			}
			c.addChild(new Text(fit(theme.fg("accent", foregroundSingleHintText(detachableShortcut))), 0, 0));
			if (r.artifactPaths) {
				c.addChild(new Text(fit(theme.fg("dim", `Artifacts: ${shortenPath(r.artifactPaths.outputPath)}`)), 0, 0));
			}
			if (r.progress.recentTools?.length) {
				for (const t of r.progress.recentTools.slice(-3)) {
					const maxArgsLen = Math.max(40, w - 24);
					const argsPreview = renderToolArgsPreview(t.args, maxArgsLen, expanded);
					c.addChild(new Text(fit(theme.fg("dim", `${t.tool}: ${argsPreview}`)), 0, 0));
				}
			}
			for (const line of compactRecentOutputLines(r.progress.recentOutput)) {
				c.addChild(new Text(fit(theme.fg("dim", `  ${line}`)), 0, 0));
			}
			if (toolLine || liveStatusLine || r.progress.recentTools?.length || r.progress.recentOutput?.length || r.artifactPaths) {
				c.addChild(new Spacer(1));
			}
		} else {
			for (const nestedLine of formatNestedWidgetLines(r.children, theme, w, true, r.progress?.lastActivityAt, 8)) {
				c.addChild(new Text(fit(`  ${nestedLine}`), 0, 0));
			}
		}

		if (expanded) {
			for (const line of toolCallLines) {
				c.addChild(new Text(fit(theme.fg("muted", line)), 0, 0));
			}
			if (toolCallLines.length) c.addChild(new Spacer(1));
		}

		if (output) c.addChild(new Markdown(output, 0, 0, mdTheme));
		c.addChild(new Spacer(1));
		if (r.skills?.length) {
			c.addChild(new Text(fit(theme.fg("dim", `Skills: ${r.skills.join(", ")}`)), 0, 0));
		}
		if (r.skillsWarning) {
			c.addChild(new Text(fit(theme.fg("warning", `Warning: ${r.skillsWarning}`)), 0, 0));
		}
		c.addChild(new Text(fit(theme.fg("dim", formatUsage(r.usage, r.progress?.model ?? r.model))), 0, 0));
		if (r.sessionFile) {
			c.addChild(new Text(fit(theme.fg("dim", `Session: ${shortenPath(r.sessionFile)}`)), 0, 0));
		}

		if (!isRunning && r.artifactPaths) {
			c.addChild(new Spacer(1));
			c.addChild(new Text(fit(theme.fg("dim", `Artifacts: ${shortenPath(r.artifactPaths.outputPath)}`)), 0, 0));
		}
		return c;
	}

	if (!expanded) return compact(renderMultiCompact(d, theme, layout, frame));

	const hasRunning = detailsHaveRunningResult(d);
	const detached = d.results.some((r) => r.detached)
		|| workflowGraphHasStatus(d, ["detached"]);
	const stopped = d.results.some((r) => r.stopped)
		|| workflowGraphHasStatus(d, ["stopped"]);
	const failed = d.results.some((r) => !hasTerminalResultFlag(r) && r.exitCode !== 0 && !isResultRunning(r))
		|| workflowGraphHasStatus(d, ["failed"]);
	const paused = d.results.some((r) => r.interrupted)
		|| workflowGraphHasStatus(d, ["paused"]);
	const partial = workflowGraphHasStatus(d, ["partial"]);
	const completedWithoutOutput = d.results.some((r) =>
		!hasTerminalResultFlag(r)
		&& r.exitCode === 0
		&& !isResultRunning(r)
		&& hasEmptyTextOutputWithoutOutputTarget(r.task, getSingleResultOutput(r)),
	);
	const presentation = styledResultPresentation(semanticResultPresentation({
		running: hasRunning,
		detached,
		stopped,
		interrupted: paused,
		failed,
		partial,
		completedWithoutOutput,
		frame,
	}), theme);

	const totalSummary =
		d.progressSummary ||
		d.results.reduce(
			(acc, r) => {
				const prog = r.progress || r.progressSummary;
				if (prog) {
					acc.toolCount += prog.toolCount;
					acc.tokens += prog.tokens;
					acc.durationMs =
						d.mode === "chain"
							? acc.durationMs + prog.durationMs
							: Math.max(acc.durationMs, prog.durationMs);
				}
				return acc;
			},
			{ toolCount: 0, tokens: 0, durationMs: 0 },
		);

	const summaryFacts = statJoin(theme, runFactParts({ turns: detailsTurns(d), tools: totalSummary.toolCount, tokens: totalSummary.tokens, durationMs: totalSummary.durationMs }));
	const costStat = formatTotalCostStat(d.totalCost);
	const summaryStr = [summaryFacts, costStat].filter(Boolean).length ? ` | ${[summaryFacts, costStat].filter(Boolean).join(" · ")}` : "";

	const modeLabel = d.mode;
	const contextBadge = contextModeBadge(theme, d.context);
	const multiLabel = buildMultiProgressLabel(d, hasRunning);
	const itemTitle = multiLabel.itemTitle;
	
	const chainVis = d.chainAgents?.length && !multiLabel.hasParallelInChain
		? d.chainAgents
				.map((agent, i) => {
					const result = d.results[i];
					const displayName = foregroundResultDisplayName(d, i, result, agent);
					const isCurrent = i === (d.currentStepIndex ?? d.results.length);
					const stepPresentation = result
						? styledResultPresentation(resultPresentation(result, getSingleResultOutput(result), isCurrent && hasRunning && !hasTerminalResultFlag(result)), theme)
						: undefined;
					const stepStatus = stepPresentation
						? `${stepPresentation.glyph} ${stepPresentation.label}`
						: theme.fg("dim", "◦ pending");
					return `${stepStatus} ${displayName}${contextModeBadge(theme, result?.context)}`;
				})
				.join(theme.fg("dim", " → "))
		: null;

	const w = getTermWidth() - 4;
	const fit = (text: string) => expanded ? text : truncLine(text, w);
	const c = new Container();
	c.addChild(
		new Text(
			fit(`${presentation.glyph} ${theme.fg("toolTitle", theme.bold(modeLabel))}${contextBadge} · ${multiLabel.headerLabel} · ${presentation.label}${summaryStr}`),
			0,
			0,
		),
	);
	if (chainVis) {
		c.addChild(new Text(fit(`  ${chainVis}`), 0, 0));
	}
	const workflowChecklist = foregroundWorkflowChecklist(d);
	for (const line of workflowChecklistWidgetLines(workflowChecklist, theme, "  ", true, frame, { includeItemErrors: false })) {
		c.addChild(new Text(fit(line), 0, 0));
	}

	const useResultsDirectly = multiLabel.hasParallelInChain || !d.chainAgents?.length;
	const displayStart = multiLabel.showActiveGroupOnly ? multiLabel.groupStartIndex : 0;
	const displayEnd = multiLabel.showActiveGroupOnly ? multiLabel.groupEndIndex : (useResultsDirectly ? d.results.length : d.chainAgents!.length);
	const chainEntries = buildChainRenderEntries(d, multiLabel);
	const renderEntries = chainEntries ?? buildForegroundResultEntries(d, multiLabel, displayStart, displayEnd, useResultsDirectly);

	c.addChild(new Spacer(1));

	for (const entry of renderEntries) {
		if (entry.kind === "group") {
			const statusLabel = widgetStepStatus(entry.status as AsyncJobStep["status"], theme);
			const groupLabel = entry.groupLabel ? ` (${compactTaskText(undefined, entry.groupLabel) ?? entry.groupLabel})` : "";
			c.addChild(new Text(fit(`  ${statusLabel} ${entry.stepLabel}${groupLabel}`), 0, 0));
			c.addChild(new Text(theme.fg(entry.status === "failed" ? "error" : "dim", `    status: ${entry.status}`), 0, 0));
			if (entry.error) c.addChild(new Text(theme.fg("error", `    error: ${entry.error}`), 0, 0));
			c.addChild(new Spacer(1));
			continue;
		}
		const i = entry.resultIndex;
		const r = d.results[i];
		const rowNumber = entry.rowNumber;
		const agentName = entry.agentName;

		if (!r) {
			const pendingLabel = entry.rowLabel ?? (entry.isParallel ? "" : `${itemTitle} ${rowNumber}`);
			const labelPrefix = pendingLabel ? `${pendingLabel}: ` : "";
			c.addChild(new Text(fit(theme.fg("dim", `  ${labelPrefix}${agentName}`)), 0, 0));
			c.addChild(new Text(theme.fg("dim", `    status: pending`), 0, 0));
			c.addChild(new Spacer(1));
			continue;
		}

		const progressFromArray = foregroundProgressForResult(d, i);
		const rProg = r.progress || progressFromArray || r.progressSummary;
		const rRunning = isResultRunning(r, rProg?.status);

		const resultOutput = getSingleResultOutput(r);
		const rowPresentation = styledResultPresentation(resultPresentation(r, resultOutput, rRunning, progressRunningSeed(rProg), frame), theme);
		const rowFacts = rProg
			? statJoin(theme, runFactParts({ turns: progressTurns(rProg) ?? r.usage?.turns, tools: rProg.toolCount, tokens: progressTokens(rProg), durationMs: rProg.durationMs }))
			: "";
		const stats = rowFacts ? ` | ${rowFacts}` : "";
		const modelDisplay = modelThinkingBadge(theme, rProg?.model ?? r.model, r.thinking ?? rProg?.thinking);
		const stepLabel = entry.rowLabel;
		const contextBadge = contextModeBadge(theme, r.context);
		const labelPrefix = stepLabel ? `${stepLabel}: ` : "";
		const stepHeader = rRunning
			? `${rowPresentation.glyph} ${labelPrefix}${theme.bold(theme.fg("warning", agentName))}${contextBadge}${modelDisplay} ${theme.fg("dim", "·")} ${rowPresentation.label}${stats}`
			: `${rowPresentation.glyph} ${labelPrefix}${theme.bold(agentName)}${contextBadge}${modelDisplay} ${theme.fg("dim", "·")} ${rowPresentation.label}${stats}`;
		const toolCallLines = getToolCallLines(r, expanded);
		c.addChild(new Text(fit(stepHeader), 0, 0));

		const taskMaxLen = Math.max(20, w - 12);
		const taskPreview = expanded || r.task.length <= taskMaxLen
			? r.task
			: `${r.task.slice(0, taskMaxLen)}...`;
		c.addChild(new Text(fit(theme.fg("dim", `    task: ${taskPreview}`)), 0, 0));
		const reportedRow = rRunning && progressFromArray ? reportedProgressRow(progressFromArray, theme, "    ", w) : undefined;
		if (reportedRow) c.addChild(new Text(fit(reportedRow), 0, 0));

		const outputTarget = extractOutputTarget(r.task);
		if (outputTarget) {
			c.addChild(new Text(fit(theme.fg("dim", `    output: ${outputTarget}`)), 0, 0));
		}
		if (!rRunning && (r.exitCode !== 0 || r.interrupted || r.detached || r.stopped)) {
			c.addChild(new Text(fit(theme.fg(r.exitCode !== 0 ? "error" : "dim", `    ⎿  ${resultStatusLine(r, resultOutput)}`)), 0, 0));
		}

		if (r.skills?.length) {
			c.addChild(new Text(fit(theme.fg("dim", `    skills: ${r.skills.join(", ")}`)), 0, 0));
		}
		if (r.skillsWarning) {
			c.addChild(new Text(fit(theme.fg("warning", `    Warning: ${r.skillsWarning}`)), 0, 0));
		}

		if (rRunning && rProg) {
			if (rProg.skills?.length) {
				c.addChild(new Text(fit(theme.fg("accent", `    skills: ${rProg.skills.join(", ")}`)), 0, 0));
			}
			const progressSnapshotNow = snapshotNowForProgress(rProg);
			const toolLine = formatCurrentToolLine(rProg, w, expanded, progressSnapshotNow);
			if (toolLine) {
				c.addChild(new Text(fit(theme.fg("warning", `    > ${toolLine}`)), 0, 0));
			}
			const liveStatusLine = buildLiveStatusLine(rProg, progressSnapshotNow);
			if (liveStatusLine) {
				c.addChild(new Text(fit(theme.fg("accent", `    ${liveStatusLine}`)), 0, 0));
			}
			for (const nestedLine of formatNestedWidgetLines(r.children, theme, w, true, progressSnapshotNow, 8)) {
				c.addChild(new Text(fit(`    ${nestedLine}`), 0, 0));
			}
			c.addChild(new Text(fit(theme.fg("accent", `    ${liveDetailHintText()}`)), 0, 0));
			if (r.artifactPaths) {
				c.addChild(new Text(fit(theme.fg("dim", `    artifacts: ${shortenPath(r.artifactPaths.outputPath)}`)), 0, 0));
			}
			if (rProg.recentTools?.length) {
				for (const t of rProg.recentTools.slice(-3)) {
					const maxArgsLen = Math.max(40, w - 30);
					const argsPreview = renderToolArgsPreview(t.args, maxArgsLen, expanded);
					c.addChild(new Text(fit(theme.fg("dim", `      ${t.tool}: ${argsPreview}`)), 0, 0));
				}
			}
			for (const line of compactRecentOutputLines(rProg.recentOutput)) {
				c.addChild(new Text(fit(theme.fg("dim", `      ${line}`)), 0, 0));
			}
		}

		if (!rRunning) {
			for (const nestedLine of formatNestedWidgetLines(r.children, theme, w, true, r.progress?.lastActivityAt, 8)) {
				c.addChild(new Text(fit(`    ${nestedLine}`), 0, 0));
			}
		}

		if (!rRunning && r.artifactPaths) {
			c.addChild(new Text(fit(theme.fg("dim", `    artifacts: ${shortenPath(r.artifactPaths.outputPath)}`)), 0, 0));
		}

		if (expanded && !rRunning) {
			for (const line of toolCallLines) {
				c.addChild(new Text(fit(theme.fg("muted", `      ${line}`)), 0, 0));
			}
			if (toolCallLines.length) c.addChild(new Spacer(1));
		}

		c.addChild(new Spacer(1));
	}

	if (d.artifacts) {
		c.addChild(new Spacer(1));
		c.addChild(new Text(fit(theme.fg("dim", `Artifacts dir: ${shortenPath(d.artifacts.dir)}`)), 0, 0));
	}
	return c;
}
