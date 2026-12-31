import type { ChildSessionEvent } from "./child-session.ts";

/**
 * Child lifecycle projection: when the observed child session events mean
 * the run is settling and the observer may start (or must cancel) its final
 * drain window.
 */
export type ChildLifecycleAction = "start-drain" | "cancel-drain" | "none";

export interface ChildLifecycleState {
	compactionRetryActive: boolean;
	overflowRecoveryError?: string;
}

export function projectChildLifecycle(event: ChildSessionEvent, terminalAssistantStop: boolean, state: ChildLifecycleState): ChildLifecycleAction {
	if (event.type === "compaction_end") {
		state.compactionRetryActive = event.willRetry === true;
		state.overflowRecoveryError = event.reason === "overflow" && event.willRetry === false
			&& !event.aborted && typeof event.errorMessage === "string"
			? event.errorMessage.trim() || undefined
			: undefined;
		return event.willRetry === true ? "cancel-drain" : "none";
	}
	if (event.type === "agent_start" || event.type === "auto_retry_start" || event.type === "turn_start") {
		state.compactionRetryActive = false;
		state.overflowRecoveryError = undefined;
		return "cancel-drain";
	}
	if (event.type === "agent_end") {
		if (event.willRetry !== true) state.compactionRetryActive = false;
		return "cancel-drain";
	}
	if (event.type === "agent_settled") return state.compactionRetryActive ? "none" : "start-drain";
	return terminalAssistantStop ? "start-drain" : "none";
}
