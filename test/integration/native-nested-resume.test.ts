/**
 * Native proof for retained-resume nested routing: with a real native Pi child
 * process (not the scripted mock), a resumed top-level orchestrator receives a
 * fresh route keyed to its NEW run id and publishes a real descendant into the
 * owner's route projection while that descendant is still running.
 *
 * Skips cleanly unless PI_SUBAGENTS_NATIVE_PI_ROOT points at an installed
 * @earendil-works/pi-coding-agent SDK (the native-peer-loader.mjs preload wires
 * its peer modules).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createEventBus, makeAgent } from "../support/helpers.ts";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import type { NestedRunSummary } from "../../src/shared/types.ts";
import { DIRS, RESULTS_DIR, TEMP_ROOT_DIR } from "../../src/shared/types.ts";
import {
	findNestedRouteForRootId,
	nestedResultsPath,
	nestedRunScope,
	projectNestedEvents,
	type NestedRoute,
} from "../../src/runs/shared/nested-events.ts";

const RESUME_MESSAGE = "Continue and launch the worker";

async function waitForFile(filePath: string, timeoutMs: number, description: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!fs.existsSync(filePath)) {
		if (Date.now() > deadline) assert.fail(`Timed out waiting for ${description}: ${filePath}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

async function readTopLevelResult(id: string, timeoutMs = 120_000): Promise<{ success?: boolean }> {
	await waitForFile(path.join(RESULTS_DIR, `${id}.json`), timeoutMs, `top-level result for ${id}`);
	return JSON.parse(fs.readFileSync(path.join(RESULTS_DIR, `${id}.json`), "utf-8")) as { success?: boolean };
}

async function waitForRoute(rootRunId: string, timeoutMs = 60_000): Promise<NestedRoute> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const route = findNestedRouteForRootId(rootRunId);
		if (route) return route;
		if (Date.now() > deadline) assert.fail(`Timed out waiting for a nested route keyed to ${rootRunId}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

async function waitForProjectedChild(route: NestedRoute, predicate: (child: NestedRunSummary) => boolean, timeoutMs = 60_000, description = "projected child"): Promise<NestedRunSummary> {
	const deadline = Date.now() + timeoutMs;
	let lastChildren: NestedRunSummary[] = [];
	for (;;) {
		lastChildren = projectNestedEvents(route).children;
		const child = lastChildren.find(predicate);
		if (child) return child;
		if (Date.now() > deadline) assert.fail(`Timed out waiting for ${description}: ${JSON.stringify(lastChildren)}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

it("native resumed orchestrator publishes a live descendant into the owner projection under the revived run id", {
	skip: !process.env.PI_SUBAGENTS_NATIVE_PI_ROOT && "Requires PI_SUBAGENTS_NATIVE_PI_ROOT and native-peer-loader.mjs",
	timeout: 300_000,
}, async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-nested-resume-"));
	const agentDir = path.join(root, "agent");
	const sessionsDir = path.join(root, "sessions");
	const release = path.join(root, "persona-release");
	const extension = path.join(agentDir, "native-nested-resume-provider.ts");
	fs.cpSync(new URL("../fixtures/native-nested-resume-provider.ts", import.meta.url), extension);
	fs.mkdirSync(path.join(agentDir, "agents"), { recursive: true });
	fs.mkdirSync(sessionsDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
	for (const agent of [
		{ name: "reviewer", tools: "read, subagent" },
		{ name: "persona", tools: "read" },
	]) {
		fs.writeFileSync(path.join(agentDir, "agents", `${agent.name}.md`), [
			"---", `name: ${agent.name}`, "description: Native nested resume fixture", `model: nested-resume-fixture/${agent.name}`,
			`tools: ${agent.tools}`, `extensions: ${extension}`,
			"inheritGlobalContext: false", "inheritProjectContext: false", "inheritSkills: false", "acceptanceRole: read-only", "---", "Complete only the fixture task.",
		].join("\n"));
	}
	// A persisted parent session JSONL (header only) so the retained lineage has a source.
	const parentSessionFile = path.join(root, "parent-session.jsonl");
	fs.writeFileSync(parentSessionFile, `${JSON.stringify({ type: "session", version: 1, id: "native-resume-owner", cwd: root })}\n`);
	const agents = [
		makeAgent("reviewer", { model: "nested-resume-fixture/reviewer", tools: ["read", "subagent"], extensions: [extension], inheritGlobalContext: false, inheritProjectContext: false, inheritSkills: false, acceptanceRole: "read-only" }),
		makeAgent("persona", { model: "nested-resume-fixture/persona", tools: ["read"], extensions: [extension], inheritGlobalContext: false, inheritProjectContext: false, inheritSkills: false, acceptanceRole: "read-only" }),
	];
	const savedEnv = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
	process.env.PI_SUBAGENTS_NATIVE_RESUME_RELEASE = release;
	try {
		const ctx = {
			cwd: root,
			hasUI: false,
			ui: {},
			sessionManager: {
				getSessionId: () => "native-resume-owner",
				getSessionFile: () => parentSessionFile,
			},
			modelRegistry: { getAvailable: () => [] },
		} as unknown as ExtensionContext;
		const executor = createSubagentExecutor({
			pi: { events: createEventBus(), getSessionName: () => undefined } as unknown as ExtensionAPI,
			state: { baseCwd: root, currentSessionId: null, asyncJobs: new Map(), foregroundControls: new Map(), lastForegroundControlId: null },
			config: {},
			asyncByDefault: false,
			tempArtifactsDir: root,
			getSubagentSessionRoot: () => sessionsDir,
			expandTilde: (p: string) => p,
			discoverAgents: () => ({ agents }),
		});

		// 1. Top-level native launch: a plain final answer proves the fixture ran.
		const launch = await executor.execute("native-resume-launch", { agent: "reviewer", task: "Start the fixture work", async: true, context: "fresh", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(launch.isError, undefined, launch.content.map((part) => part.text).join("\n"));
		const sourceId = launch.details.asyncId!;
		assert.ok(sourceId);
		const sourceResult = await readTopLevelResult(sourceId);
		assert.equal(sourceResult.success, true, JSON.stringify(sourceResult));

		// 2. Retained resume of the native run.
		const resume = await executor.execute("native-resume-resume", { action: "resume", id: sourceId, message: RESUME_MESSAGE, acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(resume.isError, undefined, resume.content.map((part) => part.text).join("\n"));
		const revivedId = resume.details.asyncId!;
		assert.ok(revivedId);
		assert.notEqual(revivedId, sourceId, "each native revival has a new run id");

		// 3. While persona is still live, the revived route must show it as a running child.
		const revivedRoute = await waitForRoute(revivedId);
		const scope = nestedRunScope(revivedId);
		const persona = await waitForProjectedChild(revivedRoute, (child) => child.state === "running", 120_000, "a running descendant under the revived route");
		assert.equal(persona.parentRunId, revivedId, "the live descendant's parent is the revived run");
		assert.ok(persona.path.some((entry) => entry.runId === revivedId), "the live descendant's nested path contains the revived run");
		assert.equal(persona.asyncDir, path.join(scope.asyncDirRoot, persona.id), "the descendant lives in the revived run's nested scope");
		assert.equal(fs.existsSync(persona.asyncDir), true, "the descendant's nested async dir exists");
		assert.equal(fs.existsSync(path.join(DIRS.async, persona.id)), false, "the descendant must not live in the top-level async root");

		// 4. Release persona and let everything settle.
		fs.writeFileSync(release, "");
		const personaResult = JSON.parse(fs.readFileSync(await (async () => {
			const resultPath = nestedResultsPath(revivedId, persona.id);
			await waitForFile(resultPath, 120_000, `nested result for persona ${persona.id}`);
			return resultPath;
		})(), "utf-8")) as { success?: boolean };
		assert.equal(personaResult.success, true, JSON.stringify(personaResult));
		const completed = await waitForProjectedChild(revivedRoute, (candidate) => candidate.id === persona.id && candidate.state === "complete", 60_000, "persona completion in the projection");
		assert.equal(completed.parentRunId, revivedId);
		const revivedResult = await readTopLevelResult(revivedId);
		assert.equal(revivedResult.success, true, JSON.stringify(revivedResult));

		// 5. The source run's history stays intact: no persona adoption, token unchanged.
		const sourceRoute = findNestedRouteForRootId(sourceId);
		if (sourceRoute) {
			const sourceProjection = projectNestedEvents(sourceRoute);
			assert.ok(!sourceProjection.children.some((child) => child.id === persona.id), "the persona must not appear in the source run's projection");
		}
		const refreshedRevivedRoute = findNestedRouteForRootId(revivedId)!;
		assert.equal(refreshedRevivedRoute.capabilityToken, revivedRoute.capabilityToken, "the revived route's capability token is stable");
		if (sourceRoute) assert.notEqual(refreshedRevivedRoute.capabilityToken, sourceRoute.capabilityToken, "the revived root route is not the source's route");
	} finally {
		for (const key of ["PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SUBAGENTS_NATIVE_RESUME_RELEASE"]) {
			if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
});
