import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { currentBootId } from "../../src/runs/background/boot-id.ts";
import { updateTerminalRunIndex } from "../../src/runs/background/terminal-run-index.ts";
import { runLaunchDir } from "../../src/runs/shared/run-launch-folder.ts";
import type { AsyncStatus } from "../../src/shared/types.ts";
import { finishWorkflowAutoResume, planWorkflowAutoResumes } from "../../src/workflows/workflow-auto-resume.ts";
import { writeWorkflowLaunchRecord, type WorkflowLaunchRecord } from "../../src/workflows/workflow-launch-record.ts";
import { readWorkflowResumeClaim } from "../../src/workflows/workflow-resume-claim.ts";
import { prepareWorkflowResume } from "../../src/workflows/workflow-resume.ts";
import { workflowScriptDigest } from "../../src/workflows/workflow-reuse.ts";
import { writeFileCreatingDir } from "../support/helpers.ts";

const SCRIPT = "return args;";
const scriptLaunch: WorkflowLaunchRecord = { version: 2, sessionId: "session", source: "script", params: { workflowScript: SCRIPT, args: { n: 1 }, cwd: "/repo" }, scriptDigest: workflowScriptDigest(SCRIPT) };
const relaunch = (runId: string) => `Relaunch it by hand with options: { reuseFrom: "${runId}" }.`;

describe("prepareWorkflowResume", () => {
	const withRoot = (body: (root: string, writeRun: (runId: string, options?: { stopCause?: string; attempt?: number; state?: string; launch?: WorkflowLaunchRecord | string | null; ceiling?: unknown; drainRequestedAt?: number }) => void) => void) => {
		const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-workflow-resume-"));
		const root = path.join(tempRoot, "async-subagent-runs");
		try {
			body(root, (runId, options = {}) => {
				const asyncDir = path.join(root, runId);
				fs.mkdirSync(asyncDir, { recursive: true });
				const stopCause = options.stopCause === undefined ? "runtime-replaced" : options.stopCause;
				fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
					runId, sessionId: "session", mode: "workflow", state: options.state ?? "failed", startedAt: 1, endedAt: 2, cwd: "/repo",
					...(options.ceiling ? { admissionCapabilityCeiling: options.ceiling } : {}),
					workflow: { trace: [], emits: [], console: [], scriptDigest: workflowScriptDigest(SCRIPT), ...(stopCause ? { stopCause } : {}), ...(options.attempt !== undefined ? { resumeOrigin: { sourceRunId: "older", attempt: options.attempt } } : {}), drainRequestedAt: options.drainRequestedAt },
				}));
				const launch = options.launch === undefined ? scriptLaunch : options.launch;
				if (typeof launch === "string") {
					writeFileCreatingDir(path.join(runLaunchDir(root, runId), "launch.json"), launch);
				} else if (launch) writeWorkflowLaunchRecord(root, runId, launch);
			});
		} finally {
			fs.rmSync(tempRoot, { recursive: true, force: true });
		}
	};
	const prepare = (root: string, runId: string, trigger: "auto" | "manual" = "manual") => prepareWorkflowResume({ asyncDirRoot: root, sourceRunId: runId, trigger, now: 10, currentSessionId: "session" });

	it("claims the run and builds the relaunch from the saved launch", () => {
		withRoot((root, writeRun) => {
			const ceiling = { version: 1 as const, allowedAgents: ["echo"], denyExtensions: false, sources: ["test"] };
			// The ceiling and owner come from the launch record, not from the run's status.json.
			writeRun("source", { launch: { ...scriptLaunch, admissionCapabilityCeiling: ceiling }, ceiling: { version: 1, allowedAgents: ["other"], sources: ["status"] } });
			const prepared = prepare(root, "source");
			assert.equal(prepared.ok, true);
			if (!prepared.ok) return;
			assert.deepEqual(prepared.prepared.params, { workflowScript: SCRIPT, args: { n: 1 }, cwd: "/repo", async: true, reuseFrom: "source", capabilityCeiling: ceiling });
			assert.deepEqual(prepared.prepared.resumeOrigin, { sourceRunId: "source", attempt: 0 });
			assert.equal(prepared.prepared.expectedScriptDigest, workflowScriptDigest(SCRIPT));
			const claim = readWorkflowResumeClaim(path.join(root, "source"));
			assert.deepEqual({ newRunId: claim?.newRunId, trigger: claim?.trigger, claimedAt: claim?.claimedAt }, { newRunId: prepared.prepared.newRunId, trigger: "manual", claimedAt: 10 });
		});
	});

	it("counts only resumes that followed Pi exits, and caps them for auto-resume only", () => {
		withRoot((root, writeRun) => {
			const attemptOf = (runId: string, trigger: "auto" | "manual" = "manual") => {
				const prepared = prepare(root, runId, trigger);
				return prepared.ok ? prepared.prepared.resumeOrigin.attempt : prepared;
			};
			writeRun("exited", { stopCause: "owner-exited", attempt: 1 });
			assert.equal(attemptOf("exited"), 2);
			writeRun("replaced", { stopCause: "runtime-replaced", attempt: 1 });
			assert.equal(attemptOf("replaced"), 1);
			writeRun("replaced-at-cap", { stopCause: "runtime-replaced", attempt: 3 });
			assert.equal(attemptOf("replaced-at-cap", "auto"), 3);
			writeRun("exited-at-cap", { stopCause: "owner-exited", attempt: 3 });
			assert.deepEqual(attemptOf("exited-at-cap", "auto"), { ok: false, code: "attempts", reason: "3 resumes already followed Pi exits", byHand: 'Resume by hand: subagent_resume({id:"exited-at-cap"})' });
			assert.equal(readWorkflowResumeClaim(path.join(root, "exited-at-cap")), undefined, "a refused auto-resume takes no claim");
			assert.equal(attemptOf("exited-at-cap", "manual"), 4);
		});
	});

	it("refuses a run that cannot be relaunched from its saved launch", () => {
		withRoot((root, writeRun) => {
			const cases: Array<[string, Parameters<typeof writeRun>[1], string, string]> = [
				["completed", { stopCause: "", state: "complete" }, "not-interrupted", "not interrupted; pass message to revive one of its children"],
				["missing", { launch: null }, "launch-missing", "launch.json is missing (the run started before launches were saved outside its run directory)"],
				["invalid", { launch: "{bad" }, "launch-invalid", "launch.json is invalid: not valid JSON: "],
				["structured", { launch: { version: 2, sessionId: "session", source: "structured", scriptDigest: "d" } }, "structured", "launched from tasks/chain"],
				["internal", { launch: { version: 2, sessionId: "session", source: "internal", scriptDigest: "d" } }, "internal", "launched by a schedule or prompt-template delegation"],
				["edited", { launch: { ...scriptLaunch, params: { ...scriptLaunch.params, workflowScript: "return 2;" } } }, "launch-invalid", "launch.json is invalid: its script does not match its scriptDigest"],
				["drained", { stopCause: "owner-exited", drainRequestedAt: 5 }, "drained", "it was being drained when it was interrupted"],
			];
			for (const [runId, options, code, reason] of cases) {
				writeRun(runId, options);
				const prepared = prepare(root, runId);
				assert.equal(prepared.ok, false, runId);
				if (prepared.ok) continue;
				assert.equal(prepared.code, code, runId);
				assert.ok(prepared.reason.startsWith(reason), `${runId}: ${prepared.reason}`);
				assert.equal(prepared.byHand, code === "not-interrupted" ? "" : relaunch(runId), runId);
				assert.equal(readWorkflowResumeClaim(path.join(root, runId)), undefined, `${runId} takes no claim`);
			}
		});
	});

	it("takes the owner from the launch record, not from status.json", () => {
		withRoot((root, writeRun) => {
			writeRun("foreign", { launch: { ...scriptLaunch, sessionId: "other-session" } });
			assert.deepEqual(prepare(root, "foreign"), { ok: false, code: "not-owned", reason: "it was started in another session; reopen that session to resume it", byHand: "" });
		});
	});

	it("maps a held claim to its refusal", () => {
		withRoot((root, writeRun) => {
			// The test runner's parent process is alive, so its claim is held.
			writeRun("held");
			fs.writeFileSync(path.join(root, "held", "resumed-by.1.json"), JSON.stringify({ version: 1, pid: process.ppid, ...(currentBootId() ? { bootId: currentBootId() } : {}), claimedAt: 1, newRunId: "pending-run", trigger: "auto" }));
			assert.deepEqual(prepare(root, "held"), { ok: false, code: "claim-busy", reason: `being resumed by pid ${process.ppid}`, byHand: "" });
		});
	});
});

describe("planWorkflowAutoResumes", () => {
	it("plans an interrupted workflow whose many async children ended after it", () => {
		const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-workflow-auto-resume-"));
		const root = path.join(tempRoot, "async-subagent-runs");
		const sessionId = "session-many-children";
		const stoppedAt = Date.parse("2030-01-01T10:00:00Z");
		const writeStatus = (runId: string, status: Record<string, unknown>) => {
			const asyncDir = path.join(root, runId);
			fs.mkdirSync(asyncDir, { recursive: true });
			const full = { runId, sessionId, cwd: "/repo", startedAt: stoppedAt - 60_000, steps: [], ...status } as unknown as AsyncStatus;
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify(full));
			updateTerminalRunIndex(asyncDir, full);
		};
		try {
			writeStatus("wf-big", { mode: "workflow", state: "stopped", lastUpdate: stoppedAt, endedAt: stoppedAt, workflow: { trace: [], emits: [], console: [], scriptDigest: workflowScriptDigest(SCRIPT), stopCause: "runtime-replaced" } });
			writeWorkflowLaunchRecord(root, "wf-big", { ...scriptLaunch, sessionId });
			// Its async children kept running after the stop and ended later, so their index markers are newer.
			for (let index = 1; index <= 60; index += 1) {
				const endedAt = stoppedAt + index * 1_000;
				writeStatus(`child-${index}`, { mode: "single", state: "complete", parentWorkflowRunId: "wf-big", workflowKey: `k${index}`, lastUpdate: endedAt, endedAt });
			}

			const planned = planWorkflowAutoResumes({ asyncDirRoot: root, currentSessionId: sessionId, now: stoppedAt + 3_600_000, owner: {} });
			try {
				assert.deepEqual(planned.map((entry) => entry.prepared.sourceRunId), ["wf-big"]);
			} finally {
				for (const entry of planned) finishWorkflowAutoResume(entry);
			}
		} finally {
			fs.rmSync(tempRoot, { recursive: true, force: true });
		}
	});
});
