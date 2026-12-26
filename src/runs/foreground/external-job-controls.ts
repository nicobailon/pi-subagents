import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { getExternalJobProvider, validateExternalJobHandle, type ExternalJobSteerInput } from "../../api/external-job-provider.ts";
import { errorResult } from "../../extension/typed-tools.ts";
import { DIRS, type AsyncStatus, type Details, type SteerActionResult } from "../../shared/types.ts";
import { steeringReceipt } from "../background/steering.ts";
import { ownsRun } from "../shared/run-ownership.ts";

/** Provider methods belong to the host session, not the detached runner's static capabilities. */
export function liveExternalJobTarget(status: AsyncStatus, index: number, sessionId: string | null | undefined) {
	const step = status.steps?.[index];
	const job = step?.externalJob;
	if (!ownsRun(sessionId, status.sessionId) || status.isNested || status.mode === "workflow" || status.state !== "running"
		|| step?.status !== "running" || step.runner?.type !== "external-job" || job?.state !== "running"
		|| job.provider !== step.runner.provider || !job.options || typeof job.options !== "object" || Array.isArray(job.options)) return undefined;
	try {
		if (!isDeepStrictEqual(job.options, step.runner.options)) return undefined;
		const { providerJobId } = validateExternalJobHandle(job.provider, { providerJobId: job.providerJobId, state: job.state });
		const provider = getExternalJobProvider(job.provider);
		return provider && { provider, providerJobId };
	} catch {
		return undefined;
	}
}

async function waitForAck<T>(invoke: () => T | Promise<T>, signal: AbortSignal | undefined, timeoutMs = 3_000): Promise<T> {
	signal?.throwIfAborted();
	let timer: ReturnType<typeof setTimeout>;
	let abort: () => void;
	const deadline = new Promise<never>((_, reject) => {
		abort = () => reject(new Error("Caller aborted; provider acknowledgment unknown."));
		signal?.addEventListener("abort", abort, { once: true });
		timer = setTimeout(() => reject(new Error("Timed out waiting for provider acknowledgment; outcome unknown.")), timeoutMs);
	});
	try {
		return await Promise.race([invoke(), deadline]);
	} finally {
		clearTimeout(timer!);
		signal?.removeEventListener("abort", abort!);
	}
}

type ExternalJobControl = { action: "steer"; message: string; mode?: ExternalJobSteerInput["mode"]; ackTimeoutMs?: number }
	| { action: "interrupt"; childId?: string };

export async function controlExternalJob(input: ExternalJobControl & {
	status: AsyncStatus;
	asyncDir: string;
	runId: string;
	index: number;
	sessionId: string | null | undefined;
	signal?: AbortSignal;
}): Promise<AgentToolResult<Details>> {
	const { status, index, runId, signal } = input;
	if (status.runId !== runId || path.resolve(input.asyncDir) !== path.join(DIRS.async, runId)) return errorResult("External-job run and directory do not match.");
	const target = liveExternalJobTarget(status, index, input.sessionId);
	if (!target) return errorResult(`No matching live external job for run '${runId}' child ${index} in the active session. Check the provider registration and job metadata.`);
	const { provider, providerJobId } = target;
	const requestId = randomUUID();
	const control = { runId, stepIndex: index, providerJobId, requestId };
	try {
		if (input.action === "interrupt") {
			if (input.childId !== undefined || status.mode !== "single" || status.steps?.length !== 1) return errorResult("External-job interrupt requires a single run without childId.");
			if (typeof provider.interrupt !== "function" || typeof provider.followUp !== "function") return errorResult(`External-job provider '${provider.name}' must support interrupt and follow-up to pause.`);
			const ack = await waitForAck(() => provider.interrupt!(control), signal);
			if (!isDeepStrictEqual(ack, { providerJobId, requestId, state: "paused" })) throw new Error("Invalid provider pause acknowledgment.");
			return {
				content: [{ type: "text", text: `Provider acknowledged pause for external job ${runId}. Wait for subagent_status to show paused before subagent_resume.` }],
				details: { mode: "management", results: [] },
			};
		}
		if (typeof provider.steer !== "function") return errorResult(`External-job provider '${provider.name}' does not support steering.`);
		const ack = await waitForAck(() => provider.steer!({ ...control, message: input.message, mode: input.mode ?? "steer" }), signal, input.ackTimeoutMs);
		const deliveryStatus = ack?.deliveryStatus;
		if ((deliveryStatus !== "queued" && deliveryStatus !== "delivered") || !isDeepStrictEqual(ack, { providerJobId, requestId, deliveryStatus })) {
			throw new Error("Invalid provider steering acknowledgment.");
		}
		const delivered = deliveryStatus === "delivered";
		const steering: SteerActionResult = {
			requestId, sourceRunId: runId, state: delivered ? "delivered" : "pending", deliveryStatus,
			targets: [{ index, state: deliveryStatus, ...(delivered ? { deliveredAt: Date.now() } : {}) }],
		};
		return {
			content: [{ type: "text", text: steeringReceipt(input.message, `Steering ${deliveryStatus} for external job ${runId} child ${index} (request ${requestId}).`) }],
			details: { mode: "management", results: [], steering },
		};
	} catch (error) {
		return errorResult(`External-job ${input.action} failed for ${runId} (request ${requestId}): ${error instanceof Error ? error.message : String(error)}`);
	}
}
