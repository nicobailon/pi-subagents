/**
 * A native retained resume (`subagent({ action: "resume", id, message })`) must give the
 * revived child the same nested-event routing an ordinary launch creates:
 *
 * - A top-level revival gets a fresh root route keyed to its NEW run id, so the revived
 *   orchestrator's descendants are visible from the owning main session.
 * - A revival issued by an already routed nested session inherits the caller's validated
 *   route and parent address; the revived run is a sibling of the source, not its child.
 * - Resuming never rewrites the source run's route entry or adopts its old workers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { events, makeAgent, makeMinimalCtx } from "../support/helpers.ts";
import {
	findNestedRouteForRootId,
	nestedResultsPath,
	nestedRunScope,
	projectNestedEvents,
	type NestedRoute,
	type NestedRunSummary,
} from "../../src/runs/shared/nested-events.ts";
import { ASYNC_DIR, TEMP_ROOT_DIR } from "../../src/shared/types.ts";
import type { ChildRuntimeConfig } from "../../src/runs/shared/child-runtime-config.ts";
import {
	installAsyncExecutionHooks, available, isAsyncAvailable, executeAsyncSingle, tempDir, mockPi,
	readAsyncPayload, makeAsyncExecutor, waitForMockPiRuntime,
} from "../support/async-execution-fixture.ts";

// Resume revives a retained session, so the source run is a fork with pre-created
// parent and child session files (same pattern as session-sharing-resume).
const forkCtx = (name: string) => {
	const parentSessionFile = path.join(tempDir, `${name}-parent.jsonl`);
	const header = JSON.stringify({ type: "session", version: 1, id: name, cwd: fs.realpathSync(tempDir) });
	fs.writeFileSync(parentSessionFile, `${header}\n`);
	return { ...makeMinimalCtx(tempDir), sessionManager: { getSessionId: () => `${name}-session`, getSessionFile: () => parentSessionFile, getLeafId: () => "leaf", openSession: (_file: string, dir?: string) => ({ createBranchedSession: () => {
		// Fork sessions live under the fork directory Pi's session storage assigns,
		// which is named by the child run's id — nested resume validates this.
		const sessionFile = path.join(dir ?? path.dirname(parentSessionFile), `${name}-child.jsonl`);
		fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
		fs.writeFileSync(sessionFile, `${header}\n`);
		return sessionFile;
	} }) } };
};

async function waitForNestedChild(route: NestedRoute, id: string, predicate: (child: NestedRunSummary) => boolean, timeoutMs = 20_000): Promise<NestedRunSummary> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const child = projectNestedEvents(route).children.find((candidate) => candidate.id === id);
		if (child && predicate(child)) return child;
		if (Date.now() > deadline) {
			assert.fail(`Timed out waiting for nested child ${id}: ${JSON.stringify(projectNestedEvents(route).children)}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function waitForFile(filePath: string, timeoutMs = 30_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!fs.existsSync(filePath)) {
		if (Date.now() > deadline) assert.fail(`Timed out waiting for file: ${filePath}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

async function waitForNestedResult(rootRunId: string, id: string, timeoutMs = 30_000): Promise<string> {
	const resultPath = nestedResultsPath(rootRunId, id);
	await waitForFile(resultPath, timeoutMs);
	return resultPath;
}

const fanoutAgents = [makeAgent("worker", { tools: ["read", "subagent"] })];

describe("nested routing through retained resume", { skip: !available ? "pi packages not available" : undefined }, () => {
	installAsyncExecutionHooks();

	it("gives a revived top-level child a fresh route and routes its live descendants under the new run id", { timeout: 180_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const ctx = forkCtx("nested-resume-root");
		mockPi.onCall({ output: "first run" });
		const launch = await makeAsyncExecutor(fanoutAgents)
			.execute("nested-resume-launch", { agent: "worker", task: "Work", async: true, context: "fork", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(launch.isError, undefined, launch.content[0]?.text);
		const sourceId = launch.details.asyncId!;
		assert.equal((await readAsyncPayload(sourceId)).success, true);
		const sourceRuntime = await waitForMockPiRuntime(mockPi, 0);
		const sourceRoute = findNestedRouteForRootId(sourceId);
		assert.ok(sourceRoute, "the source launch registered a nested route");
		assert.equal(sourceRuntime.nestedRoute && (sourceRuntime.nestedRoute as NestedRoute).rootRunId, sourceId);

		mockPi.onCall({ output: "resumed run" });
		const resume = await makeAsyncExecutor(fanoutAgents)
			.execute("nested-resume-resume", { action: "resume", id: sourceId, message: "Continue", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(resume.isError, undefined, resume.content[0]?.text);
		const revivedId = resume.details.asyncId!;
		assert.notEqual(revivedId, sourceId);
		assert.equal((await readAsyncPayload(revivedId)).success, true);

		const revivedRuntime = await waitForMockPiRuntime(mockPi, 1);
		// Pre-fix, this is where the regression fails: the revived fanout-capable child
		// recorded no nested route, so its descendants could never reach the owner.
		assert.ok(revivedRuntime.nestedRoute, "the revived child must record a nested route");
		const revivedRoute = revivedRuntime.nestedRoute as NestedRoute;
		assert.equal(revivedRoute.rootRunId, revivedId, "the revived route must be keyed by the new run id");
		const revivedParent = revivedRuntime.nestedParent as { parentRunId: string; depth: number } | undefined;
		assert.ok(revivedParent, "the revived fanout child must record its own nested address");
		assert.equal(revivedParent.parentRunId, revivedId);
		assert.equal(findNestedRouteForRootId(revivedId)?.capabilityToken, revivedRoute.capabilityToken, "the revived root route is registered on disk");
		assert.equal(findNestedRouteForRootId(sourceId)?.capabilityToken, sourceRoute.capabilityToken, "the source tree's route is unchanged");

		// The revived orchestrator launches a descendant that stays live while the test asserts.
		const workerId = `nested-resume-worker-${Date.now().toString(36)}`;
		const release = path.join(tempDir, "nested-resume-worker-release");
		mockPi.onCall({ steps: [{ waitForPath: release, jsonl: [events.assistantMessage("worker done")] }] });
		const workerLaunch = executeAsyncSingle(workerId, {
			agent: "worker",
			task: "Descendant work",
			agentConfig: makeAgent("worker"),
			ctx: { pi: { events: { emit() {} } }, cwd: tempDir, currentSessionId: "nested-resume-owner", childRuntime: revivedRuntime as unknown as ChildRuntimeConfig },
			artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
			shareEnabled: false,
			sessionRoot: path.join(tempDir, "sessions"),
			maxSubagentDepth: 4,
			acceptance: false,
		});
		assert.equal(workerLaunch.isError, undefined, JSON.stringify(workerLaunch.content));
		const workerRoute = findNestedRouteForRootId(revivedId)!;
		const workerAsyncDir = path.join(nestedRunScope(revivedId).asyncDirRoot, workerId);

		// While the descendant is live, the revived root's projection already shows it.
		const runningWorker = await waitForNestedChild(workerRoute, workerId, (child) => child.state === "running");
		assert.equal(runningWorker.parentRunId, revivedId);
		assert.equal(runningWorker.asyncDir, workerAsyncDir);
		assert.equal(fs.existsSync(workerAsyncDir), true, "the descendant must live in the revived root's nested scope");
		assert.equal(fs.existsSync(path.join(ASYNC_DIR, workerId)), false, "the descendant must not live in the top-level async root");

		fs.writeFileSync(release, "");
		const resultPath = nestedResultsPath(revivedId, workerId);
		await waitForFile(resultPath);
		assert.equal((JSON.parse(fs.readFileSync(resultPath, "utf-8")) as { success?: boolean }).success, true);
		const completedWorker = await waitForNestedChild(workerRoute, workerId, (child) => child.state === "complete");
		assert.equal(completedWorker.parentRunId, revivedId);
	});

	it("a resume issued by a routed child inherits the caller's route and adds a sibling node without rewriting the source entry", { timeout: 180_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		// Derive the caller's runtime from a real fanout launch rather than hand-building one: its
		// route is keyed to its own run id, and its nested address is exactly what
		// buildInProcessChildLaunch records for a top-level fanout child.
		const callerCtx = forkCtx("nested-resume-caller");
		mockPi.onCall({ output: "caller run" });
		const callerLaunch = await makeAsyncExecutor(fanoutAgents)
			.execute("nested-resume-caller-launch", { agent: "worker", task: "Caller work", async: true, context: "fork", acceptance: false }, new AbortController().signal, undefined, callerCtx);
		assert.equal(callerLaunch.isError, undefined, callerLaunch.content[0]?.text);
		const callerId = callerLaunch.details.asyncId!;
		assert.equal((await readAsyncPayload(callerId)).success, true, "the caller launch settles");
		const callerRuntime = await waitForMockPiRuntime(mockPi, 0);
		const callerRoute = callerRuntime.nestedRoute as NestedRoute | undefined;
		assert.ok(callerRoute, "a fanout child launch records its own nested route");
		assert.equal(callerRoute.rootRunId, callerId, "the caller's route is keyed to its own run id");
		const callerParent = callerRuntime.nestedParent as { parentRunId: string; depth: number; path: Array<{ runId: string }> } | undefined;
		assert.ok(callerParent, "a fanout child launch records its own nested address");
		assert.equal(callerParent.parentRunId, callerId, "the caller is its own parent address");
		assert.equal(callerParent.depth, 1);
		assert.deepEqual(callerParent.path.map((entry) => entry.runId), [callerId], "the caller's path ends at its own node");

		const ctx = forkCtx("nested-resume-nested");
		mockPi.onCall({ output: "first run" });
		const launch = await makeAsyncExecutor(fanoutAgents, {}, undefined, callerRuntime, { allowMutatingManagementActions: false })
			.execute("nested-resume-nested-launch", { agent: "worker", task: "Work", async: true, context: "fork", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(launch.isError, undefined, launch.content[0]?.text);
		const sourceId = launch.details.asyncId!;
		assert.equal((JSON.parse(fs.readFileSync(await waitForNestedResult(callerRoute.rootRunId, sourceId), "utf-8")) as { success?: boolean }).success, true, "the nested source run settles");
		const callerScope = nestedRunScope(callerRoute.rootRunId);
		const sourceAsyncDir = path.join(callerScope.asyncDirRoot, sourceId);
		assert.equal(fs.existsSync(sourceAsyncDir), true, "the source child lives under the inherited route's nested scope");
		assert.equal(fs.existsSync(path.join(ASYNC_DIR, sourceId)), false);
		const sourceEntry = projectNestedEvents(callerRoute).children.find((child) => child.id === sourceId);
		assert.ok(sourceEntry, "the source child is registered under the inherited route");
		assert.equal(sourceEntry.parentRunId, callerRoute.rootRunId);

		mockPi.onCall({ output: "resumed run" });
		const resume = await makeAsyncExecutor(fanoutAgents, {}, undefined, callerRuntime, { allowMutatingManagementActions: false })
			.execute("nested-resume-nested-resume", { action: "resume", id: sourceId, message: "Continue", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(resume.isError, undefined, resume.content[0]?.text);
		const revivedId = resume.details.asyncId!;
		assert.notEqual(revivedId, sourceId);
		assert.equal((JSON.parse(fs.readFileSync(await waitForNestedResult(callerRoute.rootRunId, revivedId), "utf-8")) as { success?: boolean }).success, true, "the revived run settles");

		const revivedRuntime = await waitForMockPiRuntime(mockPi, 2);
		const revivedRoute = revivedRuntime.nestedRoute as NestedRoute | undefined;
		assert.ok(revivedRoute, "the revived child must record a nested route");
		assert.equal(revivedRoute.rootRunId, callerRoute.rootRunId, "the revival keeps the caller's route root");
		assert.equal(revivedRoute.capabilityToken, callerRoute.capabilityToken, "the revival keeps the caller's route, not a new root");
		const revivedParent = revivedRuntime.nestedParent as { parentRunId: string; depth: number; path: Array<{ runId: string }> } | undefined;
		assert.ok(revivedParent, "the revived fanout child must record its own nested address");
		assert.equal(revivedParent.parentRunId, revivedId, "the revived node is its own address, not the source's");
		assert.equal(revivedParent.depth, callerParent.depth + 1, "the revived node sits one level under the caller's live parent address");
		assert.deepEqual(
			revivedParent.path.map((entry) => entry.runId),
			[...callerParent.path.map((entry) => entry.runId), revivedId],
			"the revived node is a sibling of the source under the caller's parent, never a child of the source",
		);

		const revivedAsyncDir = path.join(callerScope.asyncDirRoot, revivedId);
		assert.equal(fs.existsSync(revivedAsyncDir), true, "the revived run lives under the inherited route's nested scope");
		assert.equal(fs.existsSync(path.join(ASYNC_DIR, revivedId)), false, "the revived run must not live in the top-level async root");
		const revivedResultPath = nestedResultsPath(callerRoute.rootRunId, revivedId);
		assert.equal(fs.existsSync(revivedResultPath), true, "the revived result is stored in the inherited route's nested results scope");

		const registryAfter = projectNestedEvents(callerRoute);
		const sourceAfter = registryAfter.children.find((child) => child.id === sourceId);
		const revivedEntry = registryAfter.children.find((child) => child.id === revivedId);
		assert.deepEqual(sourceAfter, sourceEntry, "the source route entry is not rewritten by the resume");
		assert.ok(revivedEntry, "the revived node is added under the same route");
		assert.equal(revivedEntry.parentRunId, callerRoute.rootRunId, "the revived node's projected parent is the caller's live parent address");
	});
});
