import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { handleMissionAction, validateMissionLaunch } from "../../src/missions/actions.ts";
import {
	attachMissionToLaunchResult,
	prepareMissionLaunch,
	readMissionBinding,
	syncMissionFromAsyncCompletion,
	writeMissionAsyncBinding,
} from "../../src/missions/lifecycle.ts";
import { createMission, missionRecordPath, readMission, resolveMissionStoreLocation } from "../../src/missions/store.ts";
import { withFileLease } from "../../src/shared/file-lease.ts";
import { PROMPT_REDACTED } from "../../src/shared/utils.ts";

function projectFixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-mission-lifecycle-"));
	const projectRoot = path.join(root, "project");
	fs.mkdirSync(projectRoot, { recursive: true });
	return { root, projectRoot, missionConfig: { directory: ".pi/subagents/missions", globalIndexDir: path.join(root, "global-index") } };
}

describe("mission launch lifecycle", () => {
	it("validates the public mission launch shape", () => {
		assert.deepEqual(validateMissionLaunch({
			summary: "Review the active backlog",
			objective: "Find ready work",
			goal: true,
			budget: { tokens: 400000 },
			labels: ["review"],
		}), {
			title: "Review the active backlog",
			objective: "Find ready work",
			goal: true,
			budget: { tokens: 400000 },
			labels: ["review"],
		});
		assert.throws(() => validateMissionLaunch({}), /title or mission\.summary/);
		assert.throws(() => validateMissionLaunch(true), /mission must be an object/);
		assert.throws(() => validateMissionLaunch(false), /mission must be an object/);
		assert.throws(() => validateMissionLaunch({ title: "Title", summary: "Summary" }), /cannot both be set/);
		assert.throws(() => validateMissionLaunch({ title: " " }), /non-empty string/);
		assert.throws(() => validateMissionLaunch({ title: "Title", goal: false }), /must be true/);
		assert.throws(() => validateMissionLaunch({ title: "Title", goal: true }), /budget is required/);
	});

	it("creates missions by default for task launches and honors explicit opt-out", () => {
		const test = projectFixture();
		try {
			assert.throws(() => prepareMissionLaunch({
				params: { mission: true, task: "Invalid mission" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
			}), /mission must be an object/);
			assert.deepEqual(fs.readdirSync(test.projectRoot), [], "invalid mission must not create records");
			assert.equal(fs.existsSync(test.missionConfig.globalIndexDir), false);
			const binding = prepareMissionLaunch({
				params: { task: "Map the auth flow" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
				ownerSessionId: "session-1",
			});
			assert.ok(binding);
			const mission = readMission(binding.location, binding.missionId);
			assert.equal(mission.objective, PROMPT_REDACTED);
			assert.equal(mission.title, PROMPT_REDACTED);
			assert.equal(mission.status, "active");
			const result = attachMissionToLaunchResult({
				binding,
				result: {
					content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
					details: {
						mode: "single",
						runId: "default-mission-run",
						results: [{ index: 0, agent: "worker", task: "Map the auth flow", exitCode: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }],
					},
				},
			});
			assert.equal(result.content[0]?.type === "text" ? result.content[0].text : "", JSON.stringify({ ok: true }));

			const disabled = prepareMissionLaunch({
				params: { task: "Tiny one-off" },
				projectRoot: test.projectRoot,
				config: { ...test.missionConfig, enabled: false },
			});
			assert.equal(disabled, undefined);

			const parallelOnly = prepareMissionLaunch({
				params: { chain: [{ parallel: [{ task: "" }, { task: "Review parallel work" }] }] },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
			});
			assert.ok(parallelOnly);
			assert.equal(readMission(parallelOnly.location, parallelOnly.missionId).objective, PROMPT_REDACTED);

			assert.throws(() => prepareMissionLaunch({
				params: { missionId: "" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
			}), /missionId/);

			const perLaunchDisabled = prepareMissionLaunch({
				params: { mission: false, task: "Ephemeral check" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
			});
			assert.equal(perLaunchDisabled, undefined);

			assert.throws(() => prepareMissionLaunch({
				params: { missionId: binding.missionId, mission: false, task: "Contradictory mission request" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
			}), /Use missionId or mission/);

			const explicit = prepareMissionLaunch({
				params: { mission: { title: "Explicit mission" }, task: "Tiny one-off" },
				projectRoot: test.projectRoot,
				config: { ...test.missionConfig, enabled: false },
			});
			assert.ok(explicit);
			assert.equal(readMission(explicit.location, explicit.missionId).objective, "Explicit mission");

			const summaryAlias = prepareMissionLaunch({
				params: { mission: { summary: "Review active backlog", labels: ["review"] }, task: "Review the current diff" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
			});
			assert.ok(summaryAlias);
			assert.deepEqual(readMission(summaryAlias.location, summaryAlias.missionId).labels, ["review"]);
			assert.equal(readMission(summaryAlias.location, summaryAlias.missionId).title, "Review active backlog");
			assert.equal(readMission(summaryAlias.location, summaryAlias.missionId).objective, "Review active backlog");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("explains when an explicit mission belongs to another worktree", () => {
		const test = projectFixture();
		const worktreeRoot = path.join(test.root, "worktree");
		fs.mkdirSync(worktreeRoot, { recursive: true });
		try {
			const binding = prepareMissionLaunch({
				params: { mission: { title: "Root mission" }, task: "Prepare root work" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
			});
			assert.ok(binding);
			const missionDir = path.join(worktreeRoot, ".pi", "subagents", "missions");
			assert.throws(() => prepareMissionLaunch({
				params: { missionId: binding.missionId, task: "Prepare worktree work" },
				projectRoot: worktreeRoot,
				config: test.missionConfig,
			}), {
				message: `Mission '${binding.missionId}' was not found in mission directory '${missionDir}' for project root '${worktreeRoot}'. If it was created in another worktree, run the request from that worktree.`,
			});
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("creates a mission shortcut and records a completed foreground run", () => {
		const test = projectFixture();
		try {
			const binding = prepareMissionLaunch({
				params: { mission: { title: "Implement feature", objective: "Ship it", labels: ["phase-1"] }, task: "Do the work" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
				ownerSessionId: "session-1",
			});
			assert.ok(binding);
			const result = attachMissionToLaunchResult({
				binding,
				result: {
					content: [{ type: "text", text: "Implemented and tested." }],
					details: {
						mode: "single",
						runId: "foreground-1",
						results: [{ index: 0, agent: "worker", task: "Do the work", exitCode: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }],
					},
				},
			});
			assert.equal(result.details?.missionId, binding.missionId);
			assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", new RegExp(`Implemented and tested\\.\\nMission: ${binding.missionId} \\(completed\\)$`));
			const mission = readMission(binding.location, binding.missionId);
			assert.equal(mission.status, "completed");
			assert.equal(mission.runs[0]?.runId, "foreground-1");
			assert.equal(mission.runs[0]?.status, "completed");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("marks a prepared mission failed when launch reservation returns an error before a run id exists", () => {
		const test = projectFixture();
		try {
			const binding = prepareMissionLaunch({
				params: { mission: { title: "Budget race" }, task: "Run after preflight" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
			});
			assert.ok(binding);
			const result = attachMissionToLaunchResult({
				binding,
				result: {
					content: [{ type: "text", text: "Spawn budget exhausted after preflight." }],
					isError: true,
					details: { mode: "single", results: [] },
				},
			});
			assert.equal(result.details?.missionId, binding.missionId);
			assert.equal(readMission(binding.location, binding.missionId).status, "failed");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("records a bounded warning when an async mission record disappeared before completion", () => {
		const test = projectFixture();
		try {
			const asyncDir = path.join(test.root, "async-run-missing-mission");
			fs.mkdirSync(asyncDir, { recursive: true });
			const binding = prepareMissionLaunch({
				params: { mission: { title: "Disposable mission record" }, task: "Run later" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
			});
			assert.ok(binding);
			attachMissionToLaunchResult({
				binding,
				result: {
					content: [{ type: "text", text: "Async started" }],
					details: { mode: "single", runId: "async-missing-mission", asyncId: "async-missing-mission", asyncDir, results: [] },
				},
			});
			fs.rmSync(binding.location.missionDir, { recursive: true, force: true });

			const completed = syncMissionFromAsyncCompletion({
				runId: "async-missing-mission",
				asyncDir,
				mode: "single",
				state: "complete",
				success: true,
			});
			const repeated = syncMissionFromAsyncCompletion({
				runId: "async-missing-mission",
				asyncDir,
				mode: "single",
				state: "complete",
				success: true,
			});

			assert.equal(completed, undefined);
			assert.equal(repeated, undefined);
			const events = fs.readFileSync(path.join(asyncDir, "events.jsonl"), "utf-8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
			assert.deepEqual(events, [{
				type: "subagent.mission.sync.skipped",
				ts: events[0]?.ts,
				runId: "async-missing-mission",
				missionId: binding.missionId,
				reason: "mission-record-missing",
				missionPath: path.join(binding.location.missionDir, `${binding.missionId}.json`),
			}]);
			assert.equal(typeof events[0]?.ts, "number");
			assert.equal(fs.readdirSync(asyncDir).filter((name) => name.startsWith(".mission-sync-skipped-")).length, 1);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("binds an async workflow launch and preserves its mode through completion", () => {
		const test = projectFixture();
		try {
			const asyncDir = path.join(test.root, "async-run");
			fs.mkdirSync(asyncDir, { recursive: true });
			const binding = prepareMissionLaunch({
				params: { mission: { title: "Background mission" }, task: "Run later" },
				projectRoot: test.projectRoot,
				config: test.missionConfig,
			});
			assert.ok(binding);
			attachMissionToLaunchResult({
				binding,
				result: {
					content: [{ type: "text", text: "Async started" }],
					details: { mode: "workflow", runId: "async-1", asyncId: "async-1", asyncDir, results: [] },
				},
			});
			assert.equal(readMissionBinding(asyncDir)?.missionId, binding.missionId);
			assert.equal(readMission(binding.location, binding.missionId).status, "active");

			const completed = syncMissionFromAsyncCompletion({
				id: "async-1",
				runId: "async-1",
				asyncDir,
				mode: "workflow",
				state: "complete",
				success: true,
				summary: "Background work completed",
				results: [{ artifactPath: path.join(asyncDir, "output-0.log") }],
			});
			assert.equal(completed?.status, "completed");
			assert.equal(completed?.runs[0]?.status, "complete");
			assert.equal(completed?.runs[0]?.mode, "workflow");
			assert.ok(completed?.artifacts.some((artifact) => artifact.kind === "output"));
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("keeps an async launch successful and bound when the mission record stays busy", () => {
		const test = projectFixture();
		try {
			const location = resolveMissionStoreLocation({ projectRoot: test.projectRoot, config: test.missionConfig });
			const mission = createMission(location, { title: "Busy mission", objective: "Record the launch later", status: "planned" });
			const binding = prepareMissionLaunch({ params: { missionId: mission.id, task: "Run later" }, projectRoot: test.projectRoot, config: test.missionConfig });
			assert.ok(binding);
			const asyncDir = path.join(test.root, "async-busy");
			fs.mkdirSync(asyncDir, { recursive: true });
			// Another writer holds the record for longer than the launch's wait.
			const attached = withFileLease(missionRecordPath(location, mission.id), () => attachMissionToLaunchResult({
				binding,
				result: {
					content: [{ type: "text", text: "Async started" }],
					details: { mode: "workflow", runId: "async-busy", asyncId: "async-busy", asyncDir, results: [] },
				},
			}));

			assert.equal("isError" in attached && attached.isError, false);
			assert.match(String(attached.details.missionWarning), /does not record this launch yet: Timed out waiting for another process.*recorded in it when it finishes/s);
			assert.equal(readMissionBinding(asyncDir)?.missionId, mission.id, "the binding is written although the record was busy");
			assert.deepEqual(readMission(location, mission.id).runs, []);

			// The result watcher's completion sync then records the run through that binding.
			const completed = syncMissionFromAsyncCompletion({ runId: "async-busy", asyncDir, mode: "workflow", state: "complete", success: true });
			assert.deepEqual(completed?.runs.map((run) => [run.runId, run.status]), [["async-busy", "complete"]]);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("keeps a mission waiting when a foreground run ends without accepted evidence", () => {
		const test = projectFixture();
		try {
			const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 };
			const launch = (title: string, acceptanceStatus: string) => {
				const binding = prepareMissionLaunch({ params: { mission: { title }, task: "Do the work" }, projectRoot: test.projectRoot, config: test.missionConfig });
				assert.ok(binding);
				attachMissionToLaunchResult({
					binding,
					result: {
						content: [{ type: "text", text: "Done." }],
						details: {
							mode: "single",
							runId: `run-${acceptanceStatus}`,
							results: [{ index: 0, agent: "worker", task: "Do the work", exitCode: 0, usage, acceptance: { status: acceptanceStatus } as never }],
						},
					},
				});
				return readMission(binding.location, binding.missionId).status;
			};
			assert.equal(launch("Self-reported", "review-required"), "waiting");
			assert.equal(launch("Verified", "verified"), "completed");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("keeps a mission waiting when an async run finished before its launch result was attached", () => {
		const test = projectFixture();
		try {
			const asyncDir = path.join(test.root, "fast-run");
			fs.mkdirSync(asyncDir, { recursive: true });
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
				state: "complete",
				steps: [{ acceptance: { status: "review-required" } }],
			}));
			const binding = prepareMissionLaunch({ params: { mission: { title: "Fast run" }, task: "Do it" }, projectRoot: test.projectRoot, config: test.missionConfig });
			assert.ok(binding);
			attachMissionToLaunchResult({ binding, result: { content: [{ type: "text", text: "Async started" }], details: { mode: "single", runId: "fast-1", asyncId: "fast-1", asyncDir, results: [] } } });
			assert.equal(readMission(binding.location, binding.missionId).status, "waiting");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("keeps a mission waiting when the completion of a fast run was recorded before its launch result", () => {
		const test = projectFixture();
		try {
			const location = resolveMissionStoreLocation({ projectRoot: test.projectRoot, config: test.missionConfig });
			const mission = createMission(location, { title: "Fast reviewed run", objective: "Wait for review", status: "planned" });
			const binding = prepareMissionLaunch({ params: { missionId: mission.id, task: "Do it" }, projectRoot: test.projectRoot, config: test.missionConfig });
			assert.ok(binding);
			const asyncDir = path.join(test.root, "fast-synced");
			fs.mkdirSync(asyncDir, { recursive: true });
			// The runner published its result before its final status, so status.json still says running.
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ state: "running", steps: [] }));
			writeMissionAsyncBinding(asyncDir, binding);
			const synced = syncMissionFromAsyncCompletion({ runId: "fast-2", asyncDir, mode: "single", state: "complete", success: true, results: [{ acceptance: { status: "review-required" } }] });
			assert.equal(synced?.status, "waiting");

			attachMissionToLaunchResult({ binding, result: { content: [{ type: "text", text: "Async started" }], details: { mode: "single", runId: "fast-2", asyncId: "fast-2", asyncDir, results: [] } } });

			const final = readMission(location, mission.id);
			assert.equal(final.status, "waiting");
			assert.deepEqual(final.runs.map((run) => run.status), ["complete"]);
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("completes a default mission when its async run ends without accepted evidence", () => {
		const test = projectFixture();
		try {
			const asyncDir = path.join(test.root, "default-run");
			fs.mkdirSync(asyncDir, { recursive: true });
			const binding = prepareMissionLaunch({ params: { task: "Edit the file" }, projectRoot: test.projectRoot, config: test.missionConfig });
			assert.ok(binding);
			attachMissionToLaunchResult({ binding, result: { content: [{ type: "text", text: "Async started" }], details: { mode: "single", runId: "default-1", asyncId: "default-1", asyncDir, results: [] } } });
			const done = syncMissionFromAsyncCompletion({ runId: "default-1", asyncDir, mode: "single", state: "complete", success: true, results: [{ acceptance: { status: "review-required" } }] });
			assert.equal(done?.status, "completed");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("keeps a requested mission waiting when mission.show sees a finished run that needs review", () => {
		const test = projectFixture();
		try {
			const asyncDir = path.join(test.root, "shown-run");
			fs.mkdirSync(asyncDir, { recursive: true });
			const binding = prepareMissionLaunch({ params: { mission: { title: "Shown" }, task: "Do it" }, projectRoot: test.projectRoot, config: test.missionConfig });
			assert.ok(binding);
			attachMissionToLaunchResult({ binding, result: { content: [{ type: "text", text: "Async started" }], details: { mode: "single", runId: "shown-1", asyncId: "shown-1", asyncDir, results: [] } } });
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ state: "complete", steps: [{ acceptance: { status: "review-required" } }] }));
			const shown = handleMissionAction("mission.show", { missionId: binding.missionId }, { cwd: test.projectRoot, config: test.missionConfig });
			assert.equal(shown.details?.mission?.status, "waiting");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});

	it("keeps an async workflow mission waiting when a child result needs review", () => {
		const test = projectFixture();
		try {
			const workflowDir = path.join(test.root, "workflow-run");
			const childDir = path.join(test.root, "child-run");
			fs.mkdirSync(workflowDir, { recursive: true });
			fs.mkdirSync(childDir, { recursive: true });
			const binding = prepareMissionLaunch({ params: { mission: { title: "Draft the approval email" }, task: "Draft it" }, projectRoot: test.projectRoot, config: test.missionConfig });
			assert.ok(binding);
			attachMissionToLaunchResult({ binding, result: { content: [{ type: "text", text: "Async started" }], details: { mode: "workflow", runId: "workflow-1", asyncId: "workflow-1", asyncDir: workflowDir, results: [] } } });
			attachMissionToLaunchResult({ binding, result: { content: [{ type: "text", text: "Child started" }], details: { mode: "single", runId: "child-1", asyncId: "child-1", asyncDir: childDir, results: [] } } });
			syncMissionFromAsyncCompletion({ runId: "child-1", asyncDir: childDir, mode: "single", state: "complete", success: true, parentWorkflowRunId: "workflow-1", workflowKey: "draft-email", results: [{ acceptance: { status: "review-required" } }] });
			const workflowDone = syncMissionFromAsyncCompletion({ runId: "workflow-1", asyncDir: workflowDir, mode: "workflow", state: "complete", success: true, results: [] });
			assert.equal(workflowDone?.status, "waiting");
		} finally {
			fs.rmSync(test.root, { recursive: true, force: true });
		}
	});
});
