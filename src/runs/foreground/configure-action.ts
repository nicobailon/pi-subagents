import type { LiveFastControl, SubagentState } from "../../shared/types.ts";
import { readStatus } from "../../shared/utils.ts";
import { resolveWorkflowAsyncChild } from "../background/async-status.ts";
import { requestAsyncConfigure } from "../background/control-channel.ts";
import type { ResolvedSubagentRunId } from "../background/run-id-resolver.ts";
import { ownsRunStartedBeforeReplacement } from "../shared/run-ownership.ts";

const unavailable = "Fast requires a running local child using Pi's OpenAI Responses or Codex Responses adapter.";
const missingIndex = "Specify a zero-based child index for a workflow or multi-child run.";

function resolveFastChild(state: SubagentState, target: ResolvedSubagentRunId, index: number | undefined) {
	if (!state.currentSessionId) throw new Error("Fast controls require an owning session.");
	if (target.kind === "nested") throw new Error("Fast controls support direct local Pi children only.");
	if (target.kind === "foreground") {
		const run = state.foregroundControls.get(target.id);
		if (run?.sessionId !== state.currentSessionId) throw new Error("Run is not owned by this session.");
		if (index === undefined && run.mode !== "single") throw new Error(missingIndex);
		return { control: run.activeChildren?.get(index ?? 0)?.fastControl };
	}
	const asyncDir = target.location.asyncDir;
	const status = asyncDir ? readStatus(asyncDir) : undefined;
	if (!asyncDir || !status || status.runId !== target.id || status.state !== "running") throw new Error(unavailable);
	if (!ownsRunStartedBeforeReplacement(state.currentSessionId, status)) throw new Error("Run is not owned by this session.");
	if (status.mode !== "workflow") {
		if (index === undefined && status.steps?.length !== 1) throw new Error(missingIndex);
		return { asyncDir, status, index: index ?? 0 };
	}

	// A workflow index selects a separate single run. Its own child index is always zero.
	if (index === undefined) throw new Error(missingIndex);
	const step = status.steps?.[index];
	if (step?.status !== "running" || step.stopRequested || !step.runId || !step.workflowKey) throw new Error(unavailable);
	if (step.async === false) {
		const run = state.foregroundControls.get(step.runId);
		if (run?.mode !== "single" || run.parentWorkflowRunId !== status.runId || run.workflowKey !== step.workflowKey
			|| run.sessionId !== status.sessionId || run.sessionId !== state.currentSessionId) throw new Error(unavailable);
		return { control: run.activeChildren?.get(0)?.fastControl };
	}
	const child = resolveWorkflowAsyncChild(status, asyncDir, index);
	if (child?.status.mode !== "single" || child.status.state !== "running"
		|| !ownsRunStartedBeforeReplacement(state.currentSessionId, child.status)) throw new Error(unavailable);
	return { ...child, index: 0 };
}

/** A change applies only to the live session selected by the caller, never to a retry. */
export async function configureFast(
	state: SubagentState, target: ResolvedSubagentRunId, index: number | undefined, fast: boolean | undefined,
	signal?: AbortSignal, expected?: LiveFastControl | string,
): Promise<string> {
	signal?.throwIfAborted();
	if (typeof fast !== "boolean") throw new Error("configure requires fast: true or false.");
	if (index !== undefined && (!Number.isSafeInteger(index) || index < 0)) throw new Error("Invalid child index.");
	const stale = "The selected child attempt has changed. Refresh and try again.";
	const child = resolveFastChild(state, target, index);
	if ("control" in child) {
		if (!child.control) throw new Error(unavailable);
		if (expected !== undefined && child.control !== expected) throw new Error(stale);
		child.control.setFast(fast);
	} else {
		const { asyncDir, status, index: childIndex } = child;
		const step = status.steps?.[childIndex];
		if (step?.status !== "running" || step.stopRequested || !step.fastControlId) throw new Error(unavailable);
		if (expected !== undefined && step.fastControlId !== expected) throw new Error(stale);
		await requestAsyncConfigure(asyncDir, step.fastControlId, childIndex, fast, signal);
		// Never copy the sent value over a newer change or another attempt's cached state.
		const cached = state.asyncJobs.get(status.runId)?.steps?.find(s => s.fastControlId === step.fastControlId);
		if (cached) {
			const current = readStatus(asyncDir)?.steps?.[childIndex];
			if (current?.fastControlId === step.fastControlId) cached.fast = current.fast;
		}
	}
	return `${target.id} [${index ?? 0}]: Fast ${fast ? "on" : "off"} from the next model request.`;
}
