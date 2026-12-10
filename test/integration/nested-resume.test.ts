/**
 * A top-level retained resume must give the revived child a nested-event route keyed to its
 * new run id, so the children it launches are visible to the owning session.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeAgent, makeMinimalCtx } from "../support/helpers.ts";
import { findNestedRouteForRootId, projectNestedEvents, type NestedRoute } from "../../src/runs/shared/nested-events.ts";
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
		const sessionFile = path.join(dir ?? path.dirname(parentSessionFile), `${name}-child.jsonl`);
		fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
		fs.writeFileSync(sessionFile, `${header}\n`);
		return sessionFile;
	} }) } };
};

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
		const deadline = Date.now() + 30_000;
		for (;;) {
			const worker = projectNestedEvents(revivedRoute).children.find((child) => child.id === workerId);
			if (worker?.state === "complete") {
				assert.equal(worker.parentRunId, revivedId);
				break;
			}
			if (Date.now() > deadline) assert.fail(`Timed out waiting for ${workerId}: ${JSON.stringify(projectNestedEvents(revivedRoute).children)}`);
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	});
});
