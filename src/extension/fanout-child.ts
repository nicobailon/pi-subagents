import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createParentWake } from "../shared/parent-wake.ts";
import { currentCompletionOwnerId } from "../shared/completion-owner.ts";
import { createResultDeliveryOwnership } from "../runs/background/result-delivery-ownership.ts";
import { createResultWatcher } from "../runs/background/result-watcher.ts";
import registerSubagentNotify, { type CompletionActionText } from "../runs/background/notify.ts";
import { waitRunScopes } from "../runs/background/subagent-wait.ts";
import { discoverAgents, resolveInheritedThinking } from "../agents/agents.ts";
import { getArtifactsDir } from "../shared/artifacts.ts";
import { createSubagentExecutor } from "../runs/foreground/subagent-executor.ts";
import { restoreForegroundRunHistory } from "../runs/foreground/foreground-history.ts";
import { resolveCurrentSessionId } from "../shared/session-identity.ts";
import { createWaitExecute } from "../runs/background/wait-tool.ts";
import type { ChildRuntimeConfig } from "../runs/shared/child-runtime-config.ts";
import { inheritedNestedRouteOf, nestedRunNotActiveMessage, readNestedControlRequests, resolveInheritedNestedRoute, type NestedRoute, writeNestedControlResult } from "../runs/shared/nested-events.ts";
import { deliverSubagentIntercomMessageEvent } from "../intercom/result-intercom.ts";
import { CONTACT_SUPERVISOR_TOOL_NAME, createNativeSupervisorChannel, resolveSupervisorChannelDir } from "../intercom/native-supervisor-channel.ts";
import { readStatus } from "../shared/utils.ts";
import { resolveSubagentIntercomTarget } from "../intercom/intercom-bridge.ts";
import { resolveDisabledFeatureSurface } from "../shared/disabled-features.ts";
import { flattenSubagentToolOptions } from "./subagent-options.ts";
import { coreFronts, launchFacts, scriptOnlyLoadout } from "./core-tools.ts";
import { registerFronts } from "./typed-tools.ts";
import { isSubagentToolName } from "../shared/tool-call.ts";
import { loadConfig, resolveAsyncByDefault } from "./config.ts";
import { SUBAGENT_ASYNC_STARTED_EVENT, type AsyncStartedEvent, type CompletionBatchConfig, type SubagentState } from "../shared/types.ts";
import { createChildExternalJobBridgeSweeper } from "../runs/shared/external-job-bridge.ts";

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

export function createChildSafeState(): SubagentState {
	return {
		baseCwd: "",
		currentSessionId: null,
		subagentInProgress: false,
		subagentSpawns: { sessionId: null, count: 0 },
		asyncJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: {
			schedule: () => false,
			clear: () => {},
		},
	};
}

function resolveNestedControlRoute(config: ChildRuntimeConfig): NestedRoute | undefined {
	return config.nestedRoute ? resolveInheritedNestedRoute(config.nestedRoute) : undefined;
}

function nestedControlRouteKey(route: NestedRoute): string {
	return route.controlInbox;
}

interface NestedControlInboxState {
	seen: Set<string>;
	inFlight: Set<string>;
	pendingResults: Map<string, Parameters<typeof writeNestedControlResult>[1]>;
}

interface NestedControlListenerEntry {
	cleanup: () => void;
	state: NestedControlInboxState;
}

function createNestedControlInboxState(): NestedControlInboxState {
	return { seen: new Set(), inFlight: new Set(), pendingResults: new Map() };
}

function startNestedControlInboxListener(pi: ExtensionAPI, state: SubagentState, route: NestedRoute, inboxState: NestedControlInboxState): () => void {
	const timer = setInterval(() => {
		try {
			for (const request of readNestedControlRequests(route)) {
				if (inboxState.seen.has(request.requestId) || inboxState.inFlight.has(request.requestId)) continue;
				inboxState.inFlight.add(request.requestId);
				void (async () => {
					try {
						let result = inboxState.pendingResults.get(request.requestId);
						if (!result) {
							let ok = false;
							let message = "Control request failed.";
							try {
								const control = state.foregroundControls.get(request.targetRunId);
								if (!control) {
									message = nestedRunNotActiveMessage(request.targetRunId);
								} else if (request.action === "interrupt") {
									ok = control.interrupt?.() === true;
									message = ok
										? `Interrupt requested for nested run ${request.targetRunId}.`
										: `Nested run ${request.targetRunId} has no active child step to interrupt.`;
								} else if (!request.message?.trim()) {
									message = "Nested resume requires message.";
								} else if (!control.currentAgent) {
									message = `Nested run ${request.targetRunId} has no active child message route.`;
								} else {
									const index = control.currentIndex ?? 0;
									const target = resolveSubagentIntercomTarget(request.targetRunId, control.currentAgent, index);
									ok = await deliverSubagentIntercomMessageEvent(
										pi.events,
										target,
										`Follow-up for nested run ${request.targetRunId} (${control.currentAgent}):\n\n${request.message.trim()}`,
										500,
										{ source: "nested-resume", runId: request.targetRunId, agent: control.currentAgent, index },
									);
									message = ok
										? `Delivered follow-up to live nested run ${request.targetRunId}.`
										: `Nested child intercom target is not registered: ${target}`;
								}
							} catch (error) {
								message = error instanceof Error ? error.message : String(error);
							}
							result = { ts: Date.now(), requestId: request.requestId, targetRunId: request.targetRunId, ok, message };
						}
						try {
							writeNestedControlResult(route, result);
						} catch (error) {
							inboxState.pendingResults.set(request.requestId, result);
							console.error(`Failed to write nested control result for request '${request.requestId}' targeting '${request.targetRunId}' via inbox '${route.controlInbox}'; keeping request for retry:`, error);
							return;
						}
						inboxState.pendingResults.delete(request.requestId);
						inboxState.seen.add(request.requestId);
						try { fs.unlinkSync(request.filePath); } catch {}
					} finally {
						inboxState.inFlight.delete(request.requestId);
					}
				})();
			}
		} catch (error) {
			console.error(`Failed to poll nested control inbox '${route.controlInbox}' for root '${route.rootRunId}':`, error);
		}
	}, 200);
	timer.unref?.();
	return () => clearInterval(timer);
}

/** A child has no user to ask and no parent task to resume: it continues its own task or reports. */
function childActionText(pi: ExtensionAPI): CompletionActionText {
	const decision = pi.getActiveTools().includes(CONTACT_SUPERVISOR_TOOL_NAME) ? " If you need a decision, use contact_supervisor." : "";
	return {
		label: "Action",
		completion: `Read the results above and continue your assigned task, or report your result.${decision} Do not silently yield or rerun completed work.`,
		held: "Your run was stopped. Report these results when it is resumed, and do not resume the stopped task unless asked.",
	};
}

function bindChildCompletions(pi: ExtensionAPI, ctx: ExtensionContext, state: SubagentState, nestedRootRunId: string | undefined, batchConfig: CompletionBatchConfig | undefined) {
	const ownerSessionId = state.currentSessionId;
	const wake = createParentWake(pi);
	wake.bindSession(ctx);
	const ownership = createResultDeliveryOwnership(state);
	const notifier = registerSubagentNotify({
		events: pi.events, on: pi.on,
		isHeld() {
			if (ctx.signal?.aborted) wake.userAborted();
			return wake.isHeld();
		},
		appendEntry: (type, data) => pi.appendEntry(type, data),
		sendMessage(message, options) {
			const details = message.details && typeof message.details === "object" ? message.details : {};
			return wake.sendMessage({ ...message, details: { ...details, ownerSessionId } }, options);
		},
	}, state, { ownership, batchConfig, actionText: () => childActionText(pi) });
	notifier.bindSession(ctx.sessionManager);
	const collected = new Set<string>();
	state.completedResults ??= new Map();
	// Separate coalescers, shared wait cache. Neither scope installs a filesystem watcher or poller.
	const scopes = waitRunScopes({ nestedRootRunId }).map(({ resultsDir }) => createResultWatcher(pi, {
		...state, watcher: null, watcherRestartTimer: null,
	}, resultsDir, 10 * 60 * 1000, {
		notifier, ownership, deliverIntercomResults: false,
	}));
	return {
		collected, wake, notifier,
		async flush(triggerTurn = true) {
			if (ctx.signal?.aborted) wake.userAborted();
			for (const scope of scopes) await scope.deliverSessionResults(id => triggerTurn && !collected.has(id));
			collected.clear();
		},
		dispose(reason: string | undefined) {
			for (const scope of scopes) scope.stopResultWatcher();
			notifier.sessionShutdown(reason);
			notifier.dispose();
			wake.sessionShutdown(reason);
		},
	};
}

/** Register delegation and supervisor replies for fanout-authorized children. */
export default function registerFanoutChildSubagentExtension(pi: ExtensionAPI, childConfig: ChildRuntimeConfig): void {
	if (!childConfig.fanoutChild) return;

	const globalStore = globalThis as Record<string, unknown>;
	const registeredKey = "__piSubagentFanoutChildRegisteredApis";
	const registeredApis = globalStore[registeredKey] instanceof WeakSet
		? globalStore[registeredKey] as WeakSet<ExtensionAPI>
		: new WeakSet<ExtensionAPI>();
	globalStore[registeredKey] = registeredApis;
	if (registeredApis.has(pi)) return;
	registeredApis.add(pi);

	const config = loadConfig();
	const state = childConfig.runtimeState ?? createChildSafeState();
	const asyncChildren = new Map<string, { dir: string; agents: string[] }>();
	const foregroundChannels = new Set<string>();
	const supervisorChannel = createNativeSupervisorChannel(pi, state, {
		getChannelDirs: () => {
			const dirs = new Set<string>();
			for (const run of state.foregroundControls.values()) {
				for (const child of run.activeChildren?.values() ?? []) dirs.add(resolveSupervisorChannelDir(run.runId, child.agent, child.index));
			}
			for (const run of state.foregroundRuns?.values() ?? []) {
				for (const child of run.children) {
					if (child.status === "detached") dirs.add(resolveSupervisorChannelDir(run.runId, child.agent, child.index));
				}
			}
			const retiringForeground = [...foregroundChannels].filter(dir => !dirs.has(dir));
			for (const dir of dirs) foregroundChannels.add(dir);
			for (const dir of retiringForeground) dirs.add(dir);
			const retiringAsync: string[] = [];
			for (const [id, child] of asyncChildren) {
				const status = readStatus(child.dir);
				if (status && status.state !== "queued" && status.state !== "running") retiringAsync.push(id);
				for (const [index, agent] of child.agents.entries()) dirs.add(resolveSupervisorChannelDir(id, agent, index));
			}
			return {
				dirs: [...dirs],
				retire: () => {
					for (const dir of retiringForeground) foregroundChannels.delete(dir);
					for (const id of retiringAsync) asyncChildren.delete(id);
				},
			};
		},
	});
	const hasPendingSupervisorRequest = supervisorChannel.hasPendingRequests;
	childConfig.hasPendingSupervisorRequest = hasPendingSupervisorRequest;
	const nestedRootRunId = inheritedNestedRouteOf(childConfig)?.rootRunId;
	const wait = createWaitExecute(pi, state, undefined, { nestedRootRunId }, hasPendingSupervisorRequest);
	let completions: ReturnType<typeof bindChildCompletions> | undefined;
	pi.on("agent_start", () => completions?.wake.agentStarted());
	pi.on("message_start", event => completions?.notifier.messageStarted(event.message));
	const executor = createSubagentExecutor({
		pi,
		state,
		config,
		asyncByDefault: resolveAsyncByDefault(config),
		async wait(...args) {
			const result = await wait(...args);
			for (const item of result.details.completions ?? []) completions?.collected.add(item.runId);
			return result;
		},
		runSupervisorAction: supervisorChannel.runParentAction,
		tempArtifactsDir: getArtifactsDir(null),
		getSubagentSessionRoot,
		expandTilde,
		discoverAgents: (...args) => resolveInheritedThinking(discoverAgents(...args), () => pi.getThinkingLevel()),
		allowMutatingManagementActions: false,
		childRuntime: childConfig,
		activateSupervisorTransport: supervisorChannel.activateTransport,
		findPendingAsks: supervisorChannel.findPendingAsks,
	});

	const disabledFeatures = resolveDisabledFeatureSurface(config);
	// A fork keeps every tool declared: it sends its parent's declarations and adds its own after them.
	registerFronts(pi, coreFronts({ disabled: disabledFeatures, ...(childConfig.forkCacheKey ? {} : { prepareLoadout: scriptOnlyLoadout(pi) }) }), {
		flatten: (params) => flattenSubagentToolOptions(params, disabledFeatures),
		authorityPolicy: config.authorityPolicy,
		run: (id, request, _nested, signal, onUpdate, ctx) => executor.executePublic(id, request, signal ?? new AbortController().signal, onUpdate, ctx),
		facts: (tool, _request, result) => tool === "subagent" ? launchFacts(result, { child: true }) : [],
	});
	const bridgeSweeper = createChildExternalJobBridgeSweeper();
	const unsubscribeBridgeStarted = pi.events.on(SUBAGENT_ASYNC_STARTED_EVENT, (payload: unknown) => {
		const info = payload as AsyncStartedEvent;
		if (info.id && info.asyncDir && info.sessionId === state.currentSessionId) bridgeSweeper.track(info.id, info.asyncDir);
	});
	let unsubscribeAsyncStarted: (() => void) | undefined;
	pi.on("session_start", async (_event, ctx) => {
		if (!pi.getAllTools().some(tool => isSubagentToolName(tool.name))) return;
		completions?.dispose("reload");
		unsubscribeAsyncStarted?.();
		state.answeredSupervisorCall = supervisorChannel.answeredSupervisorCall;
		state.baseCwd = ctx.cwd;
		state.currentSessionId = resolveCurrentSessionId(ctx.sessionManager);
		state.completionOwnerId ??= currentCompletionOwnerId();
		completions = bindChildCompletions(pi, ctx, state, nestedRootRunId, config.completionBatch);
		childConfig.deliverPendingCompletions = completions.flush;
		restoreForegroundRunHistory(state);
		// Downward asks belong to this coordinator, not its parent or persisted session file.
		state.supervisorOwnerSessionId = ctx.sessionManager.getSessionId() || null;
		unsubscribeAsyncStarted = pi.events.on(SUBAGENT_ASYNC_STARTED_EVENT, (payload: unknown) => {
			const info = payload as AsyncStartedEvent;
			if (!info.id || !info.asyncDir || info.sessionId !== state.currentSessionId) return;
			const agents = info.agents ?? (info.agent ? [info.agent] : []);
			asyncChildren.set(info.id, { dir: info.asyncDir, agents });
			supervisorChannel.activateTransport();
		});
		supervisorChannel.start();
		supervisorChannel.activateTransport();
		// The host is about to prompt the reopened session. Append recovered results; do not start a competing turn.
		await completions.flush(false);
	});
	pi.on("session_shutdown", event => {
		if (childConfig.deliverPendingCompletions === completions?.flush) childConfig.deliverPendingCompletions = undefined;
		completions?.dispose(event?.reason);
		completions = undefined;
		unsubscribeAsyncStarted?.();
		unsubscribeBridgeStarted?.();
		bridgeSweeper.dispose();
		asyncChildren.clear();
		foregroundChannels.clear();
		supervisorChannel.dispose();
		if (childConfig.hasPendingSupervisorRequest === hasPendingSupervisorRequest) childConfig.hasPendingSupervisorRequest = undefined;
		state.answeredSupervisorCall = undefined;
		state.supervisorOwnerSessionId = null;
	});
	const route = resolveNestedControlRoute(childConfig);
	if (!route) return;
	const listenerCleanupKey = "__piSubagentFanoutChildNestedControlInboxCleanups";
	const listenerCleanups = globalStore[listenerCleanupKey] instanceof Map
		? globalStore[listenerCleanupKey] as Map<string, NestedControlListenerEntry>
		: new Map<string, NestedControlListenerEntry>();
	globalStore[listenerCleanupKey] = listenerCleanups;
	const routeKey = nestedControlRouteKey(route);
	const previous = listenerCleanups.get(routeKey);
	previous?.cleanup();
	const inboxState = previous?.state ?? createNestedControlInboxState();
	listenerCleanups.set(routeKey, { state: inboxState, cleanup: startNestedControlInboxListener(pi, state, route, inboxState) });
}
