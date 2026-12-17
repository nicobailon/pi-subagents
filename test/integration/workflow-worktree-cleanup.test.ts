import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { tempDir, mockPi, available, createSubagentExecutor, makeExecutor, installSingleExecutionHooks } from "../support/single-execution-fixture.ts";
import { waitForAsyncState } from "../support/async-execution-fixture.ts";
import { makeAgent, makeMinimalCtx } from "../support/helpers.ts";
import { type AsyncStatus } from "../../src/shared/types.ts";
import { createWorktreeCleanupPlan } from "../../src/runs/shared/worktree-cleanup-plan.ts";
import { applyReviewedCleanupPlan } from "../../src/runs/shared/worktree-cleanup-apply.ts";
import { protectRetainedWorktreeForResume, readParallelHandoffManifest } from "../../src/runs/shared/parallel-handoff.ts";
import { acquireSessionLease } from "../../src/runs/shared/session-lease.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf-8", timeout: 10_000, windowsHide: true }).trim();
}

describe("reviewed workflow worktree cleanup", { skip: !available || !createSubagentExecutor ? "pi packages not available" : undefined }, () => {
	installSingleExecutionHooks();

	it("removes an expired clean workflow child's worktree and retains its branch", async () => {
		git(tempDir, "init", "-q");
		fs.writeFileSync(path.join(tempDir, "base.txt"), "base");
		git(tempDir, "add", "base.txt");
		git(tempDir, "-c", "user.email=test@example.com", "-c", "user.name=Test User", "commit", "-qm", "base");
		mockPi.onCall({ output: "child done" });

		const started = await makeExecutor([makeAgent("echo")], { worktreeProvider: "native" }).execute(
			"reviewed-cleanup", { workflowScript: 'const child = await runs.run("child", { agent: "echo", task: "Reply without editing", async: true, worktree: true }); await child.wait?.(); return child.runId;' },
			new AbortController().signal, undefined, makeMinimalCtx(tempDir),
		);
		const workflowId = started.details?.asyncId;
		assert.ok(workflowId);
		const workflow = await waitForAsyncState(workflowId, (s) => s.state === "complete", 60_000) as AsyncStatus;
		const childId = workflow.steps?.find((step) => step.runId)?.runId;
		assert.ok(childId);
		const child = await waitForAsyncState(childId, (s) => s.state === "complete" && !!(s as AsyncStatus).parallelHandoff, 60_000) as AsyncStatus;
		const manifestPath = child.parallelHandoff?.path;
		assert.ok(manifestPath);
		const manifest = readParallelHandoffManifest(manifestPath)!;
		const task = manifest.groups[0]!.cleanup.tasks[0]!;
		const args = { repo: tempDir, handoffPath: manifestPath, worktreeBaseDir: path.dirname(path.dirname(task.path)) };
		const entry = () => createWorktreeCleanupPlan(args).plan;
		assert.equal(git(task.path, "status", "--porcelain"), "");
		assert.equal(entry().entries.find((item) => item.branch === task.branch)?.decision, "keep");

		const old = Date.now() - 100 * 24 * 60 * 60 * 1000;
		const sessionPath = manifest.groups[0]!.children[0]!.sessionPath;
		assert.ok(sessionPath);
		fs.utimesSync(sessionPath, old / 1000, old / 1000);
		fs.writeFileSync(path.join(path.dirname(manifestPath), "status.json"), JSON.stringify({ ...child, endedAt: old }));
		fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, updatedAt: old }));
		const plan = entry();
		assert.equal(plan.entries.find((item) => item.branch === task.branch)?.decision, "remove");
		const workflowStatusPath = path.join(path.dirname(path.dirname(manifestPath)), workflowId, "status.json");
		fs.writeFileSync(workflowStatusPath, JSON.stringify({ ...workflow, state: "stopped" }));
		assert.equal(entry().entries.find((item) => item.branch === task.branch)?.decision, "keep");
		fs.writeFileSync(workflowStatusPath, JSON.stringify({ ...workflow, state: "failed", workflow: { ...workflow.workflow, stopCause: "owner-exited" } }));
		assert.equal(entry().entries.find((item) => item.branch === task.branch)?.decision, "keep");
		fs.writeFileSync(workflowStatusPath, JSON.stringify(workflow));

		const lease = acquireSessionLease({ sessionFile: sessionPath, runId: "active-revival", sourceRunId: childId });
		try {
			assert.equal(entry().entries.find((item) => item.branch === task.branch)?.decision, "keep");
			const blocked = await applyReviewedCleanupPlan({ repo: tempDir, planId: plan.planId, authorized: true });
			assert.equal(blocked.receipt.entries.find((item) => item.branch === task.branch)?.state, "kept");
			assert.equal(fs.existsSync(task.path), true);
		} finally {
			lease.release();
		}
		const beforeAdmission = entry();
		await protectRetainedWorktreeForResume(manifestPath, childId, 0);
		const blocked = await applyReviewedCleanupPlan({ repo: tempDir, planId: beforeAdmission.planId, authorized: true });
		assert.equal(blocked.receipt.entries.find((item) => item.branch === task.branch)?.state, "kept");
		assert.equal(fs.existsSync(task.path), true);

		fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, updatedAt: old }));
		const reviewed = entry();
		const applied = await applyReviewedCleanupPlan({ repo: tempDir, planId: reviewed.planId, authorized: true });
		assert.equal(applied.receipt.entries.find((item) => item.branch === task.branch)?.state, "removed");
		assert.equal(fs.existsSync(task.path), false);
		assert.ok(git(tempDir, "rev-parse", "--verify", `refs/heads/${task.branch}`));
		assert.equal(readParallelHandoffManifest(manifestPath)!.groups[0]!.cleanup.tasks[0]!.worktreeRemoved, true);
	});
});
