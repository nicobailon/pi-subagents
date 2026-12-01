/**
 * Drives one in-process child session for the detached async runner: creates
 * the session through the runner's `ChildSessionFactory`, mirrors its events
 * into `events.jsonl`, the transcript, and the step output log, applies
 * interrupt, timeout, stop, and steer requests, and folds the run into the
 * step result the runner finalizes.
 */
import type { Message } from "@earendil-works/pi-ai";
import { PARENT_COMPACTION_CONTINUE, type ChildSlashCommand, type ChildSlashResult } from "../shared/child-slash.ts";
import type { ChildTranscriptWriter } from "../../shared/child-transcript.ts";
import { SUBAGENT_STOPPED_MESSAGE, SUBAGENT_TIMED_OUT_MESSAGE, assistantMessageError, extractTextFromContent, extractToolArgsPreview, getFinalOutput, hasEmptyTerminalAssistantResponse } from "../../shared/utils.ts";
import { qualifyModelWithProvider } from "../../shared/model-info.ts";
import type { EffectsProjection, RuntimeAcknowledgedChildExtensions, SteeringFailureKind, SubagentOutputState, ToolBudgetState, Usage } from "../../shared/types.ts";
import {
	acceptChildWatchdogEvent,
	applyChildWatchdogMessage,
	childWatchdogIsActive,
	isChildWatchdogStatusEvent,
	type ChildWatchdogConfig,
	type ChildWatchdogStateSnapshot,
	type ChildWatchdogStatusEvent,
} from "../../watchdog/child-status.ts";
import { projectChildLifecycle, type ChildLifecycleAction, type ChildLifecycleState } from "../shared/child-lifecycle.ts";
import { formatSubagentModelVerificationError } from "../shared/model-resolution.ts";
import { formatChildModelResolutionDiagnostic, formatMissingParentProviderDiagnostic, isChildModelResolutionFailure } from "../shared/model-resolution-diagnostic.ts";
import { isMutatingTool, resolveCurrentPath } from "../shared/long-running-guard.ts";
import { effectiveToolTimeoutMs, formatToolTimeoutMessage, toolTimeoutCallKey } from "../shared/tool-timeout.ts";
import { createReportedChildSessionInput, type InProcessChildLaunch } from "../shared/child-launch.ts";
import { createPartialOutputTracker, formatPartialOutput, type PartialOutputCause } from "../shared/partial-output.ts";
import { childSessionHasQueuedMessages, projectChildSessionEventForJson, type ChildSession, type ChildSessionEvent, type ChildSessionFactory } from "../shared/child-session.ts";
import { reconcileAttemptUsage } from "../shared/usage-reconciliation.ts";
import { isOrdinaryToolForMidToolExit } from "../shared/process-signal.ts";
import { STRUCTURED_OUTPUT_FOLLOW_UP } from "../shared/structured-output.ts";
import { formatSteerMessage } from "../shared/subagent-prompt-runtime.ts";
import type { SteerDeliveryStatus, SteerRequest } from "./control-channel.ts";
import { takeMatchingAcceptedSteer, unconsumedSteerReason } from "./steering.ts";

export interface ChildEventContext {
	runId: string;
	stepIndex: number;
	agent: string;
}

export interface ChildUsage {
	input?: number;
	inputTokens?: number;
	output?: number;
	outputTokens?: number;
	cacheRead?: number;
	cacheReadTokens?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}

export type ChildMessage = Message & {
	model?: string;
	errorMessage?: string;
	usage?: ChildUsage;
};

export interface ChildEvent {
	type?: string;
	message?: ChildMessage;
	toolName?: string;
	toolCallId?: string;
	args?: Record<string, unknown>;
	willRetry?: unknown;
}

export interface SteerDelivery {
	state: "delivered" | "queued" | "failed";
	failureKind?: SteeringFailureKind;
	deliveryStatus?: SteerDeliveryStatus;
	message: string;
}

export type StepSteerHandler = (request: SteerRequest) => Promise<SteerDelivery>;

export interface RunChildSessionInput {
	factory: ChildSessionFactory;
	launch: InProcessChildLaunch;
	/** Prompt text; the task with its `Task:` prefix. */
	prompt: string;
	childWatchdog?: ChildWatchdogConfig;
	childEventContext?: ChildEventContext;
	/** Persist one child event into `events.jsonl`; the runner owns the bounded log. */
	appendChildEvent: (event: Record<string, unknown>) => void;
	/** Append one line to the step output log and the progress tab. */
	writeOutputLine: (line: string) => void;
	registerInterrupt?: (interrupt: (() => void) | undefined) => void;
	registerTimeout?: (interrupt: (() => void) | undefined) => void;
	registerStop?: (stop: (() => void) | undefined) => void;
	registerSteer?: (steer: StepSteerHandler | undefined) => void;
	/** Lets the runner hand the live child a parent's slash command (`subagent({ action: "slash" })`). */
	registerSlash?: (handler: ((command: ChildSlashCommand) => Promise<ChildSlashResult>) | undefined) => void;
	/** Consumption (or unconsumed settlement) after the child accepted a steer or follow-up. */
	onSteerOutcome?: (request: SteerRequest, delivery: SteerDelivery) => void;
	/** Receives the sink the child's watchdog hook reports status through; the launch's `watchdogStatus` must forward to it. */
	registerWatchdogStatus?: (sink: ((event: ChildWatchdogStatusEvent) => void) | undefined) => void;
	timeoutMessage?: string;
	stopMessage?: string;
	onChildEvent?: (event: ChildEvent) => void;
	onContextWindow?: (contextWindow: number) => void;
	transcriptWriter?: ChildTranscriptWriter;
	toolTimeoutMs?: number;
	expectedModelForVerification?: string;
	modelVerificationRegistry?: Array<{ provider: string; id: string; fullId: string }>;
	modelResponseAliases?: Record<string, string[]>;
	mutationTools?: readonly string[];
	/** Provider of the launch model that a parent extension registered and this child does not load. */
	parentExtensionProvider?: string;
}

export interface RunChildSessionResult {
	exitCode: number;
	messages: Message[];
	usage: Usage;
	toolCount: number;
	durationMs: number;
	model?: string;
	nativeMachine?: import("../../shared/types.ts").SingleResult["nativeMachine"];
	error?: string;
	finalOutput: string;
	outputState: SubagentOutputState;
	/** Unfinished streamed text recovered after a timeout or child error. */
	outputPartial?: boolean;
	interrupted?: boolean;
	timedOut?: boolean;
	stopped?: boolean;
	observedMutationAttempt?: boolean;
	structuredOutputToolInvoked?: boolean;
	structuredOutputMessageStartIndex?: number;
	structuredOutputFailed?: boolean;
	watchdog?: ChildWatchdogStateSnapshot;
	sessionFile?: string;
	currentTool?: string;
	currentToolArgs?: string;
	currentPath?: string;
	afterCompactionSettlement?: boolean;
	abortRecoveryDiagnostic?: string;
	/** Set by the runner while it finalizes the attempt. */
	toolBudget?: ToolBudgetState;
	toolBudgetBlocked?: boolean;
	structuredOutput?: unknown;
	runtimeAcknowledgedExtensions?: RuntimeAcknowledgedChildExtensions;
	effects?: EffectsProjection;
}

/** Events the child emits while the model streams; not persisted into the diagnostic log. */
function shouldPersistChildEvent(event: Record<string, unknown>): boolean {
	return event.type !== "message_update";
}

function assistantStartsToolCall(message: Message): boolean {
	return Array.isArray(message.content)
		&& message.content.some((part) => (part as { type?: string }).type === "toolCall");
}

function isTerminalAssistantStop(message: Message): boolean {
	return (message as { stopReason?: string }).stopReason === "stop" && !assistantStartsToolCall(message);
}

function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
}

function omitUndefined<T extends object>(value: T): T {
	for (const key of Object.keys(value) as Array<keyof T>) {
		if (value[key] === undefined) delete value[key];
	}
	return value;
}

const FINAL_STOP_GRACE_MS = 1000;
const HARD_FINISH_MS = 3000;
const ABORT_SETTLE_MS = 3000;

export function runChildSession(input: RunChildSessionInput): Promise<RunChildSessionResult> {
	return new Promise((resolve) => {
		const startedAt = Date.now();
		const messages: Message[] = [];
		const usage = emptyUsage();
		let model: string | undefined;
		let error: string | undefined;
		let assistantError: string | undefined;
		let interrupted = false;
		let timedOut = false;
		const partialOutput = createPartialOutputTracker();
		let stopped = false;
		let observedMutationAttempt = false;
		let structuredOutputToolInvoked = false;
		let structuredOutputMessageStartIndex: number | undefined;
		let currentTool: string | undefined;
		let currentToolArgs: string | undefined;
		let currentPath: string | undefined;
		let toolCount = 0;
		let session: ChildSession | undefined;
		// A parent's /compact waits for the end of the child's current turn, then the child continues its task.
		let pendingParentCompaction: { command: ChildSlashCommand; abortTurn: boolean } | undefined;
		let parentCompactionActive = false;
		let messageBaseline: number | undefined;
		const acceptedSteers: Array<{ request: SteerRequest; text: string }> = [];
		let unsubscribe: (() => void) | undefined;
		let settled = false;
		let promptSettled = false;
		let forcedTermination = false;
		let cleanTerminalAssistantStopReceived = false;
		let agentSettledReceived = false;
		let queuedDrainHold = false;
		let compactionStartedReceived = false;
		let afterCompactionSettlement = false;
		let terminalAgentEndReceived = false;
		let compactionAfterFinalOpen = false;
		let finalDrainTimer: NodeJS.Timeout | undefined;
		let finalHardFinishTimer: NodeJS.Timeout | undefined;
		let watchdogTailTimer: NodeJS.Timeout | undefined;
		let abortSettleTimer: NodeJS.Timeout | undefined;
		let childWatchdogState: ChildWatchdogStateSnapshot | undefined;
		const childLifecycleState: ChildLifecycleState = { compactionRetryActive: false };
		const timeoutMessage = () => input.timeoutMessage ?? SUBAGENT_TIMED_OUT_MESSAGE;
		const stopMessage = () => input.stopMessage ?? SUBAGENT_STOPPED_MESSAGE;

		type ActiveToolCall = { key: string; tool: string; args?: string; path?: string };
		let activeToolSequence = 0;
		const activeToolCalls = new Map<string, ActiveToolCall>();
		const activeToolKeysByName = new Map<string, string[]>();
		const refreshCurrentTool = (): void => {
			const active = [...activeToolCalls.values()].at(-1);
			currentTool = active?.tool;
			currentToolArgs = active?.args;
			currentPath = active?.path;
		};
		const recordActiveToolCall = (event: { toolCallId?: unknown; toolName: string; args?: Record<string, unknown> }): void => {
			const key = toolTimeoutCallKey(event, ++activeToolSequence);
			const active = omitUndefined({
				key,
				tool: event.toolName,
				args: extractToolArgsPreview(event.args ?? {}),
				path: resolveCurrentPath(event.toolName, event.args),
			});
			activeToolCalls.set(key, active);
			const keys = activeToolKeysByName.get(active.tool) ?? [];
			keys.push(key);
			activeToolKeysByName.set(active.tool, keys);
			refreshCurrentTool();
		};
		const removeActiveToolCall = (event: { toolCallId?: unknown; toolName?: unknown }): void => {
			const key = typeof event.toolCallId === "string" && event.toolCallId.length > 0
				? `id:${event.toolCallId}`
				: typeof event.toolName === "string"
					? activeToolKeysByName.get(event.toolName)?.[0]
					: activeToolCalls.size === 1
						? [...activeToolCalls.keys()][0]
						: undefined;
			if (!key) return;
			const active = activeToolCalls.get(key);
			if (!active) return;
			activeToolCalls.delete(key);
			const keys = activeToolKeysByName.get(active.tool)?.filter((candidate) => candidate !== key) ?? [];
			if (keys.length > 0) activeToolKeysByName.set(active.tool, keys);
			else activeToolKeysByName.delete(active.tool);
			refreshCurrentTool();
		};

		const startup = new AbortController();
		const abortChild = (): void => {
			if (settled || promptSettled) return;
			startup.abort();
			// MCP startup can now stop before a session is returned. The timer still bounds
			// other creation work that does not observe the startup signal.
			void session?.abort().catch(() => {
				// The run settles through its prompt promise; abort failures are not separately actionable.
			});
			if (!abortSettleTimer) {
				abortSettleTimer = setTimeout(() => {
					abortSettleTimer = undefined;
					if (!settled && !promptSettled) settle(undefined, true);
				}, ABORT_SETTLE_MS);
				abortSettleTimer.unref?.();
			}
		};

		const writeOutputText = (text: string) => {
			for (const line of text.split("\n")) {
				if (line.trim()) input.writeOutputLine(line);
			}
		};
		const appendChildEvent = (event: Record<string, unknown>) => {
			if (!input.childEventContext) return;
			if (!shouldPersistChildEvent(event)) return;
			input.appendChildEvent({
				...event,
				subagentSource: "child",
				subagentRunId: input.childEventContext.runId,
				subagentStepIndex: input.childEventContext.stepIndex,
				subagentAgent: input.childEventContext.agent,
				observedAt: Date.now(),
			});
		};

		const clearWatchdogTailTimer = (): void => {
			if (watchdogTailTimer) {
				clearTimeout(watchdogTailTimer);
				watchdogTailTimer = undefined;
			}
		};
		const clearFinalDrainTimers = (): void => {
			if (finalDrainTimer) {
				clearTimeout(finalDrainTimer);
				finalDrainTimer = undefined;
			}
			if (finalHardFinishTimer) {
				clearTimeout(finalHardFinishTimer);
				finalHardFinishTimer = undefined;
			}
		};
		function armWatchdogTail(): void {
			if ((!cleanTerminalAssistantStopReceived && !agentSettledReceived) || watchdogTailTimer || settled || promptSettled) return;
			watchdogTailTimer = setTimeout(() => {
				watchdogTailTimer = undefined;
				childWatchdogState = {
					phase: "stale",
					seq: (childWatchdogState?.seq ?? 0) + 1,
					lastUpdate: Date.now(),
					reason: "child watchdog tail timeout",
					timedOut: true,
				};
				startFinalDrain();
			}, input.childWatchdog?.watchdogTailTimeoutMs ?? 120_000);
			watchdogTailTimer.unref?.();
		}
		// If the child emits its terminal event but its run never settles (a hook
		// is stuck), abort it after a short grace period and then finish without it.
		const observeQueuedDrainHold = (): boolean => {
			if (childSessionHasQueuedMessages(session)) queuedDrainHold = true;
			return queuedDrainHold;
		};
		function startFinalDrain(): void {
			if (childWatchdogIsActive(childWatchdogState)) {
				armWatchdogTail();
				return;
			}
			if (promptSettled || finalDrainTimer || settled) return;
			if (observeQueuedDrainHold()) return;
			armFinalDrainTimer();
		}
		function armFinalDrainTimer(): void {
			if (promptSettled || finalDrainTimer || settled) return;
			finalDrainTimer = setTimeout(() => {
				if (settled || promptSettled) return;
				// Pi runs auto-compaction after the final agent_end and only then emits agent_settled.
				if (input.launch.capture.finalDrainHeld() || observeQueuedDrainHold() || compactionAfterFinalOpen || pendingParentCompaction !== undefined || parentCompactionActive) {
					finalDrainTimer = undefined;
					armFinalDrainTimer();
					return;
				}
				forcedTermination = true;
				if (!cleanTerminalAssistantStopReceived && !agentSettledReceived && !error && !assistantError) {
					error = `Subagent session did not settle within ${FINAL_STOP_GRACE_MS}ms after its terminal event. Aborting it.`;
				}
				abortChild();
				finalHardFinishTimer = setTimeout(() => {
					if (settled || promptSettled) return;
					settle(undefined, true);
				}, HARD_FINISH_MS);
			}, FINAL_STOP_GRACE_MS);
		}
		const applyChildLifecycle = (action: ChildLifecycleAction, event?: { type?: string; willRetry?: unknown }): void => {
			if (action === "cancel-drain") {
				// After a clean final stop, a non-retrying agent_end may be the child's last event
				// (Pi may not emit agent_settled), so it re-arms the drain instead of cancelling it.
				terminalAgentEndReceived = event?.type === "agent_end" && event.willRetry !== true && cleanTerminalAssistantStopReceived;
				agentSettledReceived = false;
				clearFinalDrainTimers();
				clearWatchdogTailTimer();
				if (terminalAgentEndReceived) {
					startFinalDrain();
					return;
				}
				cleanTerminalAssistantStopReceived = false;
				compactionAfterFinalOpen = false;
				return;
			}
			if (action === "start-drain") startFinalDrain();
		};

		let toolTimeoutSequence = 0;
		const activeToolTimeouts = new Map<string, { toolName: string; timer: ReturnType<typeof setTimeout> }>();
		const activeToolTimeoutKeysByName = new Map<string, string[]>();
		const removeToolTimeoutKey = (key: string): void => {
			const active = activeToolTimeouts.get(key);
			if (!active) return;
			clearTimeout(active.timer);
			activeToolTimeouts.delete(key);
			const keys = activeToolTimeoutKeysByName.get(active.toolName)?.filter((candidate) => candidate !== key) ?? [];
			if (keys.length > 0) activeToolTimeoutKeysByName.set(active.toolName, keys);
			else activeToolTimeoutKeysByName.delete(active.toolName);
		};
		const clearActiveToolTimeout = (event: { toolCallId?: unknown; toolName?: unknown }): void => {
			const key = typeof event.toolCallId === "string" && event.toolCallId.length > 0
				? `id:${event.toolCallId}`
				: typeof event.toolName === "string"
					? activeToolTimeoutKeysByName.get(event.toolName)?.[0]
					: activeToolTimeouts.size === 1
						? [...activeToolTimeouts.keys()][0]
						: undefined;
			if (key) removeToolTimeoutKey(key);
		};
		const clearAllToolTimeouts = (): void => {
			for (const key of [...activeToolTimeouts.keys()]) removeToolTimeoutKey(key);
		};
		const terminateForTimeout = (message: string): void => {
			if (settled || promptSettled || timedOut || stopped) return;
			timedOut = true;
			interrupted = false;
			error = message;
			abortChild();
		};
		const armToolTimeout = (event: { toolCallId?: unknown; toolName: string }): void => {
			const timeoutForTool = effectiveToolTimeoutMs(event.toolName, input.toolTimeoutMs);
			if (timeoutForTool === undefined) return;
			const key = toolTimeoutCallKey(event, ++toolTimeoutSequence);
			const toolName = event.toolName;
			const timer = setTimeout(() => {
				removeToolTimeoutKey(key);
				terminateForTimeout(formatToolTimeoutMessage(toolName, timeoutForTool));
			}, timeoutForTool);
			timer.unref?.();
			activeToolTimeouts.set(key, { toolName, timer });
			const keys = activeToolTimeoutKeysByName.get(toolName) ?? [];
			keys.push(key);
			activeToolTimeoutKeysByName.set(toolName, keys);
		};

		const processEvent = (raw: ChildSessionEvent): void => {
			if (settled) return;
			partialOutput.observe(raw);
			const event = raw as ChildSessionEvent & ChildEvent;
			appendChildEvent(projectChildSessionEventForJson(raw) as Record<string, unknown>);
			input.transcriptWriter?.writeChildEvent(projectChildSessionEventForJson(raw) as ChildEvent);
			// A turn that ends with tool results would start another model request at once; stop there so the parent's
			// compaction runs on a finished turn, then the child is told to continue (runParentCompactions).
			if (event.type === "turn_end" && pendingParentCompaction && !pendingParentCompaction.abortTurn) {
				const toolResults = (event as { toolResults?: unknown }).toolResults;
				if (Array.isArray(toolResults) && toolResults.length > 0) {
					pendingParentCompaction.abortTurn = true;
					void session?.abort();
				}
			}
			if (event.type === "compaction_start") {
				compactionStartedReceived = true;
				if (agentSettledReceived) afterCompactionSettlement = true;
				if (terminalAgentEndReceived) compactionAfterFinalOpen = true;
			}
			if (event.type === "compaction_end" && event.willRetry === true) {
				compactionStartedReceived = false;
				afterCompactionSettlement = false;
			}
			if (event.type === "compaction_end" && event.willRetry !== true && compactionAfterFinalOpen) {
				compactionAfterFinalOpen = false;
				clearFinalDrainTimers();
				startFinalDrain();
			}
			if (event.type === "turn_start" || event.type === "agent_start" || event.type === "auto_retry_start") {
				queuedDrainHold = false;
			}
			if (event.type === "agent_start" || event.type === "auto_retry_start") {
				compactionStartedReceived = false;
				afterCompactionSettlement = false;
			}
			const lifecycleAction = projectChildLifecycle(event, false, childLifecycleState);
			if (event.type === "agent_settled" && lifecycleAction === "start-drain") {
				agentSettledReceived = true;
				afterCompactionSettlement = compactionStartedReceived;
			}
			applyChildLifecycle(lifecycleAction, event);

			if (isChildWatchdogStatusEvent(event)) {
				if (!input.childWatchdog) return;
				const next = acceptChildWatchdogEvent({
					current: childWatchdogState,
					event,
					...(input.childEventContext ? {
						runId: input.childEventContext.runId,
						agent: input.childEventContext.agent,
						childIndex: input.childEventContext.stepIndex,
					} : {}),
				});
				if (!next) return;
				childWatchdogState = next;
				input.onChildEvent?.(event);
				if (childWatchdogIsActive(next)) {
					clearFinalDrainTimers();
					armWatchdogTail();
				} else {
					clearWatchdogTailTimer();
					if (cleanTerminalAssistantStopReceived || agentSettledReceived) startFinalDrain();
				}
				return;
			}

			input.onChildEvent?.(event);

			if (event.type === "tool_execution_end") {
				clearActiveToolTimeout(event);
				removeActiveToolCall(event);
				return;
			}

			if (event.type === "tool_execution_start" && event.toolName) {
				toolCount += 1;
				const toolArgs = event.args && typeof event.args === "object" && !Array.isArray(event.args) ? event.args : {};
				armToolTimeout({ toolCallId: event.toolCallId, toolName: event.toolName });
				recordActiveToolCall({ toolCallId: event.toolCallId, toolName: event.toolName, args: toolArgs });
				if (event.toolName === "structured_output") {
					structuredOutputToolInvoked = true;
					structuredOutputMessageStartIndex = messages.length;
				}
				observedMutationAttempt = observedMutationAttempt || isMutatingTool(event.toolName, toolArgs, input.mutationTools);
				const preview = extractToolArgsPreview(toolArgs);
				input.writeOutputLine(preview ? `${event.toolName}: ${preview}` : event.toolName);
				return;
			}

			if (event.type === "message_end" && event.message) {
				messages.push(event.message);
				const text = extractTextFromContent(event.message.content);
				if (text) writeOutputText(text);
				if (event.message.role === "user" && text) {
					const matched = takeMatchingAcceptedSteer(acceptedSteers, text);
					if (matched) {
						input.onSteerOutcome?.(matched.request, {
							state: "delivered",
							deliveryStatus: "delivered",
							message: "Child consumed the steering input.",
						});
					}
				}

				if (input.childWatchdog) {
					const next = applyChildWatchdogMessage(childWatchdogState, event.message);
					if (next) childWatchdogState = next;
				}
				if (event.message.role !== "assistant") return;
				const hasToolCall = assistantStartsToolCall(event.message);
				if (event.message.model) {
					model = qualifyModelWithProvider(event.message.model, event.message.provider, input.modelVerificationRegistry) ?? event.message.model;
					if (input.expectedModelForVerification && !hasToolCall) {
						const modelVerificationError = formatSubagentModelVerificationError(input.expectedModelForVerification, event.message.model, input.modelVerificationRegistry, input.modelResponseAliases, session?.virtualModelId);
						if (modelVerificationError && !error) error = modelVerificationError;
					}
				}
				if (event.message.errorMessage) assistantError = assistantMessageError(event.message);
				else if (hasToolCall && event.message.stopReason === "toolUse") {
					// A recovered request can finish via a terminating tool, without a text stop.
					assistantError = undefined;
				}
				const eventUsage = event.message.usage;
				if (eventUsage) {
					usage.turns++;
					usage.input += eventUsage.input ?? eventUsage.inputTokens ?? 0;
					usage.output += eventUsage.output ?? eventUsage.outputTokens ?? 0;
					usage.cacheRead += eventUsage.cacheRead ?? 0;
					usage.cacheWrite += eventUsage.cacheWrite ?? 0;
					usage.cost += eventUsage.cost?.total ?? 0;
				}
				if (isTerminalAssistantStop(event.message)) {
					if (!event.message.errorMessage && extractTextFromContent(event.message.content).trim()) assistantError = undefined;
					cleanTerminalAssistantStopReceived ||= !event.message.errorMessage;
					clearAllToolTimeouts();
					activeToolCalls.clear();
					activeToolKeysByName.clear();
					refreshCurrentTool();
					applyChildLifecycle(projectChildLifecycle(event, true, childLifecycleState));
				}
			}
		};

		/** Stops observing the child and returns when its extensions have shut down. */
		const finish = async (): Promise<string | undefined> => {
			clearFinalDrainTimers();
			clearWatchdogTailTimer();
			clearAllToolTimeouts();
			if (abortSettleTimer) {
				clearTimeout(abortSettleTimer);
				abortSettleTimer = undefined;
			}
			input.registerInterrupt?.(undefined);
			input.registerTimeout?.(undefined);
			input.registerStop?.(undefined);
			input.registerSteer?.(undefined);
			input.registerSlash?.(undefined);
			input.registerWatchdogStatus?.(undefined);
			unsubscribe?.();
			let commandError: string | undefined;
			if (!interrupted && !timedOut && !stopped) {
				try { await session?.finishCommands?.(); }
				catch (error) { commandError = error instanceof Error ? error.message : String(error); }
			}
			await Promise.resolve().then(() => session?.dispose()).catch(() => undefined);
			return commandError;
		};

		const failUnconsumedSteers = (): void => {
			for (const entry of acceptedSteers.splice(0)) {
				input.onSteerOutcome?.(entry.request, { state: "failed", failureKind: "unconsumed", message: unconsumedSteerReason(entry.request.mode) });
			}
		};
		/** The child run ended (or was forced to end); fold in the outcome once the child's shutdown work is done. */
		const settle = (promptError: unknown, forced = false): void => {
			if (settled) return;
			settled = true;
			failUnconsumedSteers();
			const terminalUsage = session && messageBaseline !== undefined
				? reconcileAttemptUsage(usage, session.messages, messageBaseline)
				: usage;
			const closed = finish();
			const completedOutput = getFinalOutput(messages);
			// Text still streaming at a timeout or thrown session error never reached a
			// completed message; keep it, labeled. The run still fails.
			const partialCause: PartialOutputCause | undefined = timedOut
				? "timeout"
				: promptError !== undefined && !stopped && !interrupted ? "child error" : undefined;
			const streamedPartial = partialCause ? partialOutput.text() : undefined;
			const finalOutput = partialCause && streamedPartial ? formatPartialOutput(streamedPartial, partialCause) : completedOutput;
			let finalError = error ?? assistantError;
			const promptErrorMessage = promptError === undefined ? undefined : promptError instanceof Error ? promptError.message : String(promptError);
			if (!finalError && promptErrorMessage !== undefined) {
				finalError = promptErrorMessage;
			}
			// A child launched without the ambient extensions resolves a provider
			// extension's model as "not found". Annotate only a creation/prompt failure
			// that produced no turn; keep the core error and add the rule and the
			// remedies that load the extension for this child.
			if (promptErrorMessage !== undefined
				&& finalError === promptErrorMessage
				&& isChildModelResolutionFailure(promptErrorMessage)
				&& messages.length === 0
				&& terminalUsage.turns === 0
				&& !input.launch.session.ambientExtensions) {
				finalError = `${promptErrorMessage}\n\n${formatChildModelResolutionDiagnostic({ agent: input.launch.config.agent, model: input.launch.session.model, host: "runner", capabilityCeiling: input.launch.toolPlan.capabilityCeiling })}`;
			} else if (input.parentExtensionProvider
				&& session?.claimedProvider !== input.parentExtensionProvider
				&& finalError !== undefined
				&& (finalError === promptErrorMessage || finalError === assistantError)
				&& toolCount === 0
				&& messages.every((message) => message.role !== "assistant" || (message as { stopReason?: string }).stopReason === "error")) {
				finalError = `${finalError}\n\n${formatMissingParentProviderDiagnostic({ agent: input.launch.config.agent, model: input.launch.session.model, provider: input.parentExtensionProvider, capabilityCeiling: input.launch.toolPlan.capabilityCeiling })}`;
			}
			const forcedDrainAfterFinalSuccess = (forced || forcedTermination) && (cleanTerminalAssistantStopReceived || agentSettledReceived) && !finalError;
			const forcedDrainAfterEmptyTerminal = forcedDrainAfterFinalSuccess && hasEmptyTerminalAssistantResponse(messages);
			if (!finalError && forced && !forcedDrainAfterFinalSuccess && !interrupted && !timedOut && !stopped) {
				finalError = "Subagent session did not settle after it was aborted.";
			}
			let exitCode = timedOut || stopped
				? 1
				: interrupted || (forcedDrainAfterFinalSuccess && !forcedDrainAfterEmptyTerminal)
					? 0
					: finalError || promptError !== undefined ? 1 : 0;
			void closed.then((commandError) => {
				if (commandError) { finalError ??= commandError; exitCode = 1; }
				const result: RunChildSessionResult = omitUndefined({
					exitCode,
					messages,
					usage: terminalUsage,
					toolCount,
					durationMs: Date.now() - startedAt,
					model,
					nativeMachine: session?.machineEvidence ? { provider: session.machineEvidence.provider, machineId: session.machineEvidence.machineId, ...(session.machineEvidence.initial ? { initialGit: session.machineEvidence.initial } : {}), ...(session.machineEvidence.final ? { finalGit: session.machineEvidence.final } : {}) } : undefined,
					error: stopped ? stopMessage() : timedOut ? (error ?? timeoutMessage()) : interrupted || (forcedDrainAfterFinalSuccess && !forcedDrainAfterEmptyTerminal && !commandError) ? undefined : finalError,
					finalOutput: (timedOut || stopped) && !finalOutput.trim() ? (stopped ? stopMessage() : error ?? timeoutMessage()) : finalOutput,
					outputState: finalOutput.trim() ? "present" : "absent",
					outputPartial: partialCause && streamedPartial ? true : undefined,
					interrupted: interrupted || undefined,
					timedOut: timedOut || undefined,
					stopped: stopped || undefined,
					observedMutationAttempt,
					structuredOutputToolInvoked,
					structuredOutputMessageStartIndex,
					watchdog: childWatchdogState,
					sessionFile: session?.sessionFile,
					currentTool,
					currentToolArgs,
					currentPath,
					afterCompactionSettlement: afterCompactionSettlement || undefined,
				});
				resolve(result);
			});
		};

		input.registerInterrupt?.(() => {
			if (settled || promptSettled || timedOut || stopped) return;
			interrupted = true;
			if (!error) error = "Interrupted. Waiting for explicit next action.";
			abortChild();
		});
		input.registerTimeout?.(() => terminateForTimeout(timeoutMessage()));
		input.registerStop?.(() => {
			if (settled || promptSettled || timedOut || stopped) return;
			stopped = true;
			interrupted = false;
			error = stopMessage();
			abortChild();
		});

		void (async () => {
			try {
				const createInput = createReportedChildSessionInput(input.launch, input.transcriptWriter);
				createInput.signal = startup.signal;
				const created = await input.factory.create(createInput);
				if (settled) {
					await created.dispose().catch(() => undefined);
					return;
				}
				session = created;
				const lostProvider = input.parentExtensionProvider;
				if (lostProvider && created.modelId?.startsWith(`${lostProvider}/`) && created.claimedProvider !== lostProvider) {
					const subject = input.launch.config.agent ? `Agent '${input.launch.config.agent}'` : "This subagent";
					console.warn(`[pi-subagents] ${subject} runs '${created.modelId}' without the extension that registers provider '${lostProvider}' in the parent, so its requests go through the '${lostProvider}' provider Pi has without that extension (built in or from models.json).`);
				}
				if (created.contextWindow !== undefined) input.onContextWindow?.(created.contextWindow);
				const steer = created.steer.bind(created);
				const followUp = created.followUp.bind(created);
				created.steer = async (text) => {
					await steer(text);
					if (cleanTerminalAssistantStopReceived || agentSettledReceived) queuedDrainHold = true;
				};
				created.followUp = async (text) => {
					await followUp(text);
					if (cleanTerminalAssistantStopReceived || agentSettledReceived) queuedDrainHold = true;
				};
				unsubscribe = created.subscribe(processEvent);
				input.registerWatchdogStatus?.((event) => processEvent(event as unknown as ChildSessionEvent));
				input.registerSteer?.(async (request) => {
					const text = formatSteerMessage(request);
					const followUp = request.mode === "follow_up";
					const accepted = { request, text };
					acceptedSteers.push(accepted);
					const queued: SteerDelivery = {
						state: "queued",
						deliveryStatus: "queued",
						message: followUp ? "Pi queued the follow-up input." : "Pi accepted the steering input.",
					};
					try {
						if (followUp) await created.followUp(text);
						else await created.steer(text);
					} catch (steerError) {
						const index = acceptedSteers.indexOf(accepted);
						if (index >= 0) acceptedSteers.splice(index, 1);
						return { state: "failed", failureKind: "rejected", message: steerError instanceof Error ? steerError.message : String(steerError) };
					}
					return queued;
				});
				input.registerSlash?.(async (command) => {
					if (!created.slash) throw new Error("This child cannot run slash commands.");
					if (command.name !== "compact") return created.slash(command);
					if (pendingParentCompaction || parentCompactionActive) throw new Error("A compaction is already scheduled for this child.");
					pendingParentCompaction = { command, abortTurn: false };
					return { text: "Compaction scheduled: the child compacts when its current turn ends, then continues its task." };
				});
				const runParentCompactions = async (): Promise<void> => {
					while (pendingParentCompaction && !settled && !stopped && !timedOut && !interrupted && !forcedTermination && !created.shutDown) {
						const request = pendingParentCompaction;
						parentCompactionActive = true;
						pendingParentCompaction = undefined;
						try {
							const result = await created.slash!(request.command);
							appendChildEvent({ type: "subagent.parent_compaction", state: "completed", message: result.text });
						} catch (compactError) {
							appendChildEvent({ type: "subagent.parent_compaction", state: "failed", message: compactError instanceof Error ? compactError.message : String(compactError) });
						} finally {
							parentCompactionActive = false;
						}
						if (request.abortTurn) {
							applyChildLifecycle("cancel-drain");
							await created.prompt(PARENT_COMPACTION_CONTINUE);
						}
					}
				};
				if (interrupted || timedOut || stopped) abortChild();
				messageBaseline = created.messages.length;
				await created.prompt(input.prompt);
				await runParentCompactions();
				// A structured child that finished normally without calling structured_output gets one more turn (#2997).
				if (input.launch.session.runtime.structuredOutput
					&& !structuredOutputToolInvoked
					&& !settled
					&& !created.shutDown
					&& !interrupted
					&& !timedOut
					&& !stopped
					&& !forcedTermination
					&& !error
					&& !assistantError
					&& !input.launch.capture.toolDiagnostic()
					&& !(currentTool && isOrdinaryToolForMidToolExit(currentTool))) {
					applyChildLifecycle("cancel-drain");
					await created.prompt(STRUCTURED_OUTPUT_FOLLOW_UP);
				}
				promptSettled = true;
				settle(undefined);
			} catch (promptError) {
				promptSettled = true;
				settle(promptError ?? new Error("Child session failed."));
			}
		})();
	});
}
