import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fsModule from "node:fs";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { handleMissionAction } from "../../src/missions/actions.ts";
import { prepareMissionLaunch, syncMissionFromAsyncCompletion, writeMissionAsyncBinding } from "../../src/missions/lifecycle.ts";
import {
	createMission,
	listGlobalMissions,
	listMissions,
	readMission,
	resolveMissionStoreLocation,
	updateMission,
} from "../../src/missions/store.ts";
import { createMissionWorkflowState, MISSION_STATE_MAX_BYTES, missionStatePath } from "../../src/missions/workflow-state.ts";

function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-missions-"));
	const projectRoot = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(projectRoot, { recursive: true });
	const location = resolveMissionStoreLocation({ projectRoot, agentDir });
	return { root, projectRoot, agentDir, location };
}

// The real project sits one level deeper than the link, so "../x" names different
// directories when resolved from each path.
function symlinkedFixture() {
	// .native also expands Windows 8.3 short names (RUNNER~1), matching the store's canonical root.
	const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-missions-")));
	const realRoot = path.join(root, "physical", "project");
	const linkRoot = path.join(root, "link");
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(realRoot, { recursive: true });
	fs.symlinkSync(realRoot, linkRoot, process.platform === "win32" ? "junction" : "dir");
	return { root, realRoot, linkRoot, agentDir };
}

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fs.existsSync(filePath)) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out waiting for ${filePath} after ${timeoutMs} ms`);
}

// Runs `change` once, just before `method` first reads `target` or renames a file onto it.
function interleaveAt(method: "readFileSync" | "renameSync", target: string, change: () => void): () => void {
	const original = fsModule[method];
	let done = false;
	(fsModule as unknown as Record<string, unknown>)[method] = function (this: unknown, ...args: unknown[]) {
		if (!done && String(args[method === "renameSync" ? 1 : 0]) === target) {
			done = true;
			change();
		}
		return (original as (...input: unknown[]) => unknown).apply(this, args);
	};
	syncBuiltinESMExports();
	return () => {
		(fsModule as unknown as Record<string, unknown>)[method] = original;
		syncBuiltinESMExports();
	};
}

describe("mission store", () => {
	it("stores default missions outside the project and preserves configured project storage", () => {
		const test = fixture();
		try {
			assert.equal(path.relative(test.projectRoot, test.location.missionDir).startsWith(".."), true);
			assert.equal(test.location.missionDir.startsWith(path.join(test.agentDir, "missions", "projects")), true);
			assert.equal(
				resolveMissionStoreLocation({ projectRoot: test.projectRoot, agentDir: test.agentDir, config: { directory: ".pi/subagents/missions" } }).missionDir,
				path.join(test.projectRoot, ".pi/subagents", "missions"),
			);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("finds a mission through a symlinked project root and its real path", () => {
		const test = symlinkedFixture();
		// prepareMissionLaunch takes no agentDir, so point the default at the fixture.
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = test.agentDir;
		try {
			for (const [from, to] of [[test.realRoot, test.linkRoot], [test.linkRoot, test.realRoot]]) {
				const created = handleMissionAction("mission.create", { mission: { title: "Linked", objective: "Find me" } }, { cwd: from, agentDir: test.agentDir });
				const missionId = created.details?.missionId;
				assert.ok(missionId);
				const ctx = { cwd: to, agentDir: test.agentDir };
				assert.equal(handleMissionAction("mission.show", { missionId }, ctx).details?.mission?.id, missionId);
				assert.equal(prepareMissionLaunch({ projectRoot: to, params: { missionId } })?.missionId, missionId);
			}
			const missingRoot = path.join(test.realRoot, "not", "created");
			const beforeCreate = resolveMissionStoreLocation({ projectRoot: path.join(test.linkRoot, "not", "created"), agentDir: test.agentDir });
			assert.equal(beforeCreate.projectRoot, missingRoot);
			fs.mkdirSync(missingRoot, { recursive: true });
			assert.equal(resolveMissionStoreLocation({ projectRoot: missingRoot, agentDir: test.agentDir }).missionDir, beforeCreate.missionDir);
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("reports a project root it cannot resolve instead of guessing a store", { skip: process.platform === "win32" ? "symlink loops need privileges on Windows" : undefined }, () => {
		const test = symlinkedFixture();
		try {
			const loop = path.join(test.root, "loop");
			fs.symlinkSync(loop, loop);
			assert.throws(() => resolveMissionStoreLocation({ projectRoot: path.join(loop, "project"), agentDir: test.agentDir }), { code: "ELOOP" });
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("expands configured relative paths against the project root as given", () => {
		const test = symlinkedFixture();
		try {
			const configured = resolveMissionStoreLocation({
				projectRoot: test.linkRoot,
				agentDir: test.agentDir,
				config: { directory: "../missions", globalIndexDir: "../index" },
			});
			assert.equal(configured.projectRoot, test.linkRoot);
			assert.equal(configured.missionDir, path.join(test.root, "missions"));
			assert.equal(configured.globalIndexDir, path.join(test.root, "index"));
			const indexOnly = resolveMissionStoreLocation({ projectRoot: test.linkRoot, agentDir: test.agentDir, config: { globalIndexDir: "../index" } });
			assert.equal(indexOnly.globalIndexDir, path.join(test.root, "index"));
			assert.equal(indexOnly.missionDir, resolveMissionStoreLocation({ projectRoot: test.realRoot, agentDir: test.agentDir }).missionDir);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("finds a mission through a differently cased project root on a case-insensitive filesystem", (t) => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-missions-")));
		try {
			const upper = path.join(root, "Project");
			const lower = path.join(root, "project");
			fs.mkdirSync(upper);
			if (!fs.existsSync(lower)) {
				t.skip("case-sensitive filesystem");
				return;
			}
			const agentDir = path.join(root, "agent");
			const created = handleMissionAction("mission.create", { mission: { title: "Cased", objective: "Find me" } }, { cwd: upper, agentDir });
			const missionId = created.details?.missionId;
			assert.ok(missionId);
			assert.equal(handleMissionAction("mission.show", { missionId }, { cwd: lower, agentDir }).details?.mission?.id, missionId);
			assert.equal(resolveMissionStoreLocation({ projectRoot: lower, agentDir }).missionDir, resolveMissionStoreLocation({ projectRoot: upper, agentDir }).missionDir);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("creates, reads, updates, lists, and globally indexes project missions", () => {
		const test = fixture();
		try {
			const created = createMission(test.location, {
				title: "Ship durable missions",
				objective: "Make delegated work resumable",
				labels: ["phase-1"],
			});
			const updated = updateMission(test.location, created.id, {
				status: "active",
				summary: "Implementation started",
				addRuns: [
					{ runId: "run-1", mode: "single", status: "running" },
					{ runId: "workflow-1", mode: "workflow", status: "completed" },
				],
				addArtifacts: [{ kind: "status", path: path.join(test.root, "status.json") }],
				addReceipts: [{ kind: "pull_request", status: "ready", title: "PR 733", url: "https://github.com/example/repo/pull/733" }],
				addDecisions: [{ title: "Choose release window", options: ["now", "later"] }],
			});

			assert.equal(readMission(test.location, created.id).status, "needs_decision");
			assert.equal(updated.runs[0]?.runId, "run-1");
			assert.equal(readMission(test.location, created.id).runs[1]?.mode, "workflow");
			assert.equal(updated.decisions[0]?.status, "open");
			assert.equal(updated.receipts[0]?.url, "https://github.com/example/repo/pull/733");
			const receiptUpdated = updateMission(test.location, created.id, {
				addReceipts: [{ kind: "pull_request", status: "succeeded", title: "PR 733", url: "https://github.com/example/repo/pull/733" }],
			});
			assert.equal(receiptUpdated.receipts[0]?.status, "succeeded");
			assert.equal(receiptUpdated.receipts[0]?.createdAt, updated.receipts[0]?.createdAt);
			assert.deepEqual(listMissions(test.location).records.map((record) => record.id), [created.id]);
			const global = listGlobalMissions(test.location.globalIndexDir);
			assert.equal(global.entries[0]?.missionId, created.id);
			assert.equal(global.entries[0]?.stale, false);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("persists workflow child attempts and projects their latest heartbeat", () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, { title: "Dispatch ledger", objective: "Track workflow children", status: "active" });
			updateMission(test.location, mission.id, {
				upsertWorkflowChildren: [{
					workflowRunId: "workflow-1",
					key: "review",
					status: "running",
					agent: "reviewer",
					task: "Review the diff",
					phase: "review",
					sessionPath: "/tmp/review.jsonl",
					heartbeat: { status: "running", phase: "review" },
				}],
			}, new Date("2026-08-11T10:00:00.000Z"));
			const completed = updateMission(test.location, mission.id, {
				upsertWorkflowChildren: [{
					workflowRunId: "workflow-1",
					key: "review",
					status: "completed",
					runId: "child-1",
					completedAt: "2026-08-11T10:05:00.000Z",
					artifactPaths: ["/tmp/review.md"],
					heartbeat: { status: "completed", phase: "review" },
				}],
			}, new Date("2026-08-11T10:05:00.000Z"));

			assert.equal(completed.workflowChildren.length, 1);
			assert.deepEqual(completed.workflowChildren[0], {
				workflowRunId: "workflow-1",
				key: "review",
				status: "completed",
				startedAt: "2026-08-11T10:00:00.000Z",
				updatedAt: "2026-08-11T10:05:00.000Z",
				runId: "child-1",
				agent: "reviewer",
				task: "Review the diff",
				phase: "review",
				completedAt: "2026-08-11T10:05:00.000Z",
				sessionPath: "/tmp/review.jsonl",
				artifactPaths: ["/tmp/review.md"],
				heartbeat: { status: "completed", phase: "review", updatedAt: "2026-08-11T10:05:00.000Z" },
			});
			const shown = handleMissionAction("mission.show", { missionId: mission.id }, { cwd: test.projectRoot, agentDir: test.agentDir });
			assert.match(shown.content[0]?.type === "text" ? shown.content[0].text : "", /review \(child-1\): completed — reviewer \[review\]; updated .*; heartbeat completed\/review at/);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("refreshes a running workflow child's updatedAt from its linked async run status", () => {
		const test = fixture();
		try {
			const asyncRoot = path.join(test.root, "async-runs");
			const workflowDir = path.join(asyncRoot, "workflow-1");
			const childDir = path.join(asyncRoot, "child-1");
			fs.mkdirSync(workflowDir, { recursive: true });
			fs.mkdirSync(childDir, { recursive: true });
			const mission = createMission(test.location, { title: "Live dispatch ledger", objective: "Track running workflow children", status: "active" });
			updateMission(test.location, mission.id, {
				addRuns: [{ runId: "workflow-1", mode: "workflow", status: "running", asyncDir: workflowDir }],
				upsertWorkflowChildren: [{
					workflowRunId: "workflow-1",
					key: "review",
					status: "running",
					agent: "reviewer",
					phase: "review",
					heartbeat: { status: "running", phase: "review", message: "started" },
				}],
			}, new Date("2026-08-11T10:00:00.000Z"));
			fs.writeFileSync(path.join(workflowDir, "status.json"), JSON.stringify({
				state: "running",
				steps: [{ workflowKey: "review", runId: "child-1", status: "running", lastActivityAt: Date.parse("2026-08-11T10:04:00.000Z") }],
			}));
			fs.writeFileSync(path.join(childDir, "status.json"), JSON.stringify({
				state: "running",
				lastActivityAt: Date.parse("2026-08-11T10:06:00.000Z"),
				steps: [{ status: "running", lastActivityAt: Date.parse("2026-08-11T10:06:00.000Z") }],
			}));

			const shown = handleMissionAction("mission.show", { missionId: mission.id }, { cwd: test.projectRoot, agentDir: test.agentDir });
			const text = shown.content[0]?.type === "text" ? shown.content[0].text : "";
			assert.match(text, /review \(child-1\): running — reviewer \[review\]; updated 2026-08-11T10:06:00\.000Z; heartbeat running\/review at 2026-08-11T10:06:00\.000Z/);
			const child = shown.details?.mission?.workflowChildren?.[0];
			assert.equal(child?.runId, "child-1");
			assert.equal(child?.updatedAt, "2026-08-11T10:06:00.000Z");
			assert.equal(child?.heartbeat?.updatedAt, "2026-08-11T10:06:00.000Z");
			assert.equal(child?.heartbeat?.message, "started");
			const persisted = readMission(test.location, mission.id).workflowChildren[0];
			assert.equal(persisted?.updatedAt, "2026-08-11T10:06:00.000Z");
			assert.equal(persisted?.runId, "child-1");

			// A later read with an older status timestamp must not move the projection backwards.
			fs.writeFileSync(path.join(childDir, "status.json"), JSON.stringify({
				state: "running",
				lastActivityAt: Date.parse("2026-08-11T10:05:00.000Z"),
			}));
			handleMissionAction("mission.show", { missionId: mission.id }, { cwd: test.projectRoot, agentDir: test.agentDir });
			assert.equal(readMission(test.location, mission.id).workflowChildren[0]?.updatedAt, "2026-08-11T10:06:00.000Z");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("refreshes a paused workflow child and rejects unsafe child run ids", () => {
		const test = fixture();
		try {
			const asyncRoot = path.join(test.root, "async-runs");
			const workflowDir = path.join(asyncRoot, "workflow-1");
			const pausedDir = path.join(asyncRoot, "child-1");
			const dotsEscapeDir = path.join(test.root, "escape");
			const slashEscapeDir = path.join(asyncRoot, "sub", "escape");
			const dotSelfPath = path.join(asyncRoot, "status.json");
			for (const dir of [workflowDir, pausedDir, dotsEscapeDir, slashEscapeDir]) fs.mkdirSync(dir, { recursive: true });
			const mission = createMission(test.location, { title: "Paused dispatch ledger", objective: "Track paused workflow children", status: "active" });
			updateMission(test.location, mission.id, {
				addRuns: [{ runId: "workflow-1", mode: "workflow", status: "running", asyncDir: workflowDir }],
				upsertWorkflowChildren: [
					{ workflowRunId: "workflow-1", key: "paused-child", status: "paused", runId: "child-1" },
					{ workflowRunId: "workflow-1", key: "dots-child", status: "running", runId: "../escape" },
					{ workflowRunId: "workflow-1", key: "slash-child", status: "running", runId: "sub/escape" },
					{ workflowRunId: "workflow-1", key: "dot-child", status: "running", runId: "." },
				],
			}, new Date("2026-08-11T10:00:00.000Z"));
			fs.writeFileSync(path.join(pausedDir, "status.json"), JSON.stringify({ state: "paused", lastActivityAt: Date.parse("2026-08-11T10:05:00.000Z") }));
			fs.writeFileSync(path.join(dotsEscapeDir, "status.json"), JSON.stringify({ state: "running", lastActivityAt: Date.parse("2026-08-11T10:09:00.000Z") }));
			fs.writeFileSync(path.join(slashEscapeDir, "status.json"), JSON.stringify({ state: "running", lastActivityAt: Date.parse("2026-08-11T10:09:00.000Z") }));
			fs.writeFileSync(dotSelfPath, JSON.stringify({ state: "running", lastActivityAt: Date.parse("2026-08-11T10:09:00.000Z") }));

			handleMissionAction("mission.show", { missionId: mission.id }, { cwd: test.projectRoot, agentDir: test.agentDir });
			const children = readMission(test.location, mission.id).workflowChildren;
			assert.equal(children.find((child) => child.key === "paused-child")?.updatedAt, "2026-08-11T10:05:00.000Z");
			assert.equal(children.find((child) => child.key === "dots-child")?.updatedAt, "2026-08-11T10:00:00.000Z");
			assert.equal(children.find((child) => child.key === "slash-child")?.updatedAt, "2026-08-11T10:00:00.000Z");
			assert.equal(children.find((child) => child.key === "dot-child")?.updatedAt, "2026-08-11T10:00:00.000Z");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("applies workflow activity updates without overwriting newer terminal state or decreasing timestamps", () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, { title: "Activity merge ledger", objective: "Keep terminal child state", status: "active" });
			updateMission(test.location, mission.id, {
				upsertWorkflowChildren: [{
					workflowRunId: "workflow-1",
					key: "review",
					status: "running",
					heartbeat: { status: "running", phase: "review", message: "started" },
				}],
			}, new Date("2026-08-11T10:00:00.000Z"));
			updateMission(test.location, mission.id, {
				upsertWorkflowChildren: [{
					workflowRunId: "workflow-1",
					key: "review",
					status: "completed",
					heartbeat: { status: "completed", phase: "review", message: "done" },
				}],
			}, new Date("2026-08-11T10:07:00.000Z"));
			updateMission(test.location, mission.id, {
				upsertWorkflowChildren: [{
					workflowRunId: "workflow-1",
					key: "review",
					status: "running",
					activityOnly: true,
					updatedAt: "2026-08-11T10:06:00.000Z",
				}],
			}, new Date("2026-08-11T10:08:00.000Z"));
			const completed = readMission(test.location, mission.id).workflowChildren[0]!;
			assert.equal(completed.status, "completed");
			assert.equal(completed.heartbeat?.status, "completed");
			assert.equal(completed.updatedAt, "2026-08-11T10:07:00.000Z");
			assert.equal(completed.heartbeat?.updatedAt, "2026-08-11T10:07:00.000Z");

			const active = createMission(test.location, { title: "Active merge ledger", objective: "Keep active timestamps monotonic", status: "active" });
			updateMission(test.location, active.id, {
				upsertWorkflowChildren: [{ workflowRunId: "workflow-1", key: "review", status: "running" }],
			}, new Date("2026-08-11T10:00:00.000Z"));
			for (const [activityAt, expected] of [["2026-08-11T10:05:00.000Z", "2026-08-11T10:05:00.000Z"], ["2026-08-11T10:04:00.000Z", "2026-08-11T10:05:00.000Z"]] as const) {
				updateMission(test.location, active.id, {
					upsertWorkflowChildren: [{
						workflowRunId: "workflow-1",
						key: "review",
						status: "running",
						activityOnly: true,
						updatedAt: activityAt,
					}],
				}, new Date("2026-08-11T10:08:00.000Z"));
				assert.equal(readMission(test.location, active.id).workflowChildren[0]?.updatedAt, expected);
			}
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("reports malformed workflow status files once as mission warnings and ignores out-of-range times", () => {
		const test = fixture();
		try {
			const asyncRoot = path.join(test.root, "async-runs");
			const workflowDir = path.join(asyncRoot, "workflow-1");
			const childDir = path.join(asyncRoot, "child-1");
			const farChildDir = path.join(asyncRoot, "child-2");
			fs.mkdirSync(workflowDir, { recursive: true });
			fs.mkdirSync(childDir, { recursive: true });
			fs.mkdirSync(farChildDir, { recursive: true });
			const mission = createMission(test.location, { title: "Broken status ledger", objective: "Surface read errors", status: "active" });
			updateMission(test.location, mission.id, {
				addRuns: [{ runId: "workflow-1", mode: "workflow", status: "running", asyncDir: workflowDir }],
				upsertWorkflowChildren: [
					{ workflowRunId: "workflow-1", key: "review", status: "running", runId: "child-1" },
					{ workflowRunId: "workflow-1", key: "far", status: "running", runId: "child-2" },
				],
			}, new Date("2026-08-11T10:00:00.000Z"));
			const workflowStatusPath = path.join(workflowDir, "status.json");
			fs.writeFileSync(workflowStatusPath, "{not-json", "utf-8");
			const childStatusPath = path.join(childDir, "status.json");
			fs.writeFileSync(childStatusPath, "{not-json", "utf-8");
			fs.writeFileSync(path.join(farChildDir, "status.json"), JSON.stringify({ state: "running", lastActivityAt: 1e20 }));
			const shown = handleMissionAction("mission.show", { missionId: mission.id }, { cwd: test.projectRoot, agentDir: test.agentDir });
			const text = shown.content[0]?.type === "text" ? shown.content[0].text : "";
			assert.equal(text.split(`'${workflowStatusPath}'`).length, 2);
			assert.ok(text.includes(`Warning: Failed to read linked run status '${workflowStatusPath}'`));
			assert.equal(text.split(`Warning: Failed to read linked run status '${childStatusPath}'`).length, 2);
			assert.equal(readMission(test.location, mission.id).workflowChildren.find((child) => child.key === "far")?.updatedAt, "2026-08-11T10:00:00.000Z");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("follows a retried workflow child's current run id", () => {
		const test = fixture();
		try {
			const asyncRoot = path.join(test.root, "async-runs");
			const workflowDir = path.join(asyncRoot, "workflow-1");
			const oldChildDir = path.join(asyncRoot, "old-child");
			const newChildDir = path.join(asyncRoot, "new-child");
			for (const dir of [workflowDir, oldChildDir, newChildDir]) fs.mkdirSync(dir, { recursive: true });
			const mission = createMission(test.location, { title: "Retry ledger", objective: "Track the retried child run", status: "active" });
			updateMission(test.location, mission.id, {
				addRuns: [{ runId: "workflow-1", mode: "workflow", status: "running", asyncDir: workflowDir }],
				upsertWorkflowChildren: [{ workflowRunId: "workflow-1", key: "review", status: "running", runId: "old-child" }],
			}, new Date("2026-08-11T10:00:00.000Z"));
			fs.writeFileSync(path.join(workflowDir, "status.json"), JSON.stringify({
				state: "running",
				steps: [{ workflowKey: "review", runId: "new-child", status: "running", lastActivityAt: Date.parse("2026-08-11T10:05:00.000Z") }],
			}));
			fs.writeFileSync(path.join(oldChildDir, "status.json"), JSON.stringify({
				state: "running",
				lastActivityAt: Date.parse("2026-08-11T10:02:00.000Z"),
			}));
			fs.writeFileSync(path.join(newChildDir, "status.json"), JSON.stringify({
				state: "running",
				lastActivityAt: Date.parse("2026-08-11T10:06:00.000Z"),
			}));

			const shown = handleMissionAction("mission.show", { missionId: mission.id }, { cwd: test.projectRoot, agentDir: test.agentDir });
			const text = shown.content[0]?.type === "text" ? shown.content[0].text : "";
			assert.match(text, /review \(new-child\): running/);
			const persisted = readMission(test.location, mission.id).workflowChildren[0]!;
			assert.equal(persisted.runId, "new-child");
			assert.equal(persisted.updatedAt, "2026-08-11T10:06:00.000Z");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("gates a mission on open decisions and resolves them explicitly", () => {
		const test = fixture();
		try {
			const ctx = { cwd: test.projectRoot, agentDir: test.agentDir };
			const mission = createMission(test.location, { title: "Decision gate", objective: "Wait for owner", status: "active" });
			const pending = handleMissionAction("mission.update", {
				missionId: mission.id,
				missionUpdate: { decisions: [{ title: "Choose release window", options: ["now", "later"], recommendation: "later" }] },
			}, ctx);
			const decisionId = pending.details?.mission?.decisions[0]?.id;
			assert.ok(decisionId);
			assert.equal(pending.details?.mission?.status, "needs_decision");
			assert.match(handleMissionAction("mission.list", {}, ctx).content[0]?.type === "text" ? handleMissionAction("mission.list", {}, ctx).content[0].text : "", /decisions: 1 open, 0 resolved/);

			const refreshed = updateMission(test.location, mission.id, {
				status: "active",
				addRuns: [{ runId: "run-1", mode: "single", status: "running" }],
			});
			assert.equal(refreshed.status, "needs_decision");

			const resolved = handleMissionAction("mission.resolve-decision", { missionId: mission.id, id: decisionId, summary: "Release later" }, ctx);
			assert.equal(resolved.details?.mission?.status, "active");
			assert.equal(resolved.details?.mission?.decisions[0]?.status, "resolved");
			assert.equal(resolved.details?.mission?.decisions[0]?.resolution, "Release later");
			assert.match(resolved.content[0]?.type === "text" ? resolved.content[0].text : "", /resolved — Choose release window; resolution: Release later/);
			assert.throws(() => handleMissionAction("mission.resolve-decision", { missionId: mission.id, id: decisionId, summary: "Again" }, ctx), /already resolved/);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("keeps planned and waiting missions in their lifecycle state while decisions are resolved", () => {
		const test = fixture();
		try {
			for (const status of ["planned", "waiting"] as const) {
				const mission = createMission(test.location, { title: `${status} decision`, objective: "Keep state", status });
				const pending = updateMission(test.location, mission.id, { addDecisions: [{ title: "Choose next step" }] });
				const decisionId = pending.decisions[0]?.id;
				assert.ok(decisionId);
				assert.equal(pending.status, status);

				const resolved = updateMission(test.location, mission.id, { resolveDecision: { id: decisionId, resolution: "Later" } });
				assert.equal(resolved.status, status);
				assert.equal(resolved.decisions[0]?.status, "resolved");
			}
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("persists bounded workflow state and reads its file once per workflow", () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, { title: "Stateful mission", objective: "Keep workflow state" });
			const state = createMissionWorkflowState(test.location, mission.id);
			assert.equal(state.get("missing"), undefined);
			fs.mkdirSync(path.dirname(state.path), { recursive: true });
			fs.writeFileSync(state.path, JSON.stringify({ external: true }), "utf-8");
			assert.equal(state.get("external"), undefined);

			const nextWorkflow = createMissionWorkflowState(test.location, mission.id);
			assert.equal(nextWorkflow.get("external"), true);
			nextWorkflow.set("review.stage", { count: 2 });
			const concurrentWorkflow = createMissionWorkflowState(test.location, mission.id);
			assert.deepEqual(concurrentWorkflow.get("review.stage"), { count: 2 });
			nextWorkflow.set("approved", false);
			concurrentWorkflow.set("reviewer", "ready");
			assert.deepEqual(JSON.parse(fs.readFileSync(missionStatePath(test.location, mission.id), "utf-8")), {
				external: true,
				"review.stage": { count: 2 },
				approved: false,
				reviewer: "ready",
			});
			assert.throws(() => nextWorkflow.set("bad key", true), /state key must be 1-128 characters/);
			assert.throws(() => nextWorkflow.set("too-large", "x".repeat(MISSION_STATE_MAX_BYTES)), /256 KiB limit/);
			assert.equal(nextWorkflow.get("too-large"), undefined);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("serializes workflow state writes behind the state-file lock", async () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, { title: "Locked state", objective: "Serialize state writes" });
			const statePath = missionStatePath(test.location, mission.id);
			fs.mkdirSync(path.dirname(statePath), { recursive: true });
			fs.writeFileSync(statePath, JSON.stringify({ external: true }, null, 2), "utf-8");
			const lockPath = `${statePath}.lock`;
			const readyPath = path.join(test.root, "writer-ready");
			fs.mkdirSync(lockPath);
			const script = `
				import * as fs from "node:fs";
				import { createMissionWorkflowState } from "./src/missions/workflow-state.ts";
				const location = JSON.parse(process.env.MISSION_LOCATION);
				fs.writeFileSync(process.env.READY_FILE, "ready", "utf-8");
				createMissionWorkflowState(location, process.env.MISSION_ID).set("reviewer", "ready");
			`;
			const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], {
				cwd: process.cwd(),
				env: { ...process.env, MISSION_LOCATION: JSON.stringify(test.location), MISSION_ID: mission.id, READY_FILE: readyPath },
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stderr = "";
			child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
			await waitForFile(readyPath);
			fs.writeFileSync(statePath, JSON.stringify({ external: true, approved: false }, null, 2), "utf-8");
			fs.rmSync(lockPath, { recursive: true, force: true });
			const exit = await Promise.race([
				new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on("exit", (code, signal) => resolve({ code, signal }))),
				new Promise<{ code: "timeout"; signal: null }>((resolve) => setTimeout(() => { child.kill(); resolve({ code: "timeout", signal: null }); }, 5_000)),
			]);
			assert.deepEqual(exit, { code: 0, signal: null }, stderr);
			assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf-8")), {
				external: true,
				approved: false,
				reviewer: "ready",
			});
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("recovers abandoned workflow state locks", () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, { title: "Stale lock", objective: "Recover state writes" });
			const state = createMissionWorkflowState(test.location, mission.id);
			const lockPath = `${state.path}.lock`;
			fs.mkdirSync(lockPath, { recursive: true });
			const staleAt = new Date(Date.now() - 120_000);
			fs.utimesSync(lockPath, staleAt, staleAt);

			state.set("reviewer", "ready");

			assert.equal(fs.existsSync(lockPath), false);
			assert.deepEqual(JSON.parse(fs.readFileSync(state.path, "utf-8")), { reviewer: "ready" });
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("recovers abandoned workflow state locks even when the owner pid was reused", () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, { title: "Reused pid", objective: "Recover by lock age" });
			const state = createMissionWorkflowState(test.location, mission.id);
			const lockPath = `${state.path}.lock`;
			fs.mkdirSync(lockPath, { recursive: true });
			fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, token: "abandoned", createdAt: Date.now(), processKey: "stale-process" }), "utf-8");

			state.set("reviewer", "ready");

			assert.equal(fs.existsSync(lockPath), false);
			assert.deepEqual(JSON.parse(fs.readFileSync(state.path, "utf-8")), { reviewer: "ready" });
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("does not reclaim a live replacement owner after observing a reused pid identity", () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, { title: "Replacement owner", objective: "Keep a reused pid lock safe" });
			const statePath = missionStatePath(test.location, mission.id);
			const lockPath = `${statePath}.lock`;
			const ownerPath = path.join(lockPath, "owner.json");
			const reusedPid = process.pid + 100_000;
			const replacementOwner = { pid: reusedPid, token: "replacement", createdAt: Date.now(), processKey: "replacement-process" };
			fs.mkdirSync(lockPath, { recursive: true });
			fs.writeFileSync(ownerPath, JSON.stringify({ pid: reusedPid, token: "old", createdAt: Date.now(), processKey: "old-process" }), "utf-8");

			let currentIdentity = "old-process";
			const state = createMissionWorkflowState(test.location, mission.id, {
				isProcessAlive: (pid) => pid === reusedPid,
				getProcessStartKey: (pid) => pid === reusedPid ? currentIdentity : "current-process",
				retryDelaysMs: [],
			});

			assert.throws(() => state.set("reviewer", "ready"), /Timed out acquiring mission state lock/);
			fs.writeFileSync(ownerPath, JSON.stringify(replacementOwner), "utf-8");
			currentIdentity = "replacement-process";
			assert.throws(() => state.set("reviewer", "ready"), /Timed out acquiring mission state lock/);
			assert.deepEqual(JSON.parse(fs.readFileSync(ownerPath, "utf-8")), replacementOwner);
			assert.equal(fs.existsSync(statePath), false);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("serializes competing abandoned-lock recovery", async () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, { title: "Competing stale lock", objective: "Recover once" });
			const statePath = missionStatePath(test.location, mission.id);
			fs.mkdirSync(path.dirname(statePath), { recursive: true });
			fs.writeFileSync(statePath, JSON.stringify({ external: true }, null, 2), "utf-8");
			const lockPath = `${statePath}.lock`;
			fs.mkdirSync(lockPath, { recursive: true });
			const staleAt = new Date(Date.now() - 120_000);
			fs.utimesSync(lockPath, staleAt, staleAt);
			const script = `
				import { createMissionWorkflowState } from "./src/missions/workflow-state.ts";
				const location = JSON.parse(process.env.MISSION_LOCATION);
				createMissionWorkflowState(location, process.env.MISSION_ID).set(process.env.STATE_KEY, process.env.STATE_VALUE);
			`;
			const spawnWriter = (key: string, value: string) => {
				let stderr = "";
				const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], {
					cwd: process.cwd(),
					env: { ...process.env, MISSION_LOCATION: JSON.stringify(test.location), MISSION_ID: mission.id, STATE_KEY: key, STATE_VALUE: value },
					stdio: ["ignore", "pipe", "pipe"],
				});
				child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
				return new Promise<void>((resolve, reject) => {
					// On Windows each writer cold-starts Node and spawns powershell.exe for lock process identity, so 5s was too short under CI load.
					const timeout = setTimeout(() => { child.kill(); reject(new Error(`${key} writer timed out`)); }, 20_000);
					child.on("exit", (code, signal) => {
						clearTimeout(timeout);
						if (code === 0 && signal === null) resolve();
						else reject(new Error(`${key} writer failed with code ${code} signal ${signal}: ${stderr}`));
					});
				});
			};

			await Promise.all([spawnWriter("reviewer", "ready"), spawnWriter("approved", "false")]);

			assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf-8")), {
				external: true,
				reviewer: "ready",
				approved: "false",
			});
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("loads older records that do not have receipts", () => {
		const test = fixture();
		try {
			const created = createMission(test.location, { title: "Older record", objective: "Stay readable" });
			const recordPath = path.join(test.location.missionDir, `${created.id}.json`);
			const raw = JSON.parse(fs.readFileSync(recordPath, "utf-8")) as Record<string, unknown>;
			delete raw.receipts;
			fs.writeFileSync(recordPath, JSON.stringify(raw), "utf-8");

			const mission = readMission(test.location, created.id);
			assert.equal(mission.objective, "Stay readable");
			assert.equal(mission.goal, undefined);
			assert.deepEqual(mission.receipts, []);
			assert.deepEqual(mission.workflowChildren, []);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("skips corrupt records, removes missing pointers, and preserves parse-error pointers", () => {
		const test = fixture();
		try {
			const missing = createMission(test.location, { title: "Missing record", objective: "Heal its pointer" });
			const corrupt = createMission(test.location, { title: "Corrupt record", objective: "Keep evidence" });
			fs.writeFileSync(path.join(test.location.missionDir, "broken.json"), "{not json", "utf-8");
			assert.equal(listMissions(test.location).warnings.length, 1);

			fs.rmSync(path.join(test.location.missionDir, `${missing.id}.json`));
			fs.writeFileSync(path.join(test.location.missionDir, `${corrupt.id}.json`), "{not json", "utf-8");
			const global = listGlobalMissions(test.location.globalIndexDir);
			assert.equal(global.entries.length, 1);
			assert.equal(global.entries[0]?.missionId, corrupt.id);
			assert.equal(global.entries[0]?.stale, true);
			assert.match(global.warnings.join("\n"), /Removed stale global mission pointer/);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("prunes only the oldest terminal missions at the configured bound", () => {
		const test = fixture();
		const location = { ...test.location, retainTerminal: 1 };
		try {
			const oldest = createMission(location, { title: "Old terminal", objective: "Prune me" }, new Date("2026-01-01T00:00:00Z"));
			const newest = createMission(location, { title: "New terminal", objective: "Keep me" }, new Date("2026-01-02T00:00:00Z"));
			const active = createMission(location, { title: "Active", objective: "Never prune", status: "active" }, new Date("2026-01-03T00:00:00Z"));
			const planned = createMission(location, { title: "Planned", objective: "Never prune", status: "planned" }, new Date("2026-01-04T00:00:00Z"));
			updateMission(location, oldest.id, { status: "completed" }, new Date("2026-01-05T00:00:00Z"));
			updateMission(location, newest.id, { status: "failed" }, new Date("2026-01-06T00:00:00Z"));

			assert.throws(() => readMission(location, oldest.id), /was not found/);
			assert.equal(readMission(location, newest.id).status, "failed");
			assert.equal(readMission(location, active.id).status, "active");
			assert.equal(readMission(location, planned.id).status, "planned");
			assert.equal(listGlobalMissions(location.globalIndexDir).entries.some((entry) => entry.missionId === oldest.id), false);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("shows missions with warnings when linked run status is unreadable", () => {
		const test = fixture();
		try {
			const ctx = { cwd: test.projectRoot, agentDir: test.agentDir, currentSessionId: "session-1" };
			const created = handleMissionAction("mission.create", { mission: { title: "Unreadable status", objective: "Keep mission readable" } }, ctx);
			const missionId = created.details?.missionId;
			assert.ok(missionId);
			const asyncDir = path.join(test.root, "async-run");
			fs.mkdirSync(asyncDir, { recursive: true });
			handleMissionAction("mission.attach-run", { missionId, runId: "run-3", runMode: "single", runStatus: "running", dir: asyncDir }, ctx);
			fs.writeFileSync(path.join(asyncDir, "status.json"), "{not json", "utf-8");

			const shown = handleMissionAction("mission.show", { missionId }, ctx);

			assert.equal(shown.details?.mission?.runs[0]?.status, "running");
			assert.match(shown.content[0]?.type === "text" ? shown.content[0].text : "", /Warning: Failed to read linked run status/);
			assert.equal(shown.details?.missions?.warnings?.length, 1);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("fails a mission update that overlaps another writer instead of losing it", () => {
		const test = fixture();
		try {
			const ctx = { cwd: test.projectRoot, agentDir: test.agentDir };
			const mission = createMission(test.location, { title: "Two writers", objective: "Keep both updates", status: "active" });
			updateMission(test.location, mission.id, { upsertWorkflowChildren: [{ workflowRunId: "wf-1", key: "build", status: "running" }] });
			const recordPath = path.join(test.location.missionDir, `${mission.id}.json`);
			let concurrent: unknown;
			// Another writer updates the mission after this one read it and before its write lands.
			const restore = interleaveAt("renameSync", recordPath, () => {
				try {
					concurrent = handleMissionAction("mission.update", { missionId: mission.id, missionUpdate: { decisions: [{ title: "Ship it?" }] } }, ctx);
				} catch (error) {
					concurrent = error;
				}
			});
			try {
				updateMission(test.location, mission.id, { upsertWorkflowChildren: [{ workflowRunId: "wf-1", key: "build", status: "completed" }] });
			} finally {
				restore();
			}

			assert.ok(concurrent instanceof Error, "an update that overlaps another write must fail rather than report success");
			assert.match(concurrent.message, /Timed out waiting for another process to finish updating/);
			handleMissionAction("mission.update", { missionId: mission.id, missionUpdate: { decisions: [{ title: "Ship it?" }] } }, ctx);
			const final = readMission(test.location, mission.id);
			assert.equal(final.workflowChildren[0]?.status, "completed");
			assert.deepEqual(final.decisions.map((decision) => decision.title), ["Ship it?"]);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("keeps a completion recorded while mission.show reads a linked run's status", () => {
		const test = fixture();
		try {
			const ctx = { cwd: test.projectRoot, agentDir: test.agentDir };
			const mission = createMission(test.location, { title: "Finishing run", objective: "Keep its completion", status: "active" });
			const asyncDir = path.join(test.root, "async", "run-1");
			fs.mkdirSync(asyncDir, { recursive: true });
			const statusPath = path.join(asyncDir, "status.json");
			// The runner publishes its result before its final status, so status.json can still say running.
			fs.writeFileSync(statusPath, JSON.stringify({ runId: "run-1", mode: "single", state: "running", steps: [] }), "utf-8");
			writeMissionAsyncBinding(asyncDir, { missionId: mission.id, location: test.location, autoCreated: true });
			handleMissionAction("mission.attach-run", { missionId: mission.id, runId: "run-1", runMode: "single", runStatus: "active", dir: asyncDir }, ctx);
			const restore = interleaveAt("readFileSync", statusPath, () => {
				syncMissionFromAsyncCompletion({ runId: "run-1", asyncDir, mode: "single", state: "complete", success: true, totalTokens: { total: 40 } });
			});
			let shown: ReturnType<typeof handleMissionAction>;
			try {
				shown = handleMissionAction("mission.show", { missionId: mission.id }, ctx);
			} finally {
				restore();
			}

			const final = readMission(test.location, mission.id);
			assert.deepEqual(final.runs.map((run) => [run.status, run.usage?.tokens]), [["complete", 40]]);
			assert.equal(final.status, "completed");
			assert.equal(shown.details?.mission?.status, "completed");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("leaves the status to a review-required completion recorded while mission.show reads, and settles it on the next show", () => {
		const test = fixture();
		try {
			const ctx = { cwd: test.projectRoot, agentDir: test.agentDir };
			const mission = createMission(test.location, { title: "Two reviewed runs", objective: "Wait for review", status: "active" });
			const statusPath = (runId: string) => path.join(test.root, "async", runId, "status.json");
			for (const runId of ["run-1", "run-2"]) {
				const asyncDir = path.dirname(statusPath(runId));
				fs.mkdirSync(asyncDir, { recursive: true });
				writeMissionAsyncBinding(asyncDir, { missionId: mission.id, location: test.location, autoCreated: false });
				handleMissionAction("mission.attach-run", { missionId: mission.id, runId, runMode: "single", runStatus: "active", dir: asyncDir }, ctx);
			}
			fs.writeFileSync(statusPath("run-1"), JSON.stringify({ runId: "run-1", state: "running", steps: [] }), "utf-8");
			fs.writeFileSync(statusPath("run-2"), JSON.stringify({ runId: "run-2", state: "complete", steps: [] }), "utf-8");
			// run-1's result is recorded, needing review, after show read its still-running status.json.
			const restore = interleaveAt("readFileSync", statusPath("run-1"), () => {
				syncMissionFromAsyncCompletion({ runId: "run-1", asyncDir: path.dirname(statusPath("run-1")), mode: "single", state: "complete", success: true, results: [{ acceptance: { status: "review-required" } }] });
			});
			try {
				handleMissionAction("mission.show", { missionId: mission.id }, ctx);
			} finally {
				restore();
			}
			assert.equal(readMission(test.location, mission.id).status, "active", "the stale show decides nothing");

			fs.writeFileSync(statusPath("run-1"), JSON.stringify({ runId: "run-1", state: "complete", steps: [{ acceptance: { status: "review-required" } }] }), "utf-8");
			const shown = handleMissionAction("mission.show", { missionId: mission.id }, ctx);
			assert.deepEqual(shown.details?.mission?.runs.map((run) => run.status), ["complete", "complete"]);
			assert.equal(shown.details?.mission?.status, "waiting");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("keeps a close made while mission.show reads a linked run's status", () => {
		const test = fixture();
		try {
			const ctx = { cwd: test.projectRoot, agentDir: test.agentDir };
			const mission = createMission(test.location, { title: "Nightly sweep", objective: "Sweep", status: "active" });
			const asyncDir = path.join(test.root, "async", "run-1");
			fs.mkdirSync(asyncDir, { recursive: true });
			const statusPath = path.join(asyncDir, "status.json");
			fs.writeFileSync(statusPath, JSON.stringify({ runId: "run-1", mode: "workflow", state: "complete", steps: [] }), "utf-8");
			handleMissionAction("mission.attach-run", { missionId: mission.id, runId: "run-1", runMode: "workflow", runStatus: "running", dir: asyncDir }, ctx);
			const restore = interleaveAt("readFileSync", statusPath, () => {
				handleMissionAction("mission.close", { missionId: mission.id, missionStatus: "cancelled", summary: "Cancelled by the user" }, ctx);
			});
			let shown: ReturnType<typeof handleMissionAction>;
			try {
				shown = handleMissionAction("mission.show", { missionId: mission.id }, ctx);
			} finally {
				restore();
			}

			assert.equal(shown.details?.mission?.status, "cancelled");
			assert.equal(shown.details?.mission?.runs[0]?.status, "complete");
			const final = readMission(test.location, mission.id);
			assert.equal(final.status, "cancelled");
			assert.equal(final.summary, "Cancelled by the user");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("supports the mission management actions with structured details", () => {
		const test = fixture();
		try {
			const ctx = { cwd: test.projectRoot, agentDir: test.agentDir, currentSessionId: "session-1" };
			const created = handleMissionAction("mission.create", { mission: { title: "Action mission", objective: "Exercise actions" } }, ctx);
			const missionId = created.details?.missionId;
			assert.ok(missionId);
			const asyncDir = path.join(test.root, "async-run");
			fs.mkdirSync(asyncDir, { recursive: true });
			const attached = handleMissionAction("mission.attach-run", { missionId, runId: "run-2", runMode: "parallel", runStatus: "running", dir: asyncDir }, ctx);
			assert.equal(attached.details?.mission?.runs[0]?.runId, "run-2");
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ state: "complete" }), "utf-8");
			const shown = handleMissionAction("mission.show", { missionId }, ctx);
			assert.equal(shown.details?.mission?.status, "completed");
			assert.match(shown.content[0]?.type === "text" ? shown.content[0].text : "", new RegExp(`State: .*${missionId}[/\\\\]state\\.json`));
			assert.equal(shown.details?.mission?.runs[0]?.status, "complete");
			const receipt = handleMissionAction("mission.update", {
				missionId,
				missionUpdate: {
					receipts: [{ kind: "ci", status: "succeeded", title: "Unit tests", url: "https://github.com/example/repo/actions/runs/1", description: "All checks passed" }],
				},
			}, ctx);
			assert.equal(receipt.details?.mission?.receipts[0]?.status, "succeeded");
			assert.match(receipt.content[0]?.type === "text" ? receipt.content[0].text : "", /Delivery receipts:\n  ci \(succeeded\): Unit tests/);
			const updatedReceipt = handleMissionAction("mission.update", {
				missionId,
				missionUpdate: { receipts: [{ kind: "ci", status: "ready", title: "Unit tests", url: "https://github.com/example/repo/actions/runs/1" }] },
			}, ctx);
			assert.equal(updatedReceipt.details?.mission?.receipts.length, 1);
			assert.equal(updatedReceipt.details?.mission?.receipts[0]?.status, "ready");
			const closed = handleMissionAction("mission.close", { missionId, missionStatus: "completed", summary: "Done" }, ctx);
			assert.equal(closed.details?.mission?.status, "completed");
			const global = handleMissionAction("mission.list", { missionScope: "global" }, ctx);
			assert.equal(global.details?.missions?.globalEntries?.length, 1);
			assert.throws(() => handleMissionAction("mission.list", { missionScope: "everywhere" as "global" }, ctx), /missionScope/);
			assert.throws(() => handleMissionAction("mission.update", { missionId, missionUpdate: { unsupported: true } as never }, ctx), /unknown/);
			assert.throws(() => handleMissionAction("mission.update", { missionId, missionUpdate: { receipts: [{ kind: "ci", status: "ready", title: "Bad URL", url: "relative" }] } as never }, ctx), /absolute URL/);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});
});
