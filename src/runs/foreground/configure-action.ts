import type { LiveFastControl, SubagentState } from "../../shared/types.ts";
import { readStatus } from "../../shared/utils.ts";
import { requestAsyncConfigure } from "../background/control-channel.ts";
import type { ResolvedSubagentRunId } from "../background/run-id-resolver.ts";
import { ownsRunStartedBeforeReplacement } from "../shared/run-ownership.ts";

/** A change applies only to the live session selected by the caller, never to a retry. */
export async function configureFast(
	state: SubagentState, target: ResolvedSubagentRunId, index: number | undefined, fast: boolean | undefined,
	signal?: AbortSignal, expected?: LiveFastControl | string,
): Promise<string> {
	signal?.throwIfAborted();
	if (typeof fast !== "boolean") throw new Error("configure requires fast: true or false.");
	if (index !== undefined && (!Number.isSafeInteger(index) || index < 0)) throw new Error("Invalid child index.");
	if (!state.currentSessionId) throw new Error("Fast controls require an owning session.");
	if (target.kind === "nested") throw new Error("Fast controls support direct local Pi children only.");
	const missingIndex = "Specify a zero-based child index for a multi-child run.";
	const unavailable = "Fast requires a running local child using Pi's OpenAI Responses or Codex Responses adapter.";
	const stale = "The selected child attempt has changed. Refresh and try again.";
	let childIndex: number;
	if (target.kind === "foreground") {
		const run = state.foregroundControls.get(target.id);
		if (run?.sessionId !== state.currentSessionId) throw new Error("Run is not owned by this session.");
		if (index === undefined && run.mode !== "single") throw new Error(missingIndex);
		childIndex = index ?? 0;
		const control = run.activeChildren?.get(childIndex)?.fastControl;
		if (!control) throw new Error(unavailable);
		if (expected !== undefined && control !== expected) throw new Error(stale);
		control.setFast(fast);
	} else {
		const dir = target.location.asyncDir;
		const status = dir ? readStatus(dir) : undefined;
		if (!dir || !status || status.runId !== target.id || status.state !== "running") throw new Error(unavailable);
		if (!ownsRunStartedBeforeReplacement(state.currentSessionId, status)) throw new Error("Run is not owned by this session.");
		if (index === undefined && status.steps?.length !== 1) throw new Error(missingIndex);
		childIndex = index ?? 0;
		const step = status.steps?.[childIndex];
		if (step?.status !== "running" || step.stopRequested || !step.fastControlId) throw new Error(unavailable);
		if (expected !== undefined && step.fastControlId !== expected) throw new Error(stale);
		await requestAsyncConfigure(dir, step.fastControlId, childIndex, fast, signal);
		// Never copy the sent value over a newer change or another attempt's cached state.
		const cached = state.asyncJobs.get(target.id)?.steps?.find(s => s.fastControlId === step.fastControlId);
		if (cached) {
			const current = readStatus(dir)?.steps?.[childIndex];
			if (current?.fastControlId === step.fastControlId) cached.fast = current.fast;
		}
	}
	return `${target.id} [${childIndex}]: Fast ${fast ? "on" : "off"} from the next model request.`;
}
