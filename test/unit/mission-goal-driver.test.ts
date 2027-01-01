import assert from "node:assert/strict";
import fsModule from "node:fs";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { handleMissionAction } from "../../src/missions/actions.ts";
import { collectGoalContinuationNotices } from "../../src/missions/goal-driver.ts";
import { syncMissionFromAsyncCompletion, writeMissionAsyncBinding } from "../../src/missions/lifecycle.ts";
import { createMission, missionRecordPath, readMission, resolveMissionStoreLocation, updateMission } from "../../src/missions/store.ts";
import { missionStatePath } from "../../src/missions/workflow-state.ts";
import type { RetainedChild } from "../../src/runs/background/retained-children.ts";

function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-goal-mission-"));
	const projectRoot = path.join(root, "project");
	fs.mkdirSync(projectRoot, { recursive: true });
	const location = resolveMissionStoreLocation({ projectRoot, agentDir: path.join(root, "agent") });
	return { root, projectRoot, location };
}

describe("goal mission continuation", () => {
	it("nudges from persisted state only while linked runs are idle and accounts their tokens", () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, {
				title: "Ship auth refresh",
				objective: "Implement and validate token refresh",
				goal: true,
				budget: { tokens: 100 },
				status: "active",
				ownerSessionId: "session-1",
			});
			fs.mkdirSync(path.dirname(missionStatePath(test.location, mission.id)), { recursive: true });
			fs.writeFileSync(missionStatePath(test.location, mission.id), JSON.stringify({ lanes: { review: { status: "ready", action: "Review the token refresh diff" } } }));

			const first = collectGoalContinuationNotices({ location: test.location, ownerSessionId: "session-1", retainedChildren: [], turnId: 1 });
			assert.equal(first.length, 1);
			assert.match(first[0]!.message, /Remaining budget: 100 tokens/);
			assert.match(first[0]!.message, /Next ready action: Review the token refresh diff/);

			const asyncDir = path.join(test.root, "run-1");
			fs.mkdirSync(asyncDir);
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ state: "running", totalTokens: { input: 10, output: 5, total: 15 } }));
			updateMission(test.location, mission.id, { addRuns: [{ runId: "workflow-1", mode: "workflow", asyncDir, status: "running" }] });
			assert.deepEqual(collectGoalContinuationNotices({ location: test.location, ownerSessionId: "session-1", retainedChildren: [], turnId: 2 }), []);

			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ state: "complete", totalTokens: { input: 25, output: 15, total: 40 } }));
			const resumed = collectGoalContinuationNotices({
				location: test.location,
				ownerSessionId: "session-1",
				retainedChildren: [{ runId: "child-review", parentRunId: "workflow-1", state: "complete", agent: "reviewer", taskSummary: "Review", completedAt: 1, sessionPath: "/tmp/child.jsonl", resumability: { state: "resumable", sessionPath: "/tmp/child.jsonl" } }],
				turnId: 3,
			});
			assert.equal(resumed.length, 1);
			assert.match(resumed[0]!.message, /Remaining budget: 60 tokens/);
			assert.match(resumed[0]!.message, /Resume retained child child-review \(reviewer\)/);
			assert.equal(readMission(test.location, mission.id).usage?.tokens, 40);

			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ state: "complete", totalTokens: { input: 60, output: 40, total: 100 } }));
			assert.deepEqual(collectGoalContinuationNotices({ location: test.location, ownerSessionId: "session-1", retainedChildren: [], turnId: 4 }), []);
			assert.equal(readMission(test.location, mission.id).goal?.status, "budget-exhausted");
			assert.equal(readMission(test.location, mission.id).status, "active");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("keeps a completion recorded while the goal driver reads a linked run's status", () => {
		const test = fixture();
		const originalRead = fsModule.readFileSync;
		try {
			const mission = createMission(test.location, { title: "Finishing goal run", objective: "Keep its completion", goal: true, budget: { tokens: 100 }, status: "active", ownerSessionId: "session-1" });
			const asyncDir = path.join(test.root, "run-1");
			fs.mkdirSync(asyncDir);
			const statusPath = path.join(asyncDir, "status.json");
			fs.writeFileSync(statusPath, JSON.stringify({ state: "running", totalTokens: { input: 10, output: 5, total: 15 } }));
			writeMissionAsyncBinding(asyncDir, { missionId: mission.id, location: test.location, autoCreated: false });
			updateMission(test.location, mission.id, { addRuns: [{ runId: "workflow-1", mode: "workflow", asyncDir, status: "running" }] });
			let done = false;
			// The run's completion is recorded after the goal driver read its still-running status.json.
			fsModule.readFileSync = function (this: unknown, ...args: unknown[]) {
				if (!done && String(args[0]) === statusPath) {
					done = true;
					syncMissionFromAsyncCompletion({ runId: "workflow-1", asyncDir, mode: "workflow", state: "complete", success: true, totalTokens: { total: 40 } });
				}
				return (originalRead as (...input: unknown[]) => unknown).apply(this, args);
			} as typeof fsModule.readFileSync;
			syncBuiltinESMExports();

			const notices = collectGoalContinuationNotices({ location: test.location, ownerSessionId: "session-1", retainedChildren: [], turnId: 1 });
			fsModule.readFileSync = originalRead;
			syncBuiltinESMExports();

			assert.ok(done);
			const final = readMission(test.location, mission.id);
			assert.deepEqual(final.runs.map((run) => [run.status, run.usage?.tokens]), [["complete", 40]]);
			assert.equal(final.usage?.tokens, 40);
			assert.equal(notices.length, 1, "the idle goal mission is nudged with its real remaining budget");
			assert.match(notices[0]!.message, /Remaining budget: 60 tokens/);
		} finally {
			fsModule.readFileSync = originalRead;
			syncBuiltinESMExports();
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("does not nudge a goal mission closed after the missions were listed", () => {
		const test = fixture();
		const originalRead = fsModule.readFileSync;
		try {
			const mission = createMission(test.location, { title: "Closed meanwhile", objective: "Stop nudging", goal: true, budget: { tokens: 100 }, status: "active", ownerSessionId: "session-1" });
			const recordPath = missionRecordPath(test.location, mission.id);
			let recordReads = 0;
			// Another window closes the mission after this turn listed it and before it reads it again.
			fsModule.readFileSync = function (this: unknown, ...args: unknown[]) {
				if (String(args[0]) === recordPath && ++recordReads === 2) {
					handleMissionAction("mission.close", { missionId: mission.id, missionStatus: "cancelled" }, { cwd: test.projectRoot, agentDir: path.join(test.root, "agent") });
				}
				return (originalRead as (...input: unknown[]) => unknown).apply(this, args);
			} as typeof fsModule.readFileSync;
			syncBuiltinESMExports();

			const notices = collectGoalContinuationNotices({ location: test.location, ownerSessionId: "session-1", retainedChildren: [], turnId: 1 });
			fsModule.readFileSync = originalRead;
			syncBuiltinESMExports();

			assert.ok(recordReads >= 2, "the record was read again after it was listed");
			assert.deepEqual(notices, []);
			assert.equal(readMission(test.location, mission.id).status, "cancelled");
		} finally {
			fsModule.readFileSync = originalRead;
			syncBuiltinESMExports();
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	for (const damaged of [
		{ name: "malformed linked-run JSON", contents: "{not-json", file: "run" },
		{ name: "null linked-run status", contents: "null", file: "run" },
		{ name: "array linked-run status", contents: "[]", file: "run" },
		{ name: "missing linked-run state", contents: "{}", file: "run" },
		{ name: "malformed mission state", contents: "{not-json", file: "mission" },
	]) {
		it(`isolates ${damaged.name} without suppressing healthy goal notices`, () => {
			const test = fixture();
			try {
				const broken = createMission(test.location, {
					title: "Broken linked run",
					objective: "Recover corrupt state",
					goal: true,
					budget: { tokens: 100 },
					status: "active",
					ownerSessionId: "session-1",
				});
				const brokenDir = path.join(test.root, "broken-run");
				fs.mkdirSync(brokenDir);
				fs.writeFileSync(path.join(brokenDir, "status.json"), damaged.file === "run" ? damaged.contents : JSON.stringify({ state: "complete" }), "utf-8");
				updateMission(test.location, broken.id, {
					addRuns: [{ runId: "broken-workflow", mode: "workflow", asyncDir: brokenDir, status: "running" }],
				});
				if (damaged.file === "mission") {
					const statePath = missionStatePath(test.location, broken.id);
					fs.mkdirSync(path.dirname(statePath), { recursive: true });
					fs.writeFileSync(statePath, damaged.contents, "utf-8");
				}

				const healthy = createMission(test.location, {
					title: "Healthy mission",
					objective: "Continue healthy work",
					goal: true,
					budget: { tokens: 100 },
					status: "active",
					ownerSessionId: "session-1",
				});
				const errors: Array<{ missionId: string; error: unknown }> = [];
				const notices = collectGoalContinuationNotices({
					location: test.location,
					ownerSessionId: "session-1",
					retainedChildren: [],
					turnId: 7,
					now: 123,
					onError: (missionId, error) => errors.push({ missionId, error }),
				});

				assert.equal(notices.length, 1);
				assert.equal(notices[0]!.missionId, healthy.id);
				assert.match(notices[0]!.message, /Next ready action: Continue objective: Continue healthy work/);
				assert.equal(errors.length, 1);
				assert.equal(errors[0]!.missionId, broken.id);
				if (damaged.file === "run") {
					assert.match(errors[0]!.error instanceof Error ? errors[0]!.error.message : String(errors[0]!.error), /status\.json/);
				} else {
					assert.ok(errors[0]!.error instanceof SyntaxError);
				}
			} finally {
				fs.rmSync(test.root, { recursive: true, force: true });
			}
		});
	}

	it("resumes retained children from the latest linked run", () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, {
				title: "Ship auth refresh",
				objective: "Implement and validate token refresh",
				goal: true,
				budget: { tokens: 100 },
				status: "active",
				ownerSessionId: "session-1",
			});
			updateMission(test.location, mission.id, {
				addRuns: [
					{ runId: "workflow-old", mode: "workflow", status: "complete" },
					{ runId: "workflow-new", mode: "workflow", status: "complete" },
				],
			});

			const notices = collectGoalContinuationNotices({
				location: test.location,
				ownerSessionId: "session-1",
				retainedChildren: [
					{ runId: "child-old", parentRunId: "workflow-old", state: "complete", agent: "reviewer", taskSummary: "Old", completedAt: 2, sessionPath: "/tmp/old.jsonl", resumability: { state: "resumable", sessionPath: "/tmp/old.jsonl" } },
					{ runId: "child-new", parentRunId: "workflow-new", state: "complete", agent: "reviewer", taskSummary: "New", completedAt: 1, sessionPath: "/tmp/new.jsonl", resumability: { state: "resumable", sessionPath: "/tmp/new.jsonl" } },
				],
				turnId: 1,
			});

			assert.equal(notices.length, 1);
			assert.match(notices[0]!.message, /Resume retained child child-new \(reviewer\)/);
			assert.doesNotMatch(notices[0]!.message, /child-old/);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("resumes a mission-linked child older than ten unrelated children", () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, {
				title: "Continue linked work",
				objective: "Resume the linked worker",
				goal: true,
				budget: { tokens: 100 },
				status: "active",
				ownerSessionId: "session-1",
			});
			updateMission(test.location, mission.id, { addRuns: [{ runId: "workflow-mission", mode: "workflow", status: "complete" }] });
			const retainedChildren: RetainedChild[] = [
				...Array.from({ length: 10 }, (_, offset) => {
					const index = 10 - offset;
					return { runId: `child-${index}`, parentRunId: `workflow-unrelated-${index}`, state: "complete" as const, agent: "worker", taskSummary: "Unrelated", completedAt: index, resumability: { state: "resumable" as const, sessionPath: `/tmp/child-${index}.jsonl` } };
				}),
				{ runId: "child-0", parentRunId: "workflow-mission", state: "complete", agent: "worker", taskSummary: "Linked", completedAt: 0, resumability: { state: "resumable", sessionPath: "/tmp/child-0.jsonl" } },
			];
			const notices = collectGoalContinuationNotices({
				location: test.location,
				ownerSessionId: "session-1",
				retainedChildren,
				turnId: 1,
			});

			assert.equal(retainedChildren.length, 11);
			assert.equal(notices.length, 1);
			assert.match(notices[0]!.message, /Resume retained child child-0 \(worker\)/);
			assert.doesNotMatch(notices[0]!.message, /child-10/);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("does not resume non-resumable retained children from goal notices", () => {
		const test = fixture();
		try {
			const mission = createMission(test.location, {
				title: "Ship auth refresh",
				objective: "Implement and validate token refresh",
				goal: true,
				budget: { tokens: 100 },
				status: "active",
				ownerSessionId: "session-1",
			});
			updateMission(test.location, mission.id, { addRuns: [{ runId: "workflow-stopped", mode: "workflow", status: "complete" }] });

			const notices = collectGoalContinuationNotices({
				location: test.location,
				ownerSessionId: "session-1",
				retainedChildren: [{ runId: "child-stopped", parentRunId: "workflow-stopped", state: "stopped", agent: "worker", taskSummary: "Stopped", completedAt: 1, resumability: { state: "not-resumable", reason: "stopped run" } }],
				turnId: 1,
			});

			assert.equal(notices.length, 1);
			assert.doesNotMatch(notices[0]!.message, /Resume retained child/);
			assert.match(notices[0]!.message, /Next ready action: Continue objective: Implement and validate token refresh/);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("supports pause, resume, and opt-out through mission.update", () => {
		const test = fixture();
		try {
			const ctx = { cwd: test.projectRoot, agentDir: path.join(test.root, "agent"), currentSessionId: "session-1" };
			const created = handleMissionAction("mission.create", { mission: { title: "Goal controls", objective: "Exercise controls", goal: true, budget: { tokens: 50 } } }, ctx);
			const missionId = created.details!.missionId!;
			assert.equal(handleMissionAction("mission.update", { missionId, missionUpdate: { goal: { paused: true } } }, ctx).details?.mission?.goal?.status, "paused");
			assert.deepEqual(collectGoalContinuationNotices({ location: test.location, ownerSessionId: "session-1", retainedChildren: [], turnId: 1 }), []);
			assert.equal(handleMissionAction("mission.update", { missionId, missionUpdate: { goal: { paused: false } } }, ctx).details?.mission?.goal?.status, "active");
			assert.equal(handleMissionAction("mission.update", { missionId, missionUpdate: { goal: false } }, ctx).details?.mission?.goal, undefined);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});
});
