/**
 * Focused regression coverage for nested routing after a native retained resume
 * (docs/resume-nested-routing-plan.md), complementing nested-resume.test.ts:
 *
 * - Repeated top-level revival: each revival gets its own fresh route keyed to its own
 *   run id with a distinct capability token; earlier trees and lineage are never rewritten.
 * - Main-session resume of a nested target: existing documented semantics — the revived run
 *   is a fresh direct top-level child of the caller with its own root route and top-level
 *   async storage; it is not reparented under the old orchestrator and old workers are not
 *   adopted.
 * - A tracker recreated after a revival restores the revived run's route from disk and sees
 *   later nested descendants in its live job projection without any global session scan.
 * - Supported nested controls address the exact descendant id under the revived root.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createEventBus, makeAgent, makeMinimalCtx } from "../support/helpers.ts";
import {
	createNestedRoute,
	findNestedRouteForRootId,
	hasLiveNestedDescendants,
	nestedResultsPath,
	nestedRunScope,
	projectNestedEvents,
	writeNestedEvent,
	type NestedRoute,
	type NestedRunSummary,
} from "../../src/runs/shared/nested-events.ts";
import { readNestedRecoveryDescriptor } from "../../src/runs/foreground/subagent-executor.ts";
import { createAsyncJobTracker } from "../../src/runs/background/async-job-tracker.ts";
import { resolveSubagentRunId } from "../../src/runs/background/run-id-resolver.ts";
import { ACTIVE_RUN_INDEX_DIR } from "../../src/runs/background/active-run-index.ts";
import { ASYNC_DIR, TEMP_ROOT_DIR } from "../../src/shared/types.ts";
import type { ChildRuntimeConfig } from "../../src/runs/shared/child-runtime-config.ts";
import {
	installAsyncExecutionHooks, available, isAsyncAvailable, createSubagentExecutor, tempDir, mockPi,
	readAsyncPayload, makeAsyncExecutor, waitForMockPiRuntime,
} from "../support/async-execution-fixture.ts";

// Resume revives a retained session, so the source run is a fork with pre-created
// parent and child session files (same pattern as nested-resume / session-sharing-resume).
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

interface Tracker {
	ensurePoller(): void;
	resetJobs(ctx?: unknown): void;
	restoreActiveJobs(ctx?: unknown): void;
	handleStarted(data: unknown): void;
	handleComplete(data: unknown): void;
}

const activeTrackers: Tracker[] = [];
afterEach(() => {
	for (const tracker of activeTrackers) tracker.resetJobs();
	activeTrackers.length = 0;
});

const fanoutAgents = [makeAgent("worker", { tools: ["read", "subagent"] })];

/** Launches a fanout-capable top-level child, settles it, and returns its id and route. */
async function launchTopLevelSource(name: string): Promise<string> {
	const ctx = forkCtx(name);
	mockPi.onCall({ output: "source run" });
	const launch = await makeAsyncExecutor(fanoutAgents)
		.execute(`${name}-launch`, { agent: "worker", task: "Work", async: true, context: "fork", acceptance: false }, new AbortController().signal, undefined, ctx);
	assert.equal(launch.isError, undefined, launch.content[0]?.text);
	const sourceId = launch.details.asyncId!;
	assert.equal((await readAsyncPayload(sourceId)).success, true, "the source launch settles");
	return sourceId;
}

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

async function waitForCondition(condition: () => boolean, description: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) assert.fail(`Timed out waiting for ${description}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

function readStatusPayload(id: string): { revivedFrom?: string; state?: string; sessionId?: string } {
	return JSON.parse(fs.readFileSync(path.join(ASYNC_DIR, id, "status.json"), "utf-8")) as { revivedFrom?: string; state?: string; sessionId?: string };
}

describe("nested routing scenarios after retained resume", { skip: !available ? "pi packages not available" : undefined }, () => {
	installAsyncExecutionHooks();

	it("repeated top-level revival gives each run its own fresh route without rewriting earlier trees", { timeout: 240_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const sourceId = await launchTopLevelSource("nrs-repeat-root");
		const sourceRoute = findNestedRouteForRootId(sourceId);
		assert.ok(sourceRoute, "the source launch registered a nested route");
		const sourceRegistryBefore = projectNestedEvents(sourceRoute).children;

		// First revival: source -> revived1.
		mockPi.onCall({ output: "revival one" });
		const resume1 = await makeAsyncExecutor(fanoutAgents)
			.execute("nrs-repeat-resume-1", { action: "resume", id: sourceId, message: "Continue", acceptance: false }, new AbortController().signal, undefined, forkCtx("nrs-repeat-root"));
		assert.equal(resume1.isError, undefined, resume1.content[0]?.text);
		const revivedId1 = resume1.details.asyncId!;
		assert.notEqual(revivedId1, sourceId);
		assert.equal((await readAsyncPayload(revivedId1)).success, true, "the first revival settles");
		const route1 = findNestedRouteForRootId(revivedId1);
		assert.ok(route1, "the first revival registered a nested route");
		assert.equal(route1.rootRunId, revivedId1, "the first revival's route is keyed by its own run id");
		const route1RegistryBefore = projectNestedEvents(route1).children;

		// Second revival: revived1 -> revived2.
		mockPi.onCall({ output: "revival two" });
		const resume2 = await makeAsyncExecutor(fanoutAgents)
			.execute("nrs-repeat-resume-2", { action: "resume", id: revivedId1, message: "Continue", acceptance: false }, new AbortController().signal, undefined, forkCtx("nrs-repeat-root"));
		assert.equal(resume2.isError, undefined, resume2.content[0]?.text);
		const revivedId2 = resume2.details.asyncId!;
		assert.notEqual(revivedId2, revivedId1);
		assert.equal((await readAsyncPayload(revivedId2)).success, true, "the second revival settles");

		const route2 = findNestedRouteForRootId(revivedId2);
		assert.ok(route2, "the second revival registered a nested route");
		assert.equal(route2.rootRunId, revivedId2, "the second revival's route is keyed by its own run id");
		assert.notEqual(route1.capabilityToken, route2.capabilityToken, "each revival has a distinct capability token");
		assert.notEqual(sourceRoute.capabilityToken, route1.capabilityToken, "the source route token is never reused");
		assert.equal(findNestedRouteForRootId(sourceId)?.capabilityToken, sourceRoute.capabilityToken, "the source route is unchanged");

		// The first revival's route entry is untouched by the second resume.
		assert.deepEqual(projectNestedEvents(route1).children, route1RegistryBefore, "revived1's registry is not rewritten by the second resume");
		assert.deepEqual(projectNestedEvents(sourceRoute).children, sourceRegistryBefore, "the source registry is not rewritten by any resume");

		// Lineage is recorded on each revival; previous trees are not rewritten.
		assert.equal(readStatusPayload(revivedId1).revivedFrom, sourceId, "revived1 records revivedFrom=source");
		assert.equal(readStatusPayload(revivedId2).revivedFrom, revivedId1, "revived2 records revivedFrom=revived1");
		assert.equal(readStatusPayload(sourceId).revivedFrom, undefined, "the source run has no revival lineage");

		// All three run trees stay top-level; no reparenting into nested scopes.
		for (const id of [sourceId, revivedId1, revivedId2]) {
			assert.equal(fs.existsSync(path.join(ASYNC_DIR, id)), true, `${id} lives in the top-level async root`);
			assert.equal(fs.existsSync(path.join(nestedRunScope(id).asyncDirRoot)), false, `${id} has no nested storage under its own root`);
			assert.equal(fs.existsSync(nestedResultsPath(id, id)), false, `${id} has no nested result under its own root`);
		}
		assert.equal(fs.existsSync(path.join(TEMP_ROOT_DIR, "nested-subagent-runs", sourceId)), false, "the source was never reparented");
	});

	it("a main session resuming a nested target revives it as a fresh top-level child without adopting old workers", { timeout: 240_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		// A routed child executor launches a nested source under a valid route.
		const callerRoute = createNestedRoute(`nrs-caller-${Date.now().toString(36)}`);
		const callerRuntime = {
			depth: 1,
			maxDepth: 4,
			nestedRoute: callerRoute,
			nestedParent: { parentRunId: callerRoute.rootRunId, depth: 1, path: [{ runId: callerRoute.rootRunId }] },
		} as unknown as ChildRuntimeConfig;
		const callerCtx = forkCtx("nrs-main-nested");
		mockPi.onCall({ output: "nested source run" });
		const nestedLaunch = await makeAsyncExecutor(fanoutAgents, {}, undefined, callerRuntime, { allowMutatingManagementActions: false })
			.execute("nrs-main-nested-launch", { agent: "worker", task: "Nested work", async: true, context: "fork", acceptance: false }, new AbortController().signal, undefined, callerCtx);
		assert.equal(nestedLaunch.isError, undefined, nestedLaunch.content[0]?.text);
		const nestedSourceId = nestedLaunch.details.asyncId!;
		await waitForFile(nestedResultsPath(callerRoute.rootRunId, nestedSourceId));
		assert.equal((JSON.parse(fs.readFileSync(nestedResultsPath(callerRoute.rootRunId, nestedSourceId), "utf-8")) as { success?: boolean }).success, true, "the nested source settles");
		const sourceEntry = projectNestedEvents(callerRoute).children.find((child) => child.id === nestedSourceId);
		assert.ok(sourceEntry, "the nested source is registered under the caller route");
		// The retained resume contract for a nested target relies on the source having a persisted
		// session file and recovery descriptor under the caller route's nested scope.
		assert.ok(sourceEntry.sessionFile, "the nested source recorded its persisted session file");
		assert.equal(fs.existsSync(sourceEntry.sessionFile), true, "the nested source's session file exists on disk");
		assert.ok(readNestedRecoveryDescriptor(callerRoute.rootRunId, nestedSourceId, sourceEntry.agent!), "the nested source has a recovery descriptor for resume");

		// A separate main-session executor holds the state that discovered that route.
		// `resolveCurrentSessionId` prefers the session file, so `retainedNestedLookupRoutes`
		// is keyed by that same identity the executor will compare against.
		// (the same route the owner's tracker would retain for this session).
		const mainCtx = forkCtx("nrs-main");
		const mainSessionId = mainCtx.sessionManager.getSessionFile()!;
		const mainExecutor = createSubagentExecutor!({
			pi: { events: createEventBus(), getSessionName: () => undefined },
			state: {
				baseCwd: tempDir,
				currentSessionId: mainSessionId,
				asyncJobs: new Map(),
				foregroundControls: new Map(),
				lastForegroundControlId: null,
				retainedNestedLookupRoutes: { sessionId: mainSessionId, routes: new Map([[callerRoute.rootRunId, callerRoute]]) },
			} as never,
			config: {},
			asyncByDefault: false,
			tempArtifactsDir: tempDir,
			getSubagentSessionRoot: () => tempDir,
			expandTilde: (p: string) => p,
			discoverAgents: () => ({ agents: fanoutAgents }),
		});

		mockPi.onCall({ output: "main-session revived run" });
		const resume = await mainExecutor
			.execute("nrs-main-resume", { action: "resume", id: nestedSourceId, message: "Continue", acceptance: false }, new AbortController().signal, undefined, mainCtx);
		assert.equal(resume.isError, undefined, resume.content[0]?.text);
		const revivedId = resume.details.asyncId!;
		assert.notEqual(revivedId, nestedSourceId);
		// The revived run settles in the top-level results dir: it is a direct top-level child.
		assert.equal((await readAsyncPayload(revivedId)).success, true, "the main-session revival settles as a top-level run");

		// The revival gets a fresh route keyed to its own new id, distinct from the caller's route.
		const revivedRoute = findNestedRouteForRootId(revivedId);
		assert.ok(revivedRoute, "the main-session revival registered a nested route");
		assert.equal(revivedRoute.rootRunId, revivedId, "the revived route is keyed to the new run id");
		assert.notEqual(revivedRoute.capabilityToken, callerRoute.capabilityToken, "the revival does not reuse the source route's token");
		const revivedRuntime = await waitForMockPiRuntime(mockPi, 1);
		const revivedRuntimeRoute = revivedRuntime.nestedRoute as NestedRoute | undefined;
		assert.ok(revivedRuntimeRoute, "the revived child records a nested route");
		assert.equal(revivedRuntimeRoute.rootRunId, revivedId);
		const revivedParent = revivedRuntime.nestedParent as { parentRunId: string; depth: number } | undefined;
		assert.ok(revivedParent, "the revived child records its own nested address");
		assert.equal(revivedParent.parentRunId, revivedId, "the revived child is its own parent address, not the old orchestrator's");

		// Top-level async storage, not nested storage under the old route.
		assert.equal(fs.existsSync(path.join(ASYNC_DIR, revivedId)), true, "the revival lives in the top-level async root");
		assert.equal(fs.existsSync(path.join(nestedRunScope(callerRoute.rootRunId).asyncDirRoot, revivedId)), false, "the revival is not reparented under the old route's nested scope");

		// Source route and history are unchanged; the revived route adopted nothing.
		const registryAfter = projectNestedEvents(callerRoute);
		assert.deepEqual(registryAfter.children, [sourceEntry], "the caller route's registry is unchanged by the resume");
		assert.deepEqual(projectNestedEvents(revivedRoute).children, [], "the revived route adopted none of the old orchestrator's workers");
	});

	it("a tracker recreated after revival restores the route from disk, projects later descendants, and supports nested control addressing", { timeout: 240_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const sourceId = await launchTopLevelSource("nrs-tracker-root");

		// Keep the revival active until the recreated tracker has restored it; a settled run is
		// no longer discoverable by restoreActiveJobs.
		const revivalRelease = path.join(tempDir, "nrs-tracker-revival.release");
		mockPi.onCall({ waitForPath: revivalRelease, output: "revival one" });
		const resume = await makeAsyncExecutor(fanoutAgents)
			.execute("nrs-tracker-resume", { action: "resume", id: sourceId, message: "Continue", acceptance: false }, new AbortController().signal, undefined, forkCtx("nrs-tracker-root"));
		assert.equal(resume.isError, undefined, resume.content[0]?.text);
		const revivedId = resume.details.asyncId!;
		await waitForCondition(
			() => readStatusPayload(revivedId).state === "running" && fs.existsSync(path.join(ASYNC_DIR, ACTIVE_RUN_INDEX_DIR, revivedId)),
			"the revived run to be active in the async index",
			30_000,
		);

		// Route discovery uses the persisted route index, not the in-memory runtime.
		const revivedRoute = findNestedRouteForRootId(revivedId);
		assert.ok(revivedRoute, "the revived run's route is discoverable on disk");
		assert.equal(revivedRoute.rootRunId, revivedId);

		// A tracker recreated with the revived run's real owner session restores the run and
		// its route from disk; the route is never supplied in memory here.
		const ownerSessionId = readStatusPayload(revivedId).sessionId;
		assert.ok(ownerSessionId, "the revived status records its owning session");
		const state: { currentSessionId: string; asyncJobs: Map<string, { nestedRoute?: NestedRoute; nestedChildren?: NestedRunSummary[] }>; [key: string]: unknown } = {
			baseCwd: tempDir,
			currentSessionId: ownerSessionId,
			asyncJobs: new Map(),
			fleetJobs: new Map(),
			foregroundRuns: new Map(),
			foregroundControls: new Map(),
			cleanupTimers: new Map(),
			completionSeen: new Map(),
			lastUiContext: null,
			poller: null,
			watcher: null,
			watcherRestartTimer: null,
			resultFileCoalescer: { schedule: () => false, clear: () => {} },
		};
		const recorder: Array<{ channel: string; data: unknown }> = [];
		const tracker = createAsyncJobTracker(
			{ events: { emit: (channel: string, data: unknown) => recorder.push({ channel, data }) } } as never,
			state as never,
			ASYNC_DIR,
			{
				platform: "linux",
				pollIntervalMs: 250,
				completionRetentionMs: 600_000,
			},
		);
		activeTrackers.push(tracker);
		tracker.restoreActiveJobs();
		const job = state.asyncJobs.get(revivedId);
		assert.ok(job, "the recreated tracker restored the revived run from disk");
		assert.equal(job.status, "running", "the restored run is still active");
		assert.equal(job.sessionId, ownerSessionId);
		assert.equal(job.nestedRoute?.rootRunId, revivedId, "the recreated job holds the route restored from disk");
		assert.equal(job.nestedRoute?.capabilityToken, revivedRoute.capabilityToken);

		// A nested descendant appears under the revived root after re-creation; no global
		// session scan is involved — the route's event sink watcher drives the projection.
		const descendantId = `nrs-descendant-${Date.now().toString(36)}`;
		const descendantAsyncDir = path.join(nestedRunScope(revivedId).asyncDirRoot, descendantId);
		const descendantSummary = (state: string): NestedRunSummary => ({
			id: descendantId,
			parentRunId: revivedId,
			depth: 1,
			path: [{ runId: revivedId }, { runId: descendantId }],
			state: state as NestedRunSummary["state"],
			asyncDir: descendantAsyncDir,
			agent: "worker",
		});
		writeNestedEvent(revivedRoute, {
			type: "subagent.nested.started",
			ts: Date.now(),
			parentRunId: revivedId,
			child: descendantSummary("running"),
		});

		await waitForCondition(
			() => (state.asyncJobs.get(revivedId)?.nestedChildren ?? []).some((child) => child.id === descendantId && child.state === "running"),
			"the recreated tracker to project the live nested descendant",
			30_000,
		);
		const liveChildren = state.asyncJobs.get(revivedId)!.nestedChildren!;
		assert.equal(liveChildren.length, 1);
		assert.equal(liveChildren[0].parentRunId, revivedId, "the descendant is projected under the revived root");
		assert.equal(liveChildren[0].asyncDir, descendantAsyncDir);
		assert.equal(hasLiveNestedDescendants(liveChildren), true, "the live descendant keeps the revived run alive in the fleet");

		// Supported nested controls address the exact descendant id under the revived root.
		const resolved = resolveSubagentRunId(descendantId, { nested: { routes: [revivedRoute] } });
		if (!resolved) assert.fail("the descendant must resolve through the revived route");
		if (resolved.kind !== "nested") assert.fail(`expected a nested resolution, got ${resolved.kind}`);
		assert.equal(resolved.match.rootRunId, revivedId);
		assert.equal(resolved.id, descendantId);

		// A later descendant update after re-creation is visible too.
		writeNestedEvent(revivedRoute, {
			type: "subagent.nested.completed",
			ts: Date.now(),
			parentRunId: revivedId,
			child: descendantSummary("complete"),
		});
		await waitForCondition(
			() => (state.asyncJobs.get(revivedId)?.nestedChildren ?? []).every((child) => child.id !== descendantId || child.state === "complete"),
			"the recreated tracker to project the descendant's terminal update",
			30_000,
		);
		assert.equal(hasLiveNestedDescendants(state.asyncJobs.get(revivedId)!.nestedChildren), false);

		// Let the held revival finish so it does not outlive the test.
		fs.writeFileSync(revivalRelease, "release");
		assert.equal((await readAsyncPayload(revivedId)).success, true, "the revival settles once released");
	});
});
