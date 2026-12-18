import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { writePendingAsyncResultFile } from "../../src/runs/background/result-files.ts";
import { waitForImportedAsyncRoot } from "../../src/runs/background/chain-root-attachment.ts";

let tempDir: string;

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf-8");
}

function root(runId = "root-run", index = 0) {
	return {
		runId,
		index,
		asyncDir: path.join(tempDir, runId),
		resultPath: path.join(tempDir, "results", `${runId}.json`),
	};
}

describe("async chain root attachment", () => {
	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-chain-root-attachment-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("imports an already completed async child result", async () => {
		const importedRoot = root();
		const sessionFile = path.join(tempDir, "child.jsonl");
		fs.writeFileSync(sessionFile, "", "utf-8");
		writeJson(path.join(importedRoot.asyncDir, "status.json"), {
			runId: importedRoot.runId,
			mode: "single",
			state: "complete",
			startedAt: 1,
			steps: [{ agent: "worker", status: "complete", sessionFile }],
		});
		writeJson(importedRoot.resultPath, {
			sessionId: "publication-session",
			toolCallId: "publication-tool-call",
			state: "complete",
			success: true,
		results: [{ agent: "worker", output: "root output", success: true, sessionFile, usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.001, turns: 1 } }],
		});

		const result = await waitForImportedAsyncRoot(importedRoot, { pollIntervalMs: 1 });
		fs.writeFileSync(path.join(importedRoot.asyncDir, "status.json"), "{malformed", "utf-8");

		assert.deepEqual({
			agent: result.agent,
			importedPublication: result.importedPublication,
			output: result.output,
			exitCode: result.exitCode,
			sessionFile: result.sessionFile,
			usage: result.usage,
		}, {
			agent: "worker",
			importedPublication: { sessionId: "publication-session", toolCallId: "publication-tool-call", snapshot: fs.readFileSync(importedRoot.resultPath, "utf-8") },
			output: "root output",
			exitCode: 0,
			sessionFile,
			usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.001, turns: 1 },
		});
	});

	it("imports a session-indexed pending result before terminal status fallback", async () => {
		const importedRoot = { ...root(), resultPath: path.join(tempDir, "root-run", "workflow-result.json") };
		writeJson(path.join(importedRoot.asyncDir, "status.json"), {
			runId: importedRoot.runId,
			mode: "single",
			state: "complete",
			sessionId: "session-a",
			startedAt: 1,
			steps: [{ agent: "worker", status: "complete" }],
		});
		writePendingAsyncResultFile(importedRoot.resultPath, {
			id: importedRoot.runId,
			runId: importedRoot.runId,
			sessionId: "session-a",
			state: "complete",
			success: true,
			results: [{ agent: "worker", output: "pending root output", success: true }],
		});

		const result = await waitForImportedAsyncRoot(importedRoot, { pollIntervalMs: 1, terminalResultGraceMs: 0 });

		assert.equal(result.output, "pending root output");
		assert.equal(result.exitCode, 0);
	});

	it("waits for a running async child to write its terminal result", async () => {
		const importedRoot = root();
		writeJson(path.join(importedRoot.asyncDir, "status.json"), {
			runId: importedRoot.runId,
			mode: "single",
			state: "running",
			startedAt: 1,
			steps: [{ agent: "worker", status: "running" }],
		});

		const waiting = waitForImportedAsyncRoot(importedRoot, { pollIntervalMs: 5 });
		setTimeout(() => {
			writeJson(importedRoot.resultPath, {
				state: "complete",
				success: true,
				results: [{ agent: "worker", output: "late root output", success: true }],
			});
		}, 20);

		const result = await waiting;

		assert.equal(result.output, "late root output");
		assert.equal(result.exitCode, 0);
	});

	for (const proofState of [undefined, "pending"]) it(`waits past the terminal grace for workflow-owned single publication with ${proofState ?? "absent"} root proof`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
		const importedRoot = { ...root(), resultPath: path.join(tempDir, "root-run", "workflow-result.json") };
		writeJson(path.join(importedRoot.asyncDir, "status.json"), {
			runId: importedRoot.runId,
			mode: "single",
			parentWorkflowRunId: "workflow-parent",
			state: "running",
			pid: process.pid,
			startedAt: 1,
			...(proofState ? { processTerminal: { version: 1, runId: importedRoot.runId, runnerProcessInstanceId: "runner-instance", state: proofState } } : {}),
			steps: [{ agent: "worker", status: "complete" }],
		});

		// The live publisher is this process; advance only the waiter's clock,
		// leaving the real completed-step evidence intact until publication.
		const waiting = waitForImportedAsyncRoot(importedRoot);
		for (let poll = 0; poll < 3; poll++) {
			t.mock.timers.tick(500);
			await Promise.resolve();
		}
		assert.equal(Date.now(), 1_500);
		assert.equal(fs.existsSync(importedRoot.resultPath), false);
		writeJson(importedRoot.resultPath, {
			state: "complete",
			success: true,
			results: [{ agent: "worker", output: "published after step completion", success: true }],
		});
		t.mock.timers.tick(500);
		const result = await waiting;
		assert.equal(result.success, true, result.error);
		assert.equal(result.output, "published after step completion");
	});

	it("imports a failed root as a failed first chain step", async () => {
		const importedRoot = root();
		writeJson(path.join(importedRoot.asyncDir, "status.json"), {
			runId: importedRoot.runId,
			mode: "single",
			state: "failed",
			startedAt: 1,
			error: "root failed",
			steps: [{ agent: "worker", status: "failed", error: "root failed" }],
		});
		writeJson(importedRoot.resultPath, {
			state: "failed",
			success: false,
			summary: "root failed",
			results: [{ agent: "worker", output: "root failed", error: "root failed", success: false }],
		});

		const result = await waitForImportedAsyncRoot(importedRoot, { pollIntervalMs: 1 });

		assert.equal(result.exitCode, 1);
		assert.equal(result.error, "root failed");
		assert.equal(result.output, "root failed");
		assert.deepEqual(result.importedPublication, { snapshot: fs.readFileSync(importedRoot.resultPath, "utf-8") });
	});

	it("imports a partial root without collapsing it to failed", async () => {
		const importedRoot = root();
		writeJson(path.join(importedRoot.asyncDir, "status.json"), {
			runId: importedRoot.runId,
			mode: "single",
			state: "partial",
			activityState: "needs_attention",
			startedAt: 1,
			error: "Required file-only output was not produced: report.md",
			steps: [{ agent: "worker", status: "failed", activityState: "needs_attention", error: "Required file-only output was not produced: report.md" }],
		});
		writeJson(importedRoot.resultPath, {
			state: "partial",
			success: false,
			summary: "Required file-only output was not produced: report.md",
			results: [{ agent: "worker", output: "Required file-only output was not produced: report.md", error: "Required file-only output was not produced: report.md", success: false, effects: { fileMutation: { status: "observed", attempted: true, evidence: { source: "tracked-files", trackedOnly: true, cwd: tempDir, changedFiles: ["input.md"], attemptedMutation: true } } } }],
		});

		const result = await waitForImportedAsyncRoot(importedRoot, { pollIntervalMs: 1 });

		assert.equal(result.exitCode, 1);
		assert.equal(result.error, "Required file-only output was not produced: report.md");
		assert.equal(result.execution?.status, "partial");
		assert.deepEqual(result.effects?.fileMutation?.evidence?.changedFiles, ["input.md"]);
	});

	it("fails a partial root that never produced a result file", async () => {
		const importedRoot = root();
		const effects = { fileMutation: { status: "observed", attempted: true, evidence: { source: "tracked-files", trackedOnly: true, cwd: tempDir, changedFiles: ["input.md"], attemptedMutation: true } } };
		writeJson(path.join(importedRoot.asyncDir, "status.json"), {
			runId: importedRoot.runId,
			mode: "single",
			state: "partial",
			startedAt: 1,
			error: "Required file-only output was not produced: report.md",
			steps: [{ agent: "worker", status: "failed", activityState: "needs_attention", error: "Required file-only output was not produced: report.md", effects }],
		});

		const result = await waitForImportedAsyncRoot(importedRoot, {
			pollIntervalMs: 1,
			terminalResultGraceMs: 0,
		});

		assert.equal(result.exitCode, 1);
		assert.equal(result.error, "Required file-only output was not produced: report.md");
		assert.equal(result.execution?.status, "partial");
		assert.deepEqual(result.effects?.fileMutation?.evidence?.changedFiles, ["input.md"]);
	});

	for (const fixture of [
		{ name: "terminal root", status: { mode: "single", state: "complete" } },
		{ name: "terminal workflow-owned single", status: { mode: "single", state: "complete", parentWorkflowRunId: "workflow-parent" } },
		{ name: "running workflow-owned single with unavailable root proof", status: {
			mode: "single", state: "running", parentWorkflowRunId: "workflow-parent",
			processTerminal: { version: 1, runId: "root-run", runnerProcessInstanceId: "runner-instance", state: "unknown", reason: "runner-candidate-missing" },
		} },
		{ name: "selected child of running workflow-owned parallel root", index: 1, status: { mode: "parallel", state: "running", parentWorkflowRunId: "workflow-parent" } },
	]) it(`fails closed without a result for ${fixture.name}`, async () => {
		const importedRoot = root("root-run", fixture.index ?? 0);
		writeJson(path.join(importedRoot.asyncDir, "status.json"), {
			runId: importedRoot.runId,
			...fixture.status,
			startedAt: 1,
			steps: [...(fixture.index ? [{ agent: "first", status: "running" }] : []), { agent: "worker", status: "complete" }],
		});

		const result = await waitForImportedAsyncRoot(importedRoot, {
			pollIntervalMs: 1,
			terminalResultGraceMs: 0,
		});

		assert.equal(result.agent, "worker");
		assert.equal(result.exitCode, 1);
		assert.match(result.error ?? "", /ended without a result file/);
		assert.equal(result.importedPublication, undefined);
	});

	it("stops waiting when the parent timeout aborts an attached root", async () => {
		const importedRoot = root();
		writeJson(path.join(importedRoot.asyncDir, "status.json"), {
			runId: importedRoot.runId,
			mode: "single",
			state: "running",
			startedAt: 1,
			steps: [{ agent: "worker", status: "running" }],
		});
		let timedOut = false;
		const waiting = waitForImportedAsyncRoot(importedRoot, {
			pollIntervalMs: 1,
			shouldAbort: () => timedOut,
			timeoutMessage: "parent timed out",
		});
		setTimeout(() => {
			timedOut = true;
		}, 10);

		const result = await waiting;

		assert.equal(result.exitCode, 1);
		assert.equal(result.timedOut, true);
		assert.equal(result.error, "parent timed out");
		assert.equal(result.output, "parent timed out");
		assert.equal(result.importedPublication, undefined);
	});

	it("imports per-model usage and drops malformed attribution entries", async () => {
		const importedRoot = root();
		const modelUsage = {
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 100,
				output: 50,
				cacheRead: 25,
				cacheWrite: 5,
				totalTokens: 180,
				cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0.004, total: 0.01 },
			},
		};
		writeJson(path.join(importedRoot.asyncDir, "status.json"), {
			runId: importedRoot.runId,
			mode: "single",
			state: "complete",
			startedAt: 1,
			steps: [{ agent: "worker", status: "complete" }],
		});
		writeJson(importedRoot.resultPath, {
			state: "complete",
			success: true,
			results: [{
				agent: "worker",
				output: "root output",
				success: true,
				modelUsage: [
					modelUsage,
					{ provider: "broken", model: "missing-usage" },
					{ provider: "", model: "no-provider", usage: modelUsage.usage },
				],
			}],
		});

		const result = await waitForImportedAsyncRoot(importedRoot, { pollIntervalMs: 1 });

		assert.deepEqual(result.modelUsage, [modelUsage]);
	});
});
