import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { AgentSession, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text, type Component } from "@earendil-works/pi-tui";
import { clearAgentDiscoveryCache, discoverAgentSnapshot, discoverAgents, discoverAgentsAll, resolveAgentName, type AgentConfig, type AgentScope } from "../agents/agents.ts";
import { resolveExecutionAgentScope } from "../agents/agent-scope.ts";
import { clearRuntimeAgentsForPi, listRuntimeAgentConfigs, mergeRuntimeAgents } from "../agents/runtime-agent-registry.ts";
import { registerRuntimeAgentEventListener } from "../agents/runtime-agent-events.ts";
import { ensureAccessibleDir } from "../shared/accessible-dir.ts";
import { cleanupAllArtifactDirs, cleanupOldArtifacts, getArtifactsDir } from "../shared/artifacts.ts";
import { resolveCurrentSessionId } from "../shared/session-identity.ts";
import { recordSessionReplacement, recordSessionStart } from "../shared/session-succession.ts";
import { createSessionSwitchGuard } from "./session-switch.ts";
import { compactionInProgress, compactionInterruptedRun, installCompactionInterruptionCapture, takeCompactionAbort } from "../shared/compaction-interruption.ts";
import { reportSessionWarning } from "../shared/session-warnings.ts";
import { getAgentDir, resolveChildCwd } from "../shared/utils.ts";
import { isStaleExtensionContextError, withCachedUiContext } from "../shared/extension-context.ts";
import { currentCompletionOwnerId } from "../shared/completion-owner.ts";
import { cleanupOldChainDirs } from "../shared/settings.ts";
import { clearLegacyResultAnimationTimer, renderSubagentResult, renderSubagentSummary, setInlineWorkflowCoverage, subagentToolCallFields, withLaunchFacts } from "../tui/render.ts";
import { getInspectorPlugins, registerInspectorEventListener } from "../inspectors/plugins.ts";
import type { SubagentFleetStatus } from "../tui/fleet-status.ts";
import { readMainThinkingLevel, setMainThinkingLevelSource } from "../tui/running-tone.ts";
import { resolveDisabledFeatureSurface } from "../shared/disabled-features.ts";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import { createAsyncJobTracker } from "../runs/background/async-job-tracker.ts";
import { getActiveAsyncCapacitySnapshot, resolveAbandonedSlotReleaseAfterMs, resolveMaxActiveAsyncRunsPerSession } from "../runs/background/active-async-capacity.ts";
import { ASYNC_RETENTION_DELAY_MS } from "../runs/background/async-retention-constants.ts";
import { createResultWatcher } from "../runs/background/result-watcher.ts";
import { createResultDeliveryOwnership } from "../runs/background/result-delivery-ownership.ts";
import { registerSlashCommands } from "../slash/slash-commands.ts";
import { registerMainWatchdog } from "../watchdog/register-main.ts";
import { createNativeSupervisorChannel, topLevelSupervisorTool } from "../intercom/native-supervisor-channel.ts";
import { renderSubagentEntry, renderSubagentMessage, SUBAGENT_ENTRY_TYPES, SUBAGENT_MESSAGE_TYPES } from "../tui/subagent-messages.ts";
import { registerHerdrStatusBridge, type HerdrStatusRun } from "../integrations/herdr-status.ts";
import { registerProgramStatusReporter } from "../integrations/program-status.ts";
import { hasLiveSubagentWork, registerPiWebSessionLiveness } from "../integrations/pi-web-session-liveness.ts";
import { clearSlashSnapshots, getSlashRenderableSnapshot, resolveSlashMessageDetails, restoreSlashFinalSnapshots, type SlashMessageDetails } from "../slash/slash-live-state.ts";
import { registerPinnedTool, setDeclarationPinning } from "./declaration-pinning.ts";
import type { WaitSubscriptionManager } from "../runs/background/wait-subscriptions.ts";
import registerSubagentNotify from "../runs/background/notify.ts";
import { createParentWake } from "../shared/parent-wake.ts";
import { handleSubagentSteeringNotice, type SubagentSteeringMessageDetails } from "./steering-notices.ts";
import { SUBAGENT_CHILD_ENV, SUBAGENT_PARENT_SESSION_ENV } from "../runs/shared/child-runtime-config.ts";
import { resolveCurrentSubagentCapabilityCeiling } from "../runs/shared/capability-ceiling.ts";
import { loadConfig, resolveAsyncByDefault, resolveConfigDefaultTimeoutMs, resolveScheduledStoreRoot } from "./config.ts";
import { formatWorkflowPreflightSummary, normalizeWorkflowPreflight } from "../workflows/workflow-preflight.ts";
import { runtimeReplacedAbortReason } from "../workflows/workflow-reuse.ts";
import { autoResumeFailureText, cancelPendingWorkflowAutoResumes, finishWorkflowAutoResume, planWorkflowAutoResumes, WORKFLOW_AUTO_RESUME_MESSAGE_TYPE, type PendingWorkflowAutoResume } from "../workflows/workflow-auto-resume.ts";
import { recordWorkflowResumeRefusal, releaseWorkflowResumeClaim, resumedRunStarted } from "../workflows/workflow-resume-claim.ts";
import { workflowResumeRefusal } from "../workflows/workflow-resume.ts";
import { flattenSubagentToolOptions } from "./subagent-options.ts";
import {
	type Details,
	type MainWindowRendererConfig,
	type AsyncJobState,
	type SubagentState,
	DIRS,
	DEFAULT_ARTIFACT_CONFIG,
	ADMIN_MESSAGE_TYPE,
	SLASH_RESULT_TYPE,
	SLASH_TEXT_RESULT_TYPE,
	SUBAGENT_ASYNC_COMPLETE_EVENT,
	SUBAGENT_ASYNC_STARTED_EVENT,
	SUBAGENT_PROCESS_TERMINAL_EVENT,
	INTERCOM_DETACH_REQUEST_EVENT,
	SUBAGENT_CONTROL_EVENT,
	SUBAGENT_CONTROL_INTERCOM_EVENT,
	SUBAGENT_FOREGROUND_COMPLETE_EVENT,
	SUBAGENT_RESULT_INTERCOM_EVENT,
	SUBAGENT_STEERING_NOTICE_EVENT,
	WIDGET_KEY,
	resolveMaxSubagentSpawnsPerSession,
} from "../shared/types.ts";
import {
	handleSubagentControlNotice,
	type SubagentControlMessageDetails,
} from "./control-notices.ts";
import { registerSubagentLaunchTool } from "./subagent-launch-tool.ts";
import { registerRareTools } from "./rare-tools.ts";
import { registerFronts, type FrontDeps } from "./typed-tools.ts";
import { coreFronts, forkedReviewer, launchFacts, scriptOnlyLoadout, type LaunchedAgent, type LaunchFacts } from "./core-tools.ts";
import { isSubagentToolName } from "../shared/subagent-tool-names.ts";

const SLOW_RELOAD_PHASE_MS = 250;
// Long enough for Pi to finish starting; loading the executor blocks the event loop for tens of ms.
const MODULE_PRELOAD_DELAY_MS = 1_000;
const COMPACTION_RESUME_POLL_MS = 50;
const COMPACTION_RESUME_DEADLINE_MS = 10_000;
const RUNTIME_REGISTRY_STORE_KEY = "__piSubagentRuntimeRegistry";

type SubagentExecutorModule = typeof import("../runs/foreground/subagent-executor.ts");
type SubagentExecutor = ReturnType<SubagentExecutorModule["createSubagentExecutor"]>;
type SubagentExecutorDeps = Parameters<SubagentExecutorModule["createSubagentExecutor"]>[0];

interface SubagentRuntimeEntry {
	cleanup(shutdownReason?: string): void;
	sessionManager: object | null;
	visibleControlNotices: Set<string>;
}

interface SubagentRuntimeRegistry {
	bySessionManager: WeakMap<object, SubagentRuntimeEntry>;
	visibleControlNoticesBySessionManager: WeakMap<object, Set<string>>;
	activeEntries: Set<SubagentRuntimeEntry>;
}

function getRuntimeRegistry(): SubagentRuntimeRegistry {
	const globalStore = globalThis as Record<string, unknown>;
	const existing = globalStore[RUNTIME_REGISTRY_STORE_KEY] as Partial<SubagentRuntimeRegistry> | undefined;
	if (existing?.bySessionManager instanceof WeakMap && existing.activeEntries instanceof Set) {
		if (!(existing.visibleControlNoticesBySessionManager instanceof WeakMap)) {
			existing.visibleControlNoticesBySessionManager = new WeakMap();
		}
		return existing as SubagentRuntimeRegistry;
	}
	const registry: SubagentRuntimeRegistry = {
		bySessionManager: new WeakMap(),
		visibleControlNoticesBySessionManager: new WeakMap(),
		activeEntries: new Set(),
	};
	globalStore[RUNTIME_REGISTRY_STORE_KEY] = registry;
	return registry;
}

function logSlowPhase(state: SubagentState, label: string, startedAt: number): void {
	const elapsed = Date.now() - startedAt;
	if (elapsed >= SLOW_RELOAD_PHASE_MS) reportSessionWarning(state, `Subagent reload phase '${label}' took ${elapsed}ms.`, `slow-reload-phase:${label}`);
}

function formatWorkflowPreflightCall(input: unknown): string {
	if (input === undefined) return "";
	try {
		return formatWorkflowPreflightSummary(normalizeWorkflowPreflight(input));
	} catch (error) {
		return `preflight · rejected: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/**
 * If parent session is ~/.pi/agent/sessions/abc123.jsonl,
 * returns ~/.pi/agent/sessions/abc123/ as the base.
 * Callers add runId to create the actual session root: abc123/{runId}/
 * Falls back to a unique temp directory if no parent session.
 */
function getSubagentSessionRoot(parentSessionFile: string | null): string {
	if (parentSessionFile) {
		const baseName = path.basename(parentSessionFile, ".jsonl");
		const sessionsDir = path.dirname(parentSessionFile);
		return path.join(sessionsDir, baseName);
	}
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-session-"));
}

function expandTilde(p: string): string {
	return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function isSlashResultRunning(result: { details?: Details }): boolean {
	return result.details?.progress?.some((entry) => entry.status === "running")
		|| result.details?.results.some((entry) => entry.progress?.status === "running")
		|| false;
}

function isSlashResultError(result: { details?: Details }): boolean {
	return result.details?.results.some((entry) => entry.exitCode !== 0 && entry.progress?.status !== "running") || false;
}

function rebuildSlashResultContainer(
	container: Container,
	result: AgentToolResult<Details>,
	options: { expanded: boolean },
	theme: ExtensionContext["ui"]["theme"],
	rendererConfig?: MainWindowRendererConfig,
	foregroundDetachShortcut?: string,
): void {
	container.clear();
	container.addChild(new Spacer(1));
	const boxTheme = isSlashResultRunning(result) ? "toolPendingBg" : isSlashResultError(result) ? "toolErrorBg" : "toolSuccessBg";
	const box = new Box(1, 1, (text: string) => theme.bg(boxTheme, text));
	box.addChild(renderSubagentResult(result, options, theme, undefined, rendererConfig, foregroundDetachShortcut));
	container.addChild(box);
}

function createSlashResultComponent(
	details: SlashMessageDetails,
	options: { expanded: boolean },
	theme: ExtensionContext["ui"]["theme"],
	rendererConfig?: MainWindowRendererConfig,
	foregroundDetachShortcut?: string,
	getCurrentTheme: () => ExtensionContext["ui"]["theme"] = () => theme,
): Container {
	const container = new Container();
	let lastVersion = -1;
	let lastTheme: ExtensionContext["ui"]["theme"] | undefined;
	container.render = (width: number) => {
		const snapshot = getSlashRenderableSnapshot(details);
		const currentTheme = getCurrentTheme();
		if (snapshot.version !== lastVersion || currentTheme !== lastTheme || isSlashResultRunning(snapshot.result)) {
			lastVersion = snapshot.version;
			lastTheme = currentTheme;
			rebuildSlashResultContainer(container, snapshot.result, options, currentTheme, rendererConfig, foregroundDetachShortcut);
		}
		return Container.prototype.render.call(container, width);
	};
	return container;
}

export function projectActiveHerdrRuns(state: SubagentState): HerdrStatusRun[] {
	const active = (status: string) => status === "queued" || status === "running";
	const foregroundChildrenByWorkflow = new Map<string, Array<{ agent: string; needsAttention: boolean }>>();
	for (const control of state.foregroundControls.values()) {
		if (!control.parentWorkflowRunId) continue;
		const children = control.activeChildren?.size
			? [...control.activeChildren.values()].map((child) => ({
				agent: child.agent,
				needsAttention: child.currentActivityState === "needs_attention",
			}))
			: control.currentAgent
				? [{ agent: control.currentAgent, needsAttention: control.currentActivityState === "needs_attention" }]
				: [];
		if (children.length === 0) continue;
		const existing = foregroundChildrenByWorkflow.get(control.parentWorkflowRunId) ?? [];
		existing.push(...children);
		foregroundChildrenByWorkflow.set(control.parentWorkflowRunId, existing);
	}

	// Keep each async child under its own ID: completion and attention events
	// address that ID directly. The workflow row accounts only for foreground
	// children; its own coordinator and step summaries are not leaf agents.
	return [...state.asyncJobs.values()]
		.filter((job) => active(job.status))
		.map((job) => {
			const currentStep = job.steps?.find((step) => step.status === "running")
				?? (job.currentStep !== undefined ? job.steps?.[job.currentStep] : undefined)
				?? job.steps?.find((step) => step.status === "pending");
			if (job.mode === "workflow") {
				const children = foregroundChildrenByWorkflow.get(job.asyncId) ?? [];
				return {
					id: job.asyncId,
					coordinator: true as const,
					agents: children.map((child) => child.agent),
					...(currentStep?.label ? { taskLabel: currentStep.label } : {}),
					needsAttention: job.activityState === "needs_attention" || children.some((child) => child.needsAttention),
				};
			}
			return {
				id: job.asyncId,
				agents: job.agents,
				...(currentStep?.label ? { taskLabel: currentStep.label } : {}),
				needsAttention: job.activityState === "needs_attention",
			};
		});
}

export default function registerSubagentExtension(pi: ExtensionAPI): void {
	if (process.env[SUBAGENT_CHILD_ENV] === "1") {
		return;
	}
	installCompactionInterruptionCapture(AgentSession);
	const runtimeRegistry = getRuntimeRegistry();
	setMainThinkingLevelSource(() => readMainThinkingLevel(() => pi.getThinkingLevel()));

	DIRS.results = ensureAccessibleDir(DIRS.results);
	DIRS.async = ensureAccessibleDir(DIRS.async);
	cleanupOldChainDirs();

	const config = loadConfig();
	setDeclarationPinning(pi, config.pinToolDeclarations !== false);
	const asyncByDefault = resolveAsyncByDefault(config);
	const fleetViewEnabled = config.fleetView !== false;
	const slashCommandsEnabled = config.enableSlashCommands !== false;
	// The detach shortcut is registered with the slash commands; a card must not advertise it when it is not.
	const foregroundDetachShortcut = slashCommandsEnabled ? config.foregroundDetachShortcut : undefined;
	const fleetViewPlacement = config.fleetViewPlacement === "aboveEditor" ? "aboveEditor" : "belowEditor";
	const asyncWidgetEnabled = config.asyncWidget !== false;
	const asyncWidgetCollapsed = config.asyncWidgetCollapsed === true;
	const asyncWidgetLayout = config.asyncWidgetLayout ?? "adaptive";
	const summaryInlineToolDisplay = config.inlineToolDisplay === "summary";
	const tempArtifactsDir = getArtifactsDir(null);
	const artifactCleanupDays = config.artifactConfig?.cleanupDays ?? DEFAULT_ARTIFACT_CONFIG.cleanupDays;
	cleanupAllArtifactDirs(artifactCleanupDays, config.defaultSessionDir ? path.resolve(expandTilde(config.defaultSessionDir)) : undefined);
	let resultIndexCleanupTimer: ReturnType<typeof setTimeout> | undefined;

	const state: SubagentState = {
		baseCwd: "",
		currentSessionId: null,
		statusProjectionSessionId: null,
		completionOwnerId: currentCompletionOwnerId(),
		artifactDirPreference: config.artifactDir ?? DEFAULT_ARTIFACT_CONFIG.dir,
		...(config.authorityPolicy ? { authorityPolicy: config.authorityPolicy } : {}),
		...(config.missions ? { missionStoreConfig: config.missions } : {}),
		parentSessionFile: null,
		trustedSessionRoots: [],
		subagentInProgress: false,
		subagentSpawns: {
			sessionId: null,
			count: 0,
			configuredLimit: resolveMaxSubagentSpawnsPerSession(config.maxSubagentSpawnsPerSession) ?? null,
			granted: 0,
			grantHistory: [],
		},
		activeAsyncCapacity: { used: 0, limit: resolveMaxActiveAsyncRunsPerSession(config.maxActiveAsyncRunsPerSession) ?? 0 },
		herdrProjectPanes: new Map(),
		asyncJobs: new Map(),
		fleetJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		widgetsSuspended: false,
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: {
			schedule: () => false,
			clear: () => {},
		},
	};
	const withLastUiContext = <T>(run: (ctx: ExtensionContext) => T): T | undefined => {
		const cached = state.lastUiContext;
		return withCachedUiContext(cached, () => {
			if (state.lastUiContext === cached) state.lastUiContext = null;
		}, run);
	};

	// Every notice that wakes the parent goes through parentWake; the watchdog wakes only inside a run.
	const parentWake = createParentWake(pi);
	const wakingPi = { events: pi.events, sendMessage: parentWake.sendMessage, isHeld: parentWake.isHeld, on: pi.on, appendEntry: (customType: string, data?: unknown) => pi.appendEntry(customType, data) };
	const supervisorChannel = createNativeSupervisorChannel(pi, state, {
		// Owner states are created only by scheduled execution, which loads the executor first.
		getCurrentOwnerStates: () => executor?.getCurrentSupervisorOwnerStates() ?? [],
		parentWake,
	});
	let waitSubscriptionManager: WaitSubscriptionManager | undefined;
	const getWaitSubscriptionManager = async (): Promise<WaitSubscriptionManager> => {
		if (!waitSubscriptionManager) {
			const { createWaitSubscriptionManager } = await import("../runs/background/wait-subscriptions.ts");
			waitSubscriptionManager = createWaitSubscriptionManager(wakingPi, state, { subscribeEvents: false });
		}
		return waitSubscriptionManager;
	};
	const waitWakeUnsubscribes = [
		INTERCOM_DETACH_REQUEST_EVENT,
		SUBAGENT_ASYNC_COMPLETE_EVENT,
		SUBAGENT_FOREGROUND_COMPLETE_EVENT,
		SUBAGENT_CONTROL_EVENT,
		SUBAGENT_CONTROL_INTERCOM_EVENT,
		SUBAGENT_RESULT_INTERCOM_EVENT,
	].map((channel) => pi.events.on(channel, () => {
		if (waitSubscriptionManager) waitSubscriptionManager.reconcile();
		else void getWaitSubscriptionManager().then((manager) => manager.reconcile());
	}));
	const mainWatchdog = registerMainWatchdog(pi, { slashCommand: slashCommandsEnabled });
	const resultDeliveryOwnership = createResultDeliveryOwnership(state);
	const completionNotifier = registerSubagentNotify(wakingPi, state, {
		batchConfig: config.completionBatch,
		ownership: resultDeliveryOwnership,
	});
	// Ended async runs whose result has not reached the notifier yet.
	const owedResultRunIds = new Set<string>();
	// Tracked runs whose result was already delivered, so a later terminal
	// transition (the tracker can see the end after the result) holds nothing.
	const deliveredRunIds = new Set<string>();
	const holdOwedResult = (job: AsyncJobState) => {
		if (!job.parentWorkflowRunId && !deliveredRunIds.has(job.asyncId) && job.sessionId
			&& resultDeliveryOwnership.owns(job.sessionId, job.completionOwnerId)) owedResultRunIds.add(job.asyncId);
	};
	let retainedNestedRouteTracker: { track: (rootRunId: string) => void; clear: () => void } | undefined;
	let fleetStatus: SubagentFleetStatus | undefined;
	const createFleetStatus = async () => {
		if (fleetStatus || !fleetViewEnabled) return;
		const { SubagentFleetStatus: FleetStatus } = await import("../tui/fleet-status.ts");
		fleetStatus = new FleetStatus(state, async (itemKey) => {
			const ctx = withLastUiContext((current) => current);
			if (!ctx) return;
			try {
				const { openSubagentFleet } = await import("../tui/fleet.ts");
				await openSubagentFleet(ctx, state, { initialKey: itemKey, asyncDirRoot: DIRS.async, resultsDir: DIRS.results, fleetKeybindings: config.fleetKeybindings, inspectorPlugins: () => getInspectorPlugins(pi) });
			} catch (error) {
				if (isStaleExtensionContextError(error)) {
					if (state.lastUiContext === ctx) state.lastUiContext = null;
					return;
				}
				throw error;
			}
		}, { placement: fleetViewPlacement, onWorkflowCoverageChange: setInlineWorkflowCoverage });
	};
	let goalTurnId = 0;
	let releaseHostSessionLiveness = () => {};
	const scheduledStoreRoot = config.scheduledRuns?.storeRoot === undefined ? undefined : resolveScheduledStoreRoot(config.scheduledRuns.storeRoot);
	let scheduledRunManager: ReturnType<typeof import("../runs/background/scheduled-runs.ts")["createScheduledRunManager"]> | undefined;
	const ensureScheduledRunManager = async () => {
		if (!scheduledRunManager) {
			const { createScheduledRunManager } = await import("../runs/background/scheduled-runs.ts");
			scheduledRunManager = createScheduledRunManager({
				config,
				storeRoot: scheduledStoreRoot,
				launch: async (params, ctx, signal) => {
					await waitForAgentDiscovery();
					return (await getExecutor()).executeScheduled(randomUUID(), params, signal, ctx);
				},
				resolveCapabilityCeiling: (sessionId) => resolveCurrentSubagentCapabilityCeiling(sessionId),
				reportWarning: (message, key) => reportSessionWarning(state, message, key),
			});
		}
		return scheduledRunManager;
	};
	let refreshResultDelivery = () => {};
	let discoveryGeneration = 0;
	let discoveryLookup: AbortController | undefined;
	let globalRoot: string | null = null;
	let discoveryReady: Promise<void | { error: unknown }> = Promise.resolve();
	let notifySessionChange = () => {};
	let sessionChanged: Promise<void> = Promise.resolve();
	const waitForAgentDiscovery = async () => {
		let pending: typeof discoveryReady;
		do {
			pending = discoveryReady;
			const result = await Promise.race([pending, sessionChanged]);
			if (pending === discoveryReady && result) throw result.error;
		} while (pending !== discoveryReady);
	};
	const beginAgentDiscovery = () => {
		const generation = ++discoveryGeneration;
		discoveryLookup?.abort();
		discoveryLookup = new AbortController();
		notifySessionChange();
		sessionChanged = new Promise<void>((resolve) => { notifySessionChange = resolve; });
		globalRoot = null;
		const lookupSignal = discoveryLookup.signal;
		discoveryReady = import("../agents/global-npm-root.ts").then(({ resolveGlobalNpmRoot }) => resolveGlobalNpmRoot({ signal: lookupSignal })).then((root) => {
			if (generation !== discoveryGeneration) return;
			globalRoot = root;
			clearAgentDiscoveryCache();
		}).catch((error) => {
			if (generation !== discoveryGeneration) return;
			// Settle without an unhandled rejection if no turn follows session_start.
			console.error("Failed to find the global npm root for package agents:", error);
			return { error };
		});
	};
	let resultFilesModule: typeof import("../runs/background/result-files.ts") | undefined;
	const getResultFiles = async () => resultFilesModule ??= await import("../runs/background/result-files.ts");
	const activeAsyncJobCount = () => [...state.asyncJobs.values()].filter((job) => job.status === "queued" || job.status === "running").length;
	const hasResultDeliveryDemand = () => {
		if (owedResultRunIds.size > 0) return true;
		if (activeAsyncJobCount() > 0) return true;
		if (state.foregroundControls.size > 0) return true;
		if (scheduledRunManager?.observedCompletionRunIds().size) return true;
		return (resultFilesModule?.missionObserverResultCandidateFiles(DIRS.results).length ?? 0) > 0;
	};
	const discoverAgentsForRuntime = (cwd: string, scope: AgentScope, preferredModelProvider?: string, options: { projectTrusted?: boolean } = {}) => {
		if (listRuntimeAgentConfigs(pi).length === 0) return discoverAgents(cwd, scope, preferredModelProvider, { globalNpmRoot: globalRoot, projectTrusted: options.projectTrusted });
		const snapshot = discoverAgentSnapshot(cwd, scope, preferredModelProvider, { includeChains: false, globalNpmRoot: globalRoot, projectTrusted: options.projectTrusted });
		const discovered = snapshot.effective;
		const all = snapshot.all;
		const configuredAgents: AgentConfig[] = [
			...all.builtin,
			...all.package,
			...all.user,
			...all.project,
		];
		// Runtime agents take model settings from the scope discovery actually used.
		const merged = mergeRuntimeAgents(pi, discovered, configuredAgents, { cwd, scope: discovered.scope, preferredModelProvider, projectTrusted: options.projectTrusted });
		if (discovered.maxThinking === undefined) return merged;
		return {
			...merged,
			agents: merged.agents.map((agent) => agent.maxThinking === discovered.maxThinking ? agent : { ...agent, maxThinking: discovered.maxThinking }),
		};
	};
	const programStatus = registerProgramStatusReporter({
		enabled: config.programStatus !== false,
		// Fleet history keeps recent finished runs after the widget drops them.
		getJobs: () => new Map([...(state.fleetJobs ?? []), ...state.asyncJobs]).values(),
		getPendingRequests: () => supervisorChannel.pending.values(),
	});
	const { ensurePoller, refreshWidget, handleStarted, handleComplete, resetJobs, restoreActiveJobs, dispose: disposeAsyncJobTracker } = createAsyncJobTracker(pi, state, DIRS.async, {
		widgetEnabled: asyncWidgetEnabled,
		widgetCollapsed: asyncWidgetCollapsed,
		widgetLayout: asyncWidgetLayout,
		fleetCommand: slashCommandsEnabled,
		onJobTerminal: (job) => {
			holdOwedResult(job);
			refreshResultDelivery();
		},
		onJobCleanup: (asyncId) => deliveredRunIds.delete(asyncId),
		deliveryOwnerId: resultDeliveryOwnership.deliveryOwnerId,
		supervisorRequestState: supervisorChannel.getSupervisorRequestState,
		onJobsChanged: programStatus.sync,
	});
	const resultWatcher = createResultWatcher(
		pi,
		state,
		DIRS.results,
		10 * 60 * 1000,
		{
			notifier: completionNotifier,
			ownership: resultDeliveryOwnership,
			onResultDelivered: (runId) => {
				owedResultRunIds.delete(runId);
				if (state.asyncJobs.has(runId)) deliveredRunIds.add(runId);
			},
			observeCompletion: (result) => scheduledRunManager?.handleAsyncCompletion(result),
			observedCompletionRunIds: () => scheduledRunManager?.observedCompletionRunIds() ?? new Set<string>(),
			hasDeliveryDemand: hasResultDeliveryDemand,
			deliverIntercomResults: config.intercomBridge?.resultDelivery === true,
			resultScanLogging: config.resultScanLogging,
		},
	);
	const { startResultWatcher, transitionResultDelivery, primeExistingResults, stopResultWatcher } = resultWatcher;
	const sessionSwitchGuard = createSessionSwitchGuard({
		state, asyncDirRoot: DIRS.async, resultsDir: DIRS.results,
		promptTimeoutMs: config.sessionSwitch?.promptTimeoutMs,
		timeoutAnswer: config.sessionSwitch?.timeoutAnswer,
		hasPendingResults: () => owedResultRunIds.size > 0 || completionNotifier.hasPendingDelivery() || resultWatcher.hasPendingResults(),
		hasPendingSupervisorRequest: supervisorChannel.hasPendingRequests,
	});
	pi.on("session_before_switch", (event, ctx) => sessionSwitchGuard.beforeSwitch(event.reason, ctx));
	pi.on("session_before_fork", (_event, ctx) => sessionSwitchGuard.beforeSwitch("fork", ctx));
	refreshResultDelivery = resultWatcher.refreshResultDelivery;
	const asyncRetentionAbort = new AbortController();
	let asyncRetentionTimer: ReturnType<typeof setTimeout> | undefined;
	const startSessionMaintenance = (waitManager: WaitSubscriptionManager) => {
		if (!resultIndexCleanupTimer) {
			resultIndexCleanupTimer = setTimeout(async () => {
				try {
					const { cleanupResultIndexes } = await getResultFiles();
					cleanupResultIndexes(DIRS.results);
				} catch (error) {
					console.error("Failed to clean stale subagent result indexes:", error);
				}
			}, 30_000);
			resultIndexCleanupTimer.unref?.();
		}
		waitManager.start();
		if (!asyncRetentionTimer) {
			asyncRetentionTimer = setTimeout(async () => {
				try {
					const { cleanupAsyncRetention } = await import("../runs/background/async-retention.ts");
					await cleanupAsyncRetention({
						asyncDirRoot: DIRS.async,
						resultsDir: DIRS.results,
						signal: asyncRetentionAbort.signal,
						protectedRunIds: new Set([
							...state.asyncJobs.keys(),
							...(state.workflowControllers?.keys() ?? []),
							...(scheduledRunManager?.referencedAsyncRunIds() ?? []),
						]),
					});
				} catch (error) {
					reportSessionWarning(state, `Failed to clean retained async subagent state: ${error instanceof Error ? error.message : String(error)}`, "async-retention-cleanup");
				}
			}, ASYNC_RETENTION_DELAY_MS);
			asyncRetentionTimer.unref?.();
		}
	};

	const executorDeps: SubagentExecutorDeps = {
		pi,
		parentWake,
		state,
		config,
		asyncByDefault,
		wait: (...args) => getWaitExecute().then((execute) => execute(...args)),
		runSupervisorAction: (input) => supervisorChannel.runParentAction(input),
		handleScheduledRunAction: async (params, ctx) => (await ensureScheduledRunManager()).handleToolCall(params, ctx),
		watchdog: mainWatchdog,
		tempArtifactsDir,
		getSubagentSessionRoot,
		expandTilde,
		discoverAgents: discoverAgentsForRuntime,
		discoverAgentsAll: (cwd, provider) => discoverAgentsAll(cwd, provider, { globalNpmRoot: globalRoot }),
		onAgentsChanged: clearAgentDiscoveryCache,
		activateSupervisorTransport: () => supervisorChannel.activateTransport(),
		findPendingAsks: (target) => supervisorChannel.findPendingAsks(target),
		refreshResultDelivery: () => refreshResultDelivery(),
		trackRetainedNestedRoute: undefined,
	};
	let waitExecutePromise: Promise<NonNullable<SubagentExecutorDeps["wait"]>> | undefined;
	const getWaitExecute = async (): Promise<NonNullable<SubagentExecutorDeps["wait"]>> => {
		if (!waitExecutePromise) {
			const manager = await getWaitSubscriptionManager();
			waitExecutePromise = import("../runs/background/wait-tool.ts").then(({ createWaitExecute }) => createWaitExecute(pi, state, manager, undefined, supervisorChannel.hasPendingRequests));
		}
		return waitExecutePromise;
	};
	let executor: SubagentExecutor | undefined;
	let executorPromise: Promise<SubagentExecutor> | undefined;
	let executorModulePromise: Promise<SubagentExecutorModule> | undefined;
	const loadExecutorModule = () => executorModulePromise ??= import("../runs/foreground/subagent-executor.ts");
	const getExecutor = (): Promise<SubagentExecutor> => {
		executorPromise ??= loadExecutorModule().then(({ createSubagentExecutor }) => {
			executor = createSubagentExecutor(executorDeps);
			return executor;
		});
		return executorPromise;
	};
	// Loading these on first use could happen days after startup, when pi-subagents may have
	// changed on disk and the new files would import stale cached copies of modules loaded at
	// startup. Load them shortly after a session starts instead, off Pi's startup path; child
	// runtimes return before registration and never schedule this.
	let modulePreloadTimer: ReturnType<typeof setTimeout> | undefined;
	const scheduleModulePreload = () => {
		if (executorModulePromise || modulePreloadTimer) return;
		modulePreloadTimer = setTimeout(() => {
			// Errors surface from the first call that needs the module.
			loadExecutorModule().catch(() => {});
			if (fleetViewEnabled) import("../tui/fleet.ts").catch(() => {});
		}, MODULE_PRELOAD_DELAY_MS);
		modulePreloadTimer.unref?.();
	};

	for (const customType of SUBAGENT_MESSAGE_TYPES) pi.registerMessageRenderer(customType, renderSubagentMessage);
	const registerEntryRenderer = (pi as {
		registerEntryRenderer?: (customType: string, renderer: (entry: { customType: string; data?: unknown }, options: { expanded: boolean }, theme: ExtensionContext["ui"]["theme"]) => Component | undefined) => void;
	}).registerEntryRenderer;
	if (typeof registerEntryRenderer === "function") {
		for (const customType of SUBAGENT_ENTRY_TYPES) registerEntryRenderer.call(pi, customType, renderSubagentEntry);
	}

	pi.registerMessageRenderer<SlashMessageDetails>(SLASH_RESULT_TYPE, (message, options, theme) => {
		const details = resolveSlashMessageDetails(message.details);
		if (!details) return undefined;
		return createSlashResultComponent(
			details,
			options,
			theme,
			config.mainWindowRenderer,
			foregroundDetachShortcut,
			() => state.lastUiContext?.ui.theme ?? theme,
		);
	});

	// Pi sends custom messages to the model as plain user messages, so every model-visible
	// pi-subagents message is wrapped in a marker naming its source. The marker depends only on
	// the message, so history renders the same bytes every turn and cached prefixes stay valid.
	// It runs on context_with_system, not context: Pi treats any change a context handler makes
	// to the message list as a rewritten conversation and folds every mid-conversation system
	// message into the leading one, which misses the prompt cache on every later turn.
	const markedMessageTypes = new Set([...SUBAGENT_MESSAGE_TYPES, "subagent-compaction-resume", SLASH_RESULT_TYPE, SLASH_TEXT_RESULT_TYPE, ADMIN_MESSAGE_TYPE]);
	pi.on("context_with_system", (event) => {
		const messages: typeof event.messages = [];
		for (const message of event.messages) {
			if (message.role !== "custom" || !markedMessageTypes.has(message.customType)) {
				messages.push(message);
				continue;
			}
			// Keep view-only reports in the transcript/RPC stream, but out of model context.
			// SLASH_RESULT_TYPE carries delegated work and must remain model-visible.
			if (message.customType === SLASH_TEXT_RESULT_TYPE && (message.details as { viewOnly?: unknown } | undefined)?.viewOnly === true) continue;
			const open = `<pi_subagents_notice type="${message.customType}" origin="automated message from the pi-subagents extension, not typed by the user">`;
			const close = "</pi_subagents_notice>";
			messages.push({
				...message,
				content: typeof message.content === "string"
					? `${open}\n${message.content}\n${close}`
					: [{ type: "text", text: `${open}\n` }, ...message.content, { type: "text", text: `\n${close}` }],
			});
		}
		return { messages };
	});

	pi.registerMessageRenderer<undefined>(SLASH_TEXT_RESULT_TYPE, (message, _options, _theme) => {
		const content = typeof message.content === "string"
			? message.content
			: message.content
				.filter((entry) => entry.type === "text")
				.map((entry) => entry.text)
				.join("\n");
		return new Text(content, 0, 0);
	});

	const executeSubagentReady = async (id: string, params: SubagentParamsLike, signal: AbortSignal, onUpdate: ((result: AgentToolResult<Details>) => void) | undefined, ctx: ExtensionContext) => {
		await waitForAgentDiscovery();
		return (await getExecutor()).executePublic(id, params, signal, onUpdate, ctx);
	};
	// Names this runtime's planned auto-resumes in the process-global registry.
	const autoResumeOwner = {};
	const postAutoResumeFailure = (sourceRunId: string, refusal: Parameters<typeof autoResumeFailureText>[1]) => {
		pi.sendMessage({ customType: WORKFLOW_AUTO_RESUME_MESSAGE_TYPE, content: autoResumeFailureText(sourceRunId, refusal), display: true }, { triggerTurn: false });
	};
	// Each session start claims its interrupted workflows synchronously, then launches them here, off
	// session start. Cleanup and the next session start cancel the launches that have not started.
	const launchWorkflowAutoResume = async (entry: PendingWorkflowAutoResume, ctx: ExtensionContext): Promise<void> => {
		const { prepared } = entry;
		try {
			await new Promise((resolve) => setImmediate(resolve));
			await waitForAgentDiscovery();
			const executor = await getExecutor();
			if (entry.state !== "pending") return;
			entry.state = "started";
			const outcome = await executor.executeWorkflowResume(randomUUID(), prepared, new AbortController().signal, ctx);
			// The executor has given back the claim and recorded any refusal; nothing below may replace them.
			// A run launched by a runtime that was cleaned up meanwhile would keep running through its stale context.
			if (outcome.launched && runtimeCleaned) state.workflowControllers?.get(prepared.newRunId)?.abort(runtimeReplacedAbortReason());
			// A cleaned-up runtime's pi can no longer post; the refusal stays in the run for its notice.
			if (outcome.launched || runtimeCleaned) return;
			try {
				postAutoResumeFailure(prepared.sourceRunId, outcome.refusal);
			} catch (error) {
				console.error(`Failed to post the auto-resume failure of workflow ${prepared.sourceRunId}:`, error);
			}
		} catch (error) {
			// A cancelled launch already gave its claim back.
			if (entry.state === "cancelled") return;
			const message = error instanceof Error ? error.message : String(error);
			console.error(`Failed to auto-resume workflow ${prepared.sourceRunId}:`, error);
			try {
				if (resumedRunStarted(prepared.sourceAsyncDir, prepared.newRunId)) return;
				releaseWorkflowResumeClaim(prepared.sourceAsyncDir, prepared.newRunId);
				const refusal = workflowResumeRefusal("launch-failed", `launch failed: ${message}`, prepared.sourceRunId);
				recordWorkflowResumeRefusal(prepared.sourceAsyncDir, { reason: refusal.reason, byHand: refusal.byHand, newRunId: prepared.newRunId });
				postAutoResumeFailure(prepared.sourceRunId, refusal);
			} catch (cleanupError) {
				console.error(`Failed to give back the auto-resume claim of workflow ${prepared.sourceRunId}:`, cleanupError);
			}
		} finally {
			finishWorkflowAutoResume(entry);
		}
	};
	const executeSubagentCollapsed = (id: string, params: SubagentParamsLike, signal: AbortSignal, onUpdate: ((result: AgentToolResult<Details>) => void) | undefined, ctx: ExtensionContext) => {
		if (ctx.hasUI) ctx.ui.setToolsExpanded(false);
		return executeSubagentReady(id, params, signal, onUpdate, ctx);
	};

	let slashBridge: { cancelAll: () => void; dispose: () => void } | undefined;
	let promptTemplateBridge: { cancelAll: () => void; dispose: () => void } | undefined;
	let rpcBridge: { emitReady: (ctx?: ExtensionContext | null) => void; dispose: () => void } | undefined;
	const disabledFeatures = resolveDisabledFeatureSurface(config);
	const ensureBridges = async () => {
		if (!slashBridge) {
			const { registerSlashSubagentBridge } = await import("../slash/slash-bridge.ts");
			slashBridge = registerSlashSubagentBridge({
				events: pi.events,
				getContext: () => state.lastUiContext,
				execute: (id, params, signal, onUpdate, ctx) =>
					executeSubagentCollapsed(id, params, signal, onUpdate, ctx),
			});
		}
		if (!promptTemplateBridge) {
			const { registerPromptTemplateDelegationBridge } = await import("../slash/prompt-template-bridge.ts");
			promptTemplateBridge = registerPromptTemplateDelegationBridge({
				events: pi.events,
				getContext: () => state.lastUiContext,
				execute: (requestId, params, signal, ctx, onUpdate) =>
					executeSubagentCollapsed(requestId, params, signal, onUpdate, ctx),
				executeStructured: async (requestId, params, signal, ctx, onUpdate) => {
					if (ctx.hasUI) ctx.ui.setToolsExpanded(false);
					await waitForAgentDiscovery();
					return (await getExecutor()).executeDelegated(requestId, params, signal, onUpdate, ctx);
				},
			});
		}
		if (!rpcBridge) {
			const { registerSubagentRpcBridge } = await import("./rpc.ts");
			rpcBridge = registerSubagentRpcBridge({
				events: pi.events,
				getContext: () => state.lastUiContext,
				execute: executeSubagentReady,
				state,
				disabledFeatures,
			});
		}
	};

	// The agent a launch ran, found where the executor found it: at the call's cwd and agentScope, or a tasks item's own.
	const launchedAgent = (ctx: ExtensionContext, request: SubagentParamsLike, launched: LaunchedAgent): AgentConfig | undefined => {
		const cwd = resolveChildCwd(path.resolve(ctx.cwd, typeof request.cwd === "string" ? request.cwd : "."), launched.cwd);
		const scope = resolveExecutionAgentScope(launched.agentScope ?? request.agentScope);
		return resolveAgentName(launched.name, discoverAgentsForRuntime(cwd, scope, ctx.model?.provider, { projectTrusted: typeof ctx.isProjectTrusted === "function" ? ctx.isProjectTrusted() : undefined }).agents).agent;
	};
	const launchFactsFor = (request: SubagentParamsLike, result: AgentToolResult<Details>, ctx: ExtensionContext): LaunchFacts => {
		const facts: LaunchFacts = {};
		if (result.isError || request.action !== undefined) return facts;
		const launchCwd = path.resolve(ctx.cwd, typeof request.cwd === "string" ? request.cwd : ".");
		if (request.worktree !== true) {
			const runs = [...state.asyncJobs.values()]
				.filter((job) => job.asyncId !== result.details.asyncId && (job.status === "queued" || job.status === "running") && job.cwd === launchCwd)
				.map((job) => ({ label: job.agents?.[0] ?? job.mode ?? "run", id: job.asyncId.slice(0, 8) }));
			if (runs.length > 0) facts.liveRunsInCwd = { cwd: launchCwd, runs };
		}
		if (request.toolBudget !== undefined && typeof request.agent === "string") {
			// The launch already ran: a lookup that fails costs the warning, never the reply.
			try {
				const agent = launchedAgent(ctx, request, { name: request.agent });
				if (agent?.acceptanceRole === "writer") facts.cappedWriter = agent.name;
			} catch {}
		}
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile && (request.context === "fork" || result.details.context === "fork" || result.details.context === "mixed")) {
			try {
				const folder = result.details.forkSessionsDir ?? path.join(path.dirname(sessionFile), path.basename(sessionFile, ".jsonl"), "forks");
				let freeBytes: number | undefined;
				try {
					const disk = fs.statfsSync(fs.existsSync(folder) ? folder : path.dirname(sessionFile));
					freeBytes = disk.bavail * disk.bsize;
				} catch {}
				facts.fork = { sessionBytes: fs.statSync(sessionFile).size, folder, ...(freeBytes !== undefined ? { freeBytes } : {}) };
				const reviewer = forkedReviewer(request, (launched) => launchedAgent(ctx, request, launched));
				if (reviewer) facts.forkedReviewer = reviewer;
			} catch {}
		}
		return facts;
	};
	// A script's launch outlives the script, so it does not take the script's signal.
	const runTool: FrontDeps["run"] = (id, request, nested, signal, onUpdate, ctx) => nested
		? executeSubagentReady(id, request, new AbortController().signal, onUpdate, ctx)
		: executeSubagentCollapsed(id, request, signal ?? new AbortController().signal, onUpdate, ctx);
	const flattenToolCall = (params: Record<string, unknown>) => flattenSubagentToolOptions(params, disabledFeatures);
	const renderToolResult: NonNullable<FrontDeps["renderResult"]> = (tool, result, options, theme, context) => {
		clearLegacyResultAnimationTimer(context);
		const renderedResult = { ...result, isError: context.isError };
		if (summaryInlineToolDisplay) return renderSubagentSummary(renderedResult, options, theme, tool);
		const rendered = renderSubagentResult(renderedResult, options, theme, undefined, config.mainWindowRenderer, foregroundDetachShortcut);
		// Only a launch reply carries facts after its first text block.
		return tool === "subagent" ? withLaunchFacts(rendered, result, options.expanded, theme) : rendered;
	};
	const renderToolCall: NonNullable<FrontDeps["renderCall"]> = (tool, args, theme) => {
		const gap = " ".repeat(config.mainWindowRenderer?.horizontalSpacing ?? 1);
		const fields = subagentToolCallFields(tool, args);
		const options = args.options && typeof args.options === "object" ? args.options as Record<string, unknown> : {};
		const asyncLabel = args.async === true ? `${gap}${theme.fg("warning", "[async]")}` : "";
		const preflight = options.preflight !== undefined ? `${gap}${theme.fg("dim", formatWorkflowPreflightCall(options.preflight))}` : "";
		return new Text(`${theme.fg("toolTitle", theme.bold(tool))}${fields.length ? `${gap}${theme.fg("accent", fields.join(" "))}` : ""}${asyncLabel}${preflight}`, 0, 0);
	};
	const toolDeps: FrontDeps = { flatten: flattenToolCall, run: runTool, authorityPolicy: config.authorityPolicy, renderResult: renderToolResult, renderCall: renderToolCall };
	registerFronts(pi, coreFronts({ disabled: disabledFeatures, rareTools: true, prepareLoadout: scriptOnlyLoadout(pi) }), {
		...toolDeps,
		facts: (tool, request, result, ctx) => tool === "subagent" ? launchFacts(request, result, launchFactsFor(request, result, ctx)) : [],
	});
	registerRareTools(pi, toolDeps, disabledFeatures);
	// Declared with the same definition children use, so a fork's tool list equals this session's.
	registerPinnedTool(pi, topLevelSupervisorTool());
	registerSubagentLaunchTool(pi);

	pi.on("before_agent_start", async (event, ctx) => {
		if (config.activeRunsPrompt !== true) return;
		// Structured sections let Pi append a transcript delta instead of replacing the
		// cached system prompt. Set the section on every turn it applies: Pi rebuilds the
		// options each turn, and an unset turn records a removal.
		const { buildActiveRunsSection } = await import("./active-runs-prompt.ts");
		const activeRuns = buildActiveRunsSection(state.asyncJobs.values(), state.currentSessionId ?? resolveCurrentSessionId(ctx.sessionManager));
		if (activeRuns) event.systemPromptOptions.sections.active_subagents = activeRuns;
	});

	pi.on("agent_end", async (_event, ctx) => {
		try {
			// The run is still active here, so its signal tells a user stop (Esc) apart from a finished or failed run.
			// Pi skips agent_before_settle after an abort. Background runs keep going, but they must not restart the parent.
			if (ctx.hasUI && ctx.signal?.aborted && !takeCompactionAbort(ctx.sessionManager)) {
				parentWake.userAborted();
				const active = activeAsyncJobCount();
				if (active > 0) ctx.ui.notify(`${active} background subagent run${active === 1 ? " is" : "s are"} still active${slashCommandsEnabled ? " · /subagents-stop" : ""}`, "info");
			}
			// A headless host may dispose the session as soon as this turn settles, so hand
			// finished results to Pi now; Pi runs the queued completion turn after agent_end.
			// A failed drain rejects without this step so its deadline stays exact.
			// The parent ended its turn to wait for the wake, so the drain lasts as long as a run may.
			if (!ctx.hasUI) {
				const { drainOutstandingWork } = await import("../runs/background/auto-drain.ts");
				await drainOutstandingWork({ state, events: pi.events, hasPendingSupervisorRequest: supervisorChannel.hasPendingRequests, timeoutMs: resolveConfigDefaultTimeoutMs(config.timeoutMs) }).then(resultWatcher.deliverPendingResults);
			}
		} finally {
			// Deliver notices after a failed drain without suppressing its rejection.
			const ownerSessionId = state.currentSessionId;
			if (ownerSessionId) {
				goalTurnId += 1;
				try {
					const [{ resolveMissionStoreLocation }, { listRetainedChildren }, { collectGoalContinuationNotices }] = await Promise.all([
						import("../missions/store.ts"),
						import("../runs/background/retained-children.ts"),
						import("../missions/goal-driver.ts"),
					]);
					const location = resolveMissionStoreLocation({ projectRoot: state.baseCwd, ...(config.missions ? { config: config.missions } : {}) });
					const retainedChildren = listRetainedChildren(DIRS.async, ownerSessionId);
					for (const notice of collectGoalContinuationNotices({ location, ownerSessionId, retainedChildren, turnId: goalTurnId })) {
						handleSubagentControlNotice({
							pi: parentWake,
							state,
							visibleControlNotices: new Set(),
							details: { source: "goal", event: notice.event, noticeText: notice.message },
						});
					}
				} catch (error) {
					console.error("Failed to evaluate goal missions:", error);
				}
			}
		}
	});

	const disposeSlashCommands = slashCommandsEnabled ? registerSlashCommands(pi, state, {
		fleetKeybindings: config.fleetKeybindings,
		foregroundDetachShortcut,
		workflowScriptsDisabled: disabledFeatures.features.has("workflow-scripts"),
	}) : { dispose: () => {} };

	let visibleControlNotices = new Set<string>();
	const activeHerdrRuns = () => projectActiveHerdrRuns(state);
	const herdrStatusBridge = registerHerdrStatusBridge({
		events: pi.events,
		getRuns: activeHerdrRuns,
		getProjectPaneCount: () => [...(state.herdrProjectPanes?.values() ?? [])].filter((pane) => pane.state === "open").length,
		async runHerdr(args) {
			await pi.exec(process.env.HERDR_BIN || "herdr", [...args], { timeout: 5_000 });
		},
	});
	const controlEventHandler = (payload: unknown) => {
		handleSubagentControlNotice({
			pi: parentWake,
			state,
			visibleControlNotices,
			details: payload as SubagentControlMessageDetails,
		});
	};
	const steeringNoticeHandler = (payload: unknown) => {
		handleSubagentSteeringNotice({ pi: parentWake, state, details: payload as SubagentSteeringMessageDetails });
	};
	const asyncStartedHandler = (payload: unknown) => {
		handleStarted(payload);
		supervisorChannel.activateTransport();
		refreshResultDelivery();
		fleetStatus?.refresh();
	};
	const asyncCompleteHandler = (payload: unknown) => {
		handleComplete(payload);
		// Detached-workflow reconciliation publishes the result, then ends the job
		// with this event; the next status refresh sees it already terminal.
		const job = state.asyncJobs.get((payload as { id?: string } | null)?.id ?? "");
		const resultPath = job ? resultFilesModule?.resultFilePath(DIRS.results, job.asyncId) : undefined;
		if (job && job.status !== "queued" && job.status !== "running" && resultPath && fs.existsSync(resultPath)) holdOwedResult(job);
		refreshResultDelivery();
		refreshActiveAsyncCapacity();
		void ensureScheduledRunManager().then((manager) => manager.handleAsyncCompletion(payload));
		fleetStatus?.refresh();
	};
	const eventUnsubscribes = [
		registerRuntimeAgentEventListener(pi),
		registerInspectorEventListener(pi),
		pi.events.on(SUBAGENT_ASYNC_STARTED_EVENT, asyncStartedHandler),
		pi.events.on(SUBAGENT_ASYNC_COMPLETE_EVENT, asyncCompleteHandler),
		pi.events.on(SUBAGENT_PROCESS_TERMINAL_EVENT, () => {
			refreshActiveAsyncCapacity();
			fleetStatus?.refresh();
		}),
		pi.events.on(SUBAGENT_CONTROL_EVENT, controlEventHandler),
		pi.events.on(SUBAGENT_STEERING_NOTICE_EVENT, steeringNoticeHandler),
		herdrStatusBridge.dispose,
		() => rpcBridge?.dispose(),
		...waitWakeUnsubscribes,
	];

	pi.on("tool_result", (event, ctx) => {
		if (!isSubagentToolName(event.toolName)) return;
		if (!ctx.hasUI) return;
		state.lastUiContext = ctx;
		const activeJobCount = state.asyncJobs.size;
		restoreActiveJobs(ctx);
		if (state.asyncJobs.size > activeJobCount) herdrStatusBridge.syncRuns();
		fleetStatus?.setContext(ctx);
		fleetStatus?.refresh();
		if (state.asyncJobs.size > 0) {
			refreshWidget(ctx);
			ensurePoller();
		}
	});

	const cleanupSessionArtifacts = (ctx: ExtensionContext) => {
		try {
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (sessionFile) {
				cleanupOldArtifacts(getArtifactsDir(sessionFile), artifactCleanupDays);
			}
		} catch {
			// Cleanup failures should not block session lifecycle events.
		}
	};

	const suspendWidgetsForCompaction = () => {
		if (state.widgetsSuspended) return;
		state.widgetsSuspended = true;
		withLastUiContext((ctx) => ctx.ui.setWidget(WIDGET_KEY, undefined));
		fleetStatus?.refresh();
	};
	const resumeWidgetsAfterCompaction = () => {
		if (!state.widgetsSuspended) return;
		state.widgetsSuspended = false;
		withLastUiContext((ctx) => refreshWidget(ctx));
		fleetStatus?.refresh();
	};

	const refreshActiveAsyncCapacity = () => {
		if (!state.currentSessionId) {
			state.activeAsyncCapacity = { used: 0, limit: resolveMaxActiveAsyncRunsPerSession(config.maxActiveAsyncRunsPerSession) ?? 0 };
			return;
		}
		state.activeAsyncCapacity = getActiveAsyncCapacitySnapshot(
			state.currentSessionId,
			resolveMaxActiveAsyncRunsPerSession(config.maxActiveAsyncRunsPerSession),
			{ liveWorkflowRunIds: new Set(state.workflowControllers?.keys() ?? []), abandonedSlotReleaseAfterMs: resolveAbandonedSlotReleaseAfterMs(config.capacity?.abandonedSlotReleaseAfterMs) },
		);
	};

	const resetSessionState = async (ctx: ExtensionContext, recovering: boolean, startup: boolean, previousSessionFile?: string): Promise<void> => {
		state.widgetsSuspended = false;
		state.baseCwd = ctx.cwd;
		goalTurnId = 0;
		state.currentSessionId = resolveCurrentSessionId(ctx.sessionManager);
		recordSessionStart(state.currentSessionId, startup);
		// Pi passes previousSessionFile only for new/resume/fork, after tearing that session down in this process.
		if (previousSessionFile) recordSessionReplacement(state.currentSessionId, previousSessionFile);
		state.supervisorOwnerSessionId = ctx.sessionManager.getSessionId() || null;
		transitionResultDelivery();
		owedResultRunIds.clear();
		deliveredRunIds.clear();
		state.parentSessionFile = ctx.sessionManager.getSessionFile();
		state.trustedSessionFileRoot = state.parentSessionFile ? path.join(getAgentDir(), "sessions") : undefined;
		state.trustedSessionRoots = [...new Set([
			...(config.defaultSessionDir ? [path.resolve(expandTilde(config.defaultSessionDir))] : []),
			...(state.parentSessionFile ? [getSubagentSessionRoot(state.parentSessionFile)] : []),
		])];
		state.subagentSpawns = {
			sessionId: state.currentSessionId,
			count: 0,
			configuredLimit: resolveMaxSubagentSpawnsPerSession(config.maxSubagentSpawnsPerSession) ?? null,
			granted: 0,
			grantHistory: [],
		};
		const projectPaneOwnerRoot = path.resolve(ctx.cwd);
		const { listHerdrProjectPaneRoots, restoreHerdrProjectPaneSnapshots } = await import("../inspectors/herdr/project-panes.ts");
		restoreHerdrProjectPaneSnapshots(state, [...new Set([...(state.herdrProjectPanes?.keys() ?? []), ...listHerdrProjectPaneRoots(projectPaneOwnerRoot), projectPaneOwnerRoot])]);
		// Root hosts may contain independent sessions, so a process-global parent
		// identity is unsafe. Dedicated child runners retain their launch-owned value.
		if (!process.env[SUBAGENT_CHILD_ENV]) {
			delete process.env[SUBAGENT_PARENT_SESSION_ENV];
		}
		state.lastUiContext = ctx;
		let phaseStartedAt = Date.now();
		refreshActiveAsyncCapacity();
		logSlowPhase(state, "active-capacity", phaseStartedAt);
		phaseStartedAt = Date.now();
		cleanupSessionArtifacts(ctx);
		logSlowPhase(state, "session-artifact-cleanup", phaseStartedAt);
		state.foregroundControls.clear();
		retainedNestedRouteTracker?.clear();
		retainedNestedRouteTracker = undefined;
		executorDeps.trackRetainedNestedRoute = undefined;
		state.lastForegroundControlId = null;
		phaseStartedAt = Date.now();
		resetJobs(ctx);
		logSlowPhase(state, "reset-jobs", phaseStartedAt);
		phaseStartedAt = Date.now();
		// Runs other sessions in this folder left when their Pi died, from what this restore reads anyway.
		const { createInterruptedElsewhereCollector } = await import("../runs/background/interrupted-elsewhere.ts");
		const { restoreForegroundRunHistory } = await import("../runs/foreground/foreground-history.ts");
		const interruptedElsewhere = ctx.hasUI ? createInterruptedElsewhereCollector({ currentSessionId: state.currentSessionId, cwd: ctx.cwd, now: Date.now() }) : undefined;
		restoreForegroundRunHistory(state, { resultsDir: DIRS.results, observeForeign: interruptedElsewhere?.observeForegroundRun });
		logSlowPhase(state, "foreground-history", phaseStartedAt);
		phaseStartedAt = Date.now();
		restoreActiveJobs(ctx, interruptedElsewhere?.observeStatus);
		logSlowPhase(state, "active-job-restore", phaseStartedAt);
		phaseStartedAt = Date.now();
		// Read-only and UI-only: never sent to the model, so prompts and history are unchanged.
		if (interruptedElsewhere) for (const line of interruptedElsewhere.lines()) ctx.ui.notify(line, "info");
		logSlowPhase(state, "cross-session-notice", phaseStartedAt);
		// Before any stored result is delivered, so the interrupted run's notice can name its resume.
		phaseStartedAt = Date.now();
		// Launches an earlier session start of this runtime planned and has not started belong to that session.
		cancelPendingWorkflowAutoResumes((entry) => entry.owner === autoResumeOwner);
		// Not in a one-shot print run: its turn would then wait on the resumed workflow at settle.
		if (recovering && ctx.hasUI && config.autoResume !== false) {
			for (const entry of planWorkflowAutoResumes({ asyncDirRoot: DIRS.async, currentSessionId: state.currentSessionId, now: Date.now(), owner: autoResumeOwner })) {
				void launchWorkflowAutoResume(entry, ctx);
			}
		}
		logSlowPhase(state, "workflow-auto-resume", phaseStartedAt);
		phaseStartedAt = Date.now();
		(await ensureScheduledRunManager()).bindSession(ctx);
		logSlowPhase(state, "scheduled-runs", phaseStartedAt);
		phaseStartedAt = Date.now();
		restoreSlashFinalSnapshots(ctx.sessionManager.getEntries());
		logSlowPhase(state, "slash-snapshots", phaseStartedAt);
		phaseStartedAt = Date.now();
		(await getWaitSubscriptionManager()).restore();
		logSlowPhase(state, "wait-subscriptions", phaseStartedAt);
		phaseStartedAt = Date.now();
		startResultWatcher();
		logSlowPhase(state, "result-watcher-start", phaseStartedAt);
		phaseStartedAt = Date.now();
		primeExistingResults({ triggerTurn: !recovering });
		logSlowPhase(state, "result-prime", phaseStartedAt);
		fleetStatus?.setContext(ctx);
	};

	let runtimeCleaned = false;
	const runtimeEntry: SubagentRuntimeEntry = {
		sessionManager: null,
		visibleControlNotices,
		cleanup(shutdownReason) {
			if (runtimeCleaned) return;
			runtimeCleaned = true;
			sessionSwitchGuard.dispose();
			++discoveryGeneration;
			discoveryLookup?.abort();
			notifySessionChange();
			// Synchronously, so a reload's new runtime finds these runs unclaimed when it scans.
			cancelPendingWorkflowAutoResumes((entry) => entry.owner === autoResumeOwner);
			programStatus.dispose(shutdownReason);
			releaseHostSessionLiveness();
			releaseHostSessionLiveness = () => {};
			// Detached foreground children run in this runtime's memory, and the next runtime
			// cannot see or control them, so stop each one and record it as stopped.
			for (const control of state.foregroundControls.values()) {
				try {
					control.stopForRuntimeReplacement?.();
				} catch (error) {
					console.error(`Failed to stop detached foreground run ${control.runId}:`, error);
				}
			}
			// Workflow continuations retain their launch context; abort them before
			// teardown so a reload cannot launch through a stale context.
			for (const controller of state.workflowControllers?.values() ?? []) {
				if (!controller.signal.aborted) controller.abort(runtimeReplacedAbortReason());
			}
			state.workflowControllers?.clear();
			state.workflowChildStops?.clear();
			clearRuntimeAgentsForPi(pi);
			if (resultIndexCleanupTimer) clearTimeout(resultIndexCleanupTimer);
			resultIndexCleanupTimer = undefined;
			if (asyncRetentionTimer) clearTimeout(asyncRetentionTimer);
			asyncRetentionTimer = undefined;
			if (modulePreloadTimer) clearTimeout(modulePreloadTimer);
			modulePreloadTimer = undefined;
			asyncRetentionAbort.abort();
			stopResultWatcher();
			completionNotifier.dispose();
			mainWatchdog.dispose();
			scheduledRunManager?.stop();
			supervisorChannel.dispose();
			waitSubscriptionManager?.dispose();
			fleetStatus?.dispose();
			disposeAsyncJobTracker();
			for (const timer of state.cleanupTimers.values()) clearTimeout(timer);
			state.cleanupTimers.clear();
			state.asyncJobs.clear();
			retainedNestedRouteTracker?.clear();
			retainedNestedRouteTracker = undefined;
			executorDeps.trackRetainedNestedRoute = undefined;
			for (const unsubscribe of eventUnsubscribes) {
				try {
					unsubscribe();
				} catch {
					// Best effort cleanup during shutdown or reload.
				}
			}
			disposeSlashCommands.dispose();
			slashBridge?.cancelAll();
			slashBridge?.dispose();
			promptTemplateBridge?.cancelAll();
			promptTemplateBridge?.dispose();
			state.widgetsSuspended = false;
			state.currentSessionId = null;
			state.supervisorOwnerSessionId = null;
			state.statusProjectionSessionId = null;
			state.parentSessionFile = null;
			if (runtimeEntry.sessionManager && runtimeRegistry.bySessionManager.get(runtimeEntry.sessionManager) === runtimeEntry) {
				runtimeRegistry.bySessionManager.delete(runtimeEntry.sessionManager);
			}
			runtimeRegistry.activeEntries.delete(runtimeEntry);
			if (runtimeRegistry.activeEntries.size === 0) clearSlashSnapshots();
			try {
				if (state.lastUiContext?.hasUI) state.lastUiContext.ui.setWidget(WIDGET_KEY, undefined);
			} catch (error) {
				if (!isStaleExtensionContextError(error)) throw error;
			}
			state.lastUiContext = null;
		},
	};

	const installRuntime = (ctx: ExtensionContext) => {
		if (runtimeCleaned) {
			throw new Error("Cannot restart a cleaned pi-subagents extension runtime; register a new extension instance.");
		}
		const sessionManager = ctx.sessionManager as object;
		const previousRuntime = runtimeRegistry.bySessionManager.get(sessionManager);
		const existingVisibleControlNotices = runtimeRegistry.visibleControlNoticesBySessionManager.get(sessionManager);
		if (existingVisibleControlNotices) {
			visibleControlNotices = existingVisibleControlNotices;
		} else {
			runtimeRegistry.visibleControlNoticesBySessionManager.set(sessionManager, visibleControlNotices);
		}
		runtimeEntry.visibleControlNotices = visibleControlNotices;
		if (runtimeEntry.sessionManager && runtimeEntry.sessionManager !== sessionManager
			&& runtimeRegistry.bySessionManager.get(runtimeEntry.sessionManager) === runtimeEntry) {
			runtimeRegistry.bySessionManager.delete(runtimeEntry.sessionManager);
		}
		runtimeEntry.sessionManager = sessionManager;
		runtimeRegistry.bySessionManager.set(sessionManager, runtimeEntry);
		runtimeRegistry.activeEntries.add(runtimeEntry);
		if (previousRuntime && previousRuntime !== runtimeEntry) {
			try {
				previousRuntime.cleanup();
			} catch {
				// Best effort cleanup for stale resources from the replaced runtime.
			}
		}
	};

	let compactionResumeTimer: ReturnType<typeof setTimeout> | undefined;
	let compactionInterruptedParent = false;
	const cancelCompactionResume = () => {
		clearTimeout(compactionResumeTimer);
		compactionResumeTimer = undefined;
		compactionInterruptedParent = false;
	};

	pi.on("agent_start", () => {
		cancelCompactionResume();
		parentWake.agentStarted();
		resumeWidgetsAfterCompaction();
		herdrStatusBridge.agentStarted();
		programStatus.agentStarted();
	});

	pi.on("message_start", (event) => {
		// Pi also compacts between turns of a running loop, with no agent_start after it. A message
		// starts only once that compaction has finished and its status indicator is cleared.
		resumeWidgetsAfterCompaction();
		completionNotifier.messageStarted(event.message);
	});

	pi.on("agent_settled", () => {
		resumeWidgetsAfterCompaction();
		programStatus.agentSettled();
	});

	pi.on("session_before_compact", (event) => {
		if (event.reason !== "manual") suspendWidgetsForCompaction();
	});

	// parentWake only appends wakes during a manual compaction. Once every overlapping compaction has ended, wake
	// the parent once if a wake was deferred, or if a successful compaction cut off a working parent with
	// background work (Pi never continues that run). Pi emits session_compact before it clears its compaction
	// state, so wait until the session is idle and compact() has returned. A run that starts first cancels it.
	const wakeAfterCompaction = (completed: boolean) => (event: { reason: string }, ctx: ExtensionContext) => {
		if (event.reason !== "manual") return;
		const sessionManager = ctx.sessionManager;
		if (completed && compactionInterruptedRun(sessionManager)) compactionInterruptedParent = true;
		if (compactionResumeTimer) return;
		const sessionId = state.currentSessionId;
		const deadline = Date.now() + COMPACTION_RESUME_DEADLINE_MS;
		const wakeWhenIdle = () => {
			compactionResumeTimer = undefined;
			if (state.currentSessionId !== sessionId) return;
			let idle: boolean;
			try {
				idle = ctx.isIdle();
			} catch {
				return; // Replaced or reloaded: the new session's runtime owns its notices.
			}
			// Past the deadline the next compaction event polls again.
			if (!idle || compactionInProgress(sessionManager)) {
				if (Date.now() < deadline) compactionResumeTimer = setTimeout(wakeWhenIdle, COMPACTION_RESUME_POLL_MS);
				return;
			}
			const interrupted = compactionInterruptedParent && activeAsyncJobCount() > 0 && withLastUiContext(() => true) === true;
			compactionInterruptedParent = false;
			if (!parentWake.takeDeferredWake() && !interrupted) return;
			parentWake.sendMessage(
				{
					customType: "subagent-compaction-resume",
					content: interrupted
						? "Compaction is complete. Resume the parent task now; background subagent results will arrive separately when ready."
						: "Compaction is complete. Act on the background subagent notices above.",
					display: false,
				},
				{ triggerTurn: true },
			);
		};
		compactionResumeTimer = setTimeout(wakeWhenIdle, COMPACTION_RESUME_POLL_MS);
	};
	pi.on("session_compact", wakeAfterCompaction(true));
	pi.on("session_compact_failed", wakeAfterCompaction(false));

	pi.on("session_start", async (event, ctx) => {
		parentWake.bindSession(ctx);
		completionNotifier.bindSession(ctx.sessionManager);
		installRuntime(ctx);
		const waitManager = await getWaitSubscriptionManager();
		await Promise.all([ensureBridges(), createFleetStatus(), getResultFiles()]);
		startSessionMaintenance(waitManager);
		scheduleModulePreload();
		const recovering = event.reason === "startup" || event.reason === "reload" || event.reason === "resume";
		await resetSessionState(ctx, recovering, event.reason === "startup", event.previousSessionFile);
		releaseHostSessionLiveness();
		const sessionId = ctx.sessionManager.getSessionId();
		const sessionFile = ctx.sessionManager.getSessionFile();
		const liveness = sessionId
			? registerPiWebSessionLiveness({
				sessionId,
				...(sessionFile ? { sessionFile } : {}),
				isActive: () => owedResultRunIds.size > 0 || hasLiveSubagentWork(state) || completionNotifier.hasPendingDelivery() || parentWake.isPending(),
			})
			: { registered: false, release: () => {} };
		releaseHostSessionLiveness = liveness.release;
		if (liveness.registered) {
			const { createRetainedNestedRouteTracker } = await import("../runs/background/retained-nested-route-tracker.ts");
			retainedNestedRouteTracker = createRetainedNestedRouteTracker(state);
			executorDeps.trackRetainedNestedRoute = retainedNestedRouteTracker.track;
		}
		herdrStatusBridge.sessionStarted({
			hasUI: ctx.hasUI === true,
			runs: activeHerdrRuns(),
		});
		programStatus.sessionStarted({ hasUI: ctx.hasUI === true, mode: ctx.mode });
		rpcBridge?.emitReady(ctx);
		supervisorChannel.start();
		supervisorChannel.activateTransport();
	});

	pi.on("session_shutdown", async (event) => {
		// Captured first: runtimeEntry.cleanup() below clears state.parentSessionFile.
		const parentSessionFile = state.parentSessionFile ?? undefined;
		sessionSwitchGuard.sessionShutdown(event);
		cancelCompactionResume();
		completionNotifier.sessionShutdown(event?.reason);
		parentWake.sessionShutdown(event?.reason);
		runtimeEntry.cleanup(event?.reason);
		try {
			const { disposeChildSessionsForParent } = await import("../runs/shared/child-session.ts");
			await disposeChildSessionsForParent(parentSessionFile);
		} catch (error) {
			console.error("Failed to dispose in-process child sessions:", error);
		}
		await herdrStatusBridge.flush();
	});

	// Child processes and Herdr panes never load this module; in-process children have no UI.
	pi.on("session_start", async (_event, ctx) => {
		try {
			const { showUpgradeNotice } = await import("./upgrade-notice.ts");
			await showUpgradeNotice(ctx);
		} catch (error) {
			console.error("Failed to show the pi-subagents upgrade notice:", error);
		}
	});
	pi.on("session_start", () => beginAgentDiscovery());
}
