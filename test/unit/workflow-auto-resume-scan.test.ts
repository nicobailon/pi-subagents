import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { updateTerminalRunIndex } from "../../src/runs/background/terminal-run-index.ts";
import type { AsyncStatus } from "../../src/shared/types.ts";
import { finishWorkflowAutoResume, planWorkflowAutoResumes } from "../../src/workflows/workflow-auto-resume.ts";
import { writeWorkflowLaunchRecord } from "../../src/workflows/workflow-launch-record.ts";
import { readWorkflowResumeClaim, releaseWorkflowResumeClaim } from "../../src/workflows/workflow-resume-claim.ts";
import { workflowScriptDigest } from "../../src/workflows/workflow-reuse.ts";

const SCRIPT = "return args;";
const sessionId = "session";
const now = 5_000;

function withRoot(body: (root: string) => void): void {
	const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-workflow-scan-"));
	try {
		body(path.join(tempRoot, "async-subagent-runs"));
	} finally {
		fs.rmSync(tempRoot, { recursive: true, force: true });
	}
}

function writeRun(root: string, runId: string, mode: AsyncStatus["mode"]): string {
	const dir = path.join(root, runId);
	fs.mkdirSync(dir, { recursive: true });
	const status = {
		runId, sessionId, mode, state: mode === "workflow" ? "failed" : "complete", startedAt: 1, endedAt: 2, cwd: "/repo",
		...(mode === "workflow" ? { workflow: { trace: [], emits: [], console: [], scriptDigest: workflowScriptDigest(SCRIPT), stopCause: "runtime-replaced" } } : {}),
	} as AsyncStatus;
	const file = path.join(dir, "status.json");
	fs.writeFileSync(file, JSON.stringify(status));
	updateTerminalRunIndex(dir, status);
	if (mode === "workflow") writeWorkflowLaunchRecord(root, runId, {
		version: 2, sessionId, source: "script", params: { workflowScript: SCRIPT, cwd: "/repo" }, scriptDigest: workflowScriptDigest(SCRIPT),
	});
	return file;
}

function withStatusStats(files: string[], body: (counts: Map<string, number>) => void, beforeStat?: (file: string, count: number) => void): void {
	const original = fs.statSync;
	const counts = new Map(files.map(file => [file, 0]));
	try {
		fs.statSync = ((...args: Parameters<typeof fs.statSync>) => {
			const file = String(args[0]);
			if (counts.has(file)) {
				const count = counts.get(file)! + 1;
				counts.set(file, count);
				beforeStat?.(file, count);
			}
			return original(...args);
		}) as typeof fs.statSync;
		syncBuiltinESMExports();
		body(counts);
	} finally {
		fs.statSync = original;
		syncBuiltinESMExports();
	}
}

describe("workflow auto-resume candidate scan", () => {
	it("stats completed non-workflow runs once and still revalidates a real workflow before claiming", () => {
		withRoot(root => {
			const ordinary = ["single", "parallel", "chain"].map(mode => writeRun(root, mode, mode as AsyncStatus["mode"]));
			const workflow = writeRun(root, "workflow", "workflow");
			withStatusStats([...ordinary, workflow], counts => {
				const owner = {};
				const planned = planWorkflowAutoResumes({ asyncDirRoot: root, currentSessionId: sessionId, now, owner });
				assert.deepEqual(planned.map(entry => entry.prepared.sourceRunId), ["workflow"]);
				try {
					for (const file of ordinary) assert.equal(counts.get(file), 1, path.basename(path.dirname(file)));
					assert.ok(counts.get(workflow)! >= 3, "index validation, current status check and preparation re-read");
					const entry = planned[0]!;
					assert.equal(readWorkflowResumeClaim(path.dirname(workflow))?.newRunId, entry.prepared.newRunId);
					entry.state = "started";
					assert.deepEqual(planWorkflowAutoResumes({ asyncDirRoot: root, currentSessionId: sessionId, now, owner: {} }), [], "a second owner cannot claim the already claimed workflow");
				} finally {
					for (const entry of planned) {
						releaseWorkflowResumeClaim(entry.prepared.sourceAsyncDir, entry.prepared.newRunId);
						finishWorkflowAutoResume(entry);
					}
				}
			});
		});
	});

	it("does not trust an indexed workflow snapshot changed before the fresh status check", () => {
		withRoot(root => {
			const file = writeRun(root, "changed", "workflow");
			withStatusStats([file], counts => {
				assert.deepEqual(planWorkflowAutoResumes({ asyncDirRoot: root, currentSessionId: sessionId, now, owner: {} }), []);
				assert.equal(counts.get(file), 2);
				assert.equal(readWorkflowResumeClaim(path.dirname(file)), undefined);
			}, (statusFile, count) => {
				if (count !== 2) return;
				// Another writer changes the run's terminal state after the advisory index read.
				const status = JSON.parse(fs.readFileSync(statusFile, "utf-8"));
				const next = statusFile + ".next";
				fs.writeFileSync(next, JSON.stringify({ ...status, state: "complete", workflow: { ...status.workflow, stopCause: undefined } }));
				fs.renameSync(next, statusFile);
			});
		});
	});
});
