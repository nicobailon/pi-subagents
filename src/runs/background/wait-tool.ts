import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Details, SubagentState, Usage } from "../../shared/types.ts";
import { waitForSubagents, type SubagentWaitParams } from "./subagent-wait.ts";
import type { WaitSubscriptionManager } from "./wait-subscriptions.ts";
import { finalizeToolResult } from "../../extension/tool-result.ts";
import type { ChildUsageRecorder } from "../../shared/utils.ts";

export type WaitExecute = (id: string, params: SubagentWaitParams, signal: AbortSignal | undefined, onUpdate: ((result: AgentToolResult<Details>) => void) | undefined, ctx: ExtensionContext | undefined) => Promise<AgentToolResult<Details>>;

export function createWaitExecute(
	pi: ExtensionAPI,
	state: SubagentState,
	subscriptions?: Pick<WaitSubscriptionManager, "arm">,
	child?: { nestedRootRunId?: string },
	hasPendingSupervisorRequest?: () => boolean,
): WaitExecute {
	// Messages typed while the agent is busy (steer or follow-up) end open waits so they reach the model.
	const userInputWaits = new Set<AbortController>();
	const usageDelivered = new Map<string, Usage>();
	pi.on("input", (event) => {
		if (event.source === "extension" || !event.streamingBehavior) return;
		for (const controller of userInputWaits) controller.abort();
	});
	return async (_id, params, signal, onUpdate, ctx) => {
		const userInput = new AbortController();
		userInputWaits.add(userInput);
		try {
			return finalizeToolResult(await waitForSubagents(params, signal, {
				state,
				nestedRootRunId: child?.nestedRootRunId,
				events: pi.events,
				hasPendingSupervisorRequest,
				userInputSignal: userInput.signal,
				usageDelivered,
				// SAFETY: Pi 1.10 adds appendUsage to ExtensionAPI; the 1.2 dev types lack it, so it stays optional.
				usageRecorder: pi as ChildUsageRecorder,
				onUpdate,
				...(subscriptions && ctx?.hasUI ? { subscribe: (input) => subscriptions.arm(input) } : {}),
			}));
		} finally {
			userInputWaits.delete(userInput);
		}
	};
}
