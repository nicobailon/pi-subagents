/**
 * A top-level retained resume must give the revived child a nested-event route keyed to its
 * new run id, so the children it launches are visible to the owning session, while the
 * children its source run launched stay visible to the revived child.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeAgent, makeMinimalCtx } from "../support/helpers.ts";
import { findNestedRouteForRootId, nestedRunScope, projectNestedEvents, type NestedRoute } from "../../src/runs/shared/nested-events.ts";
import type { ChildRuntimeConfig } from "../../src/runs/shared/child-runtime-config.ts";
import {
	installAsyncExecutionHooks, available, isAsyncAvailable, executeAsyncSingle, tempDir, mockPi,
	readAsyncPayload, makeAsyncExecutor, waitForMockPiRuntime, createSubagentExecutor,
} from "../support/async-execution-fixture.ts";
import { createEventBus } from "../support/helpers.ts";

// Resume revives a retained session, so the source run is a fork with pre-created
// parent and child session files (same pattern as session-sharing-resume).
const forkCtx = (name: string) => {
	const parentSessionFile = path.join(tempDir, `${name}-parent.jsonl`);
	const header = JSON.stringify({ type: "session", version: 1, id: name, cwd: fs.realpathSync(tempDir) });
	fs.writeFileSync(parentSessionFile, `${header}\n`);
	return { ...makeMinimalCtx(tempDir), sessionManager: { getSessionId: () => `${name}-session`, getSessionFile: () => parentSessionFile, getLeafId: () => "leaf", openSession: (_file: string, dir?: string) => ({ createBranchedSession: () => {
		const sessionFile = path.join(dir ?? path.dirname(parentSessionFile), `${name}-child.jsonl`);
		fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
		fs.writeFileSync(sessionFile, `${header}\n`);
		return sessionFile;
	} }) } };
};

// A child launched from inside a nested run, with a saved session a later resume can reopen.
const launchDescendant = (id: string, runtime: Record<string, unknown>, cwd = tempDir) => {
	const sessionFile = path.join(tempDir, "sessions", id, "session.jsonl");
	fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
	fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 1, id, cwd: fs.realpathSync(cwd) })}\n`);
	return executeAsyncSingle(id, {
		agent: "worker",
		task: "Descendant work",
		agentConfig: makeAgent("worker"),
		ctx: { pi: { events: { emit() {} } }, cwd, currentSessionId: "nested-resume-owner", childRuntime: runtime as unknown as ChildRuntimeConfig },
		artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
		shareEnabled: false,
		sessionRoot: path.join(tempDir, "sessions"),
		sessionFile,
		maxSubagentDepth: 4,
		acceptance: false,
	});
};

async function waitForCompleteDescendant(route: NestedRoute, id: string) {
	const deadline = Date.now() + 30_000;
	for (;;) {
		const child = projectNestedEvents(route).children.find((candidate) => candidate.id === id);
		if (child?.state === "complete") return child;
		if (Date.now() > deadline) assert.fail(`Timed out waiting for ${id}: ${JSON.stringify(projectNestedEvents(route).children)}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

describe("nested routing through retained resume", { skip: !available ? "pi packages not available" : undefined }, () => {
	installAsyncExecutionHooks();

	it("routes a revived top-level child's descendants under its new run id", { timeout: 180_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const agents = [makeAgent("worker", { tools: ["read", "subagent"] })];
		const ctx = forkCtx("nested-resume-root");
		mockPi.onCall({ output: "first run" });
		const launch = await makeAsyncExecutor(agents)
			.execute("nested-resume-launch", { agent: "worker", task: "Work", async: true, context: "fork", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(launch.isError, undefined, launch.content[0]?.text);
		const sourceId = launch.details.asyncId!;
		assert.equal((await readAsyncPayload(sourceId)).success, true);

		mockPi.onCall({ output: "resumed run" });
		const resume = await makeAsyncExecutor(agents)
			.execute("nested-resume-resume", { action: "resume", id: sourceId, message: "Continue", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(resume.isError, undefined, resume.content[0]?.text);
		const revivedId = resume.details.asyncId!;
		assert.notEqual(revivedId, sourceId);
		assert.equal((await readAsyncPayload(revivedId)).success, true);

		const revivedRuntime = await waitForMockPiRuntime(mockPi, 1);
		const revivedRoute = revivedRuntime.nestedRoute as NestedRoute | undefined;
		assert.ok(revivedRoute, "the revived child must get a nested route");
		assert.equal(revivedRoute.rootRunId, revivedId, "the route must be keyed to the new run id");
		assert.equal(findNestedRouteForRootId(revivedId)?.capabilityToken, revivedRoute.capabilityToken);

		// A child the revived run launches is projected under the revived run's route.
		const workerId = `nested-resume-worker-${Date.now().toString(36)}`;
		mockPi.onCall({ output: "worker done" });
		const workerLaunch = await launchDescendant(workerId, revivedRuntime);
		assert.equal(workerLaunch.isError, undefined, JSON.stringify(workerLaunch.content));
		assert.equal((await waitForCompleteDescendant(revivedRoute, workerId)).parentRunId, revivedId);
	});

	it("lets a revived background coordinator find and resume the children it launched before the revival", { timeout: 180_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const agents = [makeAgent("worker", { tools: ["read", "subagent"] })];
		const ctx = forkCtx("nested-resume-coordinator");
		mockPi.onCall({ output: "first run" });
		const launch = await makeAsyncExecutor(agents)
			.execute("coordinator-launch", { agent: "worker", task: "Coordinate", async: true, context: "fork", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(launch.isError, undefined, launch.content[0]?.text);
		const sourceId = launch.details.asyncId!;
		const firstRuntime = await waitForMockPiRuntime(mockPi, 0);
		const leafId = `nested-resume-leaf-${Date.now().toString(36)}`;
		const leafCwd = fs.mkdtempSync(path.join(tempDir, "nested-leaf-cwd-"));
		mockPi.onCall({ output: "leaf done" });
		assert.equal((await launchDescendant(leafId, firstRuntime, leafCwd)).isError, undefined);
		await waitForCompleteDescendant(firstRuntime.nestedRoute as NestedRoute, leafId);
		assert.equal((await readAsyncPayload(sourceId)).success, true);

		// An unreadable recorded route refuses the revival instead of hiding the leaf.
		const routeFile = path.join(path.dirname((firstRuntime.nestedRoute as NestedRoute).eventSink), "route.json");
		const routeJson = fs.readFileSync(routeFile, "utf-8");
		fs.writeFileSync(routeFile, "{");
		const refused = await makeAsyncExecutor(agents)
			.execute("coordinator-resume-refused", { action: "resume", id: sourceId, message: "Continue", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(refused.isError, true);
		assert.match(refused.content[0]?.text ?? "", /could not read the nested route/);
		fs.writeFileSync(routeFile, routeJson);

		mockPi.onCall({ output: "resumed run" });
		const resume = await makeAsyncExecutor(agents)
			.execute("coordinator-resume", { action: "resume", id: sourceId, message: "Continue", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(resume.isError, undefined, resume.content[0]?.text);
		const revivedRuntime = await waitForMockPiRuntime(mockPi, 2);
		assert.equal((await readAsyncPayload(resume.details.asyncId!)).success, true);

		// The revived coordinator's own child-safe tools, as its Pi process would build them.
		const coordinator = createSubagentExecutor!({
			pi: { events: createEventBus(), getSessionName: () => undefined },
			state: { baseCwd: tempDir, currentSessionId: null, asyncJobs: new Map(), foregroundControls: new Map(), lastForegroundControlId: null },
			config: {},
			asyncByDefault: false,
			tempArtifactsDir: tempDir,
			getSubagentSessionRoot: () => tempDir,
			expandTilde: (p: string) => p,
			discoverAgents: () => ({ agents }),
			allowMutatingManagementActions: false,
			childRuntime: revivedRuntime as unknown as ChildRuntimeConfig,
		});
		const status = await coordinator.execute("leaf-status", { action: "status", id: leafId }, new AbortController().signal, undefined, ctx);
		assert.equal(status.isError, undefined, status.content[0]?.text);
		assert.match(status.content[0]?.text ?? "", new RegExp(leafId));

		// A Pi child revives from its saved session, so a damaged status file must not block it.
		fs.writeFileSync(path.join(nestedRunScope((firstRuntime.nestedRoute as NestedRoute).rootRunId).asyncDirRoot, leafId, "status.json"), "{");
		mockPi.onCall({ output: "leaf continued", writeFiles: [{ path: "continued.txt", content: "original leaf checkout" }] });
		const leafResume = await coordinator.execute("leaf-resume", { action: "resume", id: leafId, message: "Continue the leaf", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(leafResume.isError, undefined, leafResume.content[0]?.text);
		// The continued leaf is a child launched after the revival, so it lands on the revived run's route.
		await waitForCompleteDescendant(revivedRuntime.nestedRoute as NestedRoute, leafResume.details.asyncId!);
		const continuedOutput = path.join(leafCwd, "continued.txt");
		assert.ok(fs.existsSync(continuedOutput), "the continued leaf must write relative output in its original checkout, not the nested registry");
		assert.equal(fs.readFileSync(continuedOutput, "utf-8"), "original leaf checkout");

		mockPi.onCall({ output: "leaf continued again", writeFiles: [{ path: "continued-again.txt", content: "same original leaf conversation" }] });
		const continuedAgain = await coordinator.execute("leaf-continue-returned-id", { action: "resume", id: leafResume.details.asyncId!, message: "Continue the same leaf again", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(continuedAgain.isError, undefined, "the returned continuation ID must retain access to its source conversation across routes: " + continuedAgain.content[0]?.text);
		const continuedState = await waitForCompleteDescendant(revivedRuntime.nestedRoute as NestedRoute, continuedAgain.details.asyncId!);
		assert.equal(continuedState.sessionFile, fs.realpathSync(path.join(tempDir, "sessions", leafId, "session.jsonl")));
		assert.equal(fs.readFileSync(path.join(leafCwd, "continued-again.txt"), "utf-8"), "same original leaf conversation");

		// On Windows the finished child can still hold its cwd for a moment, so removal retries (EPERM/EBUSY).
		fs.rmSync(leafCwd, { recursive: true, maxRetries: 10, retryDelay: 100 });
		const missingCwd = await coordinator.execute("leaf-missing-cwd", { action: "resume", id: leafId, message: "Continue without changing checkout", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(missingCwd.isError, true, "a missing original checkout must refuse instead of falling back to the nested registry");
		assert.match(missingCwd.content[0]?.text ?? "", /required cwd does not exist/);
	});
});
