import assert from "node:assert/strict";
import * as os from "node:os";
import { describe, it } from "node:test";
import { createSubagentExecutor, unknownSubagentActionMessage } from "../../src/runs/foreground/subagent-executor.ts";
import type { SubagentState } from "../../src/shared/types.ts";

function createState(): SubagentState {
	return {
		baseCwd: "",
		currentSessionId: null,
		asyncJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		pendingForegroundControlNotices: new Map(),
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

function createExecutor(state = createState(), authorityPolicy = {}, allowMutatingManagementActions = true) {
	return createSubagentExecutor({
		pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName() { return "parent"; } } as any,
		state, allowMutatingManagementActions,
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {}, authorityPolicy } as any,
		asyncByDefault: false,
		tempArtifactsDir: os.tmpdir(),
		getSubagentSessionRoot: () => os.tmpdir(),
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [] }),
	});
}

function ctx() {
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		sessionManager: { getSessionId() { return "session"; }, getSessionFile() { return null; } },
		modelRegistry: { getAvailable() { return []; } },
	} as any;
}

it("configures only the selected live child, respecting session ownership and steering policy", async () => {
	const state = createState();
	const calls: boolean[] = [];
	const id = "1234abcd";
	const run = {
		runId: id, sessionId: "session", mode: "parallel" as const, startedAt: 0, updatedAt: 0,
		activeChildren: new Map([[1, { index: 1, agent: "worker", startedAt: 0, updatedAt: 0,
			fastControl: { fast: true, setFast(enabled: boolean) { calls.push(enabled); } } }]]),
	};
	state.foregroundControls.set(id, run);
	const send = async (fields: object, policy = {}, allowed = true) => {
		const result = await createExecutor(state, policy, allowed).execute("change", { action: "configure", id, ...fields }, new AbortController().signal, undefined, ctx());
		return result.content[0].text;
	};
	assert.match(await send({ fast: false }), /index/);
	assert.match(await send({ index: 1 }), /true or false/);
	assert.match(await send({ index: 1, fast: false }, { steerRun: "forbid" }), /forbids/);
	assert.match(await send({ index: 1, fast: true }, { steerRun: "confirm" }), /confirmation/);
	assert.match(await send({ index: 1, fast: true }, {}, false), /child-safe/);
	assert.match(await send({ index: 1, fast: false }), /Fast off/);
	run.sessionId = "other";
	assert.match(await send({ index: 1, fast: true }), /not owned/);
	assert.deepEqual(calls, [false]);
});

describe("subagent action recovery", () => {
	it("suggests a benign typo with safe next steps", () => {
		const message = unknownSubagentActionMessage("statsu");

		assert.match(message, /Unknown action: statsu\. Did you mean status\?/);
		assert.match(message, /Use subagent_status\(\{\}\)/);
		assert.match(message, /Valid: .*status/);
	});

	it("does not suggest a destructive near-miss", () => {
		const message = unknownSubagentActionMessage("del");

		assert.match(message, /Unknown action: del\./);
		assert.doesNotMatch(message, /Did you mean delete\?/);
		assert.match(message, /Valid: .*delete/);
	});

	it("returns a concise recovery error for an invalid action", async () => {
		const result = await createExecutor().execute("invalid-action", { action: "statsu" }, new AbortController().signal, undefined, ctx());
		assert.equal(result.isError, true);
		assert.equal(result.content[0]?.type, "text");
		assert.equal(result.content[0]?.text, unknownSubagentActionMessage("statsu"));
	});

	it("routes invalid schedule actions through common recovery", async () => {
		const result = await createExecutor().execute("invalid-schedule-action", { action: "schedule.lsit" }, new AbortController().signal, undefined, ctx());
		assert.equal(result.isError, true);
		assert.equal(result.content[0]?.type, "text");
		assert.equal(result.content[0]?.text, unknownSubagentActionMessage("schedule.lsit"));
	});

	it("lists and suggests mission decision resolution", () => {
		const message = unknownSubagentActionMessage("mission.resolve-decison");

		assert.match(message, /Did you mean mission\.resolve-decision\?/);
		assert.match(message, /Valid: .*mission\.resolve-decision/);
	});
});
