import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	encodeInspectReply,
	handleInspectRpcArgs,
	INSPECT_REPLY_KIND,
	INSPECT_REPLY_VERSION,
	INSPECT_WIDGET_PREFIX,
	MAX_SERIALIZED_BYTES,
	buildInspectReply,
	parseInspectRequest,
	type InspectDeps,
} from "../../src/runs/background/inspect-rpc.ts";
import { writeAsyncResultFile } from "../../src/runs/background/result-files.ts";
import { recordWaitCompletion } from "../../src/runs/background/wait-completions.ts";
import { completionArchivePath, completionReplayPath } from "../../src/runs/background/completion-replay.ts";
import { formatOutputArtifactContent } from "../../src/shared/artifacts.ts";
import { TEMP_ROOT_DIR, type SubagentState } from "../../src/shared/types.ts";
import { recordSessionReplacement } from "../../src/shared/session-succession.ts";
import { createNestedRoute, writeNestedEvent } from "../../src/runs/shared/nested-events.ts";

const SESSION_ID = "session-current";

function makeState(root: string, sessionId: string | null = SESSION_ID): SubagentState {
	return {
		currentSessionId: sessionId,
		foregroundControls: new Map(),
		foregroundRuns: new Map(),
		asyncJobs: new Map(),
		trustedSessionRoots: [root],
	} as unknown as SubagentState;
}

interface FixtureOptions {
	runId: string;
	sessionId?: string;
	state?: string;
	mode?: string;
	context?: string;
	steps?: Array<Record<string, unknown>>;
	sessionMessages?: Array<Record<string, unknown>>;
	resultPayload?: Record<string, unknown>;
	error?: string;
}

function makeRun(root: string, options: FixtureOptions): { asyncDir: string; resultsDir: string; sessionFile: string } {
	const asyncRoot = path.join(root, "runs");
	const resultsDir = path.join(root, "results");
	const asyncDir = path.join(asyncRoot, options.runId);
	fs.mkdirSync(asyncDir, { recursive: true });
	fs.mkdirSync(resultsDir, { recursive: true });
	const sessionFile = path.join(root, `${options.runId}-session.jsonl`);
	const records = (options.sessionMessages ?? []).map((message) => JSON.stringify({ message }));
	fs.writeFileSync(sessionFile, records.length > 0 ? `${records.join("\n")}\n` : "", "utf-8");
	const steps = (options.steps ?? [{ agent: "worker", status: options.state ?? "complete", startedAt: 100, endedAt: 150, sessionFile }])
		.map((step) => ({ ...step }));
	fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
		runId: options.runId,
		sessionId: options.sessionId ?? SESSION_ID,
		mode: options.mode ?? "single",
		state: options.state ?? "complete",
		...(options.context ? { context: options.context } : {}),
		startedAt: 100,
		endedAt: 200,
		lastUpdate: 200,
		...(options.error ? { error: options.error } : {}),
		sessionFile,
		steps,
	}, null, 2), "utf-8");
	if (options.resultPayload) {
		writeAsyncResultFile(path.join(resultsDir, `${options.runId}.json`), {
			runId: options.runId,
			sessionId: options.sessionId ?? SESSION_ID,
			...options.resultPayload,
		});
	}
	return { asyncDir, resultsDir, sessionFile };
}

function makeDeps(root: string, resultsDir: string, state?: SubagentState): InspectDeps {
	return {
		state: state ?? makeState(root),
		asyncDirRoot: path.join(root, "runs"),
		resultsDir,
		kill: () => true,
		now: () => 1_000,
	};
}

const userMessage = (text: string) => ({ role: "user", content: text });
const assistantMessage = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const toolCallMessage = (name: string, args: unknown) => ({ role: "assistant", content: [{ type: "toolCall", name, arguments: args }] });

describe("inspect-rpc request parsing", () => {
	it("parses positional args and --lines", () => {
		const parsed = parseInspectRequest("req-1 run-1 child-2 --lines 25");
		assert.deepEqual(parsed.request, { requestId: "req-1", asyncId: "run-1", childId: "child-2", lines: 25 });
	});
	it("rejects bad requestId charset, unknown flags, extra positionals", () => {
		assert.match(parseInspectRequest("bad!id run-1").error ?? "", /requestId/);
		assert.match(parseInspectRequest("req-1 run-1 --bogus").error ?? "", /Unknown flag/);
		assert.match(parseInspectRequest("req-1 run-1 a b").error ?? "", /Too many positional/);
		assert.match(parseInspectRequest("req-1 run-1 --lines nope").error ?? "", /--lines/);
		assert.match(parseInspectRequest("req-1").error ?? "", /Usage/);
	});
});

describe("inspect-rpc resolution and ownership", () => {
	it("does not expose async artifact paths when status is malformed", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-malformed-"));
		const { asyncDir, resultsDir } = makeRun(root, { runId: "run-malformed" });
		fs.writeFileSync(path.join(asyncDir, "status.json"), "{ not json", "utf-8");
		const reply = buildInspectReply({ requestId: "r-malformed", asyncId: "run-malformed" }, makeDeps(root, resultsDir));
		assert.equal(reply.error?.code, "internal");
		assert.equal(JSON.stringify(reply).includes(root), false);
	});
	it("returns not_found for an unknown run", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-missing-"));
		const reply = buildInspectReply({ requestId: "r1", asyncId: "nope" }, makeDeps(root, path.join(root, "results")));
		assert.equal(reply.error?.code, "not_found");
		assert.equal(reply.requestId, "r1");
	});
	it("returns foreign_session and no data for runs owned by another session", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-foreign-"));
		const { resultsDir } = makeRun(root, { runId: "run-foreign", sessionId: "session-other" });
		const reply = buildInspectReply({ requestId: "r2", asyncId: "run-foreign" }, makeDeps(root, resultsDir));
		assert.equal(reply.error?.code, "foreign_session");
		assert.equal(reply.messages, undefined);
		assert.equal(reply.task, undefined);
		assert.equal(reply.finalOutput, undefined);
	});
	it("inspects a run inherited from a session this process replaced", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-inherited-"));
		recordSessionReplacement(SESSION_ID, "session-replaced");
		const { resultsDir } = makeRun(root, {
			runId: "run-inherited",
			sessionId: "session-replaced",
			sessionMessages: [userMessage("Inherited task"), assistantMessage("Done.")],
			resultPayload: { summary: "Inherited summary", results: [{ agent: "worker", output: "inherited answer", success: true }] },
		});
		const reply = buildInspectReply({ requestId: "r-inherited", asyncId: "run-inherited" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.task, "Inherited task");
		assert.equal(reply.finalOutput, "Inherited summary");
	});
	it("returns no_active_session when the request cannot be attributed", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-nosession-"));
		const { resultsDir } = makeRun(root, { runId: "run-x" });
		const reply = buildInspectReply({ requestId: "r3", asyncId: "run-x" }, makeDeps(root, resultsDir, makeState(root, null)));
		assert.equal(reply.error?.code, "no_active_session");
	});
	it("does not infer a run from a directory without status or result evidence", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-stale-"));
		const asyncRoot = path.join(root, "runs");
		fs.mkdirSync(path.join(asyncRoot, "run-stale"), { recursive: true });
		const reply = buildInspectReply({ requestId: "r4", asyncId: "run-stale" }, makeDeps(root, path.join(root, "results")));
		assert.equal(reply.error?.code, "not_found");
	});
});

describe("inspect-rpc reply content", () => {
	it("reads an exact runtime-recorded session under the Pi sessions base", () => {
		const sessionsBase = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-recorded-session-"));
		const root = path.join(sessionsBase, "project");
		try {
			fs.mkdirSync(root);
			const { resultsDir } = makeRun(root, {
				runId: "run-recorded",
				sessionMessages: [userMessage("recorded task"), assistantMessage("recorded answer")],
				resultPayload: { summary: "done", results: [{ agent: "worker", output: "recorded answer", success: true }] },
			});
			const state = makeState(path.join(sessionsBase, "unrelated"));
			state.trustedSessionFileRoot = sessionsBase;
			const reply = buildInspectReply({ requestId: "r-recorded", asyncId: "run-recorded" }, makeDeps(root, resultsDir, state));
			assert.equal(reply.error, undefined);
			assert.equal(reply.task, "recorded task");
			assert.equal(reply.messages?.at(-1)?.text, "recorded answer");
		} finally {
			fs.rmSync(sessionsBase, { recursive: true, force: true });
		}
	});

	it("returns task, messages, and final output without leaking paths", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-full-"));
		const sessionFile = path.join(root, "run-1-session.jsonl");
		const { resultsDir } = makeRun(root, {
			runId: "run-1",
			sessionMessages: [
				userMessage("Summarize the repo"),
				toolCallMessage("bash", { command: "ls" }),
				assistantMessage("Done."),
			],
			resultPayload: { summary: "Run summary", results: [{ agent: "worker", output: "final answer", success: true }] },
		});
		const reply = buildInspectReply({ requestId: "r5", asyncId: "run-1" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.kind, INSPECT_REPLY_KIND);
		assert.equal(reply.version, INSPECT_REPLY_VERSION);
		assert.equal(reply.status, "complete");
		assert.equal(reply.task, "Summarize the repo");
		assert.equal(reply.finalOutput, "Run summary");
		assert.equal(reply.messages?.length, 3);
		assert.equal(reply.messages?.[1]?.kind, "toolCall");
		assert.equal(reply.messages?.[1]?.name, "bash");
		assert.equal(reply.messages?.[1]?.text, `[tool: bash {"command":"ls"}]`);
		const serialized = JSON.stringify(reply);
		assert.equal(serialized.includes(sessionFile), false);
		assert.equal(serialized.includes(root), false);
	});
	it("reports the provider and model the child's own reply recorded, and nothing a run-level workflow or historical status cannot attribute", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-model-"));
		const resolvedModel = { provider: "openai-codex", model: "gpt-6-sol" };
		const single = makeRun(root, { runId: "run-model", steps: [{ agent: "worker", status: "complete", model: "llama-swap/qwen3.5:9b", resolvedModel }] });
		assert.deepEqual(buildInspectReply({ requestId: "m1", asyncId: "run-model" }, makeDeps(root, single.resultsDir)).resolvedModel, resolvedModel);
		const historical = makeRun(root, { runId: "run-model-old", steps: [{ agent: "worker", status: "complete", model: "llama-swap/qwen3.5:9b" }] });
		assert.equal(buildInspectReply({ requestId: "m4", asyncId: "run-model-old" }, makeDeps(root, historical.resultsDir)).resolvedModel, undefined);
		// A background workflow child records its reply in its own run's status; the workflow's step only names that run.
		const workflow = makeRun(root, { runId: "run-model-wf", mode: "workflow", steps: [{ agent: "planner", status: "complete", workflowKey: "step-a", runId: "run-model-wf-child" }] });
		const writeChild = (runId: string, extra: Record<string, unknown>) => {
			const child = makeRun(root, { runId, steps: [{ agent: "planner", status: "complete", resolvedModel }] });
			const statusPath = path.join(child.asyncDir, "status.json");
			fs.writeFileSync(statusPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(statusPath, "utf-8")), ...extra }), "utf-8");
		};
		writeChild("run-model-wf-child", { parentWorkflowRunId: "run-model-wf" });
		const wfDeps = makeDeps(root, workflow.resultsDir);
		assert.equal(buildInspectReply({ requestId: "m2", asyncId: "run-model-wf" }, wfDeps).resolvedModel, undefined);
		assert.deepEqual(buildInspectReply({ requestId: "m3", asyncId: "run-model-wf", childId: "step-a" }, wfDeps).resolvedModel, resolvedModel);
		assert.deepEqual(buildInspectReply({ requestId: "m3b", asyncId: "run-model-wf", childId: "run-model-wf-child" }, wfDeps).resolvedModel, resolvedModel);
		// A named run that is not this workflow's child, or belongs to another session, is not attributed.
		makeRun(root, { runId: "run-model-wf2", mode: "workflow", steps: [{ agent: "planner", status: "complete", workflowKey: "step-b", runId: "run-model-other" }, { agent: "planner", status: "complete", workflowKey: "step-c", runId: "run-model-foreign" }] });
		writeChild("run-model-other", { parentWorkflowRunId: "run-model-wf" });
		writeChild("run-model-foreign", { parentWorkflowRunId: "run-model-wf2", sessionId: "session-other" });
		assert.equal(buildInspectReply({ requestId: "m3c", asyncId: "run-model-wf2", childId: "step-b" }, wfDeps).resolvedModel, undefined);
		assert.equal(buildInspectReply({ requestId: "m3d", asyncId: "run-model-wf2", childId: "step-c" }, wfDeps).resolvedModel, undefined);
		const long = makeRun(root, { runId: "run-model-long", steps: [{ agent: "worker", status: "complete", resolvedModel: { provider: "p".repeat(500), model: "m".repeat(500) } }] });
		const capped = buildInspectReply({ requestId: "m5", asyncId: "run-model-long" }, makeDeps(root, long.resultsDir)).resolvedModel;
		assert.ok(capped && capped.provider.length <= 64 && capped.model.length <= 160);
	});
	it("resolves a direct step child by snapshot node id", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-child-"));
		const childSession = path.join(root, "child.jsonl");
		fs.writeFileSync(childSession, `${JSON.stringify({ message: userMessage("child task") })}\n`, "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-parent",
			mode: "workflow",
			steps: [
				{ agent: "planner", label: "plan", status: "complete", workflowKey: "step-a", startedAt: 100, endedAt: 150, sessionFile: childSession },
			],
			resultPayload: { summary: "parent", results: [{ agent: "planner", output: "child output", success: true }] },
		});
		const reply = buildInspectReply({ requestId: "r6", asyncId: "run-parent", childId: "step-a" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.childId, "step-a");
		assert.equal(reply.label, "plan");
		assert.equal(reply.task, "child task");
		assert.equal(reply.finalOutput, "child output");
	});
	it("returns not_found for an unknown childId", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-nochild-"));
		const { resultsDir } = makeRun(root, { runId: "run-p2" });
		const reply = buildInspectReply({ requestId: "r7", asyncId: "run-p2", childId: "step:9" }, makeDeps(root, resultsDir));
		assert.equal(reply.error?.code, "not_found");
	});
	it("omits task for fork-context children", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-fork-"));
		const { resultsDir } = makeRun(root, {
			runId: "run-fork",
			context: "fork",
			sessionMessages: [userMessage("inherited parent text"), assistantMessage("answer")],
		});
		const reply = buildInspectReply({ requestId: "r8", asyncId: "run-fork" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.task, undefined);
		assert.equal(reply.messages?.length, 2);
	});
	it("reports running state with messages so far and no final output", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-running-"));
		const { resultsDir } = makeRun(root, {
			runId: "run-live",
			state: "running",
			sessionMessages: [userMessage("do work"), assistantMessage("working on it")],
		});
		const reply = buildInspectReply({ requestId: "r9", asyncId: "run-live" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.status, "running");
		assert.equal(reply.messages?.length, 2);
		assert.equal(reply.finalOutput, undefined);
	});
	it("returns completed output from durable replay after the result payload is consumed", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-"));
		const { resultsDir } = makeRun(root, { runId: "run-replay" });
		recordWaitCompletion(makeState(root), "run-replay", {
			runId: "run-replay",
			sessionId: SESSION_ID,
			results: [{ agent: "worker", output: "finished output" }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const reply = buildInspectReply({ requestId: "r-replay", asyncId: "run-replay" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.finalOutput, "finished output");
		assert.equal(JSON.stringify(reply).includes(root), false);
	});
	it("returns legacy single-child replay output at run level when resultIndex is absent", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-legacy-single-"));
		const { resultsDir } = makeRun(root, { runId: "run-replay-legacy-single" });
		recordWaitCompletion(makeState(root), "run-replay-legacy-single", {
			runId: "run-replay-legacy-single",
			sessionId: SESSION_ID,
			results: [{ agent: "worker", output: "finished output" }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const archivePath = completionArchivePath(resultsDir, "run-replay-legacy-single");
		const archive = JSON.parse(fs.readFileSync(archivePath, "utf-8"));
		for (const entry of archive.entries) delete entry.resultIndex;
		fs.writeFileSync(archivePath, JSON.stringify(archive), "utf-8");
		const reply = buildInspectReply({ requestId: "r-replay-legacy-single", asyncId: "run-replay-legacy-single" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.finalOutput, "finished output");
	});
	it("returns output from a durable replay artifact without exposing its path", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-artifact-"));
		const outputPath = path.join(root, "output.txt");
		fs.writeFileSync(outputPath, "artifact output", "utf-8");
		const { resultsDir } = makeRun(root, { runId: "run-replay-artifact" });
		recordWaitCompletion(makeState(root), "run-replay-artifact", {
			runId: "run-replay-artifact",
			sessionId: SESSION_ID,
			results: [{ artifactPaths: { outputPath }, output: "ignored fallback" }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const reply = buildInspectReply({ requestId: "r-replay-artifact", asyncId: "run-replay-artifact" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.finalOutput, "artifact output");
		assert.equal(JSON.stringify(reply).includes(outputPath), false);
	});
	it("returns a failed replay artifact error without private metadata", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-failed-artifact-"));
		const outputPath = path.join(root, "output.txt");
		const transcriptPath = path.join(root, "transcript.jsonl");
		const metadataPath = path.join(root, "metadata.json");
		const childError = `${"x".repeat(12_000)} child failure tail ${"x".repeat(28_000)}`;
		fs.writeFileSync(outputPath, formatOutputArtifactContent({ output: "", error: childError, transcriptPath, metadataPath }), "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-replay-failed-artifact",
			mode: "workflow",
			steps: [{ agent: "worker", status: "failed", workflowKey: "worker", startedAt: 100, endedAt: 150 }],
		});
		recordWaitCompletion(makeState(root), "run-replay-failed-artifact", {
			runId: "run-replay-failed-artifact",
			sessionId: SESSION_ID,
			results: [{ artifactPaths: { outputPath } }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const reply = buildInspectReply({ requestId: "r-replay-failed-artifact", asyncId: "run-replay-failed-artifact", childId: "worker" }, makeDeps(root, resultsDir));
		const serialized = JSON.stringify(reply);
		assert.equal(reply.error, undefined);
		assert.ok(reply.finalOutput?.includes("child failure tail"));
		for (const privateText of [root, outputPath, transcriptPath, metadataPath, "Transcript:", "Metadata:"]) assert.equal(serialized.includes(privateText), false);
	});
	it("returns the selected child output from a multi-step replay artifact archive", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-children-"));
		const firstOutputPath = path.join(root, "first-output.txt");
		const secondOutputPath = path.join(root, "second-output.txt");
		fs.writeFileSync(firstOutputPath, "first output", "utf-8");
		fs.writeFileSync(secondOutputPath, "second output", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-replay-children",
			mode: "workflow",
			steps: [
				{ agent: "first", status: "complete", workflowKey: "first", startedAt: 100, endedAt: 150 },
				{ agent: "second", status: "complete", workflowKey: "second", startedAt: 100, endedAt: 150 },
			],
		});
		recordWaitCompletion(makeState(root), "run-replay-children", {
			runId: "run-replay-children",
			sessionId: SESSION_ID,
			results: [
				{ artifactPaths: { outputPath: firstOutputPath } },
				{ artifactPaths: { outputPath: secondOutputPath } },
			],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const reply = buildInspectReply({ requestId: "r-replay-children", asyncId: "run-replay-children", childId: "second" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.finalOutput, "second output");
		assert.equal(JSON.stringify(reply).includes(root), false);
	});
	it("uses the child result index when a replay mixes inline and artifact output", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-mixed-"));
		const secondOutputPath = path.join(root, "second-output.txt");
		fs.writeFileSync(secondOutputPath, "second artifact output", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-replay-mixed",
			mode: "workflow",
			steps: [
				{ agent: "first", status: "complete", workflowKey: "first", startedAt: 100, endedAt: 150 },
				{ agent: "second", status: "complete", workflowKey: "second", startedAt: 100, endedAt: 150 },
			],
		});
		recordWaitCompletion(makeState(root), "run-replay-mixed", {
			runId: "run-replay-mixed",
			sessionId: SESSION_ID,
			results: [
				{ agent: "first", output: "first inline output" },
				{ agent: "second", artifactPaths: { outputPath: secondOutputPath } },
			],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const first = buildInspectReply({ requestId: "r-replay-mixed-first", asyncId: "run-replay-mixed", childId: "first" }, makeDeps(root, resultsDir));
		assert.equal(first.error, undefined);
		assert.equal(first.finalOutput, "first inline output");
		const second = buildInspectReply({ requestId: "r-replay-mixed", asyncId: "run-replay-mixed", childId: "second" }, makeDeps(root, resultsDir));
		assert.equal(second.error, undefined);
		assert.equal(second.finalOutput, "second artifact output");
		const topLevel = buildInspectReply({ requestId: "r-replay-mixed-top", asyncId: "run-replay-mixed" }, makeDeps(root, resultsDir));
		assert.equal(topLevel.error, undefined);
		assert.equal(topLevel.finalOutput, undefined);
		assert.equal(JSON.stringify(first).includes(root), false);
	});
	it("returns session-backed replay output from the child's archived session transcript", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-session-"));
		const childSession = path.join(root, "child-session.jsonl");
		fs.writeFileSync(childSession, [
			JSON.stringify({ message: userMessage("child task") }),
			JSON.stringify({ message: assistantMessage("session-backed answer") }),
		].join("\n") + "\n", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-replay-session",
			mode: "workflow",
			steps: [{ agent: "worker", status: "complete", workflowKey: "worker", startedAt: 100, endedAt: 150, sessionFile: childSession }],
		});
		recordWaitCompletion(makeState(root), "run-replay-session", {
			runId: "run-replay-session",
			sessionId: SESSION_ID,
			results: [{ sessionFile: childSession }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const reply = buildInspectReply({ requestId: "r-replay-session", asyncId: "run-replay-session", childId: "worker" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.finalOutput, "session-backed answer");
		assert.equal(JSON.stringify(reply).includes(childSession), false);
	});
	it("omits finalOutput for run-level inspection of a multi-child replay instead of attributing a child output", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-toplevel-"));
		const firstOutputPath = path.join(root, "first-output.txt");
		const secondOutputPath = path.join(root, "second-output.txt");
		fs.writeFileSync(firstOutputPath, "first output", "utf-8");
		fs.writeFileSync(secondOutputPath, "second output", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-replay-toplevel",
			mode: "workflow",
			steps: [
				{ agent: "first", status: "complete", workflowKey: "first", startedAt: 100, endedAt: 150 },
				{ agent: "second", status: "complete", workflowKey: "second", startedAt: 100, endedAt: 150 },
			],
		});
		recordWaitCompletion(makeState(root), "run-replay-toplevel", {
			runId: "run-replay-toplevel",
			sessionId: SESSION_ID,
			results: [
				{ artifactPaths: { outputPath: firstOutputPath } },
				{ artifactPaths: { outputPath: secondOutputPath } },
			],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const reply = buildInspectReply({ requestId: "r-replay-toplevel", asyncId: "run-replay-toplevel" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.finalOutput, undefined);
	});
	it("routes legacy replay archives (no resultIndex) by agent and keeps child output out of run-level replies", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-legacy-"));
		const firstOutputPath = path.join(root, "first-output.txt");
		const secondOutputPath = path.join(root, "second-output.txt");
		fs.writeFileSync(firstOutputPath, "first output", "utf-8");
		fs.writeFileSync(secondOutputPath, "second output", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-replay-legacy",
			mode: "workflow",
			steps: [
				{ agent: "first", status: "complete", workflowKey: "first", startedAt: 100, endedAt: 150 },
				{ agent: "second", status: "complete", workflowKey: "second", startedAt: 100, endedAt: 150 },
			],
		});
		recordWaitCompletion(makeState(root), "run-replay-legacy", {
			runId: "run-replay-legacy",
			sessionId: SESSION_ID,
			results: [
				{ agent: "first", artifactPaths: { outputPath: firstOutputPath } },
				{ agent: "second", artifactPaths: { outputPath: secondOutputPath } },
			],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		// Downgrade the archive to the pre-resultIndex legacy shape.
		const archivePath = completionArchivePath(resultsDir, "run-replay-legacy");
		const archive = JSON.parse(fs.readFileSync(archivePath, "utf-8"));
		for (const entry of archive.entries) delete entry.resultIndex;
		fs.writeFileSync(archivePath, JSON.stringify(archive), "utf-8");

		const child = buildInspectReply({ requestId: "r-legacy-child", asyncId: "run-replay-legacy", childId: "second" }, makeDeps(root, resultsDir));
		assert.equal(child.error, undefined);
		assert.equal(child.finalOutput, "second output");

		const topLevel = buildInspectReply({ requestId: "r-legacy-top", asyncId: "run-replay-legacy" }, makeDeps(root, resultsDir));
		assert.equal(topLevel.error, undefined);
		assert.equal(topLevel.finalOutput, undefined);
	});
	it("does not attribute a legacy same-agent sibling's output to a later child", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-legacy-dup-"));
		const firstOutputPath = path.join(root, "first-output.txt");
		const secondOutputPath = path.join(root, "second-output.txt");
		fs.writeFileSync(firstOutputPath, "first output", "utf-8");
		fs.writeFileSync(secondOutputPath, "second output", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-replay-legacy-dup",
			mode: "workflow",
			steps: [
				{ agent: "worker", status: "complete", workflowKey: "first", startedAt: 100, endedAt: 150 },
				{ agent: "worker", status: "complete", workflowKey: "second", startedAt: 100, endedAt: 150 },
			],
		});
		recordWaitCompletion(makeState(root), "run-replay-legacy-dup", {
			runId: "run-replay-legacy-dup",
			sessionId: SESSION_ID,
			results: [
				{ agent: "worker", artifactPaths: { outputPath: firstOutputPath } },
				{ agent: "worker", artifactPaths: { outputPath: secondOutputPath } },
			],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const archivePath = completionArchivePath(resultsDir, "run-replay-legacy-dup");
		const archive = JSON.parse(fs.readFileSync(archivePath, "utf-8"));
		for (const entry of archive.entries) delete entry.resultIndex;
		fs.writeFileSync(archivePath, JSON.stringify(archive), "utf-8");

		const second = buildInspectReply({ requestId: "r-legacy-dup", asyncId: "run-replay-legacy-dup", childId: "second" }, makeDeps(root, resultsDir));
		assert.equal(second.error, undefined);
		assert.equal(second.finalOutput, undefined);
	});
	it("joins all text parts of the terminal assistant message for session-backed output", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-multipart-"));
		const childSession = path.join(root, "multipart-session.jsonl");
		fs.writeFileSync(childSession, [
			JSON.stringify({ message: userMessage("child task") }),
			JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "part one" }, { type: "text", text: "part two" }] } }),
		].join("\n") + "\n", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-replay-multipart",
			mode: "workflow",
			steps: [{ agent: "worker", status: "complete", workflowKey: "worker", startedAt: 100, endedAt: 150, sessionFile: childSession }],
		});
		recordWaitCompletion(makeState(root), "run-replay-multipart", {
			runId: "run-replay-multipart",
			sessionId: SESSION_ID,
			results: [{ sessionFile: childSession }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const reply = buildInspectReply({ requestId: "r-multipart", asyncId: "run-replay-multipart", childId: "worker" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.finalOutput, "part one\npart two");
	});
	it("strips internal acceptance reports from inspected assistant messages and session-backed output", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-acceptance-strip-"));
		const childSession = path.join(root, "acceptance-session.jsonl");
		const longEvidence = "e".repeat(1_200);
		const acceptanceFence = [
			"```acceptance-report",
			JSON.stringify({ criteriaSatisfied: [{ id: "c1", status: "satisfied", evidence: longEvidence }] }),
			"```",
		].join("\n");
		const normalJsonMessage = "Config snippet:\n```json\n{\"ok\":true}\n```";
		fs.writeFileSync(childSession, [
			JSON.stringify({ message: userMessage("Check config\n\n```acceptance-report\n{\"criteriaSatisfied\":[]}\n```") }),
			JSON.stringify({ message: assistantMessage(normalJsonMessage) }),
			JSON.stringify({ message: assistantMessage(acceptanceFence) }),
			JSON.stringify({
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: `Verified config cleanly.\n\n${acceptanceFence}` },
						{ type: "text", text: acceptanceFence },
					],
				},
			}),
		].join("\n") + "\n", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-acceptance-strip",
			mode: "workflow",
			steps: [{ agent: "worker", status: "complete", workflowKey: "worker", startedAt: 100, endedAt: 150, sessionFile: childSession }],
		});
		recordWaitCompletion(makeState(root), "run-acceptance-strip", {
			runId: "run-acceptance-strip",
			sessionId: SESSION_ID,
			results: [{ sessionFile: childSession }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const reply = buildInspectReply({ requestId: "r-acceptance", asyncId: "run-acceptance-strip", childId: "worker" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.finalOutput, "Verified config cleanly.");
		assert.deepEqual(
			reply.messages?.filter((message) => message.role === "assistant").map((message) => message.text),
			[normalJsonMessage, "Verified config cleanly."],
		);
		// User messages that mention an acceptance report fence must remain untouched.
		assert.match(reply.messages?.[0]?.text ?? "", /acceptance-report/);
	});
	it("omits session-backed finalOutput when the terminal assistant message is only an acceptance report", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-acceptance-only-"));
		const childSession = path.join(root, "acceptance-only-session.jsonl");
		fs.writeFileSync(childSession, [
			JSON.stringify({ message: userMessage("Run check") }),
			JSON.stringify({ message: assistantMessage("```acceptance-report\n{\"criteriaSatisfied\":[]}\n```") }),
		].join("\n") + "\n", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-acceptance-only",
			mode: "workflow",
			steps: [{ agent: "worker", status: "complete", workflowKey: "worker", startedAt: 100, endedAt: 150, sessionFile: childSession }],
		});
		recordWaitCompletion(makeState(root), "run-acceptance-only", {
			runId: "run-acceptance-only",
			sessionId: SESSION_ID,
			results: [{ sessionFile: childSession }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const reply = buildInspectReply({ requestId: "r-acceptance-only", asyncId: "run-acceptance-only", childId: "worker" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.finalOutput, undefined);
		assert.deepEqual(reply.messages?.filter((message) => message.role === "assistant"), []);
	});
	it("keeps failed session-backed children inspectable when the terminal assistant message is only an acceptance report", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-failed-acceptance-only-"));
		const childSession = path.join(root, "failed-acceptance-only-session.jsonl");
		fs.writeFileSync(childSession, [
			JSON.stringify({ message: userMessage("Run check") }),
			JSON.stringify({ message: toolCallMessage("bash", { command: "npm test" }) }),
			JSON.stringify({ message: assistantMessage("```acceptance-report\n{\"criteriaSatisfied\":[]}\n```") }),
		].join("\n") + "\n", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "run-failed-acceptance-only",
			state: "failed",
			mode: "workflow",
			steps: [{ agent: "worker", status: "failed", error: "Acceptance check failed", workflowKey: "worker", startedAt: 100, endedAt: 150, sessionFile: childSession }],
		});
		recordWaitCompletion(makeState(root), "run-failed-acceptance-only", {
			runId: "run-failed-acceptance-only",
			sessionId: SESSION_ID,
			results: [{ sessionFile: childSession }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		const reply = buildInspectReply({ requestId: "r-failed-acceptance-only", asyncId: "run-failed-acceptance-only", childId: "worker" }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.status, "failed");
		assert.equal(reply.task, "Run check");
		assert.equal(reply.finalOutput, undefined);
		assert.deepEqual(reply.messages?.map((message) => message.kind), ["text", "toolCall"]);
	});
	it("reports an internal error when a current-version replay record fails validation", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-invalid-"));
		const runId = "run-replay-invalid";
		const { resultsDir } = makeRun(root, { runId });
		recordWaitCompletion(makeState(root), runId, {
			runId,
			sessionId: SESSION_ID,
			results: [{ output: "finished output" }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		// Corrupt the record's archivePath so validation rejects it while the
		// record still parses and names this run and session.
		const replayFile = completionReplayPath(resultsDir, runId);
		const record = JSON.parse(fs.readFileSync(replayFile, "utf-8"));
		record.archivePath = path.join(root, "elsewhere.json");
		fs.writeFileSync(replayFile, JSON.stringify(record), "utf-8");
		const reply = buildInspectReply({ requestId: "r-replay-invalid", asyncId: runId }, makeDeps(root, resultsDir));
		assert.equal(reply.error?.code, "internal");
		assert.equal(reply.finalOutput, undefined);
	});
	it("reports an internal error when a durable replay archive is malformed", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-replay-malformed-"));
		const runId = "run-replay-malformed";
		const { resultsDir } = makeRun(root, { runId });
		recordWaitCompletion(makeState(root), runId, {
			runId,
			sessionId: SESSION_ID,
			results: [{ output: "finished output" }],
		}, Date.now(), 60_000, { resultsDir, sessionId: SESSION_ID });
		fs.writeFileSync(completionArchivePath(resultsDir, runId), JSON.stringify({ version: 1, runId, createdAt: 1, entries: "not-an-array" }), "utf-8");
		const reply = buildInspectReply({ requestId: "r-replay-malformed", asyncId: runId }, makeDeps(root, resultsDir));
		assert.equal(reply.error?.code, "internal");
		assert.equal(reply.finalOutput, undefined);
		assert.equal(JSON.stringify(reply).includes(root), false);
	});
	it("reports an internal error when an indexed result payload is malformed", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-result-malformed-"));
		const { resultsDir } = makeRun(root, { runId: "run-result-malformed", resultPayload: { summary: "valid" } });
		fs.writeFileSync(path.join(resultsDir, "run-result-malformed.json"), "{ invalid", "utf-8");
		const reply = buildInspectReply({ requestId: "r-result-malformed", asyncId: "run-result-malformed" }, makeDeps(root, resultsDir));
		assert.equal(reply.error?.code, "internal");
		assert.equal(reply.finalOutput, undefined);
		assert.equal(JSON.stringify(reply).includes(root), false);
	});
	it("fails closed instead of returning a private status error", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-status-error-"));
		const { resultsDir } = makeRun(root, { runId: "run-status-error", state: "failed", error: `Failed to write ${path.join(root, "result.json")}` });
		const reply = buildInspectReply({ requestId: "r-status-error", asyncId: "run-status-error" }, makeDeps(root, resultsDir));
		assert.equal(reply.error?.code, "internal");
		assert.equal(reply.finalOutput, undefined);
		assert.equal(JSON.stringify(reply).includes(root), false);
	});
});

describe("inspect-rpc bounds", () => {
	it("keeps the serialized reply under the global byte budget", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-budget-"));
		const big = "x".repeat(1_000);
		const { resultsDir } = makeRun(root, {
			runId: "run-big",
			steps: [{ agent: "worker", status: "complete", resolvedModel: { provider: "openai-codex", model: "gpt-6-sol" } }],
			sessionMessages: Array.from({ length: 300 }, (_, index) => assistantMessage(`${index}:${big}`)),
			resultPayload: { summary: big.repeat(9), results: [] },
		});
		const reply = buildInspectReply({ requestId: "r10", asyncId: "run-big", lines: 200 }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		const bytes = Buffer.byteLength(JSON.stringify(reply), "utf-8");
		assert.ok(bytes <= MAX_SERIALIZED_BYTES, `reply ${bytes} exceeds ${MAX_SERIALIZED_BYTES}`);
		assert.ok((reply.truncated?.messages ?? 0) > 0);
		assert.deepEqual(reply.resolvedModel, { provider: "openai-codex", model: "gpt-6-sol" }, "message trimming must keep the resolved model");
	});
	it("caps per-field lengths", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-caps-"));
		const { resultsDir } = makeRun(root, {
			runId: "run-caps",
			sessionMessages: [userMessage(`task ${"t".repeat(10_000)}`)],
			resultPayload: { summary: `out ${"o".repeat(20_000)}`, results: [] },
		});
		const reply = buildInspectReply({ requestId: "r11", asyncId: "run-caps" }, makeDeps(root, resultsDir));
		assert.ok(reply.task && reply.task.length <= 2_000 && reply.truncated?.task);
		assert.ok(reply.finalOutput && reply.finalOutput.length <= 8_000 && reply.truncated?.finalOutput);
	});
	it("preserves newlines in long-form content", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-lines-"));
		const { resultsDir } = makeRun(root, {
			runId: "run-lines",
			sessionMessages: [userMessage("line one\nline two")],
			resultPayload: { summary: "first\nsecond", results: [] },
		});
		const reply = buildInspectReply({ requestId: "r12", asyncId: "run-lines" }, makeDeps(root, resultsDir));
		assert.equal(reply.task, "line one\nline two");
		assert.equal(reply.finalOutput, "first\nsecond");
		// The wire line itself must stay single-line for prefix parsing.
		assert.equal(encodeInspectReply(reply)[0]?.includes("\n"), false);
	});
});

describe("inspect-rpc command surface", () => {
	it("answers unparseable args with an invalid_request reply", () => {
		const reply = handleInspectRpcArgs("not valid at all", { state: makeState(fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-args-"))) });
		assert.equal(reply.error?.code, "invalid_request");
		assert.equal(reply.requestId, "not");
	});
	it("encodes replies with the widget prefix", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-encode-"));
		const { resultsDir } = makeRun(root, { runId: "run-e" });
		const lines = encodeInspectReply(buildInspectReply({ requestId: "r13", asyncId: "run-e" }, makeDeps(root, resultsDir)));
		assert.equal(lines.length, 1);
		assert.ok(lines[0]!.startsWith(INSPECT_WIDGET_PREFIX));
		const parsed = JSON.parse(lines[0]!.slice(INSPECT_WIDGET_PREFIX.length));
		assert.equal(parsed.kind, INSPECT_REPLY_KIND);
		assert.equal(parsed.requestId, "r13");
	});
});

describe("inspect-rpc foreground and nested foreground runs", () => {
	it("inspects an owned completed foreground run without leaking paths", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-fg-owned-"));
		const sessionFile = path.join(root, "fg-1-session.jsonl");
		fs.writeFileSync(sessionFile, [
			JSON.stringify({ message: userMessage("Inspect foreground task") }),
			JSON.stringify({ message: toolCallMessage("read", { path: "README.md" }) }),
			JSON.stringify({ message: assistantMessage("Checked README.\n\n```acceptance-report\n{\"criteriaSatisfied\":[]}\n```") }),
		].join("\n") + "\n", "utf-8");
		const state = makeState(root);
		state.foregroundRuns!.set("fg-1", {
			runId: "fg-1",
			mode: "single",
			cwd: root,
			sessionId: SESSION_ID,
			updatedAt: 200,
			children: [{
				agent: "reviewer",
				sessionName: "reviewer: docs",
				index: 0,
				context: "fresh",
				status: "completed",
				sessionFile,
				finalOutput: "Checked README.",
			}],
		});
		const reply = buildInspectReply({ requestId: "r-fg-1", asyncId: "fg-1" }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(reply.error, undefined);
		assert.equal(reply.asyncId, "fg-1");
		assert.equal(reply.status, "complete");
		assert.equal(reply.label, "reviewer: docs");
		assert.equal(reply.task, "Inspect foreground task");
		assert.equal(reply.finalOutput, "Checked README.");
		assert.deepEqual(reply.messages?.map((message) => message.kind), ["text", "toolCall", "text"]);
		assert.equal(reply.messages?.at(-1)?.text, "Checked README.");
		assert.equal(JSON.stringify(reply).includes(root), false);
		const step = buildInspectReply({ requestId: "r-fg-1", asyncId: "fg-1", childId: "step:0" }, makeDeps(root, path.join(root, "results"), state));
		assert.deepEqual(step, { ...reply, childId: "step:0" });
	});

	it("inspects a live owned foreground run and omits finalOutput while running", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-fg-live-"));
		const sessionFile = path.join(root, "fg-live-session.jsonl");
		fs.writeFileSync(sessionFile, [
			JSON.stringify({ message: userMessage("Live task") }),
			JSON.stringify({ message: toolCallMessage("grep", { pattern: "foo" }) }),
		].join("\n") + "\n", "utf-8");
		const state = makeState(root);
		state.foregroundControls.set("fg-live", {
			runId: "fg-live",
			sessionId: SESSION_ID,
			mode: "single",
			startedAt: 100,
			updatedAt: 150,
			currentAgent: "worker",
			activeChildren: new Map([[0, { index: 0, agent: "worker", context: "fresh", sessionFile, startedAt: 100, updatedAt: 150 }]]),
		});
		const reply = buildInspectReply({ requestId: "r-fg-live", asyncId: "fg-live" }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(reply.error, undefined);
		assert.equal(reply.status, "running");
		assert.equal(reply.task, "Live task");
		assert.equal(reply.finalOutput, undefined);
		assert.deepEqual(reply.messages?.map((message) => message.kind), ["text", "toolCall"]);

		state.foregroundControls.set("fg-live-fork", {
			runId: "fg-live-fork",
			sessionId: SESSION_ID,
			mode: "single",
			startedAt: 100,
			updatedAt: 150,
			currentAgent: "worker",
			activeChildren: new Map([[0, { index: 0, agent: "worker", context: "fork", sessionFile, startedAt: 100, updatedAt: 150 }]]),
		});
		const forkReply = buildInspectReply({ requestId: "r-fg-live-fork", asyncId: "fg-live-fork" }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(forkReply.error, undefined);
		assert.equal(forkReply.task, undefined);

		state.foregroundControls.set("fg-live-unknown", {
			runId: "fg-live-unknown",
			sessionId: SESSION_ID,
			mode: "single",
			startedAt: 100,
			updatedAt: 150,
			currentAgent: "worker",
			activeChildren: new Map([[0, { index: 0, agent: "worker", sessionFile, startedAt: 100, updatedAt: 150 }]]),
		});
		const unknownContextReply = buildInspectReply({ requestId: "r-fg-live-unknown", asyncId: "fg-live-unknown" }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(unknownContextReply.error, undefined);
		assert.equal(unknownContextReply.task, undefined);
	});

	it("omits file-only finalOutput and strips saved-output path references from foreground replies", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-fg-saved-"));
		const savedPath = path.join(root, "out", "report.md");
		const state = makeState(root);
		state.foregroundRuns!.set("fg-file-only", {
			runId: "fg-file-only",
			mode: "single",
			cwd: root,
			sessionId: SESSION_ID,
			updatedAt: 200,
			children: [{
				agent: "writer",
				index: 0,
				context: "fresh",
				status: "completed",
				outputMode: "file-only",
				savedOutputPath: savedPath,
				finalOutput: `Output saved to: ${savedPath} (42 B, 2 lines). Read this file if needed.`,
			}],
		});
		const fileOnlyReply = buildInspectReply({ requestId: "r-fg-fo", asyncId: "fg-file-only" }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(fileOnlyReply.error, undefined);
		assert.equal(fileOnlyReply.finalOutput, undefined);
		assert.equal(JSON.stringify(fileOnlyReply).includes(root), false);

		state.foregroundRuns!.set("fg-inline-saved", {
			runId: "fg-inline-saved",
			mode: "single",
			cwd: root,
			sessionId: SESSION_ID,
			updatedAt: 200,
			children: [{
				agent: "writer",
				index: 0,
				context: "fresh",
				status: "completed",
				outputMode: "inline",
				savedOutputPath: savedPath,
				finalOutput: `Inline summary.\n\nOutput saved to: ${savedPath} (15 B, 1 line). Read this file if needed.`,
			}],
		});
		const inlineReply = buildInspectReply({ requestId: "r-fg-is", asyncId: "fg-inline-saved" }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(inlineReply.error, undefined);
		assert.equal(inlineReply.finalOutput, "Inline summary.");
		assert.equal(JSON.stringify(inlineReply).includes(root), false);
	});

	it("rejects foreign foreground runs in both foregroundControls and foregroundRuns", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-fg-foreign-"));
		const sessionFile = path.join(root, "fg-foreign-session.jsonl");
		fs.writeFileSync(sessionFile, `${JSON.stringify({ message: userMessage("Secret task") })}\n`, "utf-8");
		const state = makeState(root);
		state.foregroundControls.set("fg-live-foreign", {
			runId: "fg-live-foreign",
			sessionId: "session-other",
			mode: "single",
			startedAt: 100,
			updatedAt: 150,
			activeChildren: new Map([[0, { index: 0, agent: "worker", sessionFile, startedAt: 100, updatedAt: 150 }]]),
		});
		state.foregroundRuns!.set("fg-done-foreign", {
			runId: "fg-done-foreign",
			mode: "single",
			cwd: root,
			sessionId: "session-other",
			updatedAt: 200,
			children: [{ agent: "worker", index: 0, status: "completed", sessionFile, finalOutput: "Secret answer" }],
		});
		const liveReply = buildInspectReply({ requestId: "r-fg-f1", asyncId: "fg-live-foreign" }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(liveReply.error?.code, "foreign_session");
		assert.equal(liveReply.messages, undefined);
		assert.equal(liveReply.task, undefined);
		assert.equal(liveReply.finalOutput, undefined);

		const doneReply = buildInspectReply({ requestId: "r-fg-f2", asyncId: "fg-done-foreign" }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(doneReply.error?.code, "foreign_session");
		assert.equal(doneReply.messages, undefined);
		assert.equal(doneReply.task, undefined);
		assert.equal(doneReply.finalOutput, undefined);
	});

	it("inspects a nested foreground single child through its nested route and parent childId", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-nested-fg-"));
		const nestedId = "nested-fg-1";
		const nestedDir = path.join(root, nestedId, "run-0");
		fs.mkdirSync(nestedDir, { recursive: true });
		const nestedSession = path.join(nestedDir, "session.jsonl");
		fs.writeFileSync(nestedSession, [
			JSON.stringify({ message: userMessage("Check source claim") }),
			JSON.stringify({ message: toolCallMessage("read", { path: "src/index.ts" }) }),
			JSON.stringify({ message: assistantMessage("Source matches docs.\n\n```acceptance-report\n{\"criteriaSatisfied\":[]}\n```") }),
		].join("\n") + "\n", "utf-8");

		const route = createNestedRoute("root-fg-1");
		const nestedSummary = {
			id: nestedId,
			rootRunId: "root-fg-1",
			parentRunId: "root-fg-1",
			depth: 1,
			path: [{ runId: "root-fg-1", agent: "maestro" }, { runId: nestedId, agent: "reviewer" }],
			mode: "single" as const,
			state: "complete" as const,
			agent: "reviewer",
			sessionName: "reviewer: verify",
			sessionFile: nestedSession,
			steps: [{ agent: "reviewer", status: "complete" as const, sessionFile: nestedSession }],
		};
		writeNestedEvent(route, {
			type: "subagent.nested.completed",
			ts: 200,
			parentRunId: "root-fg-1",
			child: nestedSummary,
		});

		const state = makeState(root);
		state.foregroundControls.set("root-fg-1", {
			runId: "root-fg-1",
			sessionId: SESSION_ID,
			mode: "single",
			startedAt: 100,
			updatedAt: 200,
			nestedRoute: route,
		});

		const directReply = buildInspectReply({ requestId: "r-nested-1", asyncId: nestedId }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(directReply.error, undefined);
		assert.equal(directReply.asyncId, nestedId);
		assert.equal(directReply.status, "complete");
		assert.equal(directReply.label, "reviewer: verify");
		assert.equal(directReply.task, undefined);
		assert.equal(directReply.finalOutput, "Source matches docs.");
		assert.deepEqual(directReply.messages?.map((message) => message.kind), ["text", "toolCall", "text"]);
		assert.equal(directReply.messages?.at(-1)?.text, "Source matches docs.");
		assert.equal(JSON.stringify(directReply).includes(root), false);

		// Parent lookup reads the live nestedRoute even when control.nestedChildren is stale/absent.
		const viaParentReply = buildInspectReply({ requestId: "r-nested-2", asyncId: "root-fg-1", childId: nestedId }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(viaParentReply.error, undefined);
		assert.equal(viaParentReply.asyncId, nestedId);
		assert.equal(viaParentReply.finalOutput, "Source matches docs.");

		// Parent lookup keeps working through retained routes after the foreground parent finishes.
		state.foregroundControls.delete("root-fg-1");
		state.foregroundRuns!.set("root-fg-1", {
			runId: "root-fg-1",
			mode: "single",
			cwd: root,
			sessionId: SESSION_ID,
			updatedAt: 200,
			children: [{ agent: "maestro", index: 0, context: "fresh", status: "completed", finalOutput: "Done." }],
		});
		state.retainedNestedLookupRoutes = { sessionId: SESSION_ID, routes: new Map([["root-fg-1", route]]) };
		const viaCompletedParent = buildInspectReply({ requestId: "r-nested-retained", asyncId: "root-fg-1", childId: nestedId }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(viaCompletedParent.error, undefined);
		assert.equal(viaCompletedParent.asyncId, nestedId);
		assert.equal(viaCompletedParent.finalOutput, "Source matches docs.");

		const foreignState = makeState(root, "session-other");
		foreignState.foregroundControls.set("root-fg-1", {
			runId: "root-fg-1",
			sessionId: SESSION_ID,
			mode: "single",
			startedAt: 100,
			updatedAt: 200,
			nestedRoute: route,
			nestedChildren: [nestedSummary],
		});
		const foreignNestedReply = buildInspectReply({ requestId: "r-nested-foreign", asyncId: nestedId }, makeDeps(root, path.join(root, "results"), foreignState));
		assert.equal(foreignNestedReply.error?.code, "foreign_session");
		assert.equal(foreignNestedReply.messages, undefined);
		assert.equal(foreignNestedReply.finalOutput, undefined);
	});

	it("preserves full multi-part finalOutput when --lines is smaller than the terminal message", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-nested-lines-"));
		const nestedId = "nested-fg-multipart";
		const nestedDir = path.join(root, nestedId, "run-0");
		fs.mkdirSync(nestedDir, { recursive: true });
		const nestedSession = path.join(nestedDir, "session.jsonl");
		fs.writeFileSync(nestedSession, [
			JSON.stringify({ message: userMessage("Check parts") }),
			JSON.stringify({ message: { role: "assistant", content: [{ type: "text", text: "part one" }, { type: "text", text: "part two" }] } }),
		].join("\n") + "\n", "utf-8");

		const route = createNestedRoute("root-fg-multipart");
		writeNestedEvent(route, {
			type: "subagent.nested.completed",
			ts: 200,
			parentRunId: "root-fg-multipart",
			child: {
				id: nestedId,
				rootRunId: "root-fg-multipart",
				parentRunId: "root-fg-multipart",
				depth: 1,
				path: [{ runId: "root-fg-multipart", agent: "maestro" }, { runId: nestedId, agent: "worker" }],
				mode: "single",
				state: "complete",
				agent: "worker",
				sessionFile: nestedSession,
				steps: [{ agent: "worker", status: "complete", sessionFile: nestedSession }],
			},
		});
		const state = makeState(root);
		state.foregroundControls.set("root-fg-multipart", {
			runId: "root-fg-multipart",
			sessionId: SESSION_ID,
			mode: "single",
			startedAt: 100,
			updatedAt: 200,
			nestedRoute: route,
		});
		const nestedReply = buildInspectReply({ requestId: "r-nested-lines", asyncId: nestedId, lines: 1 }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(nestedReply.error, undefined);
		assert.equal(nestedReply.messages?.length, 1);
		assert.equal(nestedReply.finalOutput, "part one\npart two");

		state.foregroundRuns!.set("fg-multipart", {
			runId: "fg-multipart",
			mode: "single",
			cwd: root,
			sessionId: SESSION_ID,
			updatedAt: 200,
			children: [{ agent: "worker", index: 0, context: "fresh", status: "completed", sessionFile: nestedSession }],
		});
		const fgReply = buildInspectReply({ requestId: "r-fg-lines", asyncId: "fg-multipart", lines: 1 }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(fgReply.error, undefined);
		assert.equal(fgReply.messages?.length, 1);
		assert.equal(fgReply.finalOutput, "part one\npart two");
	});

	it("inspects a nested foreground child under an async parent via childId", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-async-nested-fg-"));
		const nestedId = "nested-under-async-1";
		const nestedDir = path.join(root, nestedId, "run-0");
		fs.mkdirSync(nestedDir, { recursive: true });
		const nestedSession = path.join(nestedDir, "session.jsonl");
		fs.writeFileSync(nestedSession, [
			JSON.stringify({ message: userMessage("Inspect under async parent") }),
			JSON.stringify({ message: assistantMessage("Async parent child reply.") }),
		].join("\n") + "\n", "utf-8");
		const { resultsDir } = makeRun(root, {
			runId: "async-parent-1",
			mode: "single",
			steps: [{
				agent: "maestro",
				status: "complete",
				startedAt: 100,
				endedAt: 200,
				children: [{
					id: nestedId,
					rootRunId: "async-parent-1",
					parentRunId: "async-parent-1",
					depth: 1,
					path: [{ runId: "async-parent-1", agent: "maestro" }, { runId: nestedId, agent: "intern" }],
					mode: "single",
					state: "complete",
					agent: "intern",
					sessionFile: nestedSession,
					steps: [{ agent: "intern", status: "complete", sessionFile: nestedSession }],
				}],
			}],
		});
		const reply = buildInspectReply({ requestId: "r-async-nested-fg", asyncId: "async-parent-1", childId: nestedId }, makeDeps(root, resultsDir));
		assert.equal(reply.error, undefined);
		assert.equal(reply.asyncId, nestedId);
		assert.equal(reply.status, "complete");
		assert.equal(reply.task, undefined);
		assert.equal(reply.finalOutput, "Async parent child reply.");
		assert.equal(JSON.stringify(reply).includes(root), false);
	});

	it("allows inspecting a running nested foreground child before its session file exists", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-nested-pending-"));
		const nestedId = "nested-fg-pending";
		const pendingSession = path.join(root, nestedId, "run-0", "session.jsonl");
		const route = createNestedRoute("root-fg-pending");
		writeNestedEvent(route, {
			type: "subagent.nested.started",
			ts: 150,
			parentRunId: "root-fg-pending",
			child: {
				id: nestedId,
				rootRunId: "root-fg-pending",
				parentRunId: "root-fg-pending",
				depth: 1,
				path: [{ runId: "root-fg-pending", agent: "maestro" }, { runId: nestedId, agent: "intern" }],
				mode: "single",
				state: "running",
				agent: "intern",
				sessionFile: pendingSession,
				steps: [{ agent: "intern", status: "running", sessionFile: pendingSession }],
			},
		});
		const state = makeState(root);
		state.foregroundControls.set("root-fg-pending", {
			runId: "root-fg-pending",
			sessionId: SESSION_ID,
			mode: "single",
			startedAt: 100,
			updatedAt: 150,
			nestedRoute: route,
		});
		const reply = buildInspectReply({ requestId: "r-nested-pending", asyncId: nestedId }, makeDeps(root, path.join(root, "results"), state));
		assert.equal(reply.error, undefined);
		assert.equal(reply.status, "running");
		assert.equal(reply.messages, undefined);
		assert.equal(reply.finalOutput, undefined);
	});

	it("refuses foreground and nested foreground session paths outside trusted roots without leaking paths", () => {
		const trustedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-trusted-"));
		const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-outside-"));
		const outsideFgSession = path.join(outsideRoot, "fg-outside-session.jsonl");
		fs.writeFileSync(outsideFgSession, `${JSON.stringify({ message: userMessage("Outside secret") })}\n${JSON.stringify({ message: assistantMessage("Leaked answer") })}\n`, "utf-8");

		const state = makeState(trustedRoot);
		state.foregroundRuns!.set("fg-outside", {
			runId: "fg-outside",
			mode: "single",
			cwd: trustedRoot,
			sessionId: SESSION_ID,
			updatedAt: 200,
			children: [{ agent: "worker", index: 0, status: "completed", sessionFile: outsideFgSession }],
		});
		const fgReply = buildInspectReply({ requestId: "r-fg-out", asyncId: "fg-outside" }, makeDeps(trustedRoot, path.join(trustedRoot, "results"), state));
		assert.equal(fgReply.error, undefined);
		assert.equal(fgReply.messages, undefined);
		assert.equal(fgReply.task, undefined);
		assert.equal(fgReply.finalOutput, undefined);
		assert.equal(JSON.stringify(fgReply).includes(outsideRoot), false);

		const nestedId = "nested-fg-outside";
		const outsideNestedDir = path.join(outsideRoot, nestedId, "run-0");
		fs.mkdirSync(outsideNestedDir, { recursive: true });
		const outsideNestedSession = path.join(outsideNestedDir, "session.jsonl");
		fs.writeFileSync(outsideNestedSession, `${JSON.stringify({ message: userMessage("Outside nested secret") })}\n`, "utf-8");
		const route = createNestedRoute("root-outside-1");
		writeNestedEvent(route, {
			type: "subagent.nested.completed",
			ts: 200,
			parentRunId: "root-outside-1",
			child: {
				id: nestedId,
				rootRunId: "root-outside-1",
				parentRunId: "root-outside-1",
				depth: 1,
				path: [{ runId: "root-outside-1", agent: "maestro" }, { runId: nestedId, agent: "worker" }],
				mode: "single",
				state: "complete",
				agent: "worker",
				sessionFile: outsideNestedSession,
				steps: [{ agent: "worker", status: "complete", sessionFile: outsideNestedSession }],
			},
		});
		state.foregroundControls.set("root-outside-1", {
			runId: "root-outside-1",
			sessionId: SESSION_ID,
			mode: "single",
			startedAt: 100,
			updatedAt: 200,
			nestedRoute: route,
		});
		const nestedReply = buildInspectReply({ requestId: "r-nested-out", asyncId: nestedId }, makeDeps(trustedRoot, path.join(trustedRoot, "results"), state));
		assert.equal(nestedReply.error?.code, "internal");
		assert.equal(nestedReply.messages, undefined);
		assert.equal(nestedReply.task, undefined);
		assert.equal(nestedReply.finalOutput, undefined);
		assert.equal(JSON.stringify(nestedReply).includes(outsideRoot), false);
	});

	it("inspects a nested foreground child whose trusted session root is a symlink", () => {
		const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-nested-link-"));
		const realRoot = path.join(base, "real");
		const linkRoot = path.join(base, "link");
		fs.mkdirSync(realRoot);
		// A junction needs no privilege on Windows; other platforms ignore the type.
		fs.symlinkSync(realRoot, linkRoot, "junction");
		const nestedId = "nested-fg-link";
		const nestedSession = path.join(linkRoot, nestedId, "run-0", "session.jsonl");
		fs.mkdirSync(path.dirname(nestedSession), { recursive: true });
		fs.writeFileSync(nestedSession, [
			JSON.stringify({ message: userMessage("Check through link") }),
			JSON.stringify({ message: assistantMessage("Read through the link.") }),
		].join("\n") + "\n", "utf-8");
		const route = createNestedRoute("root-fg-link");
		writeNestedEvent(route, {
			type: "subagent.nested.completed",
			ts: 200,
			parentRunId: "root-fg-link",
			child: {
				id: nestedId,
				rootRunId: "root-fg-link",
				parentRunId: "root-fg-link",
				depth: 1,
				path: [{ runId: "root-fg-link", agent: "maestro" }, { runId: nestedId, agent: "worker" }],
				mode: "single",
				state: "complete",
				agent: "worker",
				sessionFile: nestedSession,
				steps: [{ agent: "worker", status: "complete", sessionFile: nestedSession }],
			},
		});
		const state = makeState(linkRoot);
		state.foregroundControls.set("root-fg-link", {
			runId: "root-fg-link",
			sessionId: SESSION_ID,
			mode: "single",
			startedAt: 100,
			updatedAt: 200,
			nestedRoute: route,
		});
		const reply = buildInspectReply({ requestId: "r-nested-link", asyncId: nestedId }, makeDeps(linkRoot, path.join(base, "results"), state));
		assert.equal(reply.error, undefined);
		assert.equal(reply.finalOutput, "Read through the link.");
		assert.deepEqual(reply.messages?.map((message) => message.text), ["Check through link", "Read through the link."]);
		const serialized = JSON.stringify(reply);
		assert.equal(serialized.includes(base), false);
		assert.equal(serialized.includes(fs.realpathSync(base)), false);
		// The status snapshot names the nested run's only step `step:0`.
		const step = buildInspectReply({ requestId: "r-nested-link", asyncId: nestedId, childId: "step:0" }, makeDeps(linkRoot, path.join(base, "results"), state));
		assert.deepEqual(step, { ...reply, childId: "step:0" });
	});

	it("reconciles a nested async child reached through a foreground parent into the root's nested results, after checking its owner", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-inspect-fg-nested-async-"));
		const resultsDir = path.join(root, "results");
		const route = createNestedRoute("root-fg-async");
		const writeChild = (nestedId: string, sessionId: string): string => {
			const asyncDir = path.join(TEMP_ROOT_DIR, "nested-subagent-runs", "root-fg-async", nestedId);
			fs.mkdirSync(asyncDir, { recursive: true });
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
				runId: nestedId,
				sessionId,
				mode: "single",
				state: "running",
				pid: 54321,
				startedAt: 150,
				lastUpdate: 150,
				steps: [{ agent: "worker", status: "running", startedAt: 150 }],
			}, null, 2), "utf-8");
			writeNestedEvent(route, {
				type: "subagent.nested.updated",
				ts: 150,
				parentRunId: "root-fg-async",
				child: {
					id: nestedId,
					parentRunId: "root-fg-async",
					depth: 1,
					path: [{ runId: "root-fg-async", agent: "maestro" }, { runId: nestedId, agent: "worker" }],
					mode: "single",
					state: "running",
					agent: "worker",
					asyncDir,
					pid: 54321,
					lastUpdate: 150,
				},
			});
			return asyncDir;
		};
		const foreignDir = writeChild("nested-async-foreign", "session-other");
		const state = makeState(root);
		state.foregroundControls.set("root-fg-async", {
			runId: "root-fg-async",
			sessionId: SESSION_ID,
			mode: "single",
			startedAt: 100,
			updatedAt: 200,
			nestedRoute: route,
		});
		const deps: InspectDeps = { ...makeDeps(root, resultsDir, state), kill: () => { throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); }, now: () => 500 };

		const foreignStatus = fs.readFileSync(path.join(foreignDir, "status.json"), "utf-8");
		const foreignReply = buildInspectReply({ requestId: "r-fg-async-foreign", asyncId: "root-fg-async", childId: "nested-async-foreign" }, deps);
		assert.equal(foreignReply.error?.code, "foreign_session");
		assert.equal(fs.readFileSync(path.join(foreignDir, "status.json"), "utf-8"), foreignStatus);
		assert.equal(fs.existsSync(path.join(resultsDir, "nested-async-foreign.json")), false);

		writeChild("nested-async-owned", SESSION_ID);
		const ownedReply = buildInspectReply({ requestId: "r-fg-async-owned", asyncId: "root-fg-async", childId: "nested-async-owned" }, deps);
		assert.equal(ownedReply.error, undefined);
		assert.equal(ownedReply.asyncId, "nested-async-owned");
		assert.equal(ownedReply.status, "failed");
		assert.equal(fs.existsSync(path.join(resultsDir, "nested", "root-fg-async", "nested-async-owned.json")), true);
		assert.equal(fs.existsSync(path.join(resultsDir, "nested-async-owned.json")), false);
		assert.equal(JSON.stringify(ownedReply).includes(TEMP_ROOT_DIR), false);
	});
});
