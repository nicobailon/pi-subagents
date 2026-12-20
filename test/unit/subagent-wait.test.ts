import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { randomUUID } from "node:crypto";
import { nestedRunScope } from "../../src/runs/shared/nested-events.ts";
import { updateActiveRunIndex } from "../../src/runs/background/active-run-index.ts";
import { writeAsyncResultFile } from "../../src/runs/background/result-files.ts";
import { completionArchivePath } from "../../src/runs/background/completion-replay.ts";
import { createRunFanoutBudget } from "../../src/runs/shared/run-fanout-budget.ts";
import { waitForSubagents, type SubagentWaitDeps } from "../../src/runs/background/subagent-wait.ts";
import { recordWaitCompletion } from "../../src/runs/background/wait-completions.ts";
import { createWaitExecute } from "../../src/runs/background/wait-tool.ts";
import { DIRS, type AsyncStatus, type SubagentState } from "../../src/shared/types.ts";
import { recoveryDescriptorPath } from "../../src/runs/shared/run-launch-folder.ts";
import { writeFileCreatingDir } from "../support/helpers.ts";

function writeStatus(asyncRoot: string, runId: string, state: AsyncStatus["state"], extra: object = {}): void {
	const dir = path.join(asyncRoot, runId);
	fs.mkdirSync(dir, { recursive: true });
	// Use a recent timestamp so the stale-run reconciler doesn't mark a live
	// "running" fixture as failed for having a stale heartbeat.
	const nowMs = Date.now();
	fs.writeFileSync(
		path.join(dir, "status.json"),
		JSON.stringify({
			runId,
			mode: "single",
			state,
			startedAt: nowMs,
			lastUpdate: nowMs,
			steps: [{ agent: "worker", status: state }],
			...extra,
		}),
		"utf-8",
	);
	updateActiveRunIndex(dir, state);
}

function writeRecoveryDescriptor(asyncRoot: string, runId: string, agent: string, sessionFile: string, cwd: string): void {
	writeFileCreatingDir(recoveryDescriptorPath(asyncRoot, runId), JSON.stringify({
		version: 1,
		sourceRunId: runId,
		agent,
		sessionFile,
		cwd,
		systemPromptMode: "append",
		outputMode: "inline",
		inheritGlobalContext: false,
		inheritProjectContext: false,
		inheritSkills: false,
		maxSubagentDepth: 0,
		share: false,
		runFanoutBudget: createRunFanoutBudget(runId, 64),
	}), "utf-8");
}

function makeState(sessionId: string | null): SubagentState {
	return {
		baseCwd: "",
		currentSessionId: sessionId,
		asyncJobs: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	} as SubagentState;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => c.text ?? "").join("");
}

function assertSupervisorYield(
	result: Awaited<ReturnType<typeof waitForSubagents>>,
	activeRunIds: string[],
	activeProviderItems: Array<{ provider: string; id: string }> = [],
): void {
	assert.equal(result.isError, undefined);
	assert.deepEqual(result.details.wait, { reason: "supervisor_request", timedOut: false, activeRunIds, activeProviderItems });
	assert.match(textOf(result), /yielded for a pending supervisor request/i);
	assert.doesNotMatch(textOf(result), /(?:done|complete|window elapsed)/i);
	assert.equal(result.details.completions, undefined);
}

function baseDeps(root: string, state: SubagentState, overrides: Partial<SubagentWaitDeps> = {}): SubagentWaitDeps {
	return {
		state,
		asyncDirRoot: path.join(root, "runs"),
		resultsDir: path.join(root, "results"),
		// Never probe real PIDs in tests — treat every recorded pid as alive so
		// reconciliation doesn't flip a "running" fixture to failed.
		kill: () => true,
		pollIntervalMs: 250,
		...overrides,
	};
}

describe("subagent wait action", () => {
	for (const alreadyTerminal of [false, true]) {
		for (const prefix of [false, true]) {
			it(`collects nested results by ${prefix ? "prefix" : "exact id"} ${alreadyTerminal ? "after early completion" : "across active-to-terminal transition"}`, async (t) => {
				const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-nested-"));
				const nestedRootRunId = randomUUID();
				const scope = nestedRunScope(nestedRootRunId);
				t.after(() => {
					for (const dir of [root, scope.asyncDirRoot, scope.resultsDir]) fs.rmSync(dir, { recursive: true, force: true });
				});
				const runId = randomUUID();
				const resultPath = path.join(scope.resultsDir, `${runId}.json`);
				const outputPath = path.join(root, "persona.md");
				fs.writeFileSync(outputPath, "PERSONA_EVIDENCE");
				const finish = () => {
					writeAsyncResultFile(resultPath, { runId, sessionId: "owner", success: true, results: [{ agent: "persona", output: "PERSONA_EVIDENCE", artifactPaths: { outputPath } }] });
					writeStatus(scope.asyncDirRoot, runId, "complete", { sessionId: "owner" });
				};
				if (alreadyTerminal) finish();
				else writeStatus(scope.asyncDirRoot, runId, "running", { sessionId: "owner" });
				let polls = 0;
				const result = await waitForSubagents({ id: prefix ? runId.slice(0, 8) : runId }, undefined, baseDeps(root, makeState("owner"), {
					nestedRootRunId, sleep: async () => { polls++; finish(); },
				}));
				assert.equal(result.isError, undefined, textOf(result));
				assert.equal(polls, alreadyTerminal ? 0 : 1);
				assert.equal(result.details.completions?.[0]?.runId, runId);
				assert.equal(result.details.completions?.[0]?.results?.[0]?.artifactPaths?.outputPath, outputPath);
				const archivePath = completionArchivePath(scope.resultsDir, runId);
				assert.ok(textOf(result).includes(`Result [${runId}]: ${archivePath}`), textOf(result));
				assert.equal(JSON.parse(fs.readFileSync(archivePath, "utf8")).entries[0].path, outputPath);
				assert.equal(JSON.parse(fs.readFileSync(resultPath, "utf8")).results[0].output, "PERSONA_EVIDENCE");
			});
		}
	}

	it("all:true collects ordinary workflow and nested results but excludes siblings and other roots", async (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-mixed-"));
		const nestedRootRunId = randomUUID();
		const nested = nestedRunScope(nestedRootRunId);
		const otherRoot = nestedRunScope(randomUUID());
		const ordinary = { asyncDirRoot: path.join(root, "runs"), resultsDir: path.join(root, "results") };
		t.after(() => { for (const dir of [root, nested.asyncDirRoot, nested.resultsDir, otherRoot.asyncDirRoot]) fs.rmSync(dir, { recursive: true, force: true }); });
		const owned = [[ordinary, "workflow-owned"], [nested, "persona-one"], [nested, "persona-two"]] as const;
		for (const [scope, id] of owned) writeStatus(scope.asyncDirRoot, id, "running", { sessionId: "owner" });
		writeStatus(nested.asyncDirRoot, "sibling-persona", "running", { sessionId: "sibling-coordinator" });
		writeStatus(ordinary.asyncDirRoot, "foreign-workflow", "running", { sessionId: "other-session" });
		writeStatus(otherRoot.asyncDirRoot, "outside-route", "running", { sessionId: "owner" });
		const state = makeState("owner");
		let polls = 0;
		const deps = baseDeps(root, state, { nestedRootRunId, sleep: async () => {
			const [scope, id] = owned[polls++]!;
			writeAsyncResultFile(path.join(scope.resultsDir, `${id}.json`), { runId: id, sessionId: "owner", results: [{ structuredOutput: { finding: id } }] });
			writeStatus(scope.asyncDirRoot, id, "complete", { sessionId: "owner" });
		} });
		const result = await waitForSubagents({ all: true }, undefined, deps);
		assert.equal(polls, 3);
		assert.match(textOf(result), /3 complete/);
		assert.deepEqual(new Set(result.details.completions?.map((c) => c.runId)), new Set(owned.map(([, id]) => id)));
		for (const completion of result.details.completions ?? []) assert.deepEqual(completion.results?.[0]?.structuredOutput, { finding: completion.runId });
		for (const id of ["sibling-persona", "sibling-", "foreign-workflow", "outside-route"]) {
			assert.match(textOf(await waitForSubagents({ id }, undefined, deps)), /No active run matched/);
		}
		writeStatus(nested.asyncDirRoot, "sibling-persona", "complete", { sessionId: "sibling-coordinator" });
		assert.match(textOf(await waitForSubagents({ id: "sibling-persona" }, undefined, deps)), /No active run matched/);
	});

	it("does not reconcile a sibling coordinator's nested runs during aggregate discovery", async (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-sibling-reconcile-"));
		const nestedRootRunId = randomUUID();
		const scope = nestedRunScope(nestedRootRunId);
		t.after(() => { for (const dir of [root, scope.asyncDirRoot]) fs.rmSync(dir, { recursive: true, force: true }); });
		writeStatus(scope.asyncDirRoot, "foreign-persona", "running", { sessionId: "sibling", pid: 987654, lastUpdate: 1, startedAt: 1 });
		const statusPath = path.join(scope.asyncDirRoot, "foreign-persona", "status.json");
		const before = fs.readFileSync(statusPath, "utf8");
		let probes = 0;
		const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, makeState("owner"), {
			nestedRootRunId, kill: () => { probes++; return false; },
		}));
		assert.equal(probes, 0, "sharing a root does not authorize probing or reconciling sibling processes");
		assert.match(textOf(result), /Nothing to wait for/);
		assert.equal(fs.readFileSync(statusPath, "utf8"), before);
	});

	it("resolves prefix ambiguity across scopes and prefers an exact already-terminal id", async (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-prefix-scopes-"));
		const nestedRootRunId = randomUUID();
		const scope = nestedRunScope(nestedRootRunId);
		t.after(() => { for (const dir of [root, scope.asyncDirRoot]) fs.rmSync(dir, { recursive: true, force: true }); });
		const deps = baseDeps(root, makeState("owner"), { nestedRootRunId });
		writeStatus(deps.asyncDirRoot!, "shared-prefix-active", "running", { sessionId: "owner" });
		writeStatus(scope.asyncDirRoot, "shared-prefix", "complete", { sessionId: "owner" });
		const ambiguous = await waitForSubagents({ id: "shared-p" }, undefined, deps);
		assert.equal(ambiguous.isError, true);
		assert.match(textOf(ambiguous), /Ambiguous.*2 runs/);
		const exact = await waitForSubagents({ id: "shared-prefix" }, undefined, deps);
		assert.equal(exact.isError, undefined);
		assert.match(textOf(exact), /is terminal.*1 complete/);
	});

	it("preserves nested timeout, supervisor attention, and session-change boundaries", async (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-nested-control-"));
		const nestedRootRunId = randomUUID();
		const scope = nestedRunScope(nestedRootRunId);
		t.after(() => { for (const dir of [root, scope.asyncDirRoot]) fs.rmSync(dir, { recursive: true, force: true }); });
		const runId = randomUUID();
		const state = makeState("owner");
		let clock = Date.now();
		const deps = baseDeps(root, state, { nestedRootRunId, now: () => clock, sleep: async () => { clock += 250; } });
		writeStatus(scope.asyncDirRoot, runId, "running", { sessionId: "owner" });
		const timed = await waitForSubagents({ all: true, timeoutMs: 250 }, undefined, deps);
		assert.equal(timed.isError, undefined);
		assert.deepEqual(timed.details.wait?.activeRunIds, [runId]);
		assert.equal(timed.details.wait?.reason, "window_elapsed");
		writeStatus(scope.asyncDirRoot, runId, "running", { sessionId: "owner", activityState: "needs_attention", currentTool: "contact_supervisor" });
		const attention = await waitForSubagents({ all: true, stopOnAttention: false }, undefined, deps);
		assert.match(textOf(attention), /attention required/);
		const barrier = await waitForSubagents({ all: true }, undefined, { ...deps, hasPendingSupervisorRequest: () => true });
		assertSupervisorYield(barrier, [runId]);
		writeStatus(scope.asyncDirRoot, runId, "running", { sessionId: "owner" });
		const changed = await waitForSubagents({ id: runId }, undefined, { ...deps, sleep: async () => { state.currentSessionId = "sibling"; } });
		assert.equal(changed.isError, true);
		assert.match(textOf(changed), /session changed/);
	});

	it("returns immediately when there is nothing to wait for", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-empty-"));
		try {
			const state = makeState("sess-1");
			const result = await waitForSubagents({}, undefined, baseDeps(root, state));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /nothing to wait for/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("with all:true, resolves once every active run reaches a terminal state", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-resolve-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "run-b", "queued", { sessionId: "sess-1", pid: 999998 });

			// Flip one run terminal on the first poll, the other on the second — so
			// all:true must keep waiting past the first completion.
			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 1) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
				if (polls === 2) writeStatus(asyncRoot, "run-b", "failed", { sessionId: "sess-1" });
			};

			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /done/i);
			assert.match(text, /1 complete/);
			assert.match(text, /1 failed/);
			assert.ok(polls >= 2, "all:true should wait for both completions");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("streams active async run status while waiting", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-progress-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-live", "running", {
				sessionId: "sess-1",
				pid: 999999,
				steps: [{
					agent: "worker",
					status: "running",
					currentTool: "edit",
					currentPath: "src/render.ts",
					turnCount: 2,
					toolCount: 4,
				}],
			});
			const updates: string[] = [];
			const result = await waitForSubagents({}, undefined, baseDeps(root, state, {
				onUpdate: (update) => updates.push(textOf(update)),
				sleep: async () => writeStatus(asyncRoot, "run-live", "complete", { sessionId: "sess-1" }),
			}));

			assert.equal(result.isError, undefined);
			assert.equal(updates.length, 1);
			assert.match(updates[0]!, /Waiting .* for 1 async run/);
			assert.match(updates[0]!.split("\n")[0]!, /worker: edit .*src\/render\.ts/);
			assert.match(updates[0]!, /run-live/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("surfaces failed terminal runs as errors only for internal auto-drain", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-drain-failure-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-failed", "running", { sessionId: "sess-1", pid: 999999 });
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				failOnFailedRuns: true,
				sleep: async () => writeStatus(asyncRoot, "run-failed", "failed", { sessionId: "sess-1" }),
			}));
			assert.equal(result.isError, true);
			assert.match(textOf(result), /1 failed/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("tells blocking callers to revive resumable failed runs before replacing them", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-revive-first-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const sessionFile = path.join(root, "worker-session.jsonl");
			fs.writeFileSync(sessionFile, "{}\n", "utf-8");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-revive", "running", { sessionId: "sess-1", pid: 999999 });
			writeRecoveryDescriptor(asyncRoot, "run-revive", "worker", sessionFile, root);
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => writeStatus(asyncRoot, "run-revive", "failed", {
					sessionId: "sess-1",
					steps: [{ agent: "worker", status: "failed", sessionFile }],
				}),
			}));

			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /1 failed/);
			assert.match(text, /Resume-first/);
			assert.match(text, /subagent_resume\(\{id:"run-revive", message:/);
			assert.match(text, /before reporting failure or launching a replacement/);
			assert.match(text, /only if revive fails or the user explicitly asks/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not advertise resume-first when the recovery descriptor is missing", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-no-recovery-descriptor-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const sessionFile = path.join(root, "worker-session.jsonl");
			fs.writeFileSync(sessionFile, "{}\n", "utf-8");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-no-descriptor", "running", { sessionId: "sess-1", pid: 999999 });
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => writeStatus(asyncRoot, "run-no-descriptor", "failed", {
					sessionId: "sess-1",
					steps: [{ agent: "worker", status: "failed", sessionFile }],
				}),
			}));

			assert.equal(result.isError, undefined);
			assert.doesNotMatch(textOf(result), /Resume-first/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("uses the single-child run session fallback with a matching recovery descriptor", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-run-session-fallback-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const sessionFile = path.join(root, "worker-session.jsonl");
			fs.writeFileSync(sessionFile, "{}\n", "utf-8");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-session-fallback", "running", { sessionId: "sess-1", pid: 999999 });
			writeRecoveryDescriptor(asyncRoot, "run-session-fallback", "worker", sessionFile, root);
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => writeStatus(asyncRoot, "run-session-fallback", "failed", {
					sessionId: "sess-1",
					sessionFile,
					steps: [{ agent: "worker", status: "failed" }],
				}),
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /Resume-first/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("tells blocking callers to reply and wait for intercom-detached failed runs", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-intercom-detach-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const sessionFile = path.join(root, "worker-session.jsonl");
			fs.writeFileSync(sessionFile, "{}\n", "utf-8");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-detached", "running", { sessionId: "sess-1", pid: 999999 });
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => writeStatus(asyncRoot, "run-detached", "failed", {
					sessionId: "sess-1",
					error: "Step failed: worker",
					steps: [{ agent: "worker", status: "failed", sessionFile, error: "Detached for intercom coordination before task completion." }],
				}),
			}));

			const text = textOf(result);
			assert.match(text, /Reply to the supervisor request first/);
			assert.match(text, /wait with subagent_wait\(\{id:/);
			assert.match(text, /do not resume or launch a replacement/);
			assert.doesNotMatch(text, /Resume-first/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("surfaces terminal completion payloads from the result file in details.completions", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-completions-file-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const resultsDir = path.join(root, "results");
			fs.mkdirSync(resultsDir, { recursive: true });
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => {
					writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
					fs.writeFileSync(path.join(resultsDir, "run-a.json"), JSON.stringify({
						id: "run-a",
						runId: "run-a",
						sessionId: "sess-1",
						agent: "workflow",
						mode: "workflow",
						state: "complete",
						success: true,
						results: [{
							agent: "reviewer",
							runId: "a1b2c3d4",
							success: true,
							outputState: "present",
							output: "full output text stays out of details",
							usage: { input: 100, output: 50, cacheRead: 25, cacheWrite: 5, cost: 0.001, turns: 1 },
							artifactPaths: {
								outputPath: "/tmp/a1b2c3d4_reviewer_0_output.md",
								metadataPath: "/tmp/a1b2c3d4_reviewer_0_meta.json",
							},
						}],
					}), "utf-8");
				},
			}));

			assert.equal(result.isError, undefined);
			const completions = result.details.completions;
			assert.equal(completions?.length, 1);
			assert.equal(completions![0]!.runId, "run-a");
			assert.equal(completions![0]!.mode, "workflow");
			assert.equal(completions![0]!.success, true);
			assert.deepEqual(result.usage, { input: 100, output: 50, cacheRead: 25, cacheWrite: 5, totalTokens: 180, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } });
			const child = completions![0]!.results?.[0];
			assert.equal(child?.agent, "reviewer");
			assert.equal(child?.runId, "a1b2c3d4");
			assert.equal(child?.artifactPaths?.metadataPath, "/tmp/a1b2c3d4_reviewer_0_meta.json");
			assert.equal("output" in (child ?? {}), false);
			// The result file is the watcher's to consume; the wait must not delete it.
			assert.equal(fs.existsSync(path.join(resultsDir, "run-a.json")), true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("carries a finished run's usage only on the first subagent_wait that returns it", async () => {
		const runId = `run-usage-once-${randomUUID()}`;
		writeStatus(DIRS.async, runId, "complete", { sessionId: "sess-1" });
		fs.mkdirSync(DIRS.results, { recursive: true });
		fs.writeFileSync(path.join(DIRS.results, `${runId}.json`), JSON.stringify({
			id: runId,
			runId,
			sessionId: "sess-1",
			mode: "single",
			state: "complete",
			success: true,
			results: [{ agent: "worker", success: true, usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.001, turns: 1 } }],
		}), "utf-8");
		const pi = { events: { on: () => () => {} }, on: () => {} } as never;
		const wait = createWaitExecute(pi, makeState("sess-1"));

		const first = await wait("call-1", { id: runId }, undefined, undefined, undefined);
		const repeated = await wait("call-2", { id: runId }, undefined, undefined, undefined);

		assert.equal(first.usage?.totalTokens, 150);
		assert.match(textOf(repeated), /is terminal/);
		assert.equal(repeated.details.completions?.[0]?.runId, runId);
		assert.equal(repeated.usage, undefined);
	});

	it("carries usage that a later result of the same run adds after an earlier wait returned it without usage", async () => {
		const runId = `run-usage-later-${randomUUID()}`;
		const publish = (state: AsyncStatus["state"], usage?: object): void => {
			writeStatus(DIRS.async, runId, state, { sessionId: "sess-1" });
			fs.mkdirSync(DIRS.results, { recursive: true });
			fs.writeFileSync(path.join(DIRS.results, `${runId}.json`), JSON.stringify({
				id: runId,
				runId,
				sessionId: "sess-1",
				mode: "single",
				state,
				success: state === "complete",
				results: [{ agent: "worker", success: state === "complete", ...(usage ? { usage } : {}) }],
			}), "utf-8");
		};
		const pi = { events: { on: () => () => {} }, on: () => {} } as never;
		const wait = createWaitExecute(pi, makeState("sess-1"));

		// An interrupt publishes a paused result before the children report their usage.
		publish("paused");
		const paused = await wait("call-1", { id: runId }, undefined, undefined, undefined);
		publish("complete", { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.001, turns: 1 });
		const final = await wait("call-2", { id: runId }, undefined, undefined, undefined);
		const repeated = await wait("call-3", { id: runId }, undefined, undefined, undefined);

		assert.equal(paused.usage, undefined);
		assert.equal(final.usage?.totalTokens, 150);
		assert.equal(repeated.usage, undefined);
	});

	it("records collected child usage per provider/model and keeps only unattributed usage on the result", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-usage-attribution-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const resultsDir = path.join(root, "results");
			fs.mkdirSync(resultsDir, { recursive: true });
			const state = makeState("sess-1");
			const records: Array<{ kind: string; provider: string; model: string; usage: { input: number; output: number; totalTokens: number; cost: { total: number } }; note?: string }> = [];
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				usageRecorder: { appendUsage: (record) => records.push(record) },
				sleep: async () => {
					writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
					fs.writeFileSync(path.join(resultsDir, "run-a.json"), JSON.stringify({
						id: "run-a",
						runId: "run-a",
						sessionId: "sess-1",
						agent: "workflow",
						mode: "workflow",
						state: "complete",
						success: true,
						results: [
							{ agent: "reviewer", success: true, model: "openai/gpt-5:high", usage: { input: 100, output: 50, cacheRead: 25, cacheWrite: 5, cost: 0.001, turns: 1 } },
							{ agent: "scout", success: true, model: "local-model", usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0.0002, turns: 1 } },
						],
					}), "utf-8");
				},
			}));

			assert.deepEqual(records.map(({ kind, provider, model, usage, note }) => ({ kind, provider, model, totalTokens: usage.totalTokens, cost: usage.cost.total, note })), [{ kind: "subagent", provider: "openai", model: "gpt-5", totalTokens: 180, cost: 0.001, note: "reviewer run-a" }]);
			assert.deepEqual(result.usage, { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0002 } });
			assert.deepEqual(result.details.completions?.[0]?.results?.map((child) => child.usage?.input), [100, 7]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("records through the wait tool only each run's undelivered per-model usage", async () => {
		const runId = `run-record-delta-${randomUUID()}`;
		const publish = (state: AsyncStatus["state"], input: number, output: number): void => {
			writeStatus(DIRS.async, runId, state, { sessionId: "sess-1" });
			fs.mkdirSync(DIRS.results, { recursive: true });
			fs.writeFileSync(path.join(DIRS.results, `${runId}.json`), JSON.stringify({
				id: runId,
				runId,
				sessionId: "sess-1",
				mode: "single",
				state,
				success: state === "complete",
				results: [{ agent: "worker", success: state === "complete", model: "openai/gpt-5", usage: { input, output, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 } }],
			}), "utf-8");
		};
		const records: Array<{ provider: string; model: string; usage: { input: number; output: number }; note?: string }> = [];
		const pi = { events: { on: () => () => {} }, on: () => {}, appendUsage: (record: (typeof records)[number]) => records.push(record) } as never;
		const wait = createWaitExecute(pi, makeState("sess-1"));

		publish("paused", 40, 20);
		await wait("call-1", { id: runId }, undefined, undefined, undefined);
		publish("complete", 100, 50);
		const final = await wait("call-2", { id: runId }, undefined, undefined, undefined);
		const repeated = await wait("call-3", { id: runId }, undefined, undefined, undefined);

		assert.deepEqual(records.map(({ provider, model, usage, note }) => ({ provider, model, input: usage.input, output: usage.output, note })), [
			{ provider: "openai", model: "gpt-5", input: 40, output: 20, note: `worker ${runId}` },
			{ provider: "openai", model: "gpt-5", input: 60, output: 30, note: `worker ${runId}` },
		]);
		assert.equal(final.usage, undefined);
		assert.equal(repeated.details.completions?.[0]?.runId, runId);
		assert.equal(repeated.usage, undefined);
		assert.equal(final.details.completions?.[0]?.results?.[0]?.usage?.input, 100);
	});

	it("surfaces bounded recovery guidance for a failed completion", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-recovery-completion-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const resultsDir = path.join(root, "results");
			fs.mkdirSync(resultsDir, { recursive: true });
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-recovery", "running", { sessionId: "sess-1", pid: 999999 });
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => {
					const recovery = {
						termination: "timed-out",
						changedFiles: ["input.md"],
						recoveryNeeded: true,
						reason: "timed-out-with-dirty-worktree",
						reportStatus: "missing",
						message: "raw recovery message must not cross the wait boundary",
						effects: { settlementDiagnostic: { finalTextPresent: true } },
					};
					writeStatus(asyncRoot, "run-recovery", "failed", {
						sessionId: "sess-1",
						steps: [{ agent: "worker", status: "failed", timedOut: true, timeoutRecovery: recovery }],
					});
					fs.writeFileSync(path.join(resultsDir, "run-recovery.json"), JSON.stringify({
						id: "run-recovery",
						runId: "run-recovery",
						sessionId: "sess-1",
						mode: "single",
						state: "failed",
						success: false,
						results: [{ agent: "worker", success: false, error: "Subagent timed out.", output: "raw output must not be copied", timeoutRecovery: recovery }],
					}), "utf-8");
				},
			}));

			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /Recovery needed: review the diff and artifacts before resuming or launching dependent stages\./);
			assert.match(text, /requested report: missing/);
			assert.match(text, /changed tracked files: input\.md/);
			assert.doesNotMatch(text, /raw recovery message|settlementDiagnostic|raw output/);
			const completion = result.details.completions?.[0];
			assert.equal(completion?.success, false);
			assert.deepEqual(completion?.results?.[0]?.timeoutRecovery, {
				termination: "timed-out",
				changedFiles: ["input.md"],
				recoveryNeeded: true,
				reason: "timed-out-with-dirty-worktree",
				reportStatus: "missing",
			});
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("surfaces terminal completion payloads from an indexed pending result file", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-completions-pending-"));
		const originalError = console.error;
		try {
			console.error = () => {};
			const asyncRoot = path.join(root, "runs");
			const resultsDir = path.join(root, "results");
			const publicResultPath = path.join(resultsDir, "run-pending.json");
			fs.mkdirSync(publicResultPath, { recursive: true });
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-pending", "running", { sessionId: "sess-1", pid: 999999 });

			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => {
					writeStatus(asyncRoot, "run-pending", "complete", { sessionId: "sess-1" });
					assert.deepEqual(writeAsyncResultFile(publicResultPath, {
						id: "run-pending",
						runId: "run-pending",
						sessionId: "sess-1",
						agent: "worker",
						mode: "single",
						state: "complete",
						success: true,
						results: [{ agent: "worker", success: true, outputState: "present" }],
					}), { state: "pending" });
				},
			}));

			assert.equal(result.isError, undefined);
			assert.equal(result.details.completions?.[0]?.runId, "run-pending");
			assert.equal(result.details.completions?.[0]?.success, true);
			assert.equal(result.details.completions?.[0]?.results?.[0]?.agent, "worker");
			assert.equal(fs.statSync(publicResultPath).isDirectory(), true);
		} finally {
			console.error = originalError;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports malformed unindexed public result payloads", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-completions-malformed-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const resultsDir = path.join(root, "results");
			fs.mkdirSync(resultsDir, { recursive: true });
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-bad", "running", { sessionId: "sess-1", pid: 999999 });
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => {
					writeStatus(asyncRoot, "run-bad", "complete", { sessionId: "sess-1" });
					fs.writeFileSync(path.join(resultsDir, "run-bad.json"), "{not json", "utf-8");
				},
			}));

			assert.equal(result.isError, true);
			assert.equal(result.details.completions, undefined);
			assert.match(textOf(result), /Failed to read subagent result .*run-bad\.json/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("surfaces completions from the watcher record when the result file is already consumed", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-completions-record-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-b", "running", { sessionId: "sess-1", pid: 999999 });
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => {
					writeStatus(asyncRoot, "run-b", "complete", { sessionId: "sess-1" });
					// Simulates the watcher: payload recorded, file consumed and deleted.
					recordWaitCompletion(state, "run-b", {
						runId: "run-b",
						sessionId: "sess-1",
						agent: "worker",
						mode: "single",
						state: "complete",
						success: true,
						results: [{ agent: "worker", success: true, outputState: "present" }],
					}, Date.now(), 60_000);
				},
			}));

			assert.equal(result.isError, undefined);
			const completions = result.details.completions;
			assert.equal(completions?.length, 1);
			assert.equal(completions![0]!.runId, "run-b");
			assert.equal(completions![0]!.results?.[0]?.agent, "worker");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("wakes when a run needs attention, not only on completion", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-attn-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			// Two runs, all:true so it would normally block until both finish.
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "run-b", "running", { sessionId: "sess-1", pid: 999998 });

			// Neither completes; run-a flags needs_attention (blocked for a decision).
			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 1) {
					writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999, activityState: "needs_attention" });
				}
			};

			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /need attention/i, "should report the attention run");
			assert.match(text, /steer a top-level live async child, resume a paused\/completed\/failed child, or interrupt explicitly/);
			assert.match(text, /run-a/, "should name the attention run");
			assert.ok(polls <= 2, `should break on attention promptly, polled ${polls}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("yields without an error when the user sends a message", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-user-input-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			const userInput = new AbortController();
			let polls = 0;
			const sleep = async (_ms: number, signal?: AbortSignal) => {
				polls += 1;
				userInput.abort();
				assert.equal(signal?.aborted, true, "a user message should wake the poll sleep");
			};

			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { sleep, userInputSignal: userInput.signal }));
			assert.equal(result.isError, undefined);
			assert.deepEqual(result.details.wait, { reason: "user_input", timedOut: false, activeRunIds: ["run-a"], activeProviderItems: [] });
			assert.match(textOf(result), /user sent a message/);
			assert.equal(polls, 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("can keep blocking through idle attention when stopOnAttention is false", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-tolerant-attn-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });

			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 1) {
					writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999, activityState: "needs_attention" });
				}
				if (polls === 2) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			};

			const result = await waitForSubagents({ all: true, stopOnAttention: false }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /1 complete/);
			assert.equal(polls, 2, "tolerant wait should not return on idle attention");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("tells the caller how to wait through attention that is not a supervisor request", async (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-attn-hint-"));
		t.after(() => fs.rmSync(root, { recursive: true, force: true }));
		const asyncRoot = path.join(root, "runs");
		const state = makeState("sess-1");
		const hint = /still running and none is waiting on a supervisor reply\. To keep waiting through this kind of attention, call subagent_wait\(\{stopOnAttention:false\}\) again/;

		writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999, activityState: "needs_attention", currentTool: "bash" });
		const watchdog = await waitForSubagents({ id: "run-a" }, undefined, baseDeps(root, state));
		assert.match(textOf(watchdog), /attention required/);
		assert.match(textOf(watchdog), hint);

		writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999, activityState: "needs_attention", currentTool: "contact_supervisor" });
		const supervisor = await waitForSubagents({ id: "run-a" }, undefined, baseDeps(root, state));
		assert.match(textOf(supervisor), /Reply to any pending supervisor request/);
		assert.doesNotMatch(textOf(supervisor), hint);
	});

	it("still stops tolerant waits for supervisor attention", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-tolerant-supervisor-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });

			let polls = 0;
			const sleep = async () => {
				polls += 1;
				writeStatus(asyncRoot, "run-a", "running", {
					sessionId: "sess-1",
					pid: 999999,
					activityState: "needs_attention",
					currentTool: "contact_supervisor",
				});
			};

			const result = await waitForSubagents({ all: true, stopOnAttention: false }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /Reply to any pending supervisor request/);
			assert.match(textOf(result), /run-a/);
			assert.equal(polls, 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("yields without an error for internal auto-drain on a durable supervisor barrier", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-drain-supervisor-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });

			let pending = false;
			const result = await waitForSubagents({ all: true, stopOnAttention: false }, undefined, baseDeps(root, state, {
				failOnAttention: true,
				hasPendingSupervisorRequest: () => pending,
				sleep: async () => {
					pending = true;
					writeStatus(asyncRoot, "run-a", "running", {
						sessionId: "sess-1",
						pid: 999999,
						activityState: "needs_attention",
						currentTool: "contact_supervisor",
					});
				},
			}));

			assertSupervisorYield(result, ["run-a"]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("yields when a durable descendant request appears during the wait before status projection", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-drain-nested-supervisor-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "workflow-a", "running", {
				sessionId: "sess-1",
				pid: 999999,
				mode: "workflow",
				steps: [{ agent: "workflow", status: "running" }],
			});
			let pending = false;
			let polls = 0;
			let clock = 0;
			const result = await waitForSubagents({ all: true, stopOnAttention: false, timeoutMs: 50 }, undefined, baseDeps(root, state, {
				failOnAttention: true,
				hasPendingSupervisorRequest: () => pending,
				now: () => clock,
				sleep: async () => {
					polls++;
					pending = true;
					clock = 100;
				},
			}));

			assertSupervisorYield(result, ["workflow-a"]);
			assert.equal(polls, 1, "the durable mailbox must stop an already-running wait without status projection");
			const persisted = JSON.parse(fs.readFileSync(path.join(asyncRoot, "workflow-a", "status.json"), "utf-8")) as { state: string };
			assert.equal(persisted.state, "running", "yielding must not mark the workflow terminal");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports every still-active initial identity for a mixed supervisor yield", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-supervisor-mixed-scope-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "async-a", "running", { sessionId: "sess-1", pid: 999999 });
			state.foregroundRuns = new Map(["fg-a", "fg-b"].map((runId, index) => [runId, {
				runId, mode: "single" as const, cwd: root, sessionId: "sess-1", updatedAt: 1,
				children: [{ agent: "worker", index, status: "detached" as const, updatedAt: 1 }],
			}]));
			const provider = { provider: "herdr", id: "pane-a", sessionId: "sess-1" };
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				hasPendingSupervisorRequest: () => true,
				backgroundWork: { snapshot: () => ({ providers: ["herdr"], items: [provider] }), wakeChannels: () => [] },
			}));
			assertSupervisorYield(result, ["async-a", "fg-a", "fg-b"], [{ provider: "herdr", id: "pane-a" }]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("foreground aggregate yield filters terminal, new, newly detached, and foreign work from its initial scope", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-supervisor-foreground-scope-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map([
				["fg-first", { runId: "fg-first", mode: "single", cwd: root, sessionId: "sess-1", updatedAt: 1, children: [
					{ agent: "worker", index: 0, status: "detached", updatedAt: 1 },
					{ agent: "worker", index: 1, status: "completed", updatedAt: 1 },
				] }],
				["fg-later", { runId: "fg-later", mode: "single", cwd: root, sessionId: "sess-1", updatedAt: 1, children: [{ agent: "worker", index: 0, status: "detached", updatedAt: 1 }] }],
				["fg-foreign", { runId: "fg-foreign", mode: "single", cwd: root, sessionId: "sess-2", updatedAt: 1, children: [{ agent: "worker", index: 0, status: "detached", updatedAt: 1 }] }],
			] as never);
			let pending = false;
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				hasPendingSupervisorRequest: () => pending,
				sleep: async () => {
					state.foregroundRuns!.get("fg-first")!.children[0]!.status = "completed";
					state.foregroundRuns!.get("fg-first")!.children[1]!.status = "detached";
					state.foregroundRuns!.set("fg-new", { runId: "fg-new", mode: "single", cwd: root, sessionId: "sess-1", updatedAt: 2, children: [{ agent: "worker", index: 0, status: "detached", updatedAt: 2 }] });
					pending = true;
				},
			}));
			assertSupervisorYield(result, ["fg-later"]);
			assert.equal(state.foregroundRuns.get("fg-later")!.children[0]!.status, "detached");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	for (const currentTool of ["contact_supervisor", "intercom"]) {
		it(`still errors for ${currentTool} attention without a durable owned request`, async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-drain-unowned-supervisor-"));
			try {
				const asyncRoot = path.join(root, "runs");
				const state = makeState("sess-1");
				writeStatus(asyncRoot, "run-a", "running", {
					sessionId: "sess-1",
					pid: 999999,
					activityState: "needs_attention",
					currentTool,
				});
				const result = await waitForSubagents({ all: true, stopOnAttention: false }, undefined, baseDeps(root, state, {
					failOnAttention: true,
					hasPendingSupervisorRequest: () => false,
				}));
				assert.equal(result.isError, true);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		});
	}

	it("still errors for non-supervisor attention during internal auto-drain", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-drain-nonsupervisor-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", {
				sessionId: "sess-1",
				pid: 999999,
				activityState: "needs_attention",
				currentTool: "read",
			});
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { failOnAttention: true }));
			assert.equal(result.isError, true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports runs that already need attention before waiting starts", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-initial-attn-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-blocked", "running", { sessionId: "sess-1", pid: 999999, activityState: "needs_attention" });

			let polls = 0;
			const result = await waitForSubagents({}, undefined, baseDeps(root, state, {
				sleep: async () => { polls += 1; },
			}));

			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.doesNotMatch(text, /nothing to wait for/i);
			assert.match(text, /need attention/i);
			assert.match(text, /run-blocked/);
			assert.equal(polls, 0, "initial attention should return without polling");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports step-level attention even when the aggregate flag has not caught up", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-step-attn-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-step-blocked", "running", {
				sessionId: "sess-1",
				pid: 999999,
				steps: [{ agent: "worker", status: "running", activityState: "needs_attention" }],
			});

			let polls = 0;
			const result = await waitForSubagents({}, undefined, baseDeps(root, state, {
				sleep: async () => { polls += 1; },
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /need attention/i);
			assert.match(textOf(result), /run-step-blocked/);
			assert.equal(polls, 0, "step-level attention should return without polling");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("by default returns as soon as the FIRST run finishes, leaving the rest in flight", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-first-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "run-b", "running", { sessionId: "sess-1", pid: 999998 });
			writeStatus(asyncRoot, "run-c", "running", { sessionId: "sess-1", pid: 999997 });

			// Only run-a finishes; b and c stay running forever.
			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 1) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			};

			const result = await waitForSubagents({}, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /1 of 3 run\(s\) finished/);
			assert.match(text, /1 complete/);
			assert.match(text, /2 run\(s\) still in flight/);
			assert.ok(polls <= 2, `first-completion should return promptly, polled ${polls}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("only waits for runs belonging to the current session", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-session-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-other", "running", { sessionId: "sess-2", pid: 999999 });
			const result = await waitForSubagents({}, undefined, baseDeps(root, state));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /nothing to wait for/i);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("summarizes only runs that were active when waiting began", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-summary-scope-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "old-complete", "complete", { sessionId: "sess-1" });
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });

			const sleep = async () => {
				writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			};

			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /1 complete/);
			assert.doesNotMatch(text, /2 complete/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("waits for session-owned detached foreground runs when all is true", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-foreground-all-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map([["foreground-alpha", {
				runId: "foreground-alpha", mode: "single", cwd: root, sessionId: "sess-1", updatedAt: 1,
				children: [{ agent: "reviewer", index: 0, status: "detached", updatedAt: 1 }],
			}]]);
			let polls = 0;
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => {
					polls += 1;
					state.foregroundRuns!.get("foreground-alpha")!.children[0]!.status = "completed";
				},
			}));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /remembered detached foreground run "foreground-alpha"/i);
			assert.equal(polls, 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves timeout metadata and every active foreground identity for aggregate waits", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-foreground-timeout-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map(["foreground-a", "foreground-b"].map((runId) => [runId, {
				runId, mode: "single", cwd: root, sessionId: "sess-1", updatedAt: 1,
				children: [{ agent: "worker", index: 0, status: "detached", updatedAt: 1 }],
			}]));
			let clock = 0;
			const result = await waitForSubagents({ all: true, timeoutMs: 500 }, undefined, baseDeps(root, state, {
				now: () => clock,
				sleep: async (ms) => { clock += ms + 500; },
			}));

			assert.doesNotMatch(textOf(result), /; done\./);
			assert.deepEqual(result.details.wait, {
				reason: "window_elapsed",
				timedOut: true,
				activeRunIds: ["foreground-a", "foreground-b"],
				activeProviderItems: [],
			});
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns async supervisor attention without waiting on foreground descendants", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-attention-before-foreground-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-blocked", "running", {
				sessionId: "sess-1", pid: 999999, activityState: "needs_attention", currentTool: "contact_supervisor",
			});
			state.foregroundRuns = new Map([["foreground-live", {
				runId: "foreground-live", mode: "single", cwd: root, sessionId: "sess-1", updatedAt: 1,
				children: [{ agent: "worker", index: 0, status: "detached", updatedAt: 1 }],
			}]]);
			let sleeps = 0;
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => { sleeps += 1; },
			}));

			assert.match(textOf(result), /Reply to any pending supervisor request/);
			assert.equal(sleeps, 0);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("all:true ignores foreground work detached after invocation", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-new-foreground-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-initial", "running", { sessionId: "sess-1", pid: 999999 });
			let sleeps = 0;
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				sleep: async () => {
					sleeps += 1;
					writeStatus(asyncRoot, "run-initial", "complete", { sessionId: "sess-1" });
					state.foregroundRuns = new Map([["foreground-late", {
						runId: "foreground-late", mode: "single", cwd: root, sessionId: "sess-1", updatedAt: 1,
						children: [{ agent: "worker", index: 0, status: "detached", updatedAt: 1 }],
					}]]);
				},
			}));

			assert.match(textOf(result), /1 complete/);
			assert.doesNotMatch(textOf(result), /foreground-late/);
			assert.equal(sleeps, 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("waits for a remembered detached foreground run by id and ignores other sessions", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-foreground-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map([
				["foreground-alpha", {
					runId: "foreground-alpha",
					mode: "single",
					cwd: root,
					sessionId: "sess-1",
					updatedAt: 1,
					children: [{ agent: "reviewer", index: 0, status: "detached", updatedAt: 1 }],
				}],
				["foreground-other", {
					runId: "foreground-other",
					mode: "single",
					cwd: root,
					sessionId: "sess-2",
					updatedAt: 1,
					children: [{ agent: "worker", index: 0, status: "detached", updatedAt: 1 }],
				}],
			]);
			let polls = 0;
			const result = await waitForSubagents({ id: "foreground-al" }, undefined, baseDeps(root, state, {
				sleep: async () => {
					polls += 1;
					state.foregroundRuns!.get("foreground-alpha")!.children[0] = {
						agent: "reviewer",
						index: 0,
						status: "completed",
						finalOutput: "Recovered review",
						updatedAt: 2,
					};
				},
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /remembered detached foreground run "foreground-alpha"/i);
			assert.match(textOf(result), /1 completed/);
			assert.equal(polls, 1);

			const otherSession = await waitForSubagents({ id: "foreground-other" }, undefined, baseDeps(root, state));
			assert.match(textOf(otherSession), /No active run matched/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("yields a foreground-only wait when a durable request appears before timeout", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-foreground-supervisor-yield-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map([["foreground-live", {
				runId: "foreground-live",
				mode: "single",
				cwd: root,
				sessionId: "sess-1",
				updatedAt: 1,
				children: [{ agent: "worker", index: 0, status: "detached", updatedAt: 1 }],
			}]]);
			let pending = false;
			let clock = 0;
			let polls = 0;
			const result = await waitForSubagents({ all: true, timeoutMs: 50 }, undefined, baseDeps(root, state, {
				hasPendingSupervisorRequest: () => pending,
				now: () => clock,
				sleep: async () => {
					polls++;
					pending = true;
					clock = 100;
				},
			}));

			assert.equal(polls, 1);
			assertSupervisorYield(result, ["foreground-live"]);
			assert.equal(state.foregroundRuns.get("foreground-live")!.children[0]!.status, "detached");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("wakes when a remembered detached foreground run needs attention", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-foreground-attn-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map([["foreground-blocked", {
				runId: "foreground-blocked",
				mode: "single",
				cwd: root,
				sessionId: "sess-1",
				updatedAt: 1,
				children: [{ agent: "researcher", index: 0, status: "detached", updatedAt: 1 }],
			}]]);
			let polls = 0;
			const result = await waitForSubagents({ id: "foreground-blocked", timeoutMs: 30_000 }, undefined, baseDeps(root, state, {
				sleep: async () => {
					polls += 1;
					state.foregroundRuns!.get("foreground-blocked")!.children[0] = {
						agent: "researcher",
						index: 0,
						status: "detached",
						activityState: "needs_attention",
						currentTool: "contact_supervisor",
						updatedAt: 2,
					};
				},
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /attention required/i);
			assert.match(textOf(result), /foreground-blocked/);
			assert.match(textOf(result), /researcher#0/);
			assert.match(textOf(result), /Reply to any pending supervisor request/);
			assert.equal(polls, 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps waiting after a resolved supervisor reply even if idle needs_attention remains", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-foreground-idle-attn-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map([["foreground-working", {
				runId: "foreground-working",
				mode: "single",
				cwd: root,
				sessionId: "sess-1",
				updatedAt: 1,
				children: [{
					agent: "worker",
					index: 0,
					status: "detached",
					activityState: "needs_attention",
					updatedAt: 1,
				}],
			}]]);
			let polls = 0;
			const result = await waitForSubagents({ id: "foreground-working", timeoutMs: 30_000 }, undefined, baseDeps(root, state, {
				sleep: async () => {
					polls += 1;
					state.foregroundRuns!.get("foreground-working")!.children[0] = {
						agent: "worker",
						index: 0,
						status: "completed",
						updatedAt: 2,
					};
				},
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /done/i);
			assert.equal(polls, 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("wakes a remembered foreground wait on a repeated supervisor request event", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-foreground-supervisor-"));
		try {
			const state = makeState("sess-1");
			state.foregroundRuns = new Map([["foreground-repeated", {
				runId: "foreground-repeated",
				mode: "single",
				cwd: root,
				sessionId: "sess-1",
				updatedAt: 1,
				children: [{ agent: "worker", index: 0, status: "detached", updatedAt: 1 }],
			}]]);
			const handlers = new Map<string, Array<(data: unknown) => void>>();
			const events = {
				on(channel: string, handler: (data: unknown) => void) {
					const list = handlers.get(channel) ?? [];
					list.push(handler);
					handlers.set(channel, list);
					return () => handlers.set(channel, (handlers.get(channel) ?? []).filter((candidate) => candidate !== handler));
				},
				emit(channel: string, data: unknown) {
					for (const handler of handlers.get(channel) ?? []) handler(data);
				},
			};
			const startedAt = Date.now();
			const waiting = waitForSubagents({ id: "foreground-repeated", timeoutMs: 30_000 }, undefined, baseDeps(root, state, {
				events,
				pollIntervalMs: 10_000,
			}));

			setTimeout(() => {
				const child = state.foregroundRuns!.get("foreground-repeated")!.children[0]!;
				child.activityState = "needs_attention";
				child.currentTool = "contact_supervisor";
				events.emit("pi-intercom:detach-request", { runId: "foreground-repeated", childIndex: 0 });
			}, 15);

			const result = await waiting;
			assert.match(textOf(result), /attention required/i);
			assert.ok(Date.now() - startedAt < 5_000, "supervisor request should wake wait before the poll interval");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("streams detached foreground transcript activity while waiting", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-foreground-progress-"));
		try {
			const transcriptPath = path.join(root, "foreground-transcript.jsonl");
			const ts = Date.now();
			fs.writeFileSync(transcriptPath, [
				JSON.stringify({ version: 1, recordType: "message", sourceEventType: "initial_prompt", role: "user", text: "large delegated task", ts }),
				JSON.stringify({ version: 1, recordType: "message", sourceEventType: "message_end", role: "assistant", text: "I found the relevant renderer path.", ts: ts + 1 }),
				JSON.stringify({ version: 1, recordType: "tool_start", toolName: "edit", argsPreview: "{ path: src/render.ts }", ts: ts + 2 }),
				"{\"recordType\":\"message\"", // Simulate a concurrent partial append.
			].join("\n"), "utf-8");

			const state = makeState("sess-1");
			state.foregroundRuns = new Map([["foreground-live", {
				runId: "foreground-live",
				mode: "single",
				cwd: root,
				sessionId: "sess-1",
				updatedAt: ts,
				children: [{ agent: "worker", index: 0, status: "detached", transcriptPath, updatedAt: ts }],
			}]]);
			const updates: string[] = [];
			const result = await waitForSubagents({ id: "foreground-live" }, undefined, baseDeps(root, state, {
				onUpdate: (update) => updates.push(textOf(update)),
				sleep: async () => {
					state.foregroundRuns!.get("foreground-live")!.children[0] = {
						agent: "worker",
						index: 0,
						status: "completed",
						finalOutput: "Implemented the renderer fix.",
						transcriptPath,
						updatedAt: ts + 3,
					};
				},
			}));

			assert.equal(result.isError, undefined);
			assert.equal(updates.length, 1);
			assert.match(updates[0]!, /Waiting for detached foreground run "foreground-live"/);
			assert.match(updates[0]!, /worker · working after supervisor handoff/);
			assert.match(updates[0]!, /current: edit: \{ path: src\/render\.ts \}/);
			assert.match(updates[0]!, /assistant: I found the relevant renderer path\./);
			assert.doesNotMatch(updates[0]!, /large delegated task/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not claim completion when a detached foreground run disappears or the active session changes", async () => {
		for (const scenario of ["missing", "session-change"] as const) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-wait-foreground-${scenario}-`));
			try {
				const state = makeState("sess-1");
				state.foregroundRuns = new Map([["foreground-still-live", {
					runId: "foreground-still-live",
					mode: "single",
					cwd: root,
					sessionId: "sess-1",
					updatedAt: 1,
					children: [{ agent: "reviewer", index: 0, status: "detached", updatedAt: 1 }],
				}]]);
				const result = await waitForSubagents({ id: "foreground-still", timeoutMs: 5000 }, undefined, baseDeps(root, state, {
					sleep: async () => {
						if (scenario === "missing") state.foregroundRuns!.delete("foreground-still-live");
						else state.currentSessionId = "sess-2";
					},
				}));

				assert.equal(result.isError, true);
				assert.doesNotMatch(textOf(result), /; done\./);
				assert.match(textOf(result), scenario === "missing" ? /disappeared before a terminal child result/ : /active session changed/);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		}
	});

	it("rejects ambiguous prefixes across async and remembered foreground runs", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-cross-kind-"));
		try {
			const state = makeState("sess-1");
			writeStatus(path.join(root, "runs"), "shared-x-async", "running", { sessionId: "sess-1", pid: 999999 });
			state.foregroundRuns = new Map([["shared-x-foreground", {
				runId: "shared-x-foreground",
				mode: "single",
				cwd: root,
				sessionId: "sess-1",
				updatedAt: 1,
				children: [{ agent: "reviewer", index: 0, status: "detached", updatedAt: 1 }],
			}]]);

			const result = await waitForSubagents({ id: "shared-x" }, undefined, baseDeps(root, state));
			assert.equal(result.isError, true);
			assert.match(textOf(result), /Ambiguous subagent run id prefix "shared-x"/);
			assert.match(textOf(result), /shared-x-async/);
			assert.match(textOf(result), /shared-x-foreground/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("preserves current-session prefix matches when a foreign exact id collides", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-session-prefix-collision-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-alph", "running", { sessionId: "sess-2", pid: 999999 });
			writeStatus(asyncRoot, "run-alpha-current", "running", { sessionId: "sess-1", pid: 999998 });

			const result = await waitForSubagents({ id: "run-alph" }, undefined, baseDeps(root, state, {
				sleep: async () => writeStatus(asyncRoot, "run-alpha-current", "complete", { sessionId: "sess-1" }),
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /run "run-alph".*done/is);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects symlinked prefix entries during foreign exact-id fallback", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-session-prefix-symlink-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const outsideRoot = path.join(root, "outside");
			const outsideRun = path.join(outsideRoot, "run-alpha");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run", "running", { sessionId: "sess-2", pid: 999998 });
			writeStatus(outsideRoot, "run-alpha", "running", { sessionId: "sess-1", pid: 999999 });
			fs.symlinkSync(outsideRun, path.join(asyncRoot, "run-alpha"), "dir");
			const reconciledPids: number[] = [];
			let sleeps = 0;

			const result = await waitForSubagents({ id: "run" }, undefined, baseDeps(root, state, {
				kill: (pid) => {
					reconciledPids.push(pid);
					return true;
				},
				sleep: async () => {
					sleeps += 1;
					writeStatus(outsideRoot, "run-alpha", "complete", { sessionId: "sess-1" });
				},
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /No active run matched "run"/);
			assert.deepEqual(reconciledPids, [], "foreign and outside runs must not be reconciled");
			assert.equal(sleeps, 0, "outside symlink target must not be returned as active");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects symlinked targeted run directories before reconciliation", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-symlink-id-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const outsideRun = path.join(root, "outside-run");
			const state = makeState("sess-1");
			writeStatus(path.dirname(outsideRun), path.basename(outsideRun), "running", { sessionId: "sess-1", pid: 999999 });
			fs.mkdirSync(asyncRoot, { recursive: true });
			fs.symlinkSync(outsideRun, path.join(asyncRoot, "link"), "dir");
			let reconciled = false;

			const result = await waitForSubagents({ id: "link" }, undefined, baseDeps(root, state, {
				kill: () => {
					reconciled = true;
					throw new Error("symlink target should not be reconciled");
				},
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /No active run matched "link"/);
			assert.equal(reconciled, false);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("can target a single run by id prefix", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-id-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-alpha", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "run-beta", "running", { sessionId: "sess-1", pid: 999998 });

			let polls = 0;
			const sleep = async () => {
				polls += 1;
				// Only alpha finishes; beta stays running but we're not waiting on it.
				if (polls === 1) writeStatus(asyncRoot, "run-alpha", "complete", { sessionId: "sess-1" });
			};

			const result = await waitForSubagents({ id: "run-alph" }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /run "run-alph".*done/is);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects ambiguous id prefixes but lets exact ids win", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-ambiguous-id-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "prefix-aa-1", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "prefix-aa-2", "running", { sessionId: "sess-1", pid: 999998 });
			writeStatus(asyncRoot, "run", "running", { sessionId: "sess-1", pid: 999997 });

			const ambiguous = await waitForSubagents({ id: "prefix-aa" }, undefined, baseDeps(root, state));
			assert.equal(ambiguous.isError, true);
			assert.match(textOf(ambiguous), /Ambiguous subagent run id prefix "prefix-aa"/);
			assert.match(textOf(ambiguous), /prefix-aa-2/);

			let polls = 0;
			const exact = await waitForSubagents({ id: "run" }, undefined, baseDeps(root, state, {
				sleep: async () => {
					polls += 1;
					writeStatus(asyncRoot, "run", "complete", { sessionId: "sess-1" });
				},
			}));

			assert.equal(exact.isError, undefined);
			assert.match(textOf(exact), /run "run".*done/is);
			assert.equal(polls, 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not reconcile unrelated runs when waiting for an exact id", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-exact-id-scan-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "target-run", "running", { sessionId: "sess-1", pid: 999999 });
			writeStatus(asyncRoot, "other-run-a", "running", { sessionId: "sess-1", pid: 999998 });
			writeStatus(asyncRoot, "other-run-b", "running", { sessionId: "sess-1", pid: 999997 });

			let probes = 0;
			const result = await waitForSubagents({ id: "target-run" }, undefined, baseDeps(root, state, {
				kill: () => {
					probes++;
					return true;
				},
				sleep: async () => writeStatus(asyncRoot, "target-run", "complete", { sessionId: "sess-1" }),
			}));

			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /run "target-run".*done/is);
			assert.equal(probes, 1, "exact-id waits should reconcile only the selected run");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rejects dot-segment ids before probing outside the async root", async () => {
		for (const id of [".", ".."]) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-dot-id-"));
			try {
				const asyncRoot = path.join(root, "runs");
				const state = makeState("sess-1");
				fs.writeFileSync(path.join(root, "status.json"), JSON.stringify({
					runId: id,
					mode: "single",
					state: "running",
					startedAt: Date.now(),
					lastUpdate: Date.now(),
					sessionId: "sess-1",
					steps: [{ agent: "outside", status: "running" }],
				}), "utf-8");

				const result = await waitForSubagents({ id }, undefined, baseDeps(root, state));

				assert.equal(result.isError, undefined);
				assert.ok(textOf(result).includes(`No active run matched "${id}"`));
				assert.equal(fs.existsSync(path.join(asyncRoot, "status.json")), false);
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		}
	});

	it("times out while runs are still active and reports them", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-timeout-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-stuck", "running", { sessionId: "sess-1", pid: 999999 });

			// Virtual clock that jumps past the timeout on the first sleep.
			let clock = 0;
			const now = () => clock;
			const sleep = async (ms: number) => {
				clock += ms + 10_000;
			};

			const result = await waitForSubagents({ timeoutMs: 5_000 }, undefined, baseDeps(root, state, { now, sleep }));
			assert.equal(result.isError, undefined);
			const text = textOf(result);
			assert.match(text, /window elapsed after 5\.0s/i, "explicit timeoutMs must override the configured default");
			assert.match(text, /run-stuck \(running\)/);
			assert.deepEqual(result.details.wait, {
				reason: "window_elapsed",
				timedOut: true,
				activeRunIds: ["run-stuck"],
				activeProviderItems: [],
			});
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reports still-active provider identities when the wait window elapses", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-provider-timeout-"));
		try {
			const state = makeState("sess-1");
			let clock = 0;
			const result = await waitForSubagents({ timeoutMs: 1_000 }, undefined, baseDeps(root, state, {
				now: () => clock,
				sleep: async (ms) => { clock += ms + 10_000; },
				backgroundWork: {
					snapshot: () => ({
						providers: ["herdr"],
						items: [{ provider: "herdr", id: "pane-1", sessionId: "sess-1" }],
					}),
					wakeChannels: () => [],
				},
			}));

			assert.equal(result.isError, undefined);
			assert.deepEqual(result.details.wait?.activeProviderItems, [{ provider: "herdr", id: "pane-1" }]);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("resolves early when the turn is aborted", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-abort-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-x", "running", { sessionId: "sess-1", pid: 999999 });

			const controller = new AbortController();
			const sleep = async () => {
				controller.abort();
			};

			const result = await waitForSubagents({}, controller.signal, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, true);
			assert.match(textOf(result), /aborted/i);
			assert.match(textOf(result), /run-x \(running\)/);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("wakes immediately on an event bus emission instead of waiting the poll interval", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-event-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });

			// Fake bus. Emitting on a wake channel should end wait's sleep early.
			const handlers = new Map<string, Array<(d: unknown) => void>>();
			const events = {
				on(channel: string, handler: (d: unknown) => void) {
					const list = handlers.get(channel) ?? [];
					list.push(handler);
					handlers.set(channel, list);
					return () => {
						const l = handlers.get(channel) ?? [];
						handlers.set(channel, l.filter((h) => h !== handler));
					};
				},
				emit(channel: string, data: unknown) {
					for (const h of handlers.get(channel) ?? []) h(data);
				},
			};

			let sleepCalls = 0;
			let sleepArmed!: () => void;
			const armed = new Promise<void>((resolve) => { sleepArmed = resolve; });
			const sleep = (_ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
				sleepCalls += 1;
				signal?.addEventListener("abort", resolve, { once: true });
				sleepArmed();
			});

			const p = waitForSubagents({ all: true }, undefined, baseDeps(root, state, {
				events,
				pollIntervalMs: 10_000,
				sleep,
			}));

			await armed;
			writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			events.emit("subagent:async-complete", { id: "run-a" });

			const result = await Promise.race([
				p,
				new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("event wake did not resolve the wait")), 1_000)),
			]);
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /done/i);
			assert.ok(sleepCalls >= 1, "poll-interval sleep still armed as fallback");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("still resolves via poll when no event bus is provided (fallback)", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wait-nobus-"));
		try {
			const asyncRoot = path.join(root, "runs");
			const state = makeState("sess-1");
			writeStatus(asyncRoot, "run-a", "running", { sessionId: "sess-1", pid: 999999 });
			let polls = 0;
			const sleep = async () => {
				polls += 1;
				if (polls === 1) writeStatus(asyncRoot, "run-a", "complete", { sessionId: "sess-1" });
			};
			// No `events` in deps → pure poll path.
			const result = await waitForSubagents({ all: true }, undefined, baseDeps(root, state, { sleep }));
			assert.equal(result.isError, undefined);
			assert.match(textOf(result), /done/i);
			assert.ok(polls >= 1);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
