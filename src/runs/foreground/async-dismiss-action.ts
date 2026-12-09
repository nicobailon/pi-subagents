import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { writeAtomicJson } from "../../shared/atomic-json.ts";
import { FILL_IN, toolCall } from "../../shared/tool-call.ts";
import { DIRS, type AsyncStatus, type Details, type SubagentState } from "../../shared/types.ts";
import { readStatus } from "../../shared/utils.ts";
import { updateActiveRunIndex } from "../background/active-run-index.ts";
import { reconcileAsyncRun } from "../background/stale-run-reconciler.ts";
import { resultFilePath } from "../background/result-files.ts";
import { ownsRun } from "../shared/run-ownership.ts";
import { closePlacedRunPanes, openPlacedRunPanes } from "../shared/placed-run-panes.ts";

export function dismissRecoveredWorkflow(
	state: SubagentState,
	location: { asyncDir: string | null; resolvedId?: string },
): AgentToolResult<Details> {
	const asyncDir = location.asyncDir;
	const runId = location.resolvedId ?? (asyncDir ? path.basename(asyncDir) : "requested");
	if (!asyncDir) {
		return {
			content: [{ type: "text", text: `Recovered workflow '${runId}' has no disk status to dismiss.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	const status = readStatus(asyncDir);
	if (!status || status.mode !== "workflow") {
		return {
			content: [{ type: "text", text: `Run '${runId}' is not a recovered workflow.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	if (!ownsRun(state.currentSessionId, status.sessionId)) {
		return {
			content: [{ type: "text", text: `Recovered workflow '${runId}' was not found in the active session.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	if (state.workflowControllers?.has(status.runId) || state.workflowControllers?.has(runId)) {
		return {
			content: [{ type: "text", text: `Workflow '${runId}' still has a live controller and cannot be dismissed.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	if (status.state !== "running") {
		return {
			content: [{ type: "text", text: `Recovered workflow '${runId}' is ${status.state}, not running.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	let latestStatus = status;
	const resultPath = resultFilePath(DIRS.results, status.runId);
	if (fs.existsSync(resultPath)) {
		const reconciled = reconcileAsyncRun(asyncDir).status;
		if (reconciled && reconciled.state !== "running") {
			return {
				content: [{ type: "text", text: `Recovered workflow '${runId}' is ${reconciled.state}, not running.` }],
				isError: true,
				details: { mode: "management", results: [] },
			};
		}
		if (reconciled) latestStatus = reconciled;
	}

	const dismissed = { ...latestStatus, displayDismissedAt: Date.now() };
	writeAtomicJson(path.join(asyncDir, "status.json"), dismissed);
	const repaired = reconcileAsyncRun(asyncDir).status;
	if (repaired && repaired.state !== "running") {
		return {
			content: [{ type: "text", text: `Recovered workflow '${runId}' is ${repaired.state}, not running.` }],
			isError: true,
			details: { mode: "management", results: [] },
		};
	}
	updateActiveRunIndex(asyncDir, "complete");
	state.asyncJobs.delete(status.runId);
	state.asyncJobs.delete(runId);
	state.fleetJobs?.delete(status.runId);
	state.fleetJobs?.delete(runId);
	return {
		content: [{ type: "text", text: `Dismissed recovered workflow ${status.runId} from the display. No running work was terminated.` }],
		details: { mode: "management", results: [] },
	};
}

function dismissError(text: string): AgentToolResult<Details> {
	return { content: [{ type: "text", text }], isError: true, details: { mode: "management", results: [] } };
}

/** A stopped run, or one whose every child was stopped, cannot be resumed (resolveAsyncResumeTarget), so dismiss offers no resume. */
export function stoppedRun(status: AsyncStatus | null | undefined): boolean {
	if (!status) return false;
	const steps = status.steps ?? [];
	return status.state === "stopped" || (steps.length > 0 && steps.every((step) => step.status === "stopped" || step.stopped === true));
}

/**
 * `dismiss` on a finished pane-placed child: close the pane it left open. The run and its session are kept, so
 * `resume` continues the child later with its context, in a new pane when the resume names a machine.
 * Undefined when the run has no open placed pane, so other dismiss handling applies.
 */
export async function dismissPlacedRunPane(state: SubagentState, runId: string, asyncDir: string | null, options: { running?: boolean } = {}): Promise<AgentToolResult<Details> | undefined> {
	let open: number;
	try { open = openPlacedRunPanes({ sourceRunId: runId }).length; } catch (error) { return dismissError(`Cannot dismiss run '${runId}': ${error instanceof Error ? error.message : String(error)}`); }
	if (open === 0) return undefined;
	const status = asyncDir ? readStatus(asyncDir) : undefined;
	if (status && !ownsRun(state.currentSessionId, status.sessionId)) return dismissError(`Run '${runId}' belongs to another session; only that session can close its pane.`);
	const running = options.running === true ? "running" : status && (status.state === "running" || status.state === "queued") ? status.state : undefined;
	if (running) return dismissError(`Run '${runId}' is still ${running}; its pane closes when you stop it, or dismiss it once it finishes.`);
	let result: { closed: number; failures: string[] };
	try { result = await closePlacedRunPanes({ sourceRunId: runId }); } catch (error) { return dismissError(`Cannot dismiss run '${runId}': ${error instanceof Error ? error.message : String(error)}`); }
	const { closed, failures } = result;
	if (failures.length) return dismissError(`Could not close the pane of run '${runId}': ${failures.join("; ")}`);
	const resumeHint = stoppedRun(status) ? "" : ` Its session is kept: ${toolCall("subagent_resume", { id: runId, message: FILL_IN })} continues it with its context.`;
	return {
		content: [{ type: "text", text: `Closed the pane of run '${runId}'${closed > 1 ? ` (${closed} panes)` : ""}.${resumeHint}` }],
		details: { mode: "management", results: [] },
	};
}
