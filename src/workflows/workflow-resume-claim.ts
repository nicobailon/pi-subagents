import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicJson } from "../shared/atomic-json.ts";
import { toolCall } from "../shared/tool-call.ts";
import { currentBootId, currentRecordedPid } from "../runs/background/boot-id.ts";
import { currentPidNamespaceScope } from "../runs/background/pid-namespace.ts";
import { checkRecordedPidLiveness, isRecordedPid, type PidLiveness, type RecordedPid } from "../runs/background/stale-run-reconciler.ts";
import { readWorkflowLaunchRecord } from "./workflow-launch-record.ts";

const CLAIM_FILE_PATTERN = /^resumed-by\.([1-9][0-9]*)\.json$/;
const RELEASED_CLAIM_FILE_PATTERN = /^resumed-by\.([1-9][0-9]*)\.json\.released-/;
const REFUSAL_FILE = "resume-refused.json";
const MAX_CLAIM_ROUNDS = 8;

/**
 * Who continues a stopped workflow run. Claims are generation files `resumed-by.<n>.json` in the
 * stopped run's directory, and the highest n is the current claim. A claimant whose process is dead
 * is superseded by creating the next generation, so a takeover never moves a file another taker
 * may have just created. An owner whose launch did not start renames its own claim to
 * `resumed-by.<n>.json.released-<uuid>`; a released top means no claim, and the next taker creates
 * n+1, so claims below it are never judged again. The release frees the path of generation n, so a
 * taker that judged an older snapshot can still create n there: a claim counts only while it is the
 * top and no released file has its generation. Only the owner launches; once the claimed new run's
 * status.json exists the claim is permanent.
 */
interface WorkflowResumeClaim extends RecordedPid {
	version: 1;
	claimedAt: number;
	newRunId: string;
	trigger: "auto" | "manual" | "reuse";
}

interface WorkflowResumeRefusal {
	version: 1;
	reason: string;
	byHand: string;
	newRunId?: string;
	refusedAt: number;
}

export type WorkflowResumeClaimOutcome =
	| { kind: "owner" }
	| { kind: "resumed"; newRunId: string }
	| { kind: "busy"; pid: number }
	/** The current claim file exists but cannot be read, so nothing proves its claimant dead. */
	| { kind: "unreadable" };

type WorkflowResumeClaimState =
	| { kind: "none" }
	| { kind: "resumed"; newRunId: string }
	| { kind: "busy"; pid: number; newRunId: string }
	| { kind: "unreadable" };

type ClaimLiveness = (claim: WorkflowResumeClaim) => PidLiveness;

// Claims this process holds, shared by every runtime in the process so a reload keeps them.
const heldClaimsKey = Symbol.for("pi-subagents.workflow-resume-claims.v1");
const heldClaimsGlobal = globalThis as typeof globalThis & { [heldClaimsKey]?: Set<string> };
const heldClaims = heldClaimsGlobal[heldClaimsKey] ?? (heldClaimsGlobal[heldClaimsKey] = new Set<string>());

function claimFilePath(asyncDir: string, generation: number): string {
	return path.join(asyncDir, `resumed-by.${generation}.json`);
}

function isClaim(value: unknown): value is WorkflowResumeClaim {
	if (!isRecordedPid(value) || Array.isArray(value)) return false;
	const claim = value as Partial<WorkflowResumeClaim>;
	return claim.version === 1
		&& typeof claim.claimedAt === "number"
		&& typeof claim.newRunId === "string" && claim.newRunId.length > 0
		&& (claim.trigger === "auto" || claim.trigger === "manual" || claim.trigger === "reuse");
}

/**
 * The current claim. `unreadable` means a read failed for a reason other than a missing file,
 * which must fail closed: nothing proves its claimant dead. `open` blocks nothing: there is no
 * claim, the highest generation was given back by its owner, or it is corrupt. The next claim
 * goes above `generation` (0 when there was never a claim).
 */
type TopClaim =
	| { kind: "unreadable" }
	| { kind: "open"; generation: number }
	| { kind: "claim"; generation: number; filePath: string; claim: WorkflowResumeClaim };

function readTopClaim(asyncDir: string, retries = 3): TopClaim {
	let generation = 0;
	let releasedGeneration = 0;
	try {
		for (const name of fs.readdirSync(asyncDir)) {
			const live = CLAIM_FILE_PATTERN.exec(name);
			if (live) generation = Math.max(generation, Number(live[1]));
			const released = RELEASED_CLAIM_FILE_PATTERN.exec(name);
			if (released) releasedGeneration = Math.max(releasedGeneration, Number(released[1]));
		}
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "open", generation: 0 } : { kind: "unreadable" };
	}
	// A live file and a released one with the same n: the live one was created after the release by a
	// taker that judged an older top, so it gives its file back and generation n stays released.
	if (releasedGeneration >= generation) return { kind: "open", generation: releasedGeneration };
	const filePath = claimFilePath(asyncDir, generation);
	let text: string;
	try {
		text = fs.readFileSync(filePath, "utf-8");
	} catch (error) {
		// A release renamed it after the listing: look again.
		if ((error as NodeJS.ErrnoException).code === "ENOENT" && retries > 0) return readTopClaim(asyncDir, retries - 1);
		return { kind: "unreadable" };
	}
	try {
		const value = JSON.parse(text) as unknown;
		// The file is created whole, so a body that does not parse is corrupt, not half-written.
		return isClaim(value) ? { kind: "claim", generation, filePath, claim: value } : { kind: "open", generation };
	} catch {
		return { kind: "open", generation };
	}
}

export function readWorkflowResumeClaim(asyncDir: string): WorkflowResumeClaim | undefined {
	const top = readTopClaim(asyncDir);
	return top.kind === "claim" ? top.claim : undefined;
}

/** True once the run that resumes the run in `sourceAsyncDir` as `newRunId` has written its first status. */
export function resumedRunStarted(sourceAsyncDir: string, newRunId: string): boolean {
	return path.basename(newRunId) === newRunId
		&& fs.existsSync(path.join(path.dirname(sourceAsyncDir), newRunId, "status.json"));
}

function claimantLiveness(filePath: string, claim: WorkflowResumeClaim, liveness: ClaimLiveness | undefined): PidLiveness {
	// A reload keeps the pid, so this process's own claim counts only while one of its runtimes holds
	// it. The same pid in another pid namespace (a container sharing the temp root) is another process.
	if (claim.pid === process.pid && claim.bootId === currentBootId() && claim.pidNamespaceScope === currentPidNamespaceScope()) return heldClaims.has(filePath) ? "alive" : "dead";
	return liveness ? liveness(claim) : checkRecordedPidLiveness(claim);
}

function inspectClaim(asyncDir: string, top: Extract<TopClaim, { kind: "claim" }>, liveness?: ClaimLiveness): WorkflowResumeClaimState {
	const { newRunId, pid } = top.claim;
	if (resumedRunStarted(asyncDir, newRunId)) return { kind: "resumed", newRunId };
	if (claimantLiveness(top.filePath, top.claim, liveness) !== "dead") return { kind: "busy", pid, newRunId };
	// The claimant may have written the first status and exited since the first check.
	// Only a dead claimant with no started run leaves the source available again.
	return resumedRunStarted(asyncDir, newRunId) ? { kind: "resumed", newRunId } : { kind: "none" };
}

/** Read-only view for reuse readers and auto-resume: a dead, corrupt, or missing claim blocks nothing. */
export function workflowResumeClaimState(asyncDir: string, options: { liveness?: ClaimLiveness } = {}): WorkflowResumeClaimState {
	const top = readTopClaim(asyncDir);
	if (top.kind === "unreadable") return { kind: "unreadable" };
	if (top.kind !== "claim") return { kind: "none" };
	return inspectClaim(asyncDir, top, options.liveness);
}

/** Creates the claim file only if none exists, with its whole body in place at once. */
export function createClaimFile(filePath: string, claim: object): boolean {
	const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(tempPath, JSON.stringify(claim, null, 2), "utf-8");
		fs.linkSync(tempPath, filePath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		fs.rmSync(tempPath, { force: true });
	}
}

/**
 * Claims the right to continue the stopped run in `asyncDir` as `newRunId`. A dead claimant is
 * superseded by the next generation file; of several takers, the one whose exclusive create
 * succeeds owns the run, and the others see its live claim on their next read.
 */
export function claimWorkflowResume(asyncDir: string, input: { newRunId: string; trigger: WorkflowResumeClaim["trigger"]; now?: number; liveness?: ClaimLiveness }): WorkflowResumeClaimOutcome {
	const claim: WorkflowResumeClaim = {
		version: 1,
		...currentRecordedPid(),
		claimedAt: input.now ?? Date.now(),
		newRunId: input.newRunId,
		trigger: input.trigger,
	};
	for (let round = 0; round < MAX_CLAIM_ROUNDS; round++) {
		const top = readTopClaim(asyncDir);
		if (top.kind === "unreadable") return { kind: "unreadable" };
		if (top.kind === "claim") {
			// Already claimed for this exact new run, as a resume does before it launches.
			if (top.claim.newRunId === input.newRunId && top.claim.pid === process.pid) {
				heldClaims.add(top.filePath);
				return { kind: "owner" };
			}
			const state = inspectClaim(asyncDir, top, input.liveness);
			if (state.kind === "busy") return { kind: "busy", pid: state.pid };
			if (state.kind !== "none") return state;
		}
		const filePath = claimFilePath(asyncDir, top.generation + 1);
		if (createClaimFile(filePath, claim)) {
			// The top may have moved since it was read: another taker can have claimed this generation,
			// released it and claimed above it, leaving this path free for the create.
			const after = readTopClaim(asyncDir);
			if (after.kind === "claim" && after.filePath === filePath) {
				heldClaims.add(filePath);
				return { kind: "owner" };
			}
			fs.renameSync(filePath, `${filePath}.released-${randomUUID()}`);
		}
		// Another taker created or moved past that generation first: decide again from the current top.
	}
	// Every round lost to another taker; fail closed with whatever claim is there now.
	const top = readTopClaim(asyncDir);
	return top.kind === "claim" ? { kind: "busy", pid: top.claim.pid } : { kind: "unreadable" };
}

/** Gives up this process's claim on a launch that did not start, so the run can be continued again. */
export function releaseWorkflowResumeClaim(asyncDir: string, newRunId: string): void {
	const top = readTopClaim(asyncDir);
	if (top.kind !== "claim" || top.claim.newRunId !== newRunId || top.claim.pid !== process.pid) return;
	// The only rename in the protocol: the owner moves its own claim aside.
	try {
		fs.renameSync(top.filePath, `${top.filePath}.released-${randomUUID()}`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	heldClaims.delete(top.filePath);
}

export function recordWorkflowResumeRefusal(asyncDir: string, refusal: Omit<WorkflowResumeRefusal, "version" | "refusedAt">, now = Date.now()): void {
	writeAtomicJson(path.join(asyncDir, REFUSAL_FILE), { version: 1, ...refusal, refusedAt: now } satisfies WorkflowResumeRefusal);
}

function readWorkflowResumeRefusal(asyncDir: string): WorkflowResumeRefusal | undefined {
	try {
		const value = JSON.parse(fs.readFileSync(path.join(asyncDir, REFUSAL_FILE), "utf-8")) as Partial<WorkflowResumeRefusal>;
		return value?.version === 1 && typeof value.reason === "string" && typeof value.byHand === "string" && typeof value.refusedAt === "number"
			&& (value.newRunId === undefined || typeof value.newRunId === "string")
			? value as WorkflowResumeRefusal
			: undefined;
	} catch {
		return undefined;
	}
}

export function resumeByHandText(runId: string): string {
	return `Resume by hand: ${toolCall("subagent_resume", { id: runId })}`;
}

export function relaunchByHandText(runId: string): string {
	return `Relaunch it by hand with options: { reuseFrom: "${runId}" }.`;
}

/** `<reason>. <byHand>`; some reasons quote a message that already ends in a period. */
export function refusalSentence(reason: string, byHand: string): string {
	return `${reason.replace(/\.$/, "")}.${byHand ? ` ${byHand}` : ""}`;
}

/** A refusal was recorded for this run; the run is not tried again automatically. */
export function hasWorkflowResumeRefusal(asyncDir: string): boolean {
	return fs.existsSync(path.join(asyncDir, REFUSAL_FILE));
}

const RESUMED_AS: Record<WorkflowResumeClaim["trigger"], string> = { auto: "Auto-resumed as", manual: "Resumed as", reuse: "Relaunched as" };

/**
 * The one line an interrupted workflow's notice carries about what happens next: the recorded
 * auto-resume refusal, else who continues the run, else how to continue it by hand.
 */
export function describeWorkflowResume(asyncDir: string, runId: string): string {
	const claim = readWorkflowResumeClaim(asyncDir);
	const refusal = readWorkflowResumeRefusal(asyncDir);
	if (refusal && (!claim || refusal.newRunId === claim.newRunId)) {
		return `Not auto-resumed: ${refusalSentence(refusal.reason, refusal.byHand)}`;
	}
	if (claim) return `${RESUMED_AS[claim.trigger]} ${claim.newRunId}.`;
	const launch = readWorkflowLaunchRecord(path.dirname(asyncDir), runId);
	return launch.ok && (launch.record.source === "script" || launch.record.source === "resource") ? resumeByHandText(runId) : relaunchByHandText(runId);
}
